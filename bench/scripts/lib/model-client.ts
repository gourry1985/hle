/**
 * 模型层：按配置调用回答模型与裁判模型。
 *
 * 配置格式见 bench/config/models.example.json，说明见
 * docs/HLE/benchmarks/评测装置设计-20261227.md §4。
 *
 * 两类 provider：
 * - ollama：POST {base_url}/api/chat
 * - openai：POST {base_url}/chat/completions，base_url 需含 /v1
 *
 * 密钥只从环境变量读，配置里写的是变量名。本模块不读也不打印密钥值。
 */
import { existsSync, readFileSync } from 'node:fs';

export type ProviderType = 'ollama' | 'openai';

export interface ProviderConfig {
  type: ProviderType;
  /** ollama 用 http://127.0.0.1:11434；openai 用 https://api.deepseek.com/v1 这类含版本号的地址 */
  base_url: string;
  /** openai 专用：存放密钥的环境变量名，不是密钥本身 */
  api_key_env?: string;
  /**
   * openai 专用：明文密钥，优先级低于环境变量。
   * 仅用于不进版本库的本地配置（bench/config/models.json 已被 gitignore）。
   */
  api_key?: string;
}

export interface ModelRef {
  provider: string;
  model: string;
  temperature?: number;
}

export interface ModelsConfig {
  providers: Record<string, ProviderConfig>;
  models: Record<string, ModelRef>;
  roles: { answerer: string; judges: string[] };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatOutput {
  text: string;
  ms: number;
  model: string;
}

export class ModelError extends Error {}

export function loadModels(path: string): ModelsConfig {
  if (!existsSync(path)) throw new ModelError(`找不到模型配置：${path}（可从 models.example.json 复制后填写）`);
  const raw = JSON.parse(readFileSync(path, 'utf8')) as ModelsConfig;
  const problems = validateConfig(raw);
  if (problems.length > 0) throw new ModelError(`模型配置有问题：\n- ${problems.join('\n- ')}`);
  return raw;
}

/** 检查配置是否填全；返回问题列表，空数组表示可用。 */
export function validateConfig(cfg: ModelsConfig): string[] {
  const problems: string[] = [];
  if (!cfg.providers || typeof cfg.providers !== 'object') {
    problems.push('缺少 providers');
    return problems;
  }
  if (!cfg.models || typeof cfg.models !== 'object') {
    problems.push('缺少 models');
    return problems;
  }

  // 只校验被 models 引用到的 provider：没引用的可以留空
  const usedProviders = new Set(Object.values(cfg.models).map((m) => m.provider));
  for (const [name, p] of Object.entries(cfg.providers)) {
    if (!usedProviders.has(name)) continue;
    if (p.type !== 'ollama' && p.type !== 'openai') problems.push(`provider ${name} 的 type 必须是 ollama 或 openai`);
    if (!p.base_url || p.base_url.trim() === '') problems.push(`provider ${name} 的 base_url 为空`);
    if (p.type === 'openai') {
      if (!p.api_key_env && !p.api_key) {
        problems.push(`provider ${name} 是 openai 类型，必须填 api_key_env（环境变量名）或 api_key（明文，仅限未入版本库的本地配置）`);
      } else if (p.api_key_env && !process.env[p.api_key_env] && !p.api_key) {
        problems.push(`环境变量 ${p.api_key_env} 未设置，且没有填 api_key（provider ${name}）`);
      }
    }
  }

  for (const [name, m] of Object.entries(cfg.models)) {
    if (!cfg.providers[m.provider]) problems.push(`model ${name} 引用了不存在的 provider：${m.provider}`);
    if (!m.model || m.model.trim() === '') problems.push(`model ${name} 的 model 为空`);
  }

  if (!cfg.roles || !cfg.roles.answerer) problems.push('roles.answerer 未指定');
  else if (!cfg.models[cfg.roles.answerer]) problems.push(`roles.answerer 指向不存在的 model：${cfg.roles.answerer}`);
  if (!Array.isArray(cfg.roles.judges) || cfg.roles.judges.length === 0) problems.push('roles.judges 至少一个');
  else {
    for (const j of cfg.roles.judges) {
      if (!cfg.models[j]) problems.push(`roles.judges 指向不存在的 model：${j}`);
    }
  }
  return problems;
}

const trimSlash = (s: string): string => s.replace(/\/+$/, '');

/** 发一次对话请求，返回文本与耗时。 */
export async function chat(
  cfg: ModelsConfig,
  modelKey: string,
  messages: ChatMessage[],
  opts: { timeoutMs?: number; maxTokens?: number } = {},
): Promise<ChatOutput> {
  const ref = cfg.models[modelKey];
  if (!ref) throw new ModelError(`未定义模型：${modelKey}`);
  const provider = cfg.providers[ref.provider];
  if (!provider) throw new ModelError(`模型 ${modelKey} 引用了不存在的 provider：${ref.provider}`);

  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (provider.type === 'ollama') {
      const res = await fetch(`${trimSlash(provider.base_url)}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: ref.model,
          messages,
          stream: false,
          // 思考模式统一关闭，避免小模型把预算花在推理上；不对外暴露开关
          think: false,
          options: {
            temperature: ref.temperature ?? 0,
            ...(opts.maxTokens ? { num_predict: opts.maxTokens } : {}),
          },
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new ModelError(`ollama 返回 ${res.status}：${(await res.text()).slice(0, 300)}`);
      const data = (await res.json()) as { message?: { content?: string } };
      const text = data.message?.content ?? '';
      if (!text) throw new ModelError('ollama 返回空内容');
      return { text, ms: Date.now() - startedAt, model: modelKey };
    }

    const key = (provider.api_key_env ? process.env[provider.api_key_env] : undefined) || provider.api_key;
    if (!key) throw new ModelError(`环境变量 ${provider.api_key_env ?? '(未配置)'} 未设置，且没有填 api_key`);
    const res = await fetch(`${trimSlash(provider.base_url)}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: ref.model,
        messages,
        temperature: ref.temperature ?? 0,
        ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new ModelError(`openai 兼容端点返回 ${res.status}：${(await res.text()).slice(0, 300)}`);
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = data.choices?.[0]?.message?.content ?? '';
    if (!text) throw new ModelError('openai 兼容端点返回空内容');
    return { text, ms: Date.now() - startedAt, model: modelKey };
  } finally {
    clearTimeout(timer);
  }
}

/** 连通性测试：发一句最短的话，看能不能拿到非空回复。 */
export async function ping(cfg: ModelsConfig, modelKey: string): Promise<{ ok: boolean; detail: string; ms?: number }> {
  try {
    // 推理型端点会把预算先花在 reasoning 上，预算给小了正文就是空的
    const out = await chat(cfg, modelKey, [{ role: 'user', content: '回复一个字：好' }], { timeoutMs: 120_000, maxTokens: 512 });
    return { ok: true, detail: `返回「${out.text.trim().slice(0, 20)}」`, ms: out.ms };
  } catch (err) {
    return { ok: false, detail: (err as Error).message };
  }
}
