/**
 * 给指定批次补 params.json。用于两件事：
 *   1. 跑完一批后收尾，把这次用的模型与口径写进批次目录；
 *   2. 给历史批次补录还能查证的部分。
 *
 * 用法（大多数字段可只传一部分，已存在的会保留）：
 *   npx tsx bench/scripts/batch-params.ts --batch bench/results/20261230-hle-lm-cloudans \
 *     --from-run E:/DSH/living-memory/bench/runs/20261230-lm-cloudans-4bwrite/run.json \
 *     --rules "v2.0 规则（20261230：fuzzy 的 partial 计入分寸）"
 *
 *   npx tsx bench/scripts/batch-params.ts --batch bench/results/20261229-hle-mem0topk3 \
 *     --answer "openai/Qwen4-35B-A3B" --topk 3 --max-chars 4000 \
 *     --note "竞品批次：生成时未记录答题模型，答题模型按 run_external 的 --engine cloud 记为云端"
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { paramsFromRunJson, writeParams, type BatchParams } from './lib/batch-params.js';

const arg = (name: string, fallback = ''): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
};

const batch = resolve(arg('batch'));
if (!batch) throw new Error('缺 --batch');
if (!existsSync(batch)) throw new Error(`找不到批次目录：${batch}`);

const next: BatchParams = {};

const fromRun = arg('from-run');
if (fromRun) {
  const p = resolve(fromRun);
  if (!existsSync(p)) throw new Error(`找不到 run.json：${p}`);
  Object.assign(next, paramsFromRunJson(JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>));
}

/** "provider/model" 或只写 model */
const splitProvider = (v: string): { provider?: string; model: string } => {
  const i = v.indexOf('/');
  if (i < 0) return { model: v };
  return { provider: v.slice(0, i), model: v.slice(i + 1) };
};

const answer = arg('answer');
if (answer) next.answer = splitProvider(answer);
const write = arg('write');
if (write) next.write = splitProvider(write);

const writeMode = arg('write-mode');
if (writeMode) next.writeMode = writeMode;

const numberish = (name: string): number | undefined => {
  const v = arg(name);
  if (v === '') return undefined;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`--${name} 不是数字：${v}`);
  return n;
};

const retrieval: NonNullable<BatchParams['retrieval']> = {};
const topk = numberish('topk');
if (topk !== undefined) retrieval.topk = topk;
const fetchN = numberish('fetch');
if (fetchN !== undefined) retrieval.fetchN = fetchN;
const maxChars = numberish('max-chars');
if (maxChars !== undefined) retrieval.maxInjectChars = maxChars;
const floor = numberish('floor');
if (floor !== undefined) retrieval.vectorFloor = floor;
const vector = arg('vector');
if (vector) {
  retrieval.vectorModel = vector;
  retrieval.channels = 'vector+keyword';
}
const channels = arg('channels');
if (channels) retrieval.channels = channels;
const rewrite = arg('rewrite');
if (rewrite) retrieval.rewrite = rewrite === '1' || rewrite === 'true';
const idf = arg('idf');
if (idf) retrieval.idf = idf === '1' || idf === 'true';
if (Object.keys(retrieval).length) next.retrieval = { ...next.retrieval, ...retrieval };

const rules = arg('rules');
if (rules) next.scoring = { rules };
const note = arg('note');
if (note) next.note = note;

const merged = writeParams(batch, next);
process.stdout.write(`已写 ${batch}\\params.json\n${JSON.stringify(merged, null, 2)}\n`);
