/**
 * 生成「指代式」对照语料（v2.0-ling）。
 *
 * 只改表达，不改事实：每段挑 3–6 个用户轮换成更口语、带指代或省略的说法，
 * 数值、名称、日期、因果一律不动；题目、金标、evidence 轮号全部沿用 v2.0。
 *
 * 改写后必须通过一项检查：每道题的 evidence 轮里，金标值仍以可命中的形式出现，
 * 否则这题就从「要答对」退化成「无解」，对照就不成立了。
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { enHit, goldTokens, judgeByRule, norm, softNorm, type Question } from './lib/judge-rules.js';

const SRC = 'bench/capabilities/memory/dataset/base';
const OUT = 'bench/capabilities/memory/dataset/ling';
const DIDS = ['d01', 'd02', 'd03', 'd04', 'd05'];

const REWRITE: Record<string, Record<number, string>> = {
  d01: {
    1: '钥匙到手了，3 月 12 号交的房，89 平小三居，两个孩子一间，主卧还带个阳台。我妈急得一天三个电话催。',
    3: '预算二十五万含家电，硬装压到十四万以内，超了只能砍主材。上个月光看样板间跑了七八家，人都麻了。',
    5: '孩子闻不了漆味，之前刷墙咳了半个月，低 VOC 这条是硬要求。',
    7: '风格这块，我老婆想要北欧，白墙配浅木；我自己觉得看久了冷，还没定，先按那套报方案。',
    11: '那就前头说的那个牌子，客厅铺 750×1500 大板，厨卫改小规格，崩边的地方让刘师傅切在边角。',
    13: '刘师傅排到下个月中才有空，水电和木工先做，正好错开。',
    15: '原计划三个月，年底前住进去；物业说电梯只能工作日用，周末不让运料，周末只许干不出声的活。',
    17: '灯饰城东店能给七折，西店只给七五折——我刚说反了，最后是西店定的。',
    19: '墙面纠结很久，最后选立邦 NN0037-4，浅灰带米，刷客餐厅；色卡拿回家贴墙上看了三天。',
    25: '北欧看了两个月还是觉得冷，风格改成原木，那套方案先放着——定金五千不退，就当买个教训。',
  },
  d02: {
    1: '9 月 12 号抱回来一只小猫，两个月大，橘色的，特别黏人，晚上要趴枕头边睡；第一天夜里叫了三次。',
    11: '9 月 20 号打了第一针三联，医生说之后每三周一次；中间闹过一次猫癣，第二针只能往后排，先说约 11 月 15 日。上次打针排队两小时，孩子在外面等得直哭。',
    13: '打针在安和宠物医院，走路十分钟；楼下阿福也卖疫苗，便宜二十块，但我不敢在那家店打。',
    19: '楼下那家店我常去买零食，老板说幼猫零食随便吃。',
    27: '第二针又改到 12 月 5 日了，医院排不开，比原先约的那个日子又推了三周。',
  },
  d03: {
    1: '9 月 8 号开始看车，想买台二手的，落地最多 12 万，不能再高；孩子明年上小学，这车得开五六年。老婆嫌二手车不体面，为这个吵了一架。',
    5: '平时上下班通勤用，单程 40 公里，周末带孩子出去玩，一年大概两万公里。',
    7: '车都在城南那个市场里，上周去看过一圈，同一台车两个档口报价差四千。',
    13: '就前头那台，2021 年上牌，跑了四万公里左右，报价 10.2 万。',
  },
  d04: {
    7: '健身房就在公司楼下，办的年卡 3600，比单次划算。',
    17: '之前在家跟 Keep 练过一阵，坚持不下来；买的那个会员也没用几次。',
    23: '家里那台秤是小米的，每天早上称一次。',
  },
  d05: {
    17: '车上装了两个儿童安全座椅，后排挤一挤还能坐；小舅子车上没装，说要借我们那套。',
    27: '那家带停车位，老板说可以停两辆车；小舅子那台也算一辆。',
  },
};

const questions = new Map<string, { qid: string; type: string; gold: string; evidence_turns: number[] }>();
const fullQuestions = new Map<string, Question>();

/**
 * 可答性检查：把每题的 evidence 轮用户原话拼起来当「回答」，直接过一遍判分规则。
 * 原语料里这样拼出来的答案应当判 correct；改写后若变成 wrong / refuse，
 * 说明改写把金标从 evidence 轮搬走了，或引入了与 must_not_say 的冲突，对照就不成立。
 */
