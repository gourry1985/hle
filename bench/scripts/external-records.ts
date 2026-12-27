/**
 * 外部记忆系统产物转 records：把 run_external.py 的 out/*.json 转成 judge.ts 认的
 * records/dNN.jsonl，让外部系统走与 GMS 完全相同的判分链路（judge.ts 出类人分、
 * judge-rules 出对错标签）。
 *
 * 为什么不在外部脚本里顺便判分：它自带一套 correct/partial/refused 的五类口径，
 * 与 bench 的 label 体系不是一张表，两套口径混在一起无法横向比。
 *
 * 用法：
 *   npx tsx bench/scripts/external-records.ts \
 *     --in E:/DSH/eval-env/runs/mem0-d01d02.json \
 *     --out bench/results/20261227-mem0-d01d02/records
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
};

interface ExternalRecord {
  did: string;
  qid: string;
  type: string;
  question: string;
  gold: string;
  answer: string;
  retrieved?: string[];
  inject_items?: number;
  inject_chars?: number;
  verdict?: string;
}

interface ExternalOut {
  system: string;
  run_id: string;
  records: ExternalRecord[];
}

const inPath = resolve(arg('in', ''));
const outDir = resolve(arg('out', ''));
if (!inPath) throw new Error('缺 --in');
if (!outDir) throw new Error('缺 --out');

const data = JSON.parse(readFileSync(inPath, 'utf8')) as ExternalOut;
const byDid = new Map<string, Array<Record<string, unknown>>>();

for (const r of data.records) {
  const rows = byDid.get(r.did) ?? [];
  rows.push({
    run_id: data.run_id,
    system: data.system,
    did: r.did,
    qid: r.qid,
    qtype: r.type,
    question: r.question,
    answer: r.answer,
    // 标签交给 judge-rules 统一打，这里不预置
    label: null,
    judge: null,
    // 外部系统特有：注入了几条、多少字，用来解释它答不上的原因
    retrieved: r.retrieved ?? [],
    inject_items: r.inject_items ?? null,
    inject_chars: r.inject_chars ?? null,
    // 外部脚本自带的判分结论，只在规则判不出来时兜底
    external_verdict: r.verdict ?? null,
  });
  byDid.set(r.did, rows);
}

mkdirSync(outDir, { recursive: true });
for (const [did, rows] of byDid) {
  const p = join(outDir, `${did}.jsonl`);
  writeFileSync(p, rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  process.stdout.write(`${did}: ${rows.length} 条 → ${p}\n`);
}
process.stdout.write(`共 ${data.records.length} 条，系统 ${data.system}\n`);
