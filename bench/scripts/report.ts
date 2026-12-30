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
import { datasetOfBatch, listBatches, resolveDataset } from './lib/capability.js';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
};

const resultsRoot = resolve(arg('results', 'bench/results'));
const outFile = resolve(arg('out', join(resultsRoot, 'reader.html')));
// 兜底题库：批次自己没带 dataset.txt 时才用
const datasetDir = resolveDataset(arg('dataset', '')).dir;
const configFile = resolve(arg('config', 'bench/config/models.json'));

if (!existsSync(resultsRoot)) throw new Error(`找不到 results：${resultsRoot}`);

/**
 * 批次可以自带数据集（批次目录下的 dataset.txt）。v1.0 与 v2.0 的 qid 同名，
 * 拿一个全局 dataset 重打全部批次，等于用 A 的金标判 B 的回答。
 * 迁移前写的旧路径由 datasetOfBatch 回退到能力目录，历史批次才不会丢金标。
 */
const datasetOf = (batchDir: string): string => datasetOfBatch(batchDir, datasetDir) || datasetDir;

const batches: Array<{ name: string; ds: string; records: string[]; judged: string[] }> = [];

// 新布局 results/<能力>/<批次> 与迁移前的平铺一层都扫（listBatches 负责区分）
for (const entry of listBatches(resultsRoot)) {
  const ds = datasetOf(entry.dir);
  const item = { name: entry.name, ds, records: [] as string[], judged: [] as string[] };

  const recDir = join(entry.dir, 'records');
  if (existsSync(recDir)) {
    for (const f of readdirSync(recDir)) {
      if (f.endsWith('.jsonl')) item.records.push(join(recDir, f));
    }
  }

  const jDir = join(entry.dir, 'judged');
  if (existsSync(jDir)) {
    for (const sub of readdirSync(jDir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const p = join(jDir, sub.name, 'judged.jsonl');
      if (existsSync(p)) item.judged.push(p);
    }
  }

  if (item.records.length || item.judged.length) batches.push(item);
}

if (batches.length === 0) throw new Error('没有找到任何批次（results/<能力>/<批次>/records 或 judged）');

const run = (args: string[]): void => {
  const r = spawnSync('npx', ['tsx', ...args], { stdio: 'inherit', shell: true });
  if (r.status !== 0) throw new Error(`命令失败：npx tsx ${args.join(' ')}`);
};

/**
 * 逐批重打：同一批的 records 与 judged 必须一起交给 relabel。
 * 早先按数据集分组、judged 分块只带一条 records 的做法，会让没带 records 的那些批
 * 在 judged 同步阶段找不到源文件、保留旧标签 —— 外观看是「报告没刷新」，实为标签没改。
 * 逐批处理天然避免了跨批串标签，也保证标签同一份口径。
 */
for (const b of batches) {
  if (b.records.length === 0) continue;
  const recArgs = b.records.flatMap((p) => ['--records', p]);
  const judArgs = b.judged.flatMap((p) => ['--judged', p]);
  run(['bench/scripts/relabel.ts', '--dataset', b.ds, ...recArgs, ...judArgs]);
}

const renderArgs = ['bench/scripts/render-reader.ts', '--results', resultsRoot, '--dataset', datasetDir, '--out', outFile];
if (existsSync(configFile)) renderArgs.push('--config', configFile);
run(renderArgs);

process.stdout.write(`\n批次 ${batches.length} 个：${batches.map((b) => b.name).sort().join(', ')}\n`);
process.stdout.write(`页面：${outFile}\n`);
process.stdout.write('看页面：双击 results 目录里的「刷新快照.cmd」，或直接打开 results/reader.html\n');
