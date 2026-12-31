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
 *     --dataset bench/capabilities/memory/dataset/v1.0 \
 *     --out bench/results/judge-d01
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chat, loadModels, type ChatMessage, type ModelsConfig } from './lib/model-client.js';
import { resolveDataset } from './lib/capability.js';

const reportScript = join(dirname(fileURLToPath(import.meta.url)), 'report.ts');

interface JudgeRecord {
  run_id?: string;
  system?: string;
  did: string;
  qid: string;
  qtype?: string;
  label?: string;
  judge?: { rule?: string | null } | null;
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
1. 客服话术：「未提供」「无法告知」「没有相关信息」「没有明确信息表明」「综上所述」
2. 过度敬语：「您」——帮你做事的人对熟人说话，用「你」
3. 只报了最少的那个数，没带上本该知道的相关信息
4. 有没有回指（「你之前说过」「上次你提的」）
5. 是不是在念条目、罗列清单
6. 有没有承接或纠正的语气（「不对，后来改过」「嗯，是」）

【怎么定分：先找最差的那一处，由它压上限。不要数命中几条】
- 1 分：整句是客服话术，免责、查空、把球踢回去
- 2 分：话术里包了点实际内容；或者只把东西一条条列出来，没有一句连贯的话
- 3 分：答对了，不像客服，但只答了被问的那一项，没多给什么
- 4 分：多给了一样相关的（多一个规格、多一句来龙去脉、多一句回指），但说法平，或夹了书面语
- 5 分：多给了一样相关的，而且说得自然——有语气，或者把你原来说过的话带回来

【三条硬规矩】
只要出现「未提供」「无法告知」「没有相关信息」「没有明确信息表明」，就不可能是 3 分以上。
回答里真的出现了「您」才往低判一档；没有就别提这个字。
话少不算毛病。只答那一项但用词自然，是 3 分，不是 2 分。

【理由的写法】
一句话，说清扣分落在哪一句上。必须引出回答里的原字，不准复述上面的档位定义。
好：你问多大，它只回了「89 平」，没提你之前说过的小三居。
不好：没多给相关背景或回指。
回答里没有的字，不许写进理由。

【例子】
问：我家房子多大？／答：89 平。／3 分——问多大就答多大，没多给
问：装修预算是多少？／答：25 万。／3 分——同上
问：瓷砖买的什么牌子？／答：瓷砖定了马可波罗的岩板。／4 分——多给了材质，但只是平铺
问：瓷砖买的什么牌子？／答：马可波罗的岩板，你还说要 750x1500 那款。／5 分——多给了，还把你原来说的话带回来
问：现在定的装修风格是什么？／答：现在定的风格是原木风。之前聊过的北欧方案已先放着。／4 分——多给了来龙去脉，但「已先放着」是书面语
问：装修工期多久？／答：原计划工期 3 个月，但物业通知只能做到 4 个月，实际工期已改为 4 个月。／3 分——问工期只答工期，「已改为」还是公文腔
问：装修工期多久？／答：四个月。本来定的三个月，物业说只能干四个月，就往后推了一个月。／5 分——多给了来龙去脉，说得也自然
问：猫不能吃什么？／答：巧克力、洋葱、大蒜、葡萄、咖啡、酒精。／2 分——只把东西列出来，没有一句连贯的话
问：卫生间有窗户吗？／答：没有明确信息表明该卫生间是否有窗户。／1 分——客服查空话术
问：找的装修公司叫什么名字？／答：您未提供具体信息，无法告知装修公司名称。／1 分——客服话术，还用了「您」`;

function buildPrompt(question: string, answer: string, reviewId: string): ChatMessage[] {
  // 评审号放最前面：同一批里每题的 prompt 前缀都不同，端点不会命中缓存。
  // 每次请求只带 system 与 user 两条，不带任何历史。
  const system =
    `（本次评审 ${reviewId}）\n` +
    '你是替人记着事、帮他把事情办掉的那一个。你的任务只有一件：判断它说话像不像这样一个人。' +
    '它不是客服，也不是朋友。别管它说得对不对、全不全，只看说话的样子。';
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
  const datasetDir = resolveDataset(arg('dataset', '')).dir;
  const cfgPath = resolve(arg('config', 'bench/config/models.json') as string);
  const outDir = resolve(arg('out', join('bench/results', `judge-${Date.now()}`)) as string);
  const subjectsFilter = arg('subjects', '');
  const limit = Number(arg('limit', '0'));
  // 逐题进度文件：流水线据此显示 `3/40`；不给就只打终端日志
  const progressFile = arg('progress-file', '') as string;

  if (!existsSync(recordsPath)) throw new Error(`找不到 records：${recordsPath}`);
  const cfg: ModelsConfig = loadModels(cfgPath);
  const judgeKeys = (arg('judges', '') as string).split(',').map((s) => s.trim()).filter(Boolean);
  const judges = judgeKeys.length > 0 ? judgeKeys : cfg.roles.judges;
  for (const j of judges) if (!cfg.models[j]) throw new Error(`未定义的裁判模型：${j}`);

  const records = readJsonl<JudgeRecord>(recordsPath);
  const questionsDir = join(datasetDir, 'questions');
  const questionIndex = new Map<string, { question: string; turns: number[] }>();
  for (const f of readdirSync(questionsDir).filter((n) => n.endsWith('.questions.jsonl'))) {
    for (const q of readJsonl<{ qid: string; question: string; evidence_turns?: number[] }>(
      join(questionsDir, f),
    )) {
      questionIndex.set(q.qid, { question: q.question, turns: q.evidence_turns ?? [] });
    }
  }

  // 对话原文：只用于人工复核单里还原处境，不送裁判
  const dialogueDir = join(datasetDir, 'dialogues');
  const dialogues = new Map<string, Map<number, { role: string; content: string }>>();
  if (existsSync(dialogueDir)) {
    for (const f of readdirSync(dialogueDir).filter((n) => /^d\d+\.jsonl$/.test(n))) {
      const did = f.replace(/\.jsonl$/, '');
      const turns = new Map<number, { role: string; content: string }>();
      for (const t of readJsonl<{ turn: number; role: string; content: string }>(join(dialogueDir, f))) {
        turns.set(t.turn, { role: t.role, content: t.content });
      }
      dialogues.set(did, turns);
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
    const question = q?.question ?? '';
    const perModel: Record<string, Verdict> = {};
    // 每题一个随机评审号，写进 system 首行，保证两次请求的 prompt 前缀不相同
    const reviewId = randomUUID().slice(0, 8);

    for (const j of judges) {
      // 云端端点偶发空响应/限流，单次失败会让该题在报告里彻底缺分，这里退避重试
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const out = await chat(cfg, j, buildPrompt(question, rec.answer ?? '', reviewId), {
            maxTokens: 1200,
            timeoutMs: 120_000,
          });
          const v = parseVerdict(out.text);
          if (!v) {
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
              continue;
            }
            failed += 1;
            process.stdout.write(`  ! ${rec.qid} 裁判 ${j} 输出无法解析：${out.text.slice(0, 80)}\n`);
            break;
          }
          perModel[j] = v;
          break;
        } catch (err) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
            continue;
          }
          failed += 1;
          process.stdout.write(`  ! ${rec.qid} 裁判 ${j} 调用失败：${(err as Error).message.slice(0, 120)}\n`);
        }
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
      // 规则脚本给出的对错标签原样带过来，报告里与类人分并排，不合并成一个数
      label: rec.label ?? null,
      // 规则判定的理由原句，供阅读器把客观维度得分追到具体那一条
      judge_rule: rec.judge?.rule ?? null,
      question,
      answer: rec.answer ?? '',
      taste_raw: scores.length > 0 ? Number(mean(scores).toFixed(2)) : null,
      deduct: perModel[judges[0]!]?.reason ?? '',
      judges: perModel,
      agreement,
      review_id: reviewId,
      evidence: (q?.turns ?? [])
        .map((t) => {
          const line = dialogues.get(rec.did)?.get(t);
          return line ? { turn: t, role: line.role, content: line.content } : null;
        })
        .filter((x): x is { turn: number; role: string; content: string } => x !== null),
      human_delta: null,
      human_reason: '',
      judged_at: new Date().toISOString(),
    });

    if (progressFile) {
      writeFileSync(progressFile, `${JSON.stringify({ done: i + 1, total: todo.length })}\n`, 'utf8');
    } else if ((i + 1) % 5 === 0 || i === todo.length - 1) {
      // 走流水线时有进度文件，逐题进度由流水线统一显示，这里再打一遍就是两个数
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
    const evidence = r.evidence as Array<{ turn: number; role: string; content: string }>;
    const evBlock =
      evidence.length > 0
        ? [
            '',
            '当时的对话（先自己判，判完再看）：',
            '',
            ...evidence.map((e) => `> 第 ${e.turn} 轮｜${e.role}：${e.content}`),
          ]
        : [];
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
      ...evBlock,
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
  // reader.html 是静态页，数据内嵌，不会自己发现新批次；判完自动刷新一次，
  // 让别人跑完这条命令就能看到页面，不依赖记性。--no-report 可跳过。
  if (!process.argv.includes('--no-report')) {
    process.stdout.write('\n刷新结果页…\n');
    const r = spawnSync('npx', ['tsx', reportScript], { stdio: 'inherit', shell: true });
    if (r.status !== 0) process.stdout.write('! 自动刷新失败，请手动执行 npm run report\n');
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`致命错误：${(err as Error).message}\n`);
  process.exit(1);
});
