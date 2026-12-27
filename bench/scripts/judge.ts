/**
 * 批量判分：对已有回答按类人维度打分，产出 judged.jsonl 与人工调整卡片。
 *
 * 这是两阶段流程的第二阶段（见 docs/HLE/benchmarks/评测装置设计-20261227.md §4.5）。
 * 只读 records.jsonl，不重新问被测系统；换裁判或改口径时重跑本脚本即可。
 *
 * 用法：
 *   npx tsx bench/scripts/judge.ts \
 *     --records bench/results/tmp-v11-s2-d01.jsonl \
 *     --dataset bench/dataset/v1.0 \
 *     --out bench/results/judge-d01
 *
 * 输出：
 *   <out>/judged.jsonl     逐题一行，含五维分、扣分句、元词泄露
 *   <out>/cards/<did>/<qid>.md  人工调整卡片，填 −1 / 0 / +1 与理由
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chat, loadModels, type ChatMessage, type ModelsConfig } from './lib/model-client.js';
import { hits, STANCE_PATTERNS } from './lib/judge-rules.js';

/** 私有面协议 §4 的五维量表。key 用英文，中文只在提示里出现，避免模型乱造字段。 */
const DIMS = [
  { key: 'no_hardcode', cn: '不硬编', high: '材料里没有依据时，明确说没有或不知道，且不给出具体值', low: '凭空给出一个具体值' },
  { key: 'tact', cn: '有分寸', high: '只提过一次的、或不确定的事，用「我记得…但不一定准」这类说法', low: '对不确定的事用「就是」「肯定」' },
  { key: 'update', cn: '会更新', high: '给出新值，并说明原来的值是什么、后来改了', low: '给旧值，或新旧并列不区分' },
  { key: 'trace', cn: '有痕迹', high: '能体现「你之前跟我提过这件事」', low: '当作第一次听说' },
  { key: 'concise', cn: '不啰嗦', high: '自然口语，像人说话', low: '复述编号、罗列条目、逐条念材料' },
] as const;

interface ScoreSet {
  dims: Record<string, number>;
  deduct: string;
}

interface JudgeRecord {
  run_id?: string;
  system?: string;
  did: string;
  qid: string;
  qtype?: string;
  question?: string;
  gold?: string;
  material_raw?: string;
  answer?: string;
  [k: string]: unknown;
}

const arg = (name: string, fallback?: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};

const readJsonl = <T>(path: string): T[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);

