/**
 * 合并人工调整：把阅读器导出的人工分写回判分产物。
 *
 * 人工分是 −1 / 0 / +1 的修正量，不是独立打分。写回三个字段：
 *   human_delta   人给的修正
 *   human_reason  人写的一句话
 *   taste_final   clamp(taste_raw + human_delta, 1, 5)
 *
 * 修正后一律进均分。1 分填 −1 仍是 1，5 分填 +1 仍是 5，
 * 越界只记标记，不把题目从统计里剔掉——剔掉会改分母，均分就不可比了。
 *
 * 用法：
 *   npx tsx bench/scripts/collect-human.ts \
 *     --deltas bench/results/human-deltas-2026-12-27.json \
 *     --results bench/results
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

interface DeltaRow {
  run_id: string;
  qid: string;
  taste_raw?: number | null;
  human_delta?: number | null;
  human_reason?: string;
}

interface JudgedRow {
  did: string;
  qid: string;
  taste_raw: number | null;
  human_delta: number | null;
  human_reason: string;
  taste_final?: number | null;
  overflow?: boolean;
  [k: string]: unknown;
}

const argv = process.argv;
const one = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1]! : fallback;
};

const readJsonl = <T>(path: string): T[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);

const deltasPath = resolve(one('deltas', ''));
const resultsRoot = resolve(one('results', 'bench/results'));

if (!existsSync(deltasPath)) throw new Error(`找不到人工分文件：${deltasPath}`);
const deltas = JSON.parse(readFileSync(deltasPath, 'utf8')) as DeltaRow[];
if (!Array.isArray(deltas) || deltas.length === 0) throw new Error('人工分文件是空的');

const byRun = new Map<string, DeltaRow[]>();
for (const d of deltas) {
  if (!byRun.has(d.run_id)) byRun.set(d.run_id, []);
  byRun.get(d.run_id)!.push(d);
}

const clamp = (v: number): number => Math.min(5, Math.max(1, v));
const round1 = (v: number): number => Number(v.toFixed(2));

let totalMerged = 0;
const summary: string[] = [];

for (const [runId, rows] of byRun) {
  const judgedRoot = join(resultsRoot, runId, 'judged');
  if (!existsSync(judgedRoot)) {
    process.stdout.write(`! 跳过 ${runId}：找不到 ${judgedRoot}\n`);
    continue;
  }
  const deltaMap = new Map(rows.map((r) => [r.qid, r]));

  for (const sub of readdirSync(judgedRoot, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    const p = join(judgedRoot, sub.name, 'judged.jsonl');
    if (!existsSync(p)) continue;

    const judged = readJsonl<JudgedRow>(p);
    let merged = 0;
    let overflow = 0;
    for (const r of judged) {
      const d = deltaMap.get(r.qid);
      if (!d || d.human_delta === null || d.human_delta === undefined) continue;
      const delta = Math.round(d.human_delta);
      if (![-1, 0, 1].includes(delta)) continue;
      const raw = r.taste_raw;
      r.human_delta = delta;
      r.human_reason = String(d.human_reason ?? '');
      if (raw === null) {
        r.taste_final = null;
      } else {
        const final = clamp(raw + delta);
        r.overflow = final !== raw + delta;
        if (r.overflow) overflow += 1;
        r.taste_final = round1(final);
      }
      merged += 1;
    }

    writeFileSync(
      p,
      judged.map((r) => JSON.stringify(r)).join('\n') + (judged.length ? '\n' : ''),
      'utf8',
    );

    const scored = judged.filter((r) => r.taste_final !== null && r.taste_final !== undefined);
    const rawScores = judged.filter((r) => r.taste_raw !== null).map((r) => Number(r.taste_raw));
    const finalScores = scored.map((r) => Number(r.taste_final));
    const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

    summary.push(
      `${runId}/${sub.name}：合并 ${merged} 题，越界 ${overflow} 题，` +
        `裁判均分 ${round1(mean(rawScores))} → 修正后 ${round1(mean(finalScores))}`,
    );
    totalMerged += merged;
  }
}

const dist = { '-1': 0, '0': 0, '1': 0 } as Record<string, number>;
for (const d of deltas) {
  const v = String(Math.round(Number(d.human_delta ?? 0)));
  if (v in dist) dist[v] = (dist[v] ?? 0) + 1;
}

process.stdout.write(summary.join('\n') + '\n');
process.stdout.write(
  `\n合计合并 ${totalMerged} 题\n` +
    `人工调整分布：−1 ${dist['-1']} 题　0 ${dist['0']} 题　+1 ${dist['1']} 题\n`,
);
