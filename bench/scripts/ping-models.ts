/**
 * 连通性检查：对 models.json 里登记的每个模型发一句最短请求。
 * 用法：npx tsx bench/scripts/ping-models.ts [--config bench/config/models.json]
 */
import { loadModels, ping } from './lib/model-client.js';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
};

async function main() {
  const cfgPath = arg('config', 'bench/config/models.json');
  const cfg = loadModels(cfgPath);
  process.stdout.write(`配置：${cfgPath}\n答：${cfg.roles.answerer}　判：${cfg.roles.judges.join(', ')}\n`);
  for (const key of Object.keys(cfg.models)) {
    const r = await ping(cfg, key);
    process.stdout.write(`  ${key.padEnd(8)} ${r.ok ? 'OK  ' : 'FAIL'} ${r.detail}${r.ms ? ` ${r.ms}ms` : ''}\n`);
  }
}

void main();
