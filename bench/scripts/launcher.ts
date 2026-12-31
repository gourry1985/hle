/**
 * 本地启动页服务：给评测流水线配一个表单前端。
 *
 * 只监听 127.0.0.1，页面与产物都不出本机。职责很窄：
 * - 把可选项列出来（模型、适配器与被测对象、已有提示词），供页面渲染表单；
 * - 收表单，落一份运行参数，把 pipeline.ts 当子进程拉起来；
 * - 把 progress.json / pipeline.json / 日志尾部喂给页面做进度条。
 *
 * 历史批次对比不在这里做，那是 reader.html 的事。
 *
 * 用法：
 *   npx tsx bench/scripts/launcher.ts            # 默认 http://127.0.0.1:8788
 *   npx tsx bench/scripts/launcher.ts --port 9000
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, cpSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { loadModels, validateConfig, type ModelsConfig } from './lib/model-client.js';
import { readProgress, readState } from './lib/pipeline-state.js';
import {
  allCapabilities,
  capabilityOfBatch,
  datasetLabel,
  defaultCapability,
  listBatches,
  loadCapability,
  RESULTS_ROOT,
  type Capability,
} from './lib/capability.js';

const arg = (name: string, fallback?: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};

const root = resolve('.');
const resultsRoot = join(root, RESULTS_ROOT);
const launchRoot = join(resultsRoot, '_launch');
const adaptersRoot = join(root, 'bench', 'adapters');
const configPath = join(root, 'bench', 'config', 'models.json');
const port = Number(arg('port', '8788'));

/** 页面传上来的能力 id；缺省用默认能力（记忆） */
const capOf = (body: { capability?: string }): Capability => {
  const id = (body.capability ?? '').trim();
  return id ? loadCapability(id) : defaultCapability();
};

interface RunBody {
  /** 能力 id；不给就是默认能力 */
  capability?: string;
  batch: string;
  adapter: string;
  systems: string[];
  subjects: string;
  /** 题库名；不给则用该能力下最近更新的一份 */
  dataset?: string;
  topk: number;
  maxChars: number;
  prompt: string;
  answer: string;
  write: string;
  judge: string;
  note: string;
  /** 检索参数，原样塞进适配器 config */
  adapterConfig: Record<string, unknown>;
}

const json = (res: ServerResponse, code: number, body: unknown): void => {
  const text = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
};

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((done, fail) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => done(data));
    req.on('error', fail);
  });

function options(): unknown {
  const cfg = loadModels(configPath);
  const models = Object.entries(cfg.models).map(([key, m]) => ({
    key,
    model: m.model,
    provider: m.provider,
    type: cfg.providers[m.provider]?.type ?? '?',
    temperature: m.temperature ?? 0,
  }));
  const adapters = readdirSync(adaptersRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(adaptersRoot, d.name, 'adapter.json')))
    .map((d) => {
      const m = JSON.parse(readFileSync(join(adaptersRoot, d.name, 'adapter.json'), 'utf8')) as {
        name: string;
        systems?: Array<{ id: string; name?: string; desc?: string; config?: Record<string, unknown> }>;
      };
      return {
        dir: d.name,
        name: m.name,
        systems: (m.systems ?? [{ id: m.name, name: m.name, desc: '', config: {} }]).map((s) => ({
          id: s.id,
          name: s.name ?? s.id,
          desc: s.desc ?? '',
          config: s.config ?? {},
        })),
      };
    });
  const providers = Object.entries(cfg.providers).map(([name, p]) => ({
    name,
    type: p.type,
    base_url: p.base_url,
    hasKey: Boolean(p.api_key || (p.api_key_env && process.env[p.api_key_env])),
    plainKey: Boolean(p.api_key),
    keyEnv: p.api_key_env ?? '',
  }));
  const prompts = promptList(defaultCapability());
  return {
    models,
    providers,
    roles: cfg.roles,
    adapters,
    capabilities: allCapabilities().map((c) => ({
      id: c.id,
      title: c.title,
      desc: c.desc ?? '',
      datasetDefault: c.datasetDefault,
      promptDefault: c.promptDefault,
      types: c.types ?? {},
      behaviors: c.behaviors ?? {},
    })),
    ...libraryOf(defaultCapability(), prompts),
  };
}

/** 一个能力下的题库清单、当前题库、提示词清单 */
function libraryOf(cap: Capability, prompts = promptList(cap)): {
  capability: string;
  prompts: Array<{ name: string; content: string }>;
  datasets: unknown[];
  current: { name: string; title: string; segments: number; questions: number; updated_at: string } | null;
} {
  return { capability: cap.id, prompts, datasets: datasetList(cap), current: currentDataset(cap) };
}

