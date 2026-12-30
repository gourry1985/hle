/**
 * 评测流水线：记忆查询 → 答题 → 裁判批阅 → 报告生成。
 *
 * 与 run-eval.ts 的区别在分工：这一次答题归评测装置，被测系统只负责交材料。
 * 适配层只暴露 reset / write / retrieve，答题提示词与答题模型在评测侧固定，
 * 换成哪个被测系统都是同一套问法，分数只差在「检索出什么」。
 *
 * 四段各自是一个可重跑的节点：`pipeline.json` 里标 done 的段整段跳过，
 * running / failed 的段从头重跑；段内的细粒度续跑只在答题段做（逐题跳过已答），
 * 其余段以段或段内的「一个数据段」为单位重来——记忆库状态由适配器自己决定能不能接住。
 *
 * 用法：
 *   npx tsx bench/scripts/pipeline.ts \
 *     --adapter bench/adapters/living-memory \
 *     --systems living-memory \
 *     --batch 20261230-a1 \
 *     --params bench/runs-params/a1.json \
 *     --prompt bench/capabilities/memory/prompts/answer-v2.md \
 *     --answer qwen35 --judge qwen35 \
 *     [--subjects d01,d02] [--stages retrieve,answer,judge,report] [--resume]
 *
 * 产物（每个被测系统一个批次目录 `<results>/<batch>__<system>/`）：
 *   retrieve/dNN.jsonl   每题召回的候选
 *   records/dNN.jsonl    合并后的逐题记录（judge / render 都读这个）
 *   judged/dNN/          裁判结果
 *   pipeline.json        阶段状态与计时
 *   progress.json        当前段第几题
 *   params.json          本批参数，供阅读器显示与横比
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { AdapterHost, type AdapterManifest } from './lib/adapter-host.js';
import { capabilityOfPath, resolveDataset, resolvePrompt, resultsRootOf } from './lib/capability.js';
import { judgeByRule, type Question } from './lib/judge-rules.js';
import { chat, loadModels } from './lib/model-client.js';
import { writeParams } from './lib/batch-params.js';
import {
  STAGE_LABEL,
  STAGE_ORDER,
  appendJsonl,
  finishStage,
  freshState,
  readJsonl,
  readState,
  saveState,
  stageDone,
  startStage,
  writeLaunchProgress,
  writeProgress,
  type BatchState,
  type StageName,
} from './lib/pipeline-state.js';

interface Turn {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
}

interface RetrieveRow {
  did: string;
  qid: string;
  qtype: string;
  question: string;
  gold: string;
  candidates: string[];
  items: number;
  chars: number;
  retrieve_ms: number;
}

interface AnswerRow {
  qid: string;
  answer: string;
  model: string;
  provider: string;
  answer_ms: number;
  at: string;
}

const arg = (name: string, fallback?: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};

const log = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

/** 从候选里按 topk 与字数上限截取注入内容。截断在评测侧做，被测系统交多少候选是它的事。 */
function capInjection(candidates: string[], topk: number, maxChars: number): string[] {
  const picked: string[] = [];
  let used = 0;
  for (const c of candidates) {
    if (picked.length >= topk) break;
    if (used + c.length > maxChars && picked.length > 0) break;
    picked.push(c);
    used += c.length;
  }
  return picked;
}

/** 答题问法固定：指令段来自提示词文件，材料与问题的位置不改，避免各处拼法不一致。 */
function answerMessages(instruction: string, mems: string[], question: string): Array<{ role: 'system' | 'user'; content: string }> {
  const material = mems.length ? mems.map((m) => `- ${m}`).join('\n') : '（无）';
  return [
    { role: 'system', content: instruction.trim() },
    { role: 'user', content: `【记忆条目】\n${material}\n\n【问题】${question}` },
  ];
}

interface RunParams {
  topk?: number;
  maxChars?: number;
  /** 传给被测系统适配器的参数，内容由各适配器自定义 */
  adapter?: Record<string, unknown>;
  /** 写入模式说明，落进 params.json */
  writeMode?: string;
  note?: string;
}

