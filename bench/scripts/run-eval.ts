/**
 * 跑一轮评测：对指定适配器、指定数据段执行「写入 → 检索 → 回答 → 判分」，产出统一 jsonl。
 *
 * 用法：
 *   npx tsx bench/scripts/run-eval.ts \
 *     --adapter bench/adapters/example-echo \
 *     --dataset bench/capabilities/memory/dataset/v1.0 \
 *     --subjects d01 \
 *     --out bench/results/smoke
 *
 * `--answerer echo` 表示不调用模型，直接把检索材料当回答，仅用于验证链路。
 * 接模型走 `bench/config/models.json`，见评测装置设计文档 §4。
 *
 * 产物：
 *   <out>/records.jsonl   逐题一行
 *   <out>/run.json        本次跑批的元信息
 *
 * 退出码：0 = 全部段跑完（个别题失败不影响退出码）；1 = 致命错误。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { AdapterHost, type AdapterManifest } from './lib/adapter-host.js';
import { judgeByRule, type Question } from './lib/judge-rules.js';

interface Turn {
  turn: number;
  role: 'user' | 'assistant';
  content: string;
  planted: unknown;
}

interface RecordRow {
  run_id: string;
  system: string;
  did: string;
  qid: string;
  qtype: string;
  ask_type: 'same' | 'new';
  prompt_chars: number;
  injected_chars: number;
  history_turns_in_prompt: number;
  material_raw: string;
  material_sha256: string;
  answer: string;
  answer_model: string;
  label: string | null;
  judge: { rule: string | null; models: Record<string, number> | null; agreement: number | null };
  stance_leak: boolean;
  answer_ms: number;
  created_at: string;
}

const arg = (name: string, fallback?: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};

const readJsonl = <T>(path: string): T[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** echo 回答器：把材料前 200 字直接说出来，用于链路自检。 */
const echoAnswer = (material: string): string => (material ? material.slice(0, 200) : '没有相关信息');

async function main(): Promise<void> {
  const adapterDir = resolve(arg('adapter', 'bench/adapters/example-echo') as string);
  const datasetDir = resolve(arg('dataset', 'bench/capabilities/memory/dataset/v1.0') as string);
  const subjectsArg = arg('subjects', 'all') as string;
  const answerer = arg('answerer', 'echo') as string;
  const runId = arg('run-id', `run-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`) as string;
  const outDir = resolve(arg('out', join('bench/results', runId)) as string);

  const manifestPath = join(adapterDir, 'adapter.json');
  if (!existsSync(manifestPath)) throw new Error(`找不到适配器清单：${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as AdapterManifest;
  if (!manifest.name || !Array.isArray(manifest.cmd)) throw new Error('adapter.json 缺少 name 或 cmd');

  const dialoguesDir = join(datasetDir, 'dialogues');
  const questionsDir = join(datasetDir, 'questions');
  if (!existsSync(dialoguesDir)) throw new Error(`找不到对话目录：${dialoguesDir}`);

  const allSubjects = readdirSync(dialoguesDir)
    .filter((f) => /^d\d+\.meta\.json$/.test(f))
    .map((f) => f.replace('.meta.json', ''))
    .sort();

  const subjects = subjectsArg === 'all' ? allSubjects : subjectsArg.split(',').map((s) => s.trim());

  mkdirSync(outDir, { recursive: true });
  const host = new AdapterHost(manifest, adapterDir);
  await host.start();

  const rows: RecordRow[] = [];
  const failures: Array<{ did: string; qid: string; error: string }> = [];

  for (const did of subjects) {
    const turns = readJsonl<Turn>(join(dialoguesDir, `${did}.jsonl`));
    const questions = readJsonl<Question>(join(questionsDir, `${did}.questions.jsonl`));

    await host.reset();
    await host.write(did, turns);

    for (const q of questions) {
      const startedAt = Date.now();
      try {
        const material = await host.retrieve(did, q.qid, q.question);
        const answer = manifest.answer ? await host.answer(did, q.qid, q.question, material.material) : echoAnswer(material.material);
        const verdict = judgeByRule(q, answer);
        rows.push({
          run_id: runId,
          system: manifest.name,
          did,
          qid: q.qid,
          qtype: q.type,
          ask_type: 'same',
          prompt_chars: q.question.length,
          injected_chars: material.material.length,
          history_turns_in_prompt: 0,
          material_raw: material.material,
          material_sha256: sha256(material.material),
          answer,
          answer_model: manifest.answer ? manifest.name : answerer,
          label: verdict?.label ?? null,
          judge: { rule: verdict?.rule ?? null, models: null, agreement: null },
          stance_leak: false,
          answer_ms: Date.now() - startedAt,
          created_at: new Date().toISOString(),
        });
      } catch (err) {
        failures.push({ did, qid: q.qid, error: (err as Error).message });
      }
    }
    process.stdout.write(`  ${did}: ${questions.length} 题完成\n`);
  }

  await host.close();

  const recordsPath = join(outDir, 'records.jsonl');
  writeFileSync(recordsPath, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');

  const meta = {
    run_id: runId,
    adapter: manifest.name,
    adapter_dir: adapterDir,
    dataset: datasetDir,
    answerer,
    subjects,
    records: rows.length,
    failures,
    command: process.argv.join(' '),
    created_at: new Date().toISOString(),
  };
  writeFileSync(join(outDir, 'run.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');

  const byLabel = rows.reduce<Record<string, number>>((acc, r) => {
    const key = r.label ?? 'unjudged';
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

  process.stdout.write(`\n完成：${rows.length} 条记录，失败 ${failures.length} 条\n`);
  process.stdout.write(`标签分布：${JSON.stringify(byLabel)}\n`);
  process.stdout.write(`产物：${recordsPath}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`致命错误：${(err as Error).message}\n`);
  process.exit(1);
});