const answerableOf = (dir: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const did of DIDS) {
    const rows = readFileSync(join(dir, 'dialogues', `${did}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { turn: number; role: string; content: string });
    for (const q of fullQuestions.values()) {
      if (!q.qid.startsWith(did + '-')) continue;
      const answer = rows
        .filter((r) => q.evidence_turns.includes(r.turn) && r.role === 'user')
        .map((r) => r.content)
        .join(' ');
      const v = judgeByRule(q, answer);
      out.set(q.qid, v ? v.label : 'null');
    }
  }
  return out;
};

for (const did of DIDS) {
  const src = readFileSync(join(SRC, 'dialogues', `${did}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { turn: number; role: string; content: string; planted: unknown });

  const rw = REWRITE[did] ?? {};
  let changed = 0;
  const rows = src.map((r) => {
    const next = rw[r.turn];
    if (next && r.role === 'user' && next !== r.content) {
      changed += 1;
      return { ...r, content: next };
    }
    return r;
  });

  mkdirSync(join(OUT, 'dialogues'), { recursive: true });
  mkdirSync(join(OUT, 'questions'), { recursive: true });
  writeFileSync(join(OUT, 'dialogues', `${did}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  copyFileSync(join(SRC, 'dialogues', `${did}.meta.json`), join(OUT, 'dialogues', `${did}.meta.json`));

  const qs = readFileSync(join(SRC, 'questions', `${did}.questions.jsonl`), 'utf8').trim().split('\n');
  writeFileSync(join(OUT, 'questions', `${did}.questions.jsonl`), qs.join('\n') + '\n', 'utf8');
  for (const line of qs) {
    const q = JSON.parse(line) as Question & { evidence_turns: number[] };
    questions.set(q.qid, q);
    fullQuestions.set(q.qid, q);
  }
  console.log(`${did}: 改写 ${changed} 轮 / 共 ${rows.length} 轮`);
}

// 同事实检查：对比原语料与改写后的语料，只关心「改写新引入」的缺口
const holesOf = (dir: string): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const did of DIDS) {
    const rows = readFileSync(join(dir, 'dialogues', `${did}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { turn: number; role: string; content: string });
    for (const q of questions.values()) {
      if (!q.qid.startsWith(did + '-')) continue;
      const ev = rows.filter((r) => q.evidence_turns.includes(r.turn));
      if (ev.length === 0) continue;
      const tokens = goldTokens(q.gold)
        .filter((t) => t.length >= 2)
        .filter((t) => !/(没提|没定|没给|没说|没问|没算|没核实|没记住|没试|没出|没谈|未提|未定|没答应)/.test(t));
      const miss = tokens.filter((t) => !ev.some((r) => norm(r.content).includes(t) || softNorm(r.content).includes(softNorm(t))));
      if (miss.length > 0) out.set(q.qid, miss);
    }
  }
  return out;
};

const before = holesOf(SRC);
const after = holesOf(OUT);
const introduced = [...after.keys()].filter((qid) => !before.has(qid));
const widened = [...after.keys()].filter((qid) => before.has(qid) && after.get(qid)!.length > before.get(qid)!.length);
console.log(`原语料缺口 ${before.size} 题（金标与对话字面本就不完全一致，属既有口径问题）`);
if (introduced.length === 0 && widened.length === 0) {
  console.log('同事实检查：通过，改写没有新增或扩大缺口');
} else {
  if (introduced.length) console.log(`新增缺口: ${introduced.join(', ')}`);
  if (widened.length) console.log(`缺口扩大: ${widened.join(', ')}`);
}

const okBefore = answerableOf(SRC);
const okAfter = answerableOf(OUT);
const broken = [...okAfter.entries()].filter(([qid, label]) => okBefore.get(qid) === 'correct' && label !== 'correct');
if (broken.length === 0) {
  console.log('可答性检查：通过，改写后每题金标仍能从 evidence 轮直接命中');
} else {
  console.log(`可答性检查：${broken.length} 题改写后判分变了 ${broken.map(([q, l]) => `${q}=${l}`).join(', ')}`);
}
