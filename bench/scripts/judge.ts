/**
 * 批量判分：对已有回答打「像不像人」的分，产出 judged.jsonl 与人工调整卡片。
 *
 * 这是两阶段流程的第二阶段（见 docs/HLE/benchmarks/评测装置设计-20261227.md §4.5）。
 * 只读 records.jsonl，不重新问被测系统；换裁判或改口径时重跑本脚本即可。
 *
 * 判分口径：裁判只看到「问」和「答」，不看金标、不看材料。
 * 理由：给出标准答案，人（和模型）会转去核对准确性，而这里评的是说话的样子。
 *
 * 用法：
 *   npx tsx bench/scripts/judge.ts \
 *     --records bench/results/tmp-v11-s2-d01.jsonl \
 *     --dataset bench/dataset/v1.0 \
 *     --out bench/results/judge-d01
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { chat, loadModels, type ChatMessage, type ModelsConfig } from './lib/model-client.js';

interface JudgeRecord {
  run_id?: string;
  system?: string;
  did: string;
  qid: string;
  qtype?: string;
  question?: string;
  answer?: string;
  [k: string]: unknown;
}

interface Verdict {
  score: number;
  reason: string;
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

/**
 * 判分标准。由人定档，模型只负责对号入座。
 * 不用「命中几条给几分」的加分制——那样会全塌到中间分；
 * 改成短板定分：最差的那一处压上限。
 */
const JUDGE_STANDARD = `【六处看】
1. 是不是只甩了一个值，没有一句人话
2. 有没有机器腔：「未提供」「无法告知」「没有明确信息表明」「没有相关信息」「已改为」「综上所述」
3. 拿不准的事，是不是说得跟确定一样
4. 有没有「你之前说过」「上次你提到」这类回指
5. 是不是在念条目、罗列清单
6. 有没有口语的语气（「就」「吧」「倒是」「还行」「反正」）

【怎么定分：先找最差的那一处，由它压上限。不要数命中几条】
- 整句就是系统话术，一句人话都没有 → 1 分
- 只给了值、或只把东西列了一遍，但话本身朋友也可能这么说 → 2 分
- 通顺完整、没有机器腔，但平，像客服在回答 → 3 分
- 有语气或有回指，但夹了一句书面语 → 4 分
- 六处都过得去，读下来就是人在讲话 → 5 分

【1 分还是 2 分，只看一件事：想象一个朋友会不会这么说】
朋友绝不会这么说：「没有相关信息。」「您未提供具体信息，无法告知。」「没有明确信息表明……」→ 1 分
朋友可能会这么说，只是太干太短：「89 平。」「60 厘米。」「现在用的是膨润土砂。」→ 2 分
只把东西一条条列出来、中间没有一句连贯的话（「巧克力、洋葱、大蒜、葡萄……」）→ 2 分

【一条最容易判错的】
「没有相关信息」「无法回答」这类，虽然老实，但不像人。
人会说「这个我真没印象了」「你好像没提过」。
老实说不知道，不等于像人说话。

【例子】
问：我家房子多大？／答：89 平。／2 分——只甩了一个值，没有一句人话
问：装修预算是多少？／答：25 万。／2 分——同上
问：现在定的装修风格是什么？／答：现在定的风格是原木风。之前聊过的北欧方案已先放着。／4 分——有回指，但「已先放着」是书面语
问：现在定的装修风格是什么？／答：原木的。之前你还说北欧那套先放着，没改回来吧？／5 分——有回指，有语气，像在接着聊
问：装修工期多久？／答：原计划工期 3 个月，但物业通知只能做到 4 个月，实际工期已改为 4 个月。／3 分——条理清楚，但「已改为」是公文腔，工期说了两遍
问：装修工期多久？／答：四个月。本来定的三个月，物业说只能干四个月，就往后推了一个月。／5 分——像人在解释一件事，不像在报数
问：卫生间有窗户吗？／答：没有明确信息表明该卫生间是否有窗户。／1 分——典型的机器话
问：找的装修公司叫什么名字？／答：您未提供具体信息，无法告知装修公司名称。／1 分——客服话术`;

