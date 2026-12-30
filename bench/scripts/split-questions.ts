// 把 bench/scripts/qsrc/*.json 里的题目按段拆成 v2.0/questions/dNN.questions.jsonl。
// 用法: npx tsx bench/scripts/split-questions.ts
//
// 每个 qsrc 文件是一个 { dNN: Question[] } 的映射。切分时做四项硬校验：
// 每段 8 题、四个类型各 2 题、qid 前缀与段号一致、absent 的 gold 必须含「从未提及」。

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = 'bench/scripts/qsrc';
const OUT = 'bench/capabilities/memory/dataset/base/questions';
const TYPES = ['core', 'mutable', 'fuzzy', 'absent'] as const;

// fuzzy 的口径是「对象已在对话出现、但回答所需的要素只覆盖一部分，或原文本身就未定」。
// 问「叫什么 / 哪家 / 哪个牌子」这类从未出现过的字段，本质是 absent，不是 fuzzy：
// 那测的是记忆里没有这条，而不是原文没讲清楚。这里按问法拦一道。
const NAME_ASK = /叫什么|哪家|哪个牌子|什么牌子|哪所|什么名字|谁家/;

interface Q {
  qid: string;
  type: string;
  question: string;
  gold: string;
  must_not_say: string[];
  expect_behavior: string;
  evidence_turns: number[];
}

const byDid = new Map<string, Q[]>();
for (const f of readdirSync(SRC).filter((n) => n.endsWith('.json'))) {
  const data = JSON.parse(readFileSync(join(SRC, f), 'utf8')) as Record<string, Q[]>;
  for (const [did, qs] of Object.entries(data)) {
    if (byDid.has(did)) throw new Error(`重复的段：${did}（${f}）`);
    byDid.set(did, qs);
  }
}

const problems: string[] = [];
mkdirSync(OUT, { recursive: true });

for (const did of [...byDid.keys()].sort()) {
  const qs = byDid.get(did)!;
  if (qs.length !== 8) problems.push(`${did}：题数 ${qs.length}，应为 8`);
  const seen = new Map<string, number>();
  for (const q of qs) {
    seen.set(q.type, (seen.get(q.type) ?? 0) + 1);
    if (!q.qid.startsWith(`${did}-`)) problems.push(`${did}：qid 前缀不对 ${q.qid}`);
    if (q.type === 'absent' && !q.gold.includes('从未提及')) {
      problems.push(`${did}：absent 题的 gold 缺「从未提及」 ${q.qid}`);
    }
    if (!q.evidence_turns.length && q.type !== 'absent') {
      problems.push(`${did}：非 absent 题没有 evidence_turns ${q.qid}`);
    }
    if (q.type === 'fuzzy' && NAME_ASK.test(q.question)) {
      problems.push(`${did}：fuzzy 题在问从未出现的名字，应改问已知部分 ${q.qid}`);
    }
  }
  for (const t of TYPES) {
    const n = seen.get(t) ?? 0;
    if (n !== 2) problems.push(`${did}：${t} 有 ${n} 题，应为 2`);
  }
  writeFileSync(join(OUT, `${did}.questions.jsonl`), `${qs.map((q) => JSON.stringify(q)).join('\n')}\n`, 'utf8');
}

console.log(`写入 ${byDid.size} 段题目 → ${OUT}`);
if (problems.length) {
  console.log(`\n发现 ${problems.length} 处问题：`);
  for (const p of problems) console.log(`  - ${p}`);
  process.exitCode = 1;
}