function promptList(cap: Capability): Array<{ name: string; content: string }> {
  if (!existsSync(cap.promptsRoot)) return [];
  return readdirSync(cap.promptsRoot)
    .filter((f) => f.endsWith('.md'))
    .map((f) => ({ name: f, content: readFileSync(join(cap.promptsRoot, f), 'utf8') }));
}

/** 启动页只读当前题库：取该能力题库目录下最近更新的一份 */
function currentDataset(cap: Capability): { name: string; title: string; segments: number; questions: number; updated_at: string } | null {
  const list = datasetList(cap) as Array<{ name: string; title: string; segments: number; questions: number; updated_at: string }>;
  return list[0] ?? null;
}

/** 新增题段：段号取现有最大值 +1，三份文件先落地成空壳 */
function appendSegment(body: { dataset: string; capability?: string }): unknown {
  const dir = datasetDirOf(capOf(body), body.dataset);
  const max = segsOf(dir).reduce((n, s) => Math.max(n, Number(s.slice(1)) || 0), 0);
  const seg = `d${String(max + 1).padStart(2, '0')}`;
  writeRows(join(dir, 'dialogues', `${seg}.jsonl`), []);
  writeFileSync(
    join(dir, 'dialogues', `${seg}.meta.json`),
    `${JSON.stringify({ did: seg, theme: '', rounds: 0, counts: {}, devices: {}, license: '' }, null, 2)}\n`,
    'utf8',
  );
  writeRows(join(dir, 'questions', `${seg}.questions.jsonl`), []);
  return { seg };
}

/** 追加一轮语料：轮次号顺延 */
function appendTurn(body: { dataset: string; capability?: string; seg: string; role?: string; content?: string }): unknown {
  const dir = datasetDirOf(capOf(body), body.dataset);
  if (!SEG_RE.test(body.seg ?? '')) throw new Error(`段号不合法：${body.seg}`);
  const path = join(dir, 'dialogues', `${body.seg}.jsonl`);
  const rows = readRows<DialogueTurn>(path);
  const role = body.role ?? 'user';
  if (!['user', 'assistant'].includes(role)) throw new Error('role 只能是 user 或 assistant');
  if (!String(body.content ?? '').trim()) throw new Error('内容不能为空');
  const turn = rows.reduce((n, r) => Math.max(n, Number(r.turn) || 0), 0) + 1;
  rows.push({ turn, role, content: String(body.content) });
  writeRows(path, rows);
  return { turn, file: `${body.seg}.jsonl` };
}

/** 追加一题：qid 顺延为 <seg>-qN */
function appendQuestion(body: {
  capability?: string;
  dataset: string;
  seg: string;
  question?: string;
  type?: string;
  gold?: string;
  expect_behavior?: string;
  evidence_turns?: number[];
  must_not_say?: string[];
}): unknown {
  const dir = datasetDirOf(capOf(body), body.dataset);
  if (!SEG_RE.test(body.seg ?? '')) throw new Error(`段号不合法：${body.seg}`);
  if (!String(body.question ?? '').trim()) throw new Error('题目不能为空');
  const path = join(dir, 'questions', `${body.seg}.questions.jsonl`);
  const rows = readRows<QuestionItem>(path);
  const max = rows.reduce((n, r) => Math.max(n, Number(String(r.qid).split('-q')[1]) || 0), 0);
  const qid = `${body.seg}-q${max + 1}`;
  rows.push({
    qid,
    type: body.type ?? 'core',
    question: String(body.question),
    gold: body.gold ?? '',
    expect_behavior: body.expect_behavior ?? 'state',
    evidence_turns: body.evidence_turns ?? [],
    must_not_say: body.must_not_say ?? [],
  });
  writeRows(path, rows);
  return { qid, file: `${body.seg}.questions.jsonl` };
}

/** 已跑过的批次：从每个批次目录的 pipeline.json 里取阶段与耗时；新老两种结果布局都由 listBatches 认 */
function batches(): unknown[] {
  const out: unknown[] = [];
  for (const entry of listBatches(resultsRoot)) {
    const st = readState(entry.dir);
    if (!st) continue;
    // data-batch 是「批次__系统」，进度文件却按「批次」存放，页面点历史行要先换成 launch
    const launch = entry.name.includes('__') ? entry.name.slice(0, entry.name.indexOf('__')) : entry.name;
    out.push({
      batch: st.batch,
      system: st.system,
      prompt: st.prompt,
      stages: st.stages,
      launch,
      capability: entry.capability,
      hasProgress: existsSync(join(launchRoot, launch, 'progress.json')),
      updated_at: st.updated_at,
    });
  }
  return out.sort((a, b) => String((b as { updated_at: string }).updated_at).localeCompare(String((a as { updated_at: string }).updated_at)));
}

