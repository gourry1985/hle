/**
 * 模型配置自检：确认 bench/config/models.json 被正确读取、填写完整、端点可达。
 *
 * 用法：
 *   npx tsx bench/scripts/check-models.ts           # 只做结构与填写检查，不发请求
 *   npx tsx bench/scripts/check-models.ts --ping    # 再逐个发一次最短请求验证连通
 *   npx tsx bench/scripts/check-models.ts --config 路径
 *
 * 不打印任何密钥值，只显示环境变量是否存在。
 * 退出码：0 = 无问题；1 = 存在问题。
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadModels, ping, validateConfig, type ModelsConfig } from './lib/model-client.js';

const arg = (name: string, fallback?: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};
const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

async function main(): Promise<void> {
  const path = resolve(arg('config', 'bench/config/models.json') as string);

  if (!existsSync(path)) {
    process.stdout.write(`找不到 ${path}\n\n`);
    process.stdout.write('先复制模板再填写：\n');
    process.stdout.write('  copy bench\\config\\models.example.json bench\\config\\models.json\n');
    process.exit(1);
  }

  let cfg: ModelsConfig;
  try {
    cfg = loadModels(path);
  } catch (err) {
    process.stdout.write(`配置未通过检查：\n${(err as Error).message}\n`);
    process.exit(1);
  }

  process.stdout.write(`配置文件：${path}\n\n`);

  process.stdout.write('providers：\n');
  for (const [name, p] of Object.entries(cfg.providers)) {
    const keyState = p.type === 'openai' ? (p.api_key_env && process.env[p.api_key_env] ? '已设置' : '未设置或未配置') : '不需要';
    process.stdout.write(`  ${name}  type=${p.type}  base_url=${p.base_url}  key=${keyState}\n`);
  }

  process.stdout.write('\nmodels：\n');
  for (const [name, m] of Object.entries(cfg.models)) {
    process.stdout.write(`  ${name}  provider=${m.provider}  model=${m.model}  temperature=${m.temperature ?? 0}\n`);
  }

  process.stdout.write('\nroles：\n');
  process.stdout.write(`  answerer=${cfg.roles.answerer}\n`);
  process.stdout.write(`  judges=${cfg.roles.judges.join(', ')}\n`);

  const problems = validateConfig(cfg);
  if (problems.length > 0) {
    process.stdout.write(`\n存在 ${problems.length} 个问题：\n`);
    for (const p of problems) process.stdout.write(`  - ${p}\n`);
    process.exit(1);
  }
  process.stdout.write('\n结构与填写检查：通过\n');

  if (!hasFlag('ping')) {
    process.stdout.write('（未发请求；要测连通性加 --ping）\n');
    return;
  }

  process.stdout.write('\n连通性测试：\n');
  let failed = 0;
  for (const name of Object.keys(cfg.models)) {
    const res = await ping(cfg, name);
    if (res.ok) process.stdout.write(`  ${name}  OK  ${res.ms}ms  ${res.detail}\n`);
    else {
      failed += 1;
      process.stdout.write(`  ${name}  失败  ${res.detail}\n`);
    }
  }
  if (failed > 0) {
    process.stdout.write(`\n${failed} 个模型连通失败\n`);
    process.exit(1);
  }
  process.stdout.write('\n全部连通\n');
}

main().catch((err: unknown) => {
  process.stderr.write(`致命错误：${(err as Error).message}\n`);
  process.exit(1);
});
