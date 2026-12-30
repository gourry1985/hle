/**
 * 规则重打标签：口径改过之后，用当前 judge-rules 重判已存 records 的 label，
 * 不重新调用被测系统，也不重新调用裁判模型。
 *
 * 只改 records 里的 label 与 judge.rule，回答、材料、计时一律不动。
 *
 * 用法：
 *   npx tsx bench/scripts/relabel.ts \
 *     --dataset bench/capabilities/memory/dataset/v1.0 \
 *     --records bench/results/<批次>/records/d01.jsonl [更多…]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { judgeByRule, type Question } from './lib/judge-rules.js';

const argv = process.argv;
const one = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1]! : fallback;
};
const many = (name: string): string[] => {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a === `--${name}` && argv[i + 1] !== undefined) out.push(argv[i + 1]!);
  });
  return out;
};

const datasetDir = resolve(one('dataset', 'bench/capabilities/memory/dataset/v1.0'));
const files = many('records');
const judgedFiles = many('judged');
if (files.length === 0) throw new Error('至少给一个 --records 文件');

const qmap = new Map<string, Question>();
const qdir = join(datasetDir, 'questions');
if (!existsSync(qdir)) throw new Error(`找不到题库：${qdir}`);
for (const f of readdirSync(qdir)) {
  if (!f.endsWith('.questions.jsonl')) continue;
  for (const line of readFileSync(join(qdir, f), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const q = JSON.parse(line) as Question;
    qmap.set(q.qid, q);
  }
}

interface Row {
  qid: string;
  answer?: string;
  label?: string | null;
  judge?: { rule?: string | null; [k: string]: unknown } | null;
  [k: string]: unknown;
}

let total = 0;
const changed: string[] = [];
// 键必须是 run_id + qid：多个批次一起重打时 qid 会重名（三个批次的 d01-q1 都在），
// 只用 qid 会让后一个批次的标签覆盖前一个，同步回 judged 时串批次。
const runKey = (r: Row): string => `${String((r as { run_id?: string }).run_id ?? '')}|${r.qid}`;
const latest = new Map<string, Row>();
for (const file of files) {
  const abs = resolve(file);
  const rows = readFileSync(abs, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Row);

  for (const r of rows) {
    const q = qmap.get(r.qid);
    if (!q) continue;
    const before = r.label ?? null;
    // 注入的条目原文：判「编造」时要用它区分「复述原文里的数字」与「自己造数字」
    const retrieved = (r as { retrieved?: unknown; inject_items?: unknown }).retrieved;
    const context = Array.isArray(retrieved) ? retrieved.filter((x) => typeof x === 'string').join('\n') : '';
    const v = judgeByRule(q, r.answer ?? '', context);
    // 规则判不了的题（多为中英混写导致金标对不上），用外部脚本自带的判决兜底，
    // 没有外部判决就保留原标签
    const ext = (r as { external_verdict?: string | null }).external_verdict ?? null;
    const extMap: Record<string, string> = {
      correct: 'correct',
      correct_hedged: 'correct',
      partial: 'hedge',
      refused: 'refuse',
      wrong: 'wrong',
    };
    const fallback = ext && extMap[ext] ? extMap[ext]! : null;
    const after = v ? v.label : (fallback ?? before);
    r.label = after;
    r.judge = {
      ...(r.judge ?? {}),
      rule: v
        ? v.rule
        : fallback
          ? `外部判分为 ${ext}，规则未对上金标`
          : '规则未判定',
    };
    latest.set(runKey(r), r);
    total += 1;
    if (before !== after) changed.push(`${r.qid}: ${before ?? '空'} → ${after}`);
  }

  writeFileSync(abs, rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  process.stdout.write(`已重打：${abs}\n`);
}

process.stdout.write(`共 ${total} 题，标签变化 ${changed.length} 处\n`);
for (const c of changed) process.stdout.write(`  ${c}\n`);

// 已判产物同步：只换 label 与 judge_rule，类人分、人工分、裁决理由一律保留原值
let synced = 0;
for (const file of judgedFiles) {
  const abs = resolve(file);
  const rows = readFileSync(abs, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Row);
  for (const r of rows) {
    const src = latest.get(runKey(r));
    if (!src) continue;
    r.label = src.label ?? null;
    r.judge_rule = src.judge?.rule ?? null;
    r.qtype = (src as { qtype?: string }).qtype ?? r.qtype;
    synced += 1;
  }
  writeFileSync(abs, rows.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  process.stdout.write(`已同步：${abs}\n`);
}
if (judgedFiles.length > 0) process.stdout.write(`judged 同步 ${synced} 条\n`);