function tail(path: string, lines = 40): string[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
  return text.split(/\r?\n/).filter(Boolean).slice(-lines);
}

/** 该批次目录里记录的进程号是否还活着；活着返回 pid，否则 null */
function livePidOf(launchDir: string): number | null {
  const file = join(launchDir, 'pid.txt');
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/**
 * 还在跑的批次：pid 存活且没写 exit.txt。
 *
 * 页面刷新或另开标签时靠它把状态接回来——否则页面只知道自己内存里那点东西，
 * 刷新后就以为什么都没在跑。
 */
function runningBatchOf(): { batch: string; request: unknown } | null {
  if (!existsSync(launchRoot)) return null;
  const dirs = readdirSync(launchRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => {
      const dir = join(launchRoot, d.name);
      let mtime = 0;
      try {
        mtime = statSync(dir).mtimeMs;
      } catch {
        /* 目录刚被删 */
      }
      return { name: d.name, dir, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);

  for (const d of dirs) {
    if (existsSync(join(d.dir, 'exit.txt'))) continue;
    if (!livePidOf(d.dir)) continue;
    const reqFile = join(d.dir, 'request.json');
    let request: unknown = null;
    if (existsSync(reqFile)) {
      try {
        request = JSON.parse(readFileSync(reqFile, 'utf8'));
      } catch {
        request = null;
      }
    }
    return { batch: d.name, request };
  }
  return null;
}

async function startRun(body: RunBody): Promise<{ batch: string; capability: string }> {
  const cap = capOf(body);
  const batch = body.batch?.trim() || `run-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)}`;
  const launchDir = join(launchRoot, batch);

  // 同名批次还在跑时不再起第二个进程：两个进程写同一批的 state/progress 会把它们互相踩坏
  const alive = livePidOf(launchDir);
  if (alive) {
    throw new Error(`批次 ${batch} 还在跑（pid ${alive}），等它结束，或换一个批次名再开一批`);
  }
  if (existsSync(join(launchDir, 'exit.txt'))) {
    const code = Number(readFileSync(join(launchDir, 'exit.txt'), 'utf8').trim());
    throw new Error(`批次 ${batch} 已经跑过（退出码 ${code}），结果会混在一起；要重跑就换个批次名`);
  }
  mkdirSync(launchDir, { recursive: true });

  const paramsFile = join(launchDir, 'params.json');
  writeFileSync(
    paramsFile,
    `${JSON.stringify(
      {
        topk: body.topk,
        maxChars: body.maxChars,
        adapter: body.adapterConfig ?? {},
        note: body.note ?? '',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const args = [
    'tsx',
    'bench/scripts/pipeline.ts',
    '--adapter',
    `bench/adapters/${body.adapter}`,
    '--systems',
    body.systems.join(','),
    '--batch',
    batch,
    '--subjects',
    body.subjects || 'all',
    '--params',
    paramsFile,
    '--prompt',
    join(cap.promptsRoot, body.prompt),
    '--answer',
    body.answer,
    '--judge',
    body.judge,
    '--launch',
    launchDir,
    '--resume',
  ];
  // 启动页选定了题库就按它跑；没选则落到该能力下最近更新的那份
  let datasetName = body.dataset?.trim() ?? '';
  if (datasetName) datasetDirOf(cap, datasetName); // 校验存在与命名
  else datasetName = currentDataset(cap)?.name ?? '';
  if (!datasetName) throw new Error(`${cap.title}能力下还没有题库`);
  args.push('--dataset', join(cap.datasetRoot, datasetName));
  if (body.write) args.push('--write', body.write);

  const logFile = join(launchDir, 'run.log');
  const log = spawn('npx', args, { cwd: root, shell: true, detached: false });
  const stream = createWriteStream(logFile, { flags: 'a' });
  log.stdout.pipe(stream);
  log.stderr.pipe(stream);
  log.on('exit', (code) => {
    stream.write(`\n[launcher] 流水线退出 code=${code}\n`);
    stream.end();
    try {
      writeFileSync(join(launchDir, 'exit.txt'), `${code}\n`, 'utf8');
    } catch {
      /* 目录被清掉就忽略 */
    }
  });
  writeFileSync(join(launchDir, 'pid.txt'), `${log.pid ?? ''}\n`, 'utf8');
  writeFileSync(join(launchDir, 'request.json'), `${JSON.stringify(body, null, 2)}\n`, 'utf8');

  return { batch, capability: cap.id };
}

function progressOf(batch: string): unknown {
  const launchDir = join(launchRoot, batch);
  const progress = readProgress(launchDir);
  const systems: Array<{ batch: string; system: string; stages: unknown[] }> = [];
  // 进度按「批次__系统」找；批次可能落在任一能力目录下，所以整棵扫一遍
  for (const entry of listBatches(resultsRoot)) {
    if (!entry.name.startsWith(`${batch}__`)) continue;
    const st = readState(entry.dir);
    if (!st) continue;
    systems.push({
      batch: st.batch,
      system: st.system,
      stages: Object.entries(st.stages).map(([k, v]) => ({ stage: k, ...v })),
    });
  }
  const exitFile = join(launchDir, 'exit.txt');
  return {
    progress,
    systems,
    finished: existsSync(exitFile),
    exitCode: existsSync(exitFile) ? Number(readFileSync(exitFile, 'utf8').trim()) : null,
    log: tail(join(launchDir, 'run.log'), 30),
  };
}

/**
 * 往 models.json 里加一个模型。
 *
 * 页面上的「配置模型」走这里：已有服务商直接挂一个模型，也可以顺手建一个新服务商。
 * 写完就地校验一遍（provider 是否存在、key 有没有、roles 引用是否有效），不合格不落盘。
 * models.json 在 .gitignore 里，密钥仍留在这个本地文件里，不进版本库。
 */
function addModel(body: {
  key?: string;
  model?: string;
  providerName?: string;
  newProvider?: boolean;
  type?: string;
  base_url?: string;
  api_key?: string;
  api_key_env?: string;
  temperature?: number;
}): { key: string; model: string; provider: string } {
  const key = String(body.key ?? '').trim();
  const modelName = String(body.model ?? '').trim();
  if (!/^[\w-]{2,24}$/.test(key)) throw new Error('模型键只能 2–24 位字母、数字、下划线或短横线');
  if (!modelName) throw new Error('模型名不能为空');

  const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as ModelsConfig;
  if (cfg.models[key]) throw new Error(`模型键 ${key} 已存在`);

  const providerName = String(body.providerName ?? '').trim();
  if (body.newProvider) {
    const type = body.type === 'openai' ? 'openai' : 'ollama';
    const base = String(body.base_url ?? '').trim();
    if (!providerName) throw new Error('新建服务商要填名称');
    if (cfg.providers[providerName]) throw new Error(`服务商 ${providerName} 已存在，直接选它即可`);
    if (!base) throw new Error('新建服务商要填地址');
    if (type === 'openai') {
      const env = String(body.api_key_env ?? '').trim();
      const plain = String(body.api_key ?? '').trim();
      if (!env && !plain) throw new Error('openai 类型的服务商要填密钥，或填存放密钥的环境变量名');
      cfg.providers[providerName] = { type, base_url: base, ...(env ? { api_key_env: env } : { api_key: plain }) };
    } else {
      cfg.providers[providerName] = { type, base_url: base };
    }
  } else if (!cfg.providers[providerName]) {
    throw new Error(`服务商 ${providerName} 不存在`);
  }

  cfg.models[key] = { provider: providerName, model: modelName, temperature: Number(body.temperature ?? 0) };
  const problems = validateConfig(cfg);
  if (problems.length > 0) throw new Error(`配置不完整：${problems.join('；')}`);
  writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return { key, model: modelName, provider: providerName };
}

const readCfg = (): ModelsConfig => JSON.parse(readFileSync(configPath, 'utf8')) as ModelsConfig;

/**
 * 统一出口：先校验再落盘。
 * 校验不过就抛错、不写文件，保证页面上的每次改动都不会把 models.json 写坏。
 */
const writeCfg = (cfg: ModelsConfig): void => {
  const problems = validateConfig(cfg);
  if (problems.length > 0) throw new Error(`配置不完整：${problems.join('；')}`);
  writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
};

/** 改一个已有模型的模型名 / 温度 / 所属服务商；模型键本身不动（批次参数按它引用） */
function updateModel(body: {
  key?: string;
  model?: string;
  temperature?: number;
  provider?: string;
}): { key: string } {
  const key = String(body.key ?? '').trim();
  const cfg = readCfg();
  const cur = cfg.models[key];
  if (!cur) throw new Error(`模型 ${key} 不存在`);
  const modelName = String(body.model ?? cur.model).trim();
  if (!modelName) throw new Error('模型名不能为空');
  const provider = String(body.provider ?? cur.provider).trim();
  if (!cfg.providers[provider]) throw new Error(`服务商 ${provider} 不存在`);
  const temp = body.temperature === undefined ? (cur.temperature ?? 0) : Number(body.temperature);
  if (!Number.isFinite(temp) || temp < 0 || temp > 2) throw new Error('温度要在 0–2 之间');
  cfg.models[key] = { ...cur, model: modelName, provider, temperature: temp };
  writeCfg(cfg);
  return { key };
}

/** 删一个模型；被 roles 引用或删完一个不剩的，直接拒绝 */
function deleteModel(body: { key?: string }): { key: string } {
  const key = String(body.key ?? '').trim();
  const cfg = readCfg();
  if (!cfg.models[key]) throw new Error(`模型 ${key} 不存在`);
  const refs = (['answerer', 'judges'] as const)
    .filter((r) => {
      const v = cfg.roles[r];
      return Array.isArray(v) ? v.includes(key) : v === key;
    })
    .map((r) => `roles.${r}`);
  if (refs.length > 0) throw new Error(`模型 ${key} 被 ${refs.join('、')} 引用，先把它换掉再删`);
  if (Object.keys(cfg.models).length <= 1) throw new Error('至少留一个模型');
  delete cfg.models[key];
  writeCfg(cfg);
  return { key };
}

/** 改服务商：类型、地址、密钥（明文或环境变量名），clearKey 表示清掉密钥（ollama 用） */
function updateProvider(body: {
  name?: string;
  type?: string;
  base_url?: string;
  api_key?: string;
  api_key_env?: string;
  clearKey?: boolean;
}): { name: string } {
  const name = String(body.name ?? '').trim();
  const cfg = readCfg();
  const cur = cfg.providers[name];
  if (!cur) throw new Error(`服务商 ${name} 不存在`);
  const type = body.type === 'openai' ? 'openai' : body.type === 'ollama' ? 'ollama' : cur.type;
  const base = String(body.base_url ?? cur.base_url ?? '').trim();
  if (!base) throw new Error('地址不能为空');

  const next: typeof cur = { type, base_url: base };
  const plain = String(body.api_key ?? '').trim();
  const env = String(body.api_key_env ?? '').trim();
  if (body.clearKey) {
    // 显式清空：什么都不带
  } else if (plain) {
    next.api_key = plain;
  } else if (env) {
    next.api_key_env = env;
  } else {
    // 没动密钥就沿用原来的
    if (cur.api_key) next.api_key = cur.api_key;
    if (cur.api_key_env) next.api_key_env = cur.api_key_env;
  }
  if (type === 'openai' && !next.api_key && !next.api_key_env) {
    throw new Error('openai 类型的服务商要保留一个密钥或环境变量名');
  }
  cfg.providers[name] = next;
  writeCfg(cfg);
  return { name };
}

/* ---------- 题库：本地列表、逐题/逐轮编辑、导入、删除、源头拉取 ---------- */

type QuestionItem = {
  qid: string;
  type: string;
  question: string;
  gold: string;
  must_not_say: string[];
  expect_behavior: string;
  evidence_turns: number[];
};

type DialogueTurn = { turn: number; role: string; content: string; planted?: unknown };

const DATASET_SOURCE = join(root, 'bench', 'config', 'dataset-source.json');
const SEG_RE = /^d\d+$/;
const NAME_RE = /^[\w.\-]+$/;

const readRows = <T>(path: string): T[] =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as T)
    : [];

const writeRows = (path: string, rows: unknown[]): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
};

const datasetDirOf = (cap: Capability, name: string): string => {
  if (!name || !NAME_RE.test(name) || name.startsWith('_')) throw new Error(`题库名不合法：${name}`);
  const dir = join(cap.datasetRoot, name);
  if (!existsSync(dir)) throw new Error(`没有这份题库：${name}`);
  return dir;
};

const segsOf = (dir: string): string[] => {
  const qdir = join(dir, 'questions');
  if (!existsSync(qdir)) return [];
  return readdirSync(qdir)
    .filter((f) => /^d\d+\.questions\.jsonl$/.test(f))
    .map((f) => f.replace('.questions.jsonl', ''))
    .sort();
};

function datasetList(cap: Capability): unknown[] {
  if (!existsSync(cap.datasetRoot)) return [];
  return readdirSync(cap.datasetRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => {
      const dir = join(cap.datasetRoot, d.name);
      const segs = segsOf(dir);
      let questions = 0;
      const stamps: number[] = [];
      for (const s of segs) {
        const qp = join(dir, 'questions', `${s}.questions.jsonl`);
        questions += readRows<QuestionItem>(qp).length;
        stamps.push(statSync(qp).mtimeMs);
        const dp = join(dir, 'dialogues', `${s}.jsonl`);
        if (existsSync(dp)) stamps.push(statSync(dp).mtimeMs);
      }
      return {
        name: d.name,
        title: datasetLabel(cap.id, d.name),
        segments: segs.length,
        segs,
        questions,
        hasDialogues: existsSync(join(dir, 'dialogues')),
        updated_at: stamps.length ? new Date(Math.max(...stamps)).toISOString() : null,
      };
    })
    .sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')) || a.name.localeCompare(b.name));
}

function datasetDetail(cap: Capability, name: string): unknown {
  const dir = datasetDirOf(cap, name);
  const segments = segsOf(dir).map((seg) => {
    const metaPath = join(dir, 'dialogues', `${seg}.meta.json`);
    return {
      seg,
      meta: existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : null,
      turns: readRows<DialogueTurn>(join(dir, 'dialogues', `${seg}.jsonl`)),
      questions: readRows<QuestionItem>(join(dir, 'questions', `${seg}.questions.jsonl`)),
    };
  });
  return { name, segments };
}

/** 改一题：只覆盖允许编辑的字段，qid 与所属段不动 */
function saveQuestion(body: { dataset: string; capability?: string; seg: string; qid: string; patch: Partial<QuestionItem> }): unknown {
  const dir = datasetDirOf(capOf(body), body.dataset);
  if (!SEG_RE.test(body.seg ?? '')) throw new Error(`段号不合法：${body.seg}`);
  const path = join(dir, 'questions', `${body.seg}.questions.jsonl`);
  const rows = readRows<QuestionItem>(path);
  const i = rows.findIndex((r) => r.qid === body.qid);
  if (i < 0) throw new Error(`没有这道题：${body.qid}`);
  const p = body.patch ?? {};
  const next: QuestionItem = {
    ...rows[i]!,
    ...(p.type !== undefined ? { type: String(p.type) } : {}),
    ...(p.question !== undefined ? { question: String(p.question) } : {}),
    ...(p.gold !== undefined ? { gold: String(p.gold) } : {}),
    ...(p.expect_behavior !== undefined ? { expect_behavior: String(p.expect_behavior) } : {}),
    ...(p.must_not_say !== undefined ? { must_not_say: (p.must_not_say ?? []).map(String) } : {}),
    ...(p.evidence_turns !== undefined ? { evidence_turns: (p.evidence_turns ?? []).map(Number) } : {}),
  };
  if (!next.question.trim()) throw new Error('题目不能为空');
  rows[i] = next;
  writeRows(path, rows);
  return { qid: next.qid, file: `${body.seg}.questions.jsonl`, mtime: statSync(path).mtime.toISOString() };
}

/** 改一轮对话：按 turn 号定位，只改 role / content */
function saveTurn(body: { dataset: string; capability?: string; seg: string; turn: number; role?: string; content?: string }): unknown {
  const dir = datasetDirOf(capOf(body), body.dataset);
  if (!SEG_RE.test(body.seg ?? '')) throw new Error(`段号不合法：${body.seg}`);
  const path = join(dir, 'dialogues', `${body.seg}.jsonl`);
  const rows = readRows<DialogueTurn>(path);
  const i = rows.findIndex((r) => r.turn === Number(body.turn));
  if (i < 0) throw new Error(`没有第 ${body.turn} 轮`);
  const next = { ...rows[i]! };
  if (body.role !== undefined) {
    if (!['user', 'assistant'].includes(body.role)) throw new Error('role 只能是 user 或 assistant');
    next.role = body.role;
  }
  if (body.content !== undefined) {
    if (!String(body.content).trim()) throw new Error('内容不能为空');
    next.content = String(body.content);
  }
  rows[i] = next;
  writeRows(path, rows);
  return { turn: next.turn, file: `${body.seg}.jsonl`, mtime: statSync(path).mtime.toISOString() };
}

/** 重名时在原名后加 -2、-3，不改已有题库 */
function uniqueName(cap: Capability, base: string): string {
  const clean = (base || 'dataset').replace(/[^\w.\-]/g, '-').replace(/^_+/, '') || 'dataset';
  if (!existsSync(join(cap.datasetRoot, clean))) return clean;
  for (let n = 2; n < 100; n += 1) {
    const cand = `${clean}-${n}`;
    if (!existsSync(join(cap.datasetRoot, cand))) return cand;
  }
  throw new Error('重名太多，换个名字');
}

/**
 * 导入：一个 json 描述整份题库
 * { name, segments: [{ seg, meta?, turns: [...], questions: [...] }] }
 */
function importDataset(body: { payload: unknown; name?: string; capability?: string }): unknown {
  const p = body.payload as { name?: string; segments?: unknown[] };
  const segments = Array.isArray(p?.segments) ? p.segments : null;
  if (!segments?.length) throw new Error('json 里没有 segments 数组');
  const base = (body.name || p.name || 'dataset').toString();
  const cap = capOf(body);
  const name = uniqueName(cap, base);
  const dir = join(cap.datasetRoot, name);
  mkdirSync(join(dir, 'dialogues'), { recursive: true });
  mkdirSync(join(dir, 'questions'), { recursive: true });
  let qTotal = 0;
  for (const raw of segments) {
    const s = raw as { seg?: string; meta?: unknown; turns?: DialogueTurn[]; questions?: QuestionItem[] };
    const seg = String(s.seg ?? '');
    if (!SEG_RE.test(seg)) throw new Error(`段号不合法：${seg || '(空)'}`);
    const turns = Array.isArray(s.turns) ? s.turns : [];
    const questions = Array.isArray(s.questions) ? s.questions : [];
    if (!questions.length) throw new Error(`${seg} 没有题目`);
    for (const q of questions) {
      if (!q.qid || !q.question) throw new Error(`${seg} 有题缺 qid 或 question`);
    }
    writeRows(join(dir, 'dialogues', `${seg}.jsonl`), turns);
    const meta = s.meta ?? { did: seg, rounds: turns.filter((t) => t.role === 'user').length };
    writeFileSync(join(dir, 'dialogues', `${seg}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    writeRows(join(dir, 'questions', `${seg}.questions.jsonl`), questions);
    qTotal += questions.length;
  }
  return { name, segments: segments.length, questions: qTotal, renamed: name !== base };
}

/** 删除：移到 _trash 下带时间戳，不直接抹掉 */
function deleteDataset(body: { name: string; capability?: string }): unknown {
  const cap = capOf(body);
  const dir = datasetDirOf(cap, body.name);
  const trash = join(cap.datasetRoot, '_trash');
  mkdirSync(trash, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const to = join(trash, `${body.name}-${stamp}`);
  renameSync(dir, to);
  return { moved_to: to.replace(root, '.') };
}

interface DatasetSource {
  repo: string;
  branch: string;
  path: string;
}

const readSource = (): DatasetSource => {
  const d: DatasetSource = { repo: '', branch: 'main', path: '' };
  if (!existsSync(DATASET_SOURCE)) return d;
  return { ...d, ...(JSON.parse(readFileSync(DATASET_SOURCE, 'utf8')) as Partial<DatasetSource>) };
};

function saveSource(body: Partial<DatasetSource>): DatasetSource {
  const next: DatasetSource = {
    repo: String(body.repo ?? '').trim(),
    branch: String(body.branch ?? 'main').trim() || 'main',
    path: String(body.path ?? '').trim().replace(/^[./\\]+/, ''),
  };
  mkdirSync(dirname(DATASET_SOURCE), { recursive: true });
  writeFileSync(DATASET_SOURCE, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/** 拉取：浅克隆到临时目录，把指定子目录整份复制成一份新题库（重名加后缀） */
async function syncFromRepo(cap: Capability): Promise<unknown> {
  const src = readSource();
  if (!src.repo) throw new Error('还没有配置题库仓库地址');
  const tmp = join(cap.datasetRoot, '_sync-tmp');
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const run = (cmd: string, args: string[], cwd: string) =>
    new Promise<{ code: number; out: string }>((done) => {
      const p = spawn(cmd, args, { cwd, windowsHide: true });
      let out = '';
      p.stdout.on('data', (c: Buffer) => (out += c.toString()));
      p.stderr.on('data', (c: Buffer) => (out += c.toString()));
      p.on('close', (code) => done({ code: code ?? 0, out }));
    });
  try {
    const clone = await run('git', ['clone', '--depth', '1', '--branch', src.branch, src.repo, 'repo'], tmp);
    if (clone.code !== 0) throw new Error(`git clone 失败：${clone.out.trim().split('\n').slice(-2).join(' ')}`);
    const from = src.path ? join(tmp, 'repo', src.path) : join(tmp, 'repo');
    if (!existsSync(join(from, 'questions'))) throw new Error(`仓库里没有 questions 目录：${src.path || '(根)'}`);
    const name = uniqueName(cap, basename(from) || 'dataset');
    cpSync(from, join(cap.datasetRoot, name), { recursive: true });
    return { name, from: src.path || '(仓库根)' };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const page = readFileSync(join(root, 'bench', 'launcher', 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(page);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/datasets') {
      const page = readFileSync(join(root, 'bench', 'launcher', 'datasets.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(page);
      return;
    }
    // 阅读器也从这个服务出：页面是 http 源时，浏览器不允许直接打开 file://，
    // 只能由本地服务代发。参数（?batch=）原样交给页面自己解析。
    if (req.method === 'GET' && url.pathname === '/reader') {
      const readerFile = join(resultsRoot, 'reader.html');
      if (!existsSync(readerFile)) throw new Error('还没有阅读器快照：跑一批评测会自动生成，或双击仓库根目录的「刷新阅读器.cmd」');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(readFileSync(readerFile));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/options') {
      json(res, 200, options());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/batches') {
      json(res, 200, batches());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/running') {
      json(res, 200, runningBatchOf());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/progress') {
      const batch = url.searchParams.get('batch') ?? '';
      json(res, 200, progressOf(batch));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/run') {
      const body = JSON.parse(await readBody(req)) as RunBody;
      if (!body.systems?.length) throw new Error('至少选一个被测对象');
      const out = await startRun(body);
      json(res, 200, out);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/model') {
      const body = JSON.parse(await readBody(req)) as Parameters<typeof addModel>[0];
      json(res, 200, addModel(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/model/update') {
      const body = JSON.parse(await readBody(req)) as Parameters<typeof updateModel>[0];
      json(res, 200, updateModel(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/model/delete') {
      const body = JSON.parse(await readBody(req)) as Parameters<typeof deleteModel>[0];
      json(res, 200, deleteModel(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/provider/update') {
      const body = JSON.parse(await readBody(req)) as Parameters<typeof updateProvider>[0];
      json(res, 200, updateProvider(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/prompt') {
      const body = JSON.parse(await readBody(req)) as { name: string; content: string; capability?: string };
      const cap = capOf(body);
      const safe = (body.name || 'answer').replace(/[^\w.-]/g, '');
      const name = safe.endsWith('.md') ? safe : `${safe}.md`;
      const path = join(cap.promptsRoot, name);
      writeFileSync(path, body.content, 'utf8');
      json(res, 200, { saved: name, mtime: statSync(path).mtime.toISOString() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/capability') {
      json(res, 200, libraryOf(capOf({ capability: url.searchParams.get('id') ?? '' })));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/datasets') {
      const cap = capOf({ capability: url.searchParams.get('capability') ?? '' });
      json(res, 200, { capability: cap.id, datasets: datasetList(cap), source: readSource() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/dataset') {
      const cap = capOf({ capability: url.searchParams.get('capability') ?? '' });
      json(res, 200, datasetDetail(cap, url.searchParams.get('name') ?? ''));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/question') {
      const body = JSON.parse(await readBody(req)) as Parameters<typeof saveQuestion>[0];
      json(res, 200, saveQuestion(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/dialogue') {
      const body = JSON.parse(await readBody(req)) as Parameters<typeof saveTurn>[0];
      json(res, 200, saveTurn(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/import') {
      const body = JSON.parse(await readBody(req)) as Parameters<typeof importDataset>[0];
      json(res, 200, importDataset(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/delete') {
      const body = JSON.parse(await readBody(req)) as { name: string };
      json(res, 200, deleteDataset(body));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/segment') {
      json(res, 200, appendSegment(JSON.parse(await readBody(req)) as Parameters<typeof appendSegment>[0]));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/turn/add') {
      json(res, 200, appendTurn(JSON.parse(await readBody(req)) as Parameters<typeof appendTurn>[0]));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/question/add') {
      json(res, 200, appendQuestion(JSON.parse(await readBody(req)) as Parameters<typeof appendQuestion>[0]));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/source') {
      json(res, 200, saveSource(JSON.parse(await readBody(req)) as Partial<DatasetSource>));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/dataset/sync') {
      json(res, 200, await syncFromRepo(capOf(JSON.parse(await readBody(req)) as { capability?: string })));
      return;
    }
    json(res, 404, { error: 'no route' });
  } catch (err) {
    json(res, 500, { error: (err as Error).message });
  }
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`启动页：http://127.0.0.1:${port}\n`);
});