async function main(): Promise<void> {
  const adapterDir = resolve(arg('adapter', 'bench/adapters/living-memory') as string);
  // 题库与提示词都从能力清单里取：--dataset 指到哪份题库，就按它判能力
  const ds = resolveDataset(arg('dataset', ''));
  const datasetDir = ds.dir;
  const capability = capabilityOfPath(datasetDir) ?? ds.capability;
  const promptPath = resolvePrompt(arg('prompt', ''), ds.cap);
  const batchBase = arg('batch', `run-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)}`) as string;
  // 结果按能力分开存，避免两个能力的批次混在一个目录里互相干扰对比
  const resultsRoot = resolve(arg('results', resultsRootOf(capability)) as string);
  const launchDir = arg('launch', '');
  const resume = process.argv.includes('--resume');
  const configPath = resolve(arg('config', 'bench/config/models.json') as string);
  const stagesArg = (arg('stages', STAGE_ORDER.join(',')) as string).split(',').map((s) => s.trim()) as StageName[];

  const paramsPathArg = arg('params', '');
  const runParams: RunParams = paramsPathArg ? readJson<RunParams>(resolve(paramsPathArg)) : {};
  const topk = runParams.topk ?? 3;
  const maxChars = runParams.maxChars ?? 4000;

  const manifestPath = join(adapterDir, 'adapter.json');
  if (!existsSync(manifestPath)) throw new Error(`找不到适配器清单：${manifestPath}`);
  const manifest = readJson<AdapterManifest & { systems?: Array<{ id: string; name?: string; desc?: string; config?: Record<string, unknown> }> }>(manifestPath);
  const systemsMeta = manifest.systems ?? [{ id: manifest.name, name: manifest.name }];
  const wanted = (arg('systems', systemsMeta.map((s) => s.id).join(',')) as string)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const subjectsArg = arg('subjects', 'all') as string;
  const allSubjects = readdirSync(join(datasetDir, 'dialogues'))
    .filter((f) => /^d\d+\.meta\.json$/.test(f))
    .map((f) => f.replace('.meta.json', ''))
    .sort();
  const subjects = subjectsArg === 'all' ? allSubjects : subjectsArg.split(',').map((s) => s.trim());

  const instruction = readFileSync(promptPath, 'utf8');
  const promptName = promptPath.split(/[\\/]/).pop() ?? promptPath;
  const cfg = loadModels(configPath);
  const answerKey = arg('answer', cfg.roles.answerer) as string;
  const judgeKeys = (arg('judge', cfg.roles.judges.join(',')) as string).split(',').map((s) => s.trim()).filter(Boolean);
  for (const k of [answerKey, ...judgeKeys]) if (!cfg.models[k]) throw new Error(`模型配置里没有 ${k}`);
  const writeKey = arg('write', '');

  const totalQuestions = subjects.reduce(
    (n, did) => n + readJsonl<Question>(join(datasetDir, 'questions', `${did}.questions.jsonl`)).length,
    0,
  );

  log(`批次 ${batchBase}：系统 ${wanted.join(', ')}；数据集 ${datasetDir.split(/[\\/]/).pop()}；${totalQuestions} 题`);
  log(`答题模型 ${answerKey}${writeKey ? `；写入模型 ${writeKey}` : ''}；裁判 ${judgeKeys.join(', ')}；提示词 ${promptName}`);

  for (let si = 0; si < wanted.length; si += 1) {
    const systemId = wanted[si]!;
    const meta = systemsMeta.find((s) => s.id === systemId);
    const systemName = meta?.name ?? systemId;
    const batch = `${batchBase}__${systemId}`;
    const batchDir = join(resultsRoot, batch);
    mkdirSync(batchDir, { recursive: true });

    // 适配器配置三层合并：清单默认值 → 页面参数 → 该系统自带配置（自带项最后覆盖，
    // 系统声明的开关不会被页面误改，例如「无向量」那一档强制关掉语义通道）；记忆库落在批次目录里
    const systemConfig: Record<string, unknown> = {
      ...(manifest.config ?? {}),
      ...(runParams.adapter ?? {}),
      ...(meta?.config ?? {}),
      stateDir: join(batchDir, 'memory'),
    };

    // 批次自带数据集，report.ts 按它取金标，避免跨版本串题
    writeFileSync(join(batchDir, 'dataset.txt'), `${datasetDir}\n`, 'utf8');

    let state = resume ? readState(batchDir) : null;
    if (!state) {
      state = freshState({
        batch,
        system: systemName,
        adapter: manifest.name,
        dataset: datasetDir,
        subjects,
        prompt: promptName,
        params: {
          topk,
          maxChars,
          adapter: runParams.adapter ?? {},
          answer: answerKey,
          write: writeKey || null,
          judge: judgeKeys,
        },
      });
      saveState(batchDir, state);
    }

    const systemProgress = (stage: StageName, done: number, total: number, note: string): void => {
      writeProgress(batchDir, { batch, stage, done, total, note, systems: { done: si, total: wanted.length } });
      if (launchDir) {
        writeLaunchProgress(launchDir, {
          batch: batchBase,
          stage,
          stageLabel: STAGE_LABEL[stage],
          stageIndex: STAGE_ORDER.indexOf(stage) + 1,
          stageCount: STAGE_ORDER.length,
          done,
          total,
          note: `[${si + 1}/${wanted.length}] ${systemName}　${note}`,
          systems: { done: si, total: wanted.length },
          updated_at: new Date().toISOString(),
        });
      }
    };

    // 参数先落盘，跑到一半也能在页面上看出这批的口径
    writeParams(batchDir, {
      answer: { provider: cfg.models[answerKey]!.provider, model: cfg.models[answerKey]!.model },
      write: writeKey
        ? { provider: cfg.models[writeKey]!.provider, model: cfg.models[writeKey]!.model }
        : undefined,
      writeMode: runParams.writeMode,
      retrieval: {
        channels: systemConfig.vector ? 'vector+keyword' : 'keyword',
        vectorModel: systemConfig.vector ? String(systemConfig.vectorModelLabel ?? 'BAAI/bge-small-zh-v1.5') : undefined,
        vectorFloor: typeof systemConfig.vectorFloor === 'number' ? (systemConfig.vectorFloor as number) : undefined,
        rewrite: systemConfig.rewrite === true,
        topk,
        fetchN: typeof systemConfig.fetchN === 'number' ? (systemConfig.fetchN as number) : undefined,
        maxInjectChars: maxChars,
      },
      scoring: { rules: 'v2.0' },
      note: runParams.note,
    });

    const shouldRun = (stage: StageName): boolean => {
      if (!stagesArg.includes(stage)) return false;
      if (stageDone(state!, stage)) {
        log(`  ⤼ ${STAGE_LABEL[stage]} 已完成，跳过`);
        return false;
      }
      return true;
    };

    // ── 1. 记忆查询 ───────────────────────────────────────────────
    if (shouldRun('retrieve')) {
      const startedAt = Date.now();
      startStage(batchDir, state, 'retrieve');
      const host = new AdapterHost({ ...manifest, config: systemConfig }, adapterDir, 600_000);
      await host.start();
      let done = 0;
      try {
        for (const did of subjects) {
          const turns = readJsonl<Turn>(join(datasetDir, 'dialogues', `${did}.jsonl`));
          const questions = readJsonl<Question>(join(datasetDir, 'questions', `${did}.questions.jsonl`));
          const outPath = join(batchDir, 'retrieve', `${did}.jsonl`);
          if (readJsonl<RetrieveRow>(outPath).length === questions.length) {
            done += questions.length;
            log(`  ${did}: 已有候选，跳过`);
            continue;
          }
          systemProgress('retrieve', done, totalQuestions, `写入 ${did}`);
          await host.reset();
          const written = await host.write(did, turns);
          log(`  ${did}: 写入 ${written} 轮`);
          rmSync(outPath, { force: true });
          for (const q of questions) {
            const t0 = Date.now();
            const res = await host.retrieve(did, q.qid, q.question);
            const candidates = Array.isArray(res.meta?.candidates) ? (res.meta!.candidates as string[]) : [res.material].filter(Boolean);
            const mems = capInjection(candidates, topk, maxChars);
            appendJsonl(outPath, {
              did,
              qid: q.qid,
              qtype: q.type,
              question: q.question,
              gold: q.gold,
              candidates,
              items: mems.length,
              chars: mems.reduce((n, m) => n + m.length, 0),
              retrieve_ms: Date.now() - t0,
            } satisfies RetrieveRow);
            done += 1;
            systemProgress('retrieve', done, totalQuestions, `检索 ${did} ${done}/${totalQuestions}`);
            log(`  ${q.qid}: 候选 ${candidates.length} 条，注入 ${mems.length} 条`);
          }
        }
        finishStage(batchDir, state, 'retrieve', Date.now() - startedAt, 'done');
      } catch (err) {
        finishStage(batchDir, state, 'retrieve', Date.now() - startedAt, 'failed', (err as Error).message);
        await host.close();
        throw err;
      }
      await host.close();
      log(`  ${STAGE_LABEL.retrieve}完成，用时 ${((Date.now() - startedAt) / 1000).toFixed(0)}s`);
    }

    // ── 2. 答题 ───────────────────────────────────────────────────
    if (shouldRun('answer')) {
      const startedAt = Date.now();
      startStage(batchDir, state, 'answer');
      let done = 0;
      try {
        for (const did of subjects) {
          const rows = readJsonl<RetrieveRow>(join(batchDir, 'retrieve', `${did}.jsonl`));
          if (rows.length === 0) throw new Error(`缺少 ${did} 的候选，先跑记忆查询段`);
          const qMap = new Map(
            readJsonl<Question>(join(datasetDir, 'questions', `${did}.questions.jsonl`)).map((q) => [q.qid, q]),
          );
          const answerPath = join(batchDir, 'answer', `${did}.jsonl`);
          const answered = new Map(readJsonl<AnswerRow>(answerPath).map((r) => [r.qid, r]));
          const records: Array<Record<string, unknown>> = [];
          for (const r of rows) {
            let row = answered.get(r.qid);
            if (!row) {
              const mems = capInjection(r.candidates, topk, maxChars);
              const out = await chat(cfg, answerKey, answerMessages(instruction, mems, r.question), {
                maxTokens: 1200,
                timeoutMs: 120_000,
              });
              row = {
                qid: r.qid,
                answer: out.text.trim(),
                model: out.model,
                provider: cfg.models[answerKey]!.provider,
                answer_ms: out.ms,
                at: new Date().toISOString(),
              };
              appendJsonl(answerPath, row);
              answered.set(r.qid, row);
            }
            const mems = capInjection(r.candidates, topk, maxChars);
            const material = mems.map((m) => `- ${m}`).join('\n');
            const verdict = judgeByRule(qMap.get(r.qid)!, row.answer);
            records.push({
              run_id: batch,
              system: systemName,
              did: r.did,
              qid: r.qid,
              qtype: r.qtype,
              question: r.question,
              gold: r.gold,
              ask_type: 'same',
              prompt_chars: r.question.length,
              injected_chars: mems.reduce((n, m) => n + m.length, 0),
              history_turns_in_prompt: 0,
              material_raw: material,
              material_sha256: sha256(material),
              retrieved: mems,
              candidates: r.candidates.length,
              inject_items: mems.length,
              inject_chars: mems.reduce((n, m) => n + m.length, 0),
              answer: row.answer,
              answer_model: row.model,
              answer_provider: row.provider,
              label: verdict?.label ?? null,
              judge: { rule: verdict?.rule ?? null, models: null, agreement: null },
              stance_leak: false,
              retrieve_ms: r.retrieve_ms,
              answer_ms: row.answer_ms,
              created_at: new Date().toISOString(),
            });
            done += 1;
            systemProgress('answer', done, totalQuestions, `答题 ${r.did} ${done}/${totalQuestions}`);
            log(`  ${r.qid}: 答 ${row.answer.length} 字，${row.answer_ms}ms`);
          }
          // 一个数据段齐了再落 records，judge 段直接读它
          mkdirSync(join(batchDir, 'records'), { recursive: true });
          writeFileSync(
            join(batchDir, 'records', `${did}.jsonl`),
            records.map((r) => JSON.stringify(r)).join('\n') + '\n',
            'utf8',
          );
        }
        finishStage(batchDir, state, 'answer', Date.now() - startedAt, 'done');
      } catch (err) {
        finishStage(batchDir, state, 'answer', Date.now() - startedAt, 'failed', (err as Error).message);
        throw err;
      }
      log(`  ${STAGE_LABEL.answer}完成，用时 ${((Date.now() - startedAt) / 1000).toFixed(0)}s`);
    }

    // ── 3. 裁判批阅 ───────────────────────────────────────────────
    if (shouldRun('judge')) {
      const startedAt = Date.now();
      startStage(batchDir, state, 'judge');
      let done = 0;
      try {
        for (const did of subjects) {
          const recordsPath = join(batchDir, 'records', `${did}.jsonl`);
          if (!existsSync(recordsPath)) throw new Error(`缺少 ${did} 的记录，先跑答题段`);
          const outDir = join(batchDir, 'judged', did);
          const expected = readJsonl<Record<string, unknown>>(recordsPath).length;
          if (readJsonl<Record<string, unknown>>(join(outDir, 'judged.jsonl')).length === expected) {
            done += expected;
            log(`  ${did}: 已判完，跳过`);
            systemProgress('judge', done, totalQuestions, `裁判 ${did}`);
            continue;
          }
          const progressFile = join(batchDir, 'judge-progress.json');
          const r = spawnSync(
            'npx',
            [
              'tsx',
              'bench/scripts/judge.ts',
              '--records',
              recordsPath,
              '--dataset',
              datasetDir,
              '--out',
              outDir,
              '--judges',
              judgeKeys.join(','),
              '--progress-file',
              progressFile,
              '--no-report',
            ],
            { stdio: 'inherit', shell: true },
          );
          if (r.status !== 0) throw new Error(`judge.ts 退出码 ${r.status}`);
          done += expected;
          systemProgress('judge', done, totalQuestions, `裁判 ${did} ${done}/${totalQuestions}`);
        }
        finishStage(batchDir, state, 'judge', Date.now() - startedAt, 'done');
      } catch (err) {
        finishStage(batchDir, state, 'judge', Date.now() - startedAt, 'failed', (err as Error).message);
        throw err;
      }
      log(`  ${STAGE_LABEL.judge}完成，用时 ${((Date.now() - startedAt) / 1000).toFixed(0)}s`);
    }

    // ── 4. 报告生成 ───────────────────────────────────────────────
    if (shouldRun('report')) {
      const startedAt = Date.now();
      startStage(batchDir, state, 'report');
      systemProgress('report', 0, 1, '重打标签并刷新阅读器');
      // 报告要扫全部能力的批次，所以交给它的是结果根目录，不是本能力的子目录
      const r = spawnSync(
        'npx',
        ['tsx', 'bench/scripts/report.ts', '--dataset', datasetDir, '--results', resolve('bench/results'), '--config', configPath],
        {
          stdio: 'inherit',
          shell: true,
        },
      );
      finishStage(batchDir, state, 'report', Date.now() - startedAt, r.status === 0 ? 'done' : 'failed');
      if (r.status !== 0) throw new Error(`report.ts 退出码 ${r.status}`);
      systemProgress('report', 1, 1, '阅读器已刷新');
      log(`  ${STAGE_LABEL.report}完成，用时 ${((Date.now() - startedAt) / 1000).toFixed(0)}s`);
    }

    const durations = STAGE_ORDER.map((s) => {
      const st = state.stages[s];
      return st?.ms ? `${STAGE_LABEL[s]} ${(st.ms / 1000).toFixed(0)}s` : `${STAGE_LABEL[s]} —`;
    }).join('　');
    log(`\n${systemName}（${batch}）四段耗时：${durations}`);
    if (!launchDir || si === wanted.length - 1) {
      // 最后一个系统跑完，把总体进度停在该段末尾，页面据此判定收尾
      if (launchDir) {
        writeLaunchProgress(launchDir, {
          batch: batchBase,
          stage: 'report',
          stageLabel: STAGE_LABEL.report,
          stageIndex: STAGE_ORDER.length,
          stageCount: STAGE_ORDER.length,
          done: 1,
          total: 1,
          note: `全部完成：${wanted.length} 个被测对象`,
          systems: { done: wanted.length, total: wanted.length },
          updated_at: new Date().toISOString(),
        });
      }
    }
  }

  log(`\n全部结束。结果：${resultsRoot}；阅读器：${join(resultsRoot, '..', 'reader.html')}`);
}

main().catch((err: unknown) => {
  process.stderr.write(`流水线失败：${(err as Error).message}\n`);
  process.exit(1);
});
