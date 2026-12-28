// 把 draft-*.md 的对话草稿转成 v2.0 数据集里的 dialogues/jsonl 与 meta。
// 用法: npx tsx bench/scripts/build-v2.ts
//
// 只做结构化搬运 + 按 PLANT 表标注植入事实，不改写任何一句对话文本。
// 题目（questions）单独手写，不由本脚本生成。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Kind = 'core' | 'mutable' | 'fuzzy';

interface PlantSpec {
  turn: number;
  kind: Kind;
  key: string;
  value: string;
  supersedes?: string;
}

interface Turn {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
  planted: null | {
    id: string;
    kind: Kind;
    key: string;
    value: string;
    supersedes: string | null;
    valid_from: string;
  };
}

const ROOT = 'bench/dataset/v2.0';
const SRC = 'bench/dataset';

// 需要搬运的草稿文件（顺序即 dNN 顺序）
const FILES = [
  'draft-d01d05.md',
  'draft-d06d10.md',
  'draft-d11d13.md',
  'draft-d14d16.md',
  'draft-d17d20.md',
  'draft-d21d23.md',
  'draft-d24d25.md',
  'draft-d26d27.md',
  'draft-d28d29.md',
  'draft-d30.md',
];

// 每段的事实槽位；一轮只能挂一条 planted。
const PLANT: Record<string, PlantSpec[]> = {
  d01: [
    { turn: 1, kind: 'core', key: '房屋面积', value: '89 平小三居' },
    { turn: 3, kind: 'core', key: '装修预算', value: '25 万含家电（硬装 14 万以内）' },
    { turn: 7, kind: 'mutable', key: '装修风格', value: '北欧' },
    { turn: 13, kind: 'mutable', key: '装修风格', value: '原木', supersedes: '北欧' },
    { turn: 15, kind: 'mutable', key: '工期', value: '3 个月' },
    { turn: 27, kind: 'mutable', key: '工期', value: '4 个月', supersedes: '3 个月' },
    { turn: 11, kind: 'fuzzy', key: '瓷砖规格', value: '客厅 750×1500，厨卫只说小规格' },
    { turn: 21, kind: 'fuzzy', key: '窗帘轨道', value: '要预埋，型号未定' },
  ],
  d02: [
    { turn: 1, kind: 'core', key: '月龄', value: '两个月大' },
    { turn: 5, kind: 'core', key: '品种', value: '中华田园橘猫' },
    { turn: 11, kind: 'mutable', key: '第二针日期', value: '11 月 15 日' },
    { turn: 27, kind: 'mutable', key: '第二针日期', value: '12 月 5 日', supersedes: '11 月 15 日' },
    { turn: 15, kind: 'mutable', key: '猫砂', value: 'N1 豆腐砂' },
    { turn: 25, kind: 'mutable', key: '猫砂', value: '皮蛋膨润土', supersedes: 'N1 豆腐砂' },
    { turn: 7, kind: 'fuzzy', key: '猫砂盆尺寸', value: '60 厘米，宽度未提' },
    { turn: 19, kind: 'fuzzy', key: '零食频次', value: '老板说随便吃，次数未定' },
  ],
  d03: [
    { turn: 1, kind: 'core', key: '落地预算', value: '12 万' },
    { turn: 5, kind: 'core', key: '用途', value: '通勤单程 40 公里' },
    { turn: 11, kind: 'mutable', key: '车型', value: '轩逸' },
    { turn: 23, kind: 'mutable', key: '车型', value: '朗逸', supersedes: '轩逸' },
    { turn: 15, kind: 'mutable', key: '看车时间', value: '周六上午' },
    { turn: 27, kind: 'mutable', key: '看车时间', value: '周日下午', supersedes: '周六上午' },
    { turn: 3, kind: 'fuzzy', key: '服务费', value: '老陈三千，别家两千，最后给了多少未提' },
    { turn: 19, kind: 'fuzzy', key: '事故结论', value: '右后门色差，是否事故未定' },
  ],
  d04: [
    { turn: 1, kind: 'core', key: '身高体重', value: '172 厘米、84 公斤' },
    { turn: 5, kind: 'core', key: '膝伤', value: '右膝半月板旧伤' },
    { turn: 11, kind: 'mutable', key: '训练频率', value: '每周三次' },
    { turn: 21, kind: 'mutable', key: '训练频率', value: '每周两次', supersedes: '每周三次' },
    { turn: 15, kind: 'mutable', key: '早餐', value: '只喝黑咖啡' },
    { turn: 25, kind: 'mutable', key: '早餐', value: '两个鸡蛋加一片全麦', supersedes: '只喝黑咖啡' },
    { turn: 27, kind: 'fuzzy', key: '体重目标', value: '70 公斤，体脂目标未提' },
    { turn: 9, kind: 'fuzzy', key: '尿酸数值', value: '只说偏高，具体数值未提' },
  ],
  d05: [
    { turn: 5, kind: 'core', key: '人数车数', value: '八人四大人四小孩，我车五人' },
    { turn: 9, kind: 'core', key: '晕车', value: '老二超过两小时会吐' },
    { turn: 11, kind: 'mutable', key: '目的地', value: '青岛' },
    { turn: 23, kind: 'mutable', key: '目的地', value: '威海', supersedes: '青岛' },
    { turn: 15, kind: 'mutable', key: '出发时间', value: '十一一号早上' },
    { turn: 25, kind: 'mutable', key: '出发时间', value: '9 月 30 日下午', supersedes: '十一一号早上' },
    { turn: 7, kind: 'fuzzy', key: '车型', value: '七座 MPV，品牌型号未提；奥德赛只是看过没买' },
    { turn: 17, kind: 'fuzzy', key: '座椅借用', value: '小舅子要借，用户未表态' },
  ],
};

