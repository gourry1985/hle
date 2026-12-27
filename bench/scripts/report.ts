/**
 * 一条命令刷新全部结果面：扫 results 下所有批次，按当前规则重打标签，再重新生成 reader.html。
 *
 * 为什么需要它：reader.html 是静态页，数据内嵌，不会自己发现新跑完的批次。
 * 每跑完一次评测都要手动调两次脚本，容易忘，结果就是页面上看不到刚跑的那批。
 *
 * 用法：
 *   npm run report
 *   npm run report -- --results bench/results --out bench/results/reader.html
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
};

const resultsRoot = resolve(arg('results', 'bench/results'));
const outFile = resolve(arg('out', join(resultsRoot, 'reader.html')));
const datasetDir = resolve(arg('dataset', 'bench/dataset/v1.0'));
const configFile = resolve(arg('config', 'bench/config/models.json'));

if (!existsSync(resultsRoot)) throw new Error(`找不到 results：${resultsRoot}`);

const records: string[] = [];
const judged: string[] = [];
const batches: string[] = [];

for (const dir of readdirSync(resultsRoot, { withFileTypes: true })) {
  if (!dir.isDirectory() || dir.name.startsWith('_') || dir.name.startsWith('.')) continue;
  const batch = join(resultsRoot, dir.name);
  let hit = false;

  const recDir = join(batch, 'records');
  if (existsSync(recDir)) {
    for (const f of readdirSync(recDir)) {
      if (f.endsWith('.jsonl')) {
        records.push(join(recDir, f));
        hit = true;
      }
    }
  }

  const jDir = join(batch, 'judged');
  if (existsSync(jDir)) {
    for (const sub of readdirSync(jDir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const p = join(jDir, sub.name, 'judged.jsonl');
      if (existsSync(p)) {
        judged.push(p);
        hit = true;
      }
    }
  }

  if (hit) batches.push(dir.name);
}

if (batches.length === 0) throw new Error('没有找到任何批次（results/*/records 或 results/*/judged）');

const run = (args: string[]): void => {
  const r = spawnSync('npx', ['tsx', ...args], { stdio: 'inherit', shell: true });
  if (r.status !== 0) throw new Error(`命令失败：npx tsx ${args.join(' ')}`);
};

if (records.length > 0) {
  run([
    'bench/scripts/relabel.ts',
    '--dataset',
    datasetDir,
    ...records.flatMap((p) => ['--records', p]),
    ...judged.flatMap((p) => ['--judged', p]),
  ]);
}

const renderArgs = ['bench/scripts/render-reader.ts', '--results', resultsRoot, '--dataset', datasetDir, '--out', outFile];
if (existsSync(configFile)) renderArgs.push('--config', configFile);
run(renderArgs);

process.stdout.write(`\n批次 ${batches.length} 个：${batches.sort().join(', ')}\n`);
process.stdout.write(`页面：${outFile}\n`);
process.stdout.write('发布：在 results 目录执行 lark-cli apps +deploy --file-path ./reader.html --app-id <app-id>\n');
