// 场景对话草稿的结构与逻辑自检。
// 用法: npx tsx bench/scripts/check-dialogue.ts bench/capabilities/memory/dataset/draft-d06d10.md
//
// 检查项：
//   ERROR 回合编号连续、每回合恰好一条 U 与一条 A
//   ERROR 助手轮出现"您""你确定""听错""再说一遍"
//   ERROR 人数算式：一共 N 个人 与 大人 + 小孩 不符
//   ERROR 预算与分项：硬装/家电/主材 超预算
//   ERROR 每段埋点条目少于 8 条
//   WARN  助手轮复述用户轮的数字（含中文数字）
//   WARN  日期锚点倒退且附近没有"原/改/推/回/提前"这类变更词
//   WARN  埋点里缺少 q1–q8 的编号或不含"不得出现"
//   INFO  段内出现过的数字与单位，供人工核对

import { readFileSync } from 'node:fs';

type Level = 'ERROR' | 'WARN' | 'INFO';
type Issue = { level: Level; msg: string };
type Turn = { n: number; line: number; u: string; a: string };
type Scene = { id: string; title: string; turns: Turn[]; notes: string[] };

const file = process.argv[2];
if (!file) {
  console.error('用法: npx tsx bench/scripts/check-dialogue.ts <草稿.md>');
  process.exit(2);
}

const CN_DIGIT: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function cn2n(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (!/^[零一二两三四五六七八九十]+$/.test(s)) return null;
  if (s === '十') return 10;
  const idx = s.indexOf('十');
  if (idx >= 0) {
    const hi = s.slice(0, idx);
    const lo = s.slice(idx + 1);
    const h = hi ? CN_DIGIT[hi] : 1;
    const l = lo ? CN_DIGIT[lo] : 0;
    if (h === undefined || l === undefined) return null;
    return h * 10 + l;
  }
  let n = 0;
  for (const ch of s) {
    const d = CN_DIGIT[ch];
    if (d === undefined) return null;
    n = n * 10 + d;
  }
  return n;
}

const lines = readFileSync(file, 'utf8').split(/\r?\n/);
const scenes: Scene[] = [];
let cur: Scene | null = null;
let turn: Turn | null = null;
let inNotes = false;

