/**
 * E23 向量通道对照用的材料层指标脚本（诊断/报告工具）
 *
 * 口径（竞品匹配机制拆解-20261226 §1/§5）：
 *  - 取 v1.0 数据中 type=core 且金标去掉括注后仍含数字的题（32 道）
 *  - 判据：金标里的数字是否全部出现在该题的注入材料 material_raw 中
 *
 * 输入支持：
 *  1) 已有 exp-a jsonl（含 qid + material_raw）—— 从运行结果直接计算
 *     npx tsx scripts/material-layer-report.ts --jsonl bench/results/exp-a-vector.jsonl
 *  2) 也不传：打印 tool 用法
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stripParen } from './lib/judge-rules.js';

const argv = process.argv.slice(2);
const arg = (name: string, fallback?: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  return fallback;
};
const jsonlPath = arg('jsonl');
const datasetDir = resolve(arg('dataset', 'bench/capabilities/memory/dataset/v1.0') ?? 'bench/capabilities/memory/dataset/v1.0');

if (!jsonlPath) {
  console.error(
    '用法: tsx scripts/material-layer-report.ts --jsonl <exp-a.jsonl> [--out <report.json>]'
  );
  process.exit(2);
}
if (!existsSync(jsonlPath)) {
  console.error(`jsonl 不存在: ${jsonlPath}`);
  process.exit(2);
}

interface Q {
  qid: string;
  type: string;
  question: string;
  gold: string;
}

const questions: Q[] = [];
const qDir = join(datasetDir, 'questions');
for (const f of readdirSync(qDir).filter((x) => x.endsWith('.questions.jsonl'))) {
  for (const line of readFileSync(join(qDir, f), 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    questions.push(JSON.parse(line) as Q);
  }
}
function goldNumbers(gold: string): string[] {
  const s = stripParen(gold);
  const m = s.match(/\d+(?:\.\d+)?/g) ?? [];
  return Array.from(new Set(m));
}
const numericCore = questions.filter((q) => q.type === 'core' && goldNumbers(q.gold).length > 0);
const byQid = new Map(numericCore.map((q) => [q.qid, q] as const));

const records: Array<Record<string, unknown>> = readFileSync(jsonlPath, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l) as Record<string, unknown>);

const rows = [];
let hit = 0;
let totalChars = 0;
for (const q of numericCore) {
  const rec = records.find((r) => r['qid'] === q.qid);
  if (!rec) continue;
  const material = String(rec['material_raw'] ?? '');
  const nums = goldNumbers(q.gold);
  const materialNoSpace = material.replace(/\s+/g, '');
  const missing = nums.filter((n) => !materialNoSpace.includes(n));
  const ok = missing.length === 0;
  if (ok) hit++;
  totalChars += material.length;
  rows.push({
    qid: q.qid,
    gold_numbers: nums,
    hit: ok,
    missing,
    material_chars: material.length,
    answer_label: rec['label'] ?? null,
    injected_chars: rec['injected_chars'] ?? material.length,
  });
}
const matched = rows.length;
const report = {
  jsonl: resolve(jsonlPath),
  dataset: datasetDir,
  numeric_core_total: numericCore.length,
  matched_records: matched,
  material_hit_count: hit,
  material_hit_rate_pct: matched > 0 ? Number(((hit / matched) * 100).toFixed(1)) : 0,
  avg_material_chars: matched > 0 ? Number((totalChars / matched).toFixed(2)) : 0,
  rows,
};
const out = arg('out');
if (out) {
  mkdirSync(resolve(out, '..'), { recursive: true });
  writeFileSync(resolve(out), JSON.stringify(report, null, 2) + '\n', 'utf8');
}
console.log(
  `材料层（含数字 core ${matched}/${numericCore.length} 题）：命中金标数字 ${hit}/${matched} = ${report.material_hit_rate_pct}% | 平均材料字符 ${report.avg_material_chars} | source=${resolve(jsonlPath)}`
);
if (argv.includes('--detail')) {
  for (const r of rows.filter((x) => !x.hit))
    console.log(
      `  miss ${r.qid}: numbers=${r.gold_numbers.join(',')} missing=${r.missing.join(',')}`
    );
}