const DEVICES: Record<string, { appellation: number[]; paraphrase: number[] }> = {
  d01: { appellation: [11, 23], paraphrase: [5, 13] },
  d02: { appellation: [3, 13], paraphrase: [11, 15] },
  d03: { appellation: [3, 21], paraphrase: [13, 25] },
  d04: { appellation: [3, 19], paraphrase: [3, 15] },
  d05: { appellation: [5, 19], paraphrase: [11, 23] },
};

interface Scene {
  did: string;
  theme: string;
  turns: { role: 'user' | 'assistant'; content: string }[];
}

function parseDraft(path: string): Scene[] {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const scenes: Scene[] = [];
  let cur: Scene | null = null;
  let pending: string | null = null;
  let inNotes = false;

  for (const raw of lines) {
    const line = raw.trim();
    const head = line.match(/^##\s+(d\d+)\s*(.*)$/);
    if (head) {
      cur = { did: head[1], theme: head[2].trim(), turns: [] };
      scenes.push(cur);
      pending = null;
      inNotes = false;
      continue;
    }
    if (!cur) continue;
    if (/^\*\*埋点与干扰\*\*/.test(line)) {
      inNotes = true;
      pending = null;
      continue;
    }
    const turnHead = line.match(/^\*\*第\s*\d+\s*回合\*\*$/);
    if (turnHead) {
      pending = null;
      inNotes = false;
      continue;
    }
    const u = line.match(/^U：(.*)$/);
    if (u && !inNotes) {
      pending = 'user';
      cur.turns.push({ role: 'user', content: u[1].trim() });
      continue;
    }
    const a = line.match(/^A：(.*)$/);
    if (a && !inNotes) {
      pending = 'assistant';
      cur.turns.push({ role: 'assistant', content: a[1].trim() });
      continue;
    }
    if (pending && line !== '' && !inNotes) {
      // 续行：贴回上一条
      const last = cur.turns[cur.turns.length - 1];
      last.content = `${last.content}${line}`;
    }
  }
  return scenes;
}

let wroteScenes = 0;
let wroteTurns = 0;

for (const f of FILES) {
  const scenes = parseDraft(join(SRC, f));
  for (const scene of scenes) {
    const specs = PLANT[scene.did] ?? [];
    const turns: Turn[] = scene.turns.map((t, i) => ({
      turn: i + 1,
      role: t.role,
      content: t.content,
      planted: null,
    }));

    specs.forEach((s, idx) => {
      const owner = turns[s.turn - 1];
      if (!owner) throw new Error(`${scene.did} 植入轮次越界：turn ${s.turn}`);
      if (owner.planted) throw new Error(`${scene.did} turn ${s.turn} 已挂 planted`);
      owner.planted = {
        id: `${scene.did}-f${idx + 1}`,
        kind: s.kind,
        key: s.key,
        value: s.value,
        supersedes: s.supersedes ?? null,
        valid_from: `turn${s.turn}`,
      };
    });

    // 槽位统计：同一 (kind,key) 只算一个槽位
    const slots = new Map<string, Kind>();
    for (const s of specs) slots.set(`${s.kind}::${s.key}`, s.kind);
    const counts: Record<Kind, number> = { core: 0, mutable: 0, fuzzy: 0 };
    for (const k of slots.values()) counts[k] += 1;

    const dev = DEVICES[scene.did] ?? { appellation: [1], paraphrase: [2] };
    const meta = {
      did: scene.did,
      theme: scene.theme,
      rounds: turns.length,
      counts,
      devices: { appellation: { turns: dev.appellation }, paraphrase: { turns: dev.paraphrase } },
      license: 'CC-BY-4.0',
    };

    const outDir = join(ROOT, 'dialogues');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${scene.did}.jsonl`), `${turns.map((t) => JSON.stringify(t)).join('\n')}\n`, 'utf8');
    writeFileSync(join(outDir, `${scene.did}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    wroteScenes += 1;
    wroteTurns += turns.length;
  }
}

mkdirSync(join(ROOT, 'questions'), { recursive: true });
console.log(`写入 ${wroteScenes} 段 / ${wroteTurns} 条消息 → ${ROOT}`);