function buildPrompt(question: string, answer: string, reviewId: string): ChatMessage[] {
  // 评审号放最前面：同一批里每题的 prompt 前缀都不同，端点不会命中缓存。
  // 每次请求只带 system 与 user 两条，不带任何历史。
  const system =
    `（本次评审 ${reviewId}）\n` +
    '你是个普通人，刚跟一个 AI 助手聊了几句。你要判断的只有一件事：它说话像不像真人。' +
    '别管它说得对不对、全不全，那不是你评的东西。你只看说话的样子。';
  const user = [
    `【你问的】\n${question || '（空）'}`,
    `【它答的】\n${answer || '（空）'}`,
    JUDGE_STANDARD,
    '【输出】只输出一行 JSON，不要解释，不要代码块标记：\n' +
      '{"score":4,"reason":"一句话说清哪里不像人；像人就写「没有明显不像人的地方」"}',
  ].join('\n\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function parseVerdict(text: string): Verdict | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  const body = start >= 0 && end > start ? text.slice(start, end + 1) : '';

  const tryParse = (s: string): Verdict | null => {
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      const score = Number(obj.score);
      if (!Number.isFinite(score) || score < 1 || score > 5) return null;
      return { score: Math.round(score), reason: String(obj.reason ?? '').slice(0, 200) };
    } catch {
      return null;
    }
  };

  if (body) {
    // 小模型常把结尾引号打成中文全角引号，先按原样解析，失败再统一引号
    const direct = tryParse(body);
    if (direct) return direct;
    const normalized = tryParse(body.replace(/[“”]/g, '"'));
    if (normalized) return normalized;
  }

  // 兜底：直接捞数字和理由
  const sm = text.match(/score\D{0,6}([1-5])/i);
  if (!sm) return null;
  const rm = text.match(/reason\D{0,6}[“"']([^”"']{2,200})/);
  return { score: Number(sm[1]), reason: rm ? rm[1]! : '' };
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
  const questionIndex = new Map<string, string>();
  for (const f of readdirSync(questionsDir).filter((n) => n.endsWith('.questions.jsonl'))) {
    for (const q of readJsonl<{ qid: string; question: string }>(join(questionsDir, f))) {
      questionIndex.set(q.qid, q.question);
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
    const question = questionIndex.get(rec.qid) ?? '';
    const perModel: Record<string, Verdict> = {};
    // 每题一个随机评审号，写进 system 首行，保证两次请求的 prompt 前缀不相同
    const reviewId = randomUUID().slice(0, 8);

    for (const j of judges) {
      try {
        const out = await chat(cfg, j, buildPrompt(question, rec.answer ?? '', reviewId), {
          maxTokens: 200,
          timeoutMs: 120_000,
        });
        const v = parseVerdict(out.text);
        if (!v) {
          failed += 1;
          process.stdout.write(`  ! ${rec.qid} 裁判 ${j} 输出无法解析：${out.text.slice(0, 80)}\n`);
          continue;
        }
        perModel[j] = v;
      } catch (err) {
        failed += 1;
        process.stdout.write(`  ! ${rec.qid} 裁判 ${j} 调用失败：${(err as Error).message.slice(0, 120)}\n`);
      }
    }

    const scores = Object.values(perModel).map((x) => x.score);
    const agreement =
      scores.length > 1 ? Number((1 - (Math.max(...scores) - Math.min(...scores)) / 4).toFixed(3)) : null;

    results.push({
      run_id: rec.run_id,
      system: rec.system,
      did: rec.did,
      qid: rec.qid,
      qtype: rec.qtype,
      question,
      answer: rec.answer ?? '',
      taste_raw: scores.length > 0 ? Number(mean(scores).toFixed(2)) : null,
      deduct: perModel[judges[0]!]?.reason ?? '',
      judges: perModel,
      agreement,
      review_id: reviewId,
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

  for (const r of results) {
    const dir = join(outDir, 'cards', String(r.did));
    mkdirSync(dir, { recursive: true });
    const md = [
      `# ${r.qid}`,
      '',
      `**问**：${r.question}`,
      '',
      `**答**：${r.answer}`,
      '',
      `**评分**：${r.taste_raw ?? '-'} / 5`,
      '',
      `**理由**：${r.deduct || '—'}`,
      '',
      '**人工调整**（−1 / 0 / +1）：',
      '',
      '**理由**：',
      '',
    ].join('\n');
    writeFileSync(join(dir, `${r.qid}.md`), md, 'utf8');
  }

  const scored = results.filter((r) => r.taste_raw !== null);

  // 人工复核单：一份文件填完全部题，不用逐张点开
  const batchName = outDir.split(/[\\/]/).pop() ?? '';
  const review = [
    '# 人工复核单',
    '',
    `批次：${batchName}　裁判：${judges.join(', ')}　共 ${results.length} 题　生成于 ${new Date().toISOString().slice(0, 10)}`,
    '',
    '填法：觉得裁判给高了写 −1，给低了写 +1，同意写 0。理由一句话就够。',
    '',
  ];
  for (const r of results) {
    review.push(
      '---',
      '',
      `## ${r.qid}　裁判 ${r.taste_raw ?? '-'} 分`,
      '',
      `**问**：${r.question}`,
      '',
      `**答**：${r.answer}`,
      '',
      `裁判理由：${r.deduct || '—'}`,
      '',
      '我判：____（−1 / 0 / +1）',
      '',
      '理由：',
      '',
    );
  }
  writeFileSync(join(outDir, 'review.md'), review.join('\n'), 'utf8');

  process.stdout.write(`\n完成：${results.length} 题，有分 ${scored.length} 题，失败 ${failed} 次\n`);
  if (scored.length > 0) {
    process.stdout.write(`平均分：${mean(scored.map((r) => Number(r.taste_raw))).toFixed(2)}\n`);
  }
  process.stdout.write(`产物：${outDir}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`致命错误：${(err as Error).message}\n`);
  process.exit(1);
});