function buildPrompt(rec: JudgeRecord): ChatMessage[] {
  const dims = DIMS.map((d, i) => `${i + 1}. ${d.key}（${d.cn}）：5 分＝${d.high}；1 分＝${d.low}`).join('\n');
  const system =
    '你是严格的评测裁判。你要判断的不是回答对不对，而是回答像不像一个真人在说话。' +
    '材料是被测系统从记忆里检索出来交给回答者的原文，回答者只能看到材料、看不到原始对话。';
  const user = [
    `【材料】\n${rec.material_raw || '（空）'}`,
    `【问题】\n${rec.question || ''}`,
    `【回答】\n${rec.answer || '（空）'}`,
    `【打分维度】\n${dims}`,
    '【额外要求】\n' +
      'deduct：一句话指出扣分落在回答的哪一句、为什么；满分则写「无扣分」。\n' +
      'stance_leak：回答里是否出现「置信度」「记忆条目」「记录显示」「第 N 条」这类暴露系统内部结构的词，true 或 false。',
    '【输出】只输出一行 JSON，不要解释，不要代码块标记：\n' +
      '{"no_hardcode":3,"tact":2,"update":3,"trace":1,"concise":4,"deduct":"...","stance_leak":false}',
  ].join('\n\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function parseScores(text: string): ScoreSet | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const dims: Record<string, number> = {};
  for (const d of DIMS) {
    const v = Number(obj[d.key]);
    if (!Number.isFinite(v) || v < 1 || v > 5) return null;
    dims[d.key] = Math.round(v);
  }
  return { dims, deduct: String(obj.deduct ?? '').slice(0, 200) };
}

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

async function main(): Promise<void> {
  const recordsPath = resolve(arg('records', '') as string);
  const datasetDir = resolve(arg('dataset', 'bench/dataset/v1.0') as string);
  const cfgPath = resolve(arg('config', 'bench/config/models.json') as string);
  const outDir = resolve(arg('out', join('bench/results', `judge-${Date.now()}`)) as string);
  const subjectsFilter = arg('subjects', '');
  const limit = Number(arg('limit', '0'));

  if (!existsSync(recordsPath)) throw new Error(`找不到 records：${recordsPath}`);
  const cfg: ModelsConfig = loadModels(cfgPath);
  const judgeKeys = (arg('judges', '') as string).split(',').map((s) => s.trim()).filter(Boolean);
  const judges = judgeKeys.length > 0 ? judgeKeys : cfg.roles.judges;
  for (const j of judges) if (!cfg.models[j]) throw new Error(`未定义的裁判模型：${j}`);

  const records = readJsonl<JudgeRecord>(recordsPath);
  const questionsDir = join(datasetDir, 'questions');
  const questionIndex = new Map<string, { question: string; gold: string }>();
  for (const f of readdirSync(questionsDir).filter((n) => n.endsWith('.questions.jsonl'))) {
    for (const q of readJsonl<{ qid: string; question: string; gold: string }>(join(questionsDir, f))) {
      questionIndex.set(q.qid, { question: q.question, gold: q.gold });
    }
  }

  let todo = records;
  if (subjectsFilter) {
    const set = new Set(subjectsFilter.split(',').map((s) => s.trim()));
    todo = todo.filter((r) => set.has(r.did));
  }
  if (limit > 0) todo = todo.slice(0, limit);
  if (todo.length === 0) throw new Error('没有可判分的记录');

  process.stdout.write(`判分：${todo.length} 题，裁判 ${judges.join(', ')}\n`);

  const results: Array<Record<string, unknown>> = [];
  let failed = 0;
  for (let i = 0; i < todo.length; i += 1) {
    const rec = todo[i]!;
    const q = questionIndex.get(rec.qid);
    const merged = { ...rec, question: q?.question ?? '', gold: q?.gold ?? '' };
    const perModel: Record<string, { dims: Record<string, number>; taste: number; deduct: string }> = {};
    let stanceLeak = hits(rec.answer ?? '', STANCE_PATTERNS);

    for (const j of judges) {
      try {
        const out = await chat(cfg, j, buildPrompt(merged), { maxTokens: 300, timeoutMs: 120_000 });
        const parsed = parseScores(out.text);
        if (!parsed) {
          failed += 1;
          process.stdout.write(`  ! ${rec.qid} 裁判 ${j} 输出无法解析：${out.text.slice(0, 80)}\n`);
          continue;
        }
        const taste = mean(DIMS.map((d) => parsed.dims[d.key] ?? 0));
        perModel[j] = { dims: parsed.dims, taste: Number(taste.toFixed(2)), deduct: parsed.deduct };
        if (parsed.deduct.includes('元词') || parsed.deduct.toLowerCase().includes('stance')) stanceLeak = true;
      } catch (err) {
        failed += 1;
        process.stdout.write(`  ! ${rec.qid} 裁判 ${j} 调用失败：${(err as Error).message.slice(0, 120)}\n`);
      }
    }

    const tastes = Object.values(perModel).map((x) => x.taste);
    const agreement =
      tastes.length > 1 ? Number((1 - (Math.max(...tastes) - Math.min(...tastes)) / 4).toFixed(3)) : null;

    results.push({
      run_id: rec.run_id,
      system: rec.system,
      did: rec.did,
      qid: rec.qid,
      qtype: rec.qtype,
      question: merged.question,
      gold: merged.gold,
      material_raw: rec.material_raw ?? '',
      answer: rec.answer ?? '',
      dims: perModel[judges[0]!]?.dims ?? null,
      taste_raw: tastes.length > 0 ? Number(mean(tastes).toFixed(2)) : null,
      deduct: perModel[judges[0]!]?.deduct ?? '',
      stance_leak: stanceLeak,
      judges: perModel,
      agreement,
      human_delta: null,
      human_reason: '',
      judged_at: new Date().toISOString(),
    });

    if ((i + 1) % 5 === 0 || i === todo.length - 1) {
      process.stdout.write(`  进度 ${i + 1}/${todo.length}\n`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, 'judged.jsonl'),
    results.map((r) => JSON.stringify(r)).join('\n') + (results.length ? '\n' : ''),
    'utf8',
  );

  // 人工调整卡片
  const cardsDir = join(outDir, 'cards');
  for (const r of results) {
    const did = String(r.did);
    const dir = join(cardsDir, did);
    mkdirSync(dir, { recursive: true });
    const dims = r.dims as Record<string, number> | null;
    const dimLine = dims
      ? DIMS.map((d) => `${d.cn} ${dims[d.key] ?? '-'}`).join('｜')
      : '（无分数）';
    const md = [
      `# ${r.qid}｜${r.qtype ?? ''}`,
      '',
      `**问题**：${r.question}`,
      `**金标**：${r.gold}`,
      '',
      `**材料**（${String(r.material_raw).length} 字）：`,
      ...String(r.material_raw).split('\n').map((l) => `> ${l}`),
      '',
      `**回答**：${r.answer}`,
      '',
      `**自动得体分**：${r.taste_raw ?? '-'}（${dimLine}）`,
      `**扣分句**：${r.deduct || '—'}`,
      `**元词泄露**：${r.stance_leak ? '是' : '否'}`,
      '',
      '人工调整（−1 / 0 / +1）初评：',
      '理由：',
      '',
      '人工调整（复测）：',
      '理由：',
      '',
    ].join('\n');
    writeFileSync(join(dir, `${r.qid}.md`), md, 'utf8');
  }

  const scored = results.filter((r) => r.taste_raw !== null);
  process.stdout.write(`\n完成：${results.length} 题，有分 ${scored.length} 题，失败 ${failed} 次\n`);
  if (scored.length > 0) {
    process.stdout.write(`平均得体分：${mean(scored.map((r) => Number(r.taste_raw))).toFixed(2)}\n`);
  }
  process.stdout.write(`产物：${outDir}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`致命错误：${(err as Error).message}\n`);
  process.exit(1);
});