for (let i = 0; i < lines.length; i++) {
  const line = lines[i].trim();
  const mHead = line.match(/^##\s+(d\d+)\s*(.*)$/);
  if (mHead) {
    cur = { id: mHead[1], title: mHead[2].trim(), turns: [], notes: [] };
    scenes.push(cur);
    turn = null;
    inNotes = false;
    continue;
  }
  if (!cur) continue;
  if (/^\*\*埋点与干扰\*\*/.test(line)) {
    inNotes = true;
    turn = null;
    continue;
  }
  const mTurn = line.match(/^\*\*第\s*(\d+)\s*回合\*\*$/);
  if (mTurn) {
    turn = { n: Number(mTurn[1]), line: i + 1, u: '', a: '' };
    cur.turns.push(turn);
    inNotes = false;
    continue;
  }
  const mU = line.match(/^U：(.*)$/);
  if (mU && turn) {
    turn.u = mU[1].trim();
    continue;
  }
  const mA = line.match(/^A：(.*)$/);
  if (mA && turn) {
    turn.a = mA[1].trim();
    continue;
  }
  if (inNotes) {
    const mNote = line.match(/^\*\s+(.*)$/);
    if (mNote) cur.notes.push(mNote[1].trim());
  }
}

const CHANGE_WORDS = /原|改|推|回|提前|延后|之前|去年|前年|早先|换成|后来|现在|又/;
const DIGIT_RE = /\d+(?:\.\d+)?/g;
const CN_NUM_RE = /[一二两三四五六七八九十百千]+(?:万|元|块|岁|年|折|平|米|斤|公斤|小时|分钟|天|周|次|个|人|月|日|号|点)/g;
// 纯量词不是记忆点，助手轮里出现不算复述。
const QUANT = new Set(['一个', '两个', '三个', '四个', '五个', '几个', '一次', '一点']);

function datesOf(text: string): number[] {
  const out: number[] = [];
  const re = /(\d{1,2})\s*月\s*(\d{1,2})\s*[号日]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(Number(m[1]) * 100 + Number(m[2]));
  return out;
}

function checkScene(scene: Scene): Issue[] {
  const issues: Issue[] = [];
  const push = (level: Level, msg: string) => issues.push({ level, msg });

  if (scene.turns.length === 0) {
    push('ERROR', '没有解析到任何回合');
    return issues;
  }

  // 1. 回合编号连续、U/A 配对
  scene.turns.forEach((t, i) => {
    if (t.n !== i + 1) push('ERROR', `第 ${t.line} 行回合编号是 ${t.n}，应为 ${i + 1}`);
    if (!t.u) push('ERROR', `第 ${t.n} 回合缺少 U`);
    if (!t.a) {
      // 长段允许以一句用户收尾（22 回合 + 1 条 = 45 条消息），只算提示。
      if (i === scene.turns.length - 1) push('INFO', `第 ${t.n} 回合只有 U，按收尾句处理`);
      else push('ERROR', `第 ${t.n} 回合缺少 A`);
    }
  });

  const expected = [15, 22, 23, 30];
  if (!expected.includes(scene.turns.length)) {
    push('WARN', `回合数是 ${scene.turns.length}，不在既定档位 15/22/30`);
  }

  // 2. 禁用表达
  for (const t of scene.turns) {
    if (/您/.test(t.u) || /您/.test(t.a)) push('ERROR', `第 ${t.n} 回合出现"您"`);
    if (/你确定|听错|再说一遍|重复一遍/.test(t.a)) {
      push('ERROR', `第 ${t.n} 回合 A 出现再确认/听错式表达`);
    }
  }

  // 3. 助手轮复述数字
  for (const t of scene.turns) {
    const digitTokens = t.u.match(DIGIT_RE) ?? [];
    for (const tok of digitTokens) {
      const withUnit = new RegExp(`${tok.replace('.', '\\.')}\\s*(?:万|元|块|岁|年|折|平|米|厘|斤|公斤|小时|分钟|天|周|次|个|人|月|日|号|%)`);
      if (withUnit.test(t.a) || (tok.length >= 2 && t.a.includes(tok))) {
        push('WARN', `第 ${t.n} 回合 A 复述了 U 的数值 "${tok}"`);
      }
    }
    const cnTokens = new Set(t.u.match(CN_NUM_RE) ?? []);
    for (const tok of cnTokens) {
      if (QUANT.has(tok)) continue;
      if (t.a.includes(tok)) push('WARN', `第 ${t.n} 回合 A 复述了 U 的 "${tok}"`);
    }
  }

  // 4. 人数算式
  const uAll = scene.turns.map((t) => t.u).join('｜');
  const mTotal = uAll.match(/一共\s*([\d零一二两三四五六七八九十]+)\s*个人/);
  const mAdult = uAll.match(/([\d零一二两三四五六七八九十]+)\s*个大人/);
  const mKid = uAll.match(/([\d零一二两三四五六七八九十]+)\s*个(?:小孩|孩子)/);
  if (mTotal && mAdult && mKid) {
    const total = cn2n(mTotal[1]);
    const adults = cn2n(mAdult[1]);
    const kids = cn2n(mKid[1]);
    if (total !== null && adults !== null && kids !== null && adults + kids !== total) {
      push('ERROR', `人数不符：一共 ${total} 人，但 ${adults} 大人 + ${kids} 小孩 = ${adults + kids}`);
    }
  }

  // 5. 预算与分项
  const mBudget = uAll.match(/预算\s*([\d.]+)\s*万/);
  if (mBudget) {
    const budget = Number(mBudget[1]);
    const re = /(硬装|家电|主材|装修)[^０-９0-9]{0,6}([\d.]+)\s*万/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(uAll)) !== null) {
      const v = Number(m[2]);
      if (v > budget) push('ERROR', `分项"${m[1]}" ${v} 万超过预算 ${budget} 万`);
    }
  }

  // 6. 日期锚点倒退
  const anchors: { mmdd: number; text: string; n: number }[] = [];
  for (const t of scene.turns) {
    for (const mmdd of datesOf(t.u)) anchors.push({ mmdd, text: t.u, n: t.n });
  }
  for (let i = 1; i < anchors.length; i++) {
    const prev = anchors[i - 1];
    const curA = anchors[i];
    if (curA.mmdd < prev.mmdd && !CHANGE_WORDS.test(curA.text) && !CHANGE_WORDS.test(prev.text)) {
      push('WARN', `日期倒退且无变更词：第 ${prev.n} 回合 ${prev.mmdd} → 第 ${curA.n} 回合 ${curA.mmdd}`);
    }
  }

  // 7. 埋点
  if (scene.notes.length < 8) push('ERROR', `埋点条目只有 ${scene.notes.length} 条，至少 8 条`);
  const noteAll = scene.notes.join('');
  const missing = [1, 2, 3, 4, 5, 6, 7, 8].filter((i) => !new RegExp(`q${i}\\b`).test(noteAll));
  if (missing.length > 0) push('WARN', `埋点里没有点名这些题号：q${missing.join('、q')}`);
  if (!/不得出现/.test(noteAll)) push('WARN', '埋点里没有说明 absent 题要避开什么');

  // 8. 数字登记
  const factRe = /(\d+(?:\.\d+)?\s*(?:万|元|块|岁|年|折|平|米|厘米|公分|斤|公斤|小时|分钟|天|周|个月|次|%))/g;
  const facts = new Set<string>();
  for (const t of [...scene.turns.map((x) => x.u), ...scene.turns.map((x) => x.a)]) {
    const found = t.match(factRe) ?? [];
    for (const f of found) facts.add(f.replace(/\s+/g, ''));
  }
  if (facts.size > 0) push('INFO', `段内数字：${[...facts].join('、')}`);

  return issues;
}

let errors = 0;
let warns = 0;
for (const scene of scenes) {
  const issues = checkScene(scene);
  const errs = issues.filter((i) => i.level === 'ERROR');
  const wrns = issues.filter((i) => i.level === 'WARN');
  errors += errs.length;
  warns += wrns.length;
  const tag = errs.length > 0 ? 'ERROR' : wrns.length > 0 ? 'WARN ' : 'PASS ';
  console.log(`\n[${tag}] ${scene.id} ${scene.title}  ${scene.turns.length} 回合  ${scene.notes.length} 条埋点`);
  for (const i of issues) console.log(`  ${i.level} ${i.msg}`);
}

console.log(`\n合计：${scenes.length} 段，ERROR ${errors} 处，WARN ${warns} 处`);
process.exit(errors > 0 ? 1 : 0);
