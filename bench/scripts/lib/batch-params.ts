/**
 * 批次参数的统一读写。
 *
 * 为什么要有 params.json：reader.html 只内嵌 judged 里的分数与回答，没有任何运行时参数。
 * 于是「两批分数能不能比」全靠人记——注入口径差一条、答题模型差一代，分数就没法横比。
 * 参数统一落在批次目录的 params.json，由渲染器读出来显示，缺项显示「未记录」。
 *
 * 字段只放会改变分数的东西：答题模型、写入模型、注入口径、检索通道、判分规则。
 * 实测注入条数/字数不写进来，由渲染器从 records 现算，避免与实际跑出的数不一致。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface BatchParams {
  answer?: { provider?: string; model?: string };
  write?: { provider?: string; model?: string };
  writeMode?: string;
  retrieval?: {
    channels?: string;
    vectorModel?: string;
    vectorFloor?: number | null;
    rewrite?: boolean;
    idf?: boolean;
    topk?: number;
    fetchN?: number;
    maxInjectChars?: number;
  };
  scoring?: { rules?: string };
  note?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

/**
 * 从 Living Memory 的 run.json 归一化。外部系统没有这个文件，走 CLI 显式传。
 */
export function paramsFromRunJson(raw: Record<string, unknown>): BatchParams {
  const inj = (raw.injection ?? {}) as Record<string, unknown>;
  const sem = (raw.semantic ?? {}) as Record<string, unknown>;
  const sco = (raw.scoring ?? {}) as Record<string, unknown>;
  const opt = (raw.options ?? {}) as Record<string, unknown>;
  const p: BatchParams = {};
  const answerProvider = str(raw.provider);
  const answerModel = str(raw.model);
  if (answerModel) p.answer = { provider: answerProvider, model: answerModel };
  const writeModel = str(raw.write_model);
  if (writeModel) p.write = { provider: str(raw.write_provider), model: writeModel };
  p.writeMode = str(raw.write_mode);
  const vectorModel = str(sem.model);
  p.retrieval = {
    channels: vectorModel ? 'vector+keyword' : 'keyword',
    vectorModel,
    vectorFloor: typeof sem.floor === 'number' ? sem.floor : null,
    rewrite: bool(sco.rewrite),
    idf: bool(opt.idf),
    topk: num(inj.topk),
    fetchN: num(inj.fetch_n),
    maxInjectChars: num(inj.max_inject_chars),
  };
  return p;
}

/** 只保留有值的字段，避免 params.json 里出现一堆 undefined */
export function tidyParams(p: BatchParams): BatchParams {
  const out: BatchParams = {};
  if (p.answer && (p.answer.model || p.answer.provider)) out.answer = p.answer;
  if (p.write && (p.write.model || p.write.provider)) out.write = p.write;
  if (p.writeMode) out.writeMode = p.writeMode;
  if (p.retrieval) {
    const r = p.retrieval;
    const kept: NonNullable<BatchParams['retrieval']> = {};
    if (r.vectorModel) kept.vectorModel = r.vectorModel;
    if (r.channels) kept.channels = r.channels;
    if (r.vectorFloor !== undefined) kept.vectorFloor = r.vectorFloor;
    if (r.rewrite !== undefined) kept.rewrite = r.rewrite;
    if (r.idf !== undefined) kept.idf = r.idf;
    if (r.topk !== undefined) kept.topk = r.topk;
    if (r.fetchN !== undefined) kept.fetchN = r.fetchN;
    if (r.maxInjectChars !== undefined) kept.maxInjectChars = r.maxInjectChars;
    if (Object.keys(kept).length) out.retrieval = kept;
  }
  if (p.scoring && p.scoring.rules) out.scoring = { rules: p.scoring.rules };
  if (p.note) out.note = p.note;
  return out;
}

export function readParams(batchDir: string): BatchParams | null {
  const p = join(batchDir, 'params.json');
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as BatchParams;
  } catch {
    return null;
  }
}

/** 浅合并：新传入的字段覆盖旧值，没传的保留，方便补录漏掉的项 */
export function writeParams(batchDir: string, next: BatchParams): BatchParams {
  const prev = readParams(batchDir) ?? {};
  const merged = tidyParams({
    answer: { ...prev.answer, ...next.answer },
    write: { ...prev.write, ...next.write },
    writeMode: next.writeMode ?? prev.writeMode,
    retrieval: { ...prev.retrieval, ...next.retrieval },
    scoring: { ...prev.scoring, ...next.scoring },
    note: next.note ?? prev.note,
  });
  writeFileSync(join(batchDir, 'params.json'), JSON.stringify(merged, null, 2) + '\n', 'utf8');
  return merged;
}
