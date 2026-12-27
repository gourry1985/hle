// 最小适配器：只实现协议，不做真正的记忆。
// 用途是验证 runner 与协议本身，不代表任何评测能力。
// 协议见 docs/HLE/benchmarks/评测装置设计-20261227.md §3。

import { createInterface } from 'node:readline';

let config = { topk: 3 };
/** did -> 用户轮次文本数组 */
const memory = new Map();

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

/** 按字符二元组重叠度打分，简单到不依赖任何库。 */
function overlapScore(query, text) {
  const q = query.replace(/\s+/g, '');
  const t = text.replace(/\s+/g, '');
  if (!q || !t) return 0;
  const grams = new Set();
  for (let i = 0; i < q.length - 1; i += 1) grams.add(q.slice(i, i + 2));
  let hit = 0;
  for (const g of grams) if (t.includes(g)) hit += 1;
  return grams.size === 0 ? 0 : hit / grams.size;
}

const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    send({ ok: false, error: 'bad json' });
    return;
  }

  switch (req.cmd) {
    case 'init':
      config = { ...config, ...(req.config ?? {}) };
      send({ ok: true });
      break;

    case 'write': {
      const arr = memory.get(req.did) ?? [];
      for (const turn of req.turns ?? []) {
        if (turn.role === 'user' && typeof turn.content === 'string') arr.push(turn.content);
      }
      memory.set(req.did, arr);
      send({ ok: true, written: (req.turns ?? []).length });
      break;
    }

    case 'retrieve': {
      const arr = memory.get(req.did) ?? [];
      const scored = arr
        .map((text) => ({ text, score: overlapScore(req.question ?? '', text) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, config.topk ?? 3);
      send({
        ok: true,
        material: scored.map((x) => x.text).join('\n'),
        items: scored.length,
        meta: { scores: scored.map((x) => Number(x.score.toFixed(3))) },
      });
      break;
    }

    case 'reset':
      memory.clear();
      send({ ok: true });
      break;

    case 'close':
      send({ ok: true });
      process.exit(0);
      break;

    default:
      send({ ok: false, error: `unknown cmd: ${String(req.cmd)}` });
  }
});
