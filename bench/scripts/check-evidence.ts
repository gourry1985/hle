// 临时核对：每道非 absent 题的 evidence 轮次里，是否真的出现了 gold 的某个片段。
// 命不上的题通常是 evidence 指错轮，或 gold 与语料不符。用法: npx tsx <此文件>

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'bench/capabilities/memory/dataset/base';

interface Turn { turn: number; role: string; content: string }

const norm = (s: string) => s.replace(/[\s，。、；：？！“”‘’（）()《》\-—…·]/g, '');

const suspects: string[] = [];

for (let i = 1; i <= 30; i += 1) {
  const did = `d${String(i).padStart(2, '0')}`;
  const turns: Turn[] = readFileSync(join(ROOT, 'dialogues', `${did}.jsonl`), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));
  const qs = readFileSync(join(ROOT, 'questions', `${did}.questions.jsonl`), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));

  for (const q of qs) {
    if (q.type === 'absent') continue;
    const text = norm(q.evidence_turns.map((n: number) => turns[n - 1]?.content ?? '').join(''));
    // gold 里按标点切成小块，取长度 2 以上的片段当作可比对的最小单元
    const pieces = norm(q.gold).split(/[；，、（）]/).filter((p) => p.length >= 2);
    const hit = pieces.some((p) => text.includes(p) || p.includes(text.slice(0, 6)));
    // 退化判据：evidence 文本里有没有 gold 中任意连续两字
    let bigram = false;
    const g = norm(q.gold);
    for (let k = 0; k + 2 <= g.length; k += 1) {
      if (text.includes(g.slice(k, k + 2))) { bigram = true; break; }
    }
    if (!hit && !bigram) suspects.push(`${q.qid}\t${q.question}\tgold=${q.gold}`);
  }
}

console.log(`可疑 ${suspects.length} 题（evidence 文本与 gold 无任何两字重合）`);
for (const s of suspects) console.log(s);
