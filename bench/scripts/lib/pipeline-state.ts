/**
 * 流水线状态与进度落盘。
 *
 * 两个文件，各管一件事：
 * - `pipeline.json`：四个阶段的执行状态与各自耗时。断点续跑只看它，阶段级粒度，
 *   已经 done 的整段跳过，running/failed 的段从头重跑。
 * - `progress.json`：当前段做到第几题，答题与裁判每完成一题就覆盖写一次，
 *   页面按它显示 `3/40`。它是给人看的，丢了不影响续跑。
 *
 * 聚合进度（一次选多个被测对象时）写在上层的 `_launch/<批次>/progress.json`，
 * 结构相同，另带 `systems` 字段说明总体跑到第几个系统。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type StageName = 'retrieve' | 'answer' | 'judge' | 'report';

export const STAGE_ORDER: StageName[] = ['retrieve', 'answer', 'judge', 'report'];

export const STAGE_LABEL: Record<StageName, string> = {
  retrieve: '记忆注入',
  answer: '答题',
  judge: '裁判批阅',
  report: '报告生成',
};

export type StageStatus = 'pending' | 'running' | 'done' | 'failed';

export interface StageRecord {
  status: StageStatus;
  startedAt?: string;
  endedAt?: string;
  /** 本段净耗时，不含排队与等待；断点续跑时累加到上一次的耗时上 */
  ms?: number;
  note?: string;
}

export interface BatchState {
  batch: string;
  system: string;
  adapter: string;
  dataset: string;
  subjects: string[];
  prompt: string;
  params: Record<string, unknown>;
  stages: Partial<Record<StageName, StageRecord>>;
  created_at: string;
  updated_at: string;
}

export interface Progress {
  batch: string;
  stage: StageName;
  stageLabel: string;
  /** 从 1 开始，供页面显示 `第 2/4 段` */
  stageIndex: number;
  stageCount: number;
  done: number;
  total: number;
  note: string;
  /** 多系统时的总体进度 */
  systems?: { done: number; total: number };
  updated_at: string;
}

const nowIso = (): string => new Date().toISOString();

let tmpSeq = 0;

/**
 * 先写临时文件再改名，避免页面正好读到写了一半的 JSON。
 *
 * 临时文件名带进程号与序号：两个进程写同一个文件时不会互相抢同一个 tmp（争抢会让后改名的一方
 * 拿到 ENOENT，进而把整条流水线打断）。改名失败只丢一次进度，不抛错——进度是旁路信息，不该
 * 决定跑批成败。
 */
function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(value, null, 2)}\n`;
  tmpSeq += 1;
  const tmp = `${path}.${process.pid}-${tmpSeq}.tmp`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, path);
  } catch {
    try {
      writeFileSync(path, text, 'utf8');
    } catch {
      /* 进度写不进去不影响跑批 */
    }
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* 残留一个 tmp 文件无害 */
    }
  }
}

export function statePath(batchDir: string): string {
  return join(batchDir, 'pipeline.json');
}

export function readState(batchDir: string): BatchState | null {
  const p = statePath(batchDir);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as BatchState;
  } catch {
    return null;
  }
}

export function freshState(base: Omit<BatchState, 'created_at' | 'updated_at' | 'stages'>): BatchState {
  return { ...base, stages: {}, created_at: nowIso(), updated_at: nowIso() };
}

export function saveState(batchDir: string, state: BatchState): void {
  state.updated_at = nowIso();
  writeJsonAtomic(statePath(batchDir), state);
}

/** 段已完成：续跑时整段跳过。 */
export function stageDone(state: BatchState, stage: StageName): boolean {
  return state.stages[stage]?.status === 'done';
}

export function startStage(batchDir: string, state: BatchState, stage: StageName): void {
  state.stages[stage] = { status: 'running', startedAt: nowIso(), endedAt: undefined };
  saveState(batchDir, state);
}

/** 结束一段并把耗时累计进去；续跑重跑时把上次的耗时加回，日志里能看出总成本。 */
export function finishStage(
  batchDir: string,
  state: BatchState,
  stage: StageName,
  ms: number,
  status: StageStatus = 'done',
  note?: string,
): void {
  const prev = state.stages[stage];
  state.stages[stage] = {
    status,
    startedAt: prev?.startedAt ?? nowIso(),
    endedAt: nowIso(),
    ms: (prev?.ms ?? 0) + ms,
    note,
  };
  saveState(batchDir, state);
}

export function writeProgress(batchDir: string, progress: Omit<Progress, 'updated_at' | 'stageLabel' | 'stageIndex' | 'stageCount'> & Partial<Pick<Progress, 'stageIndex' | 'stageCount'>>): void {
  const stageIndex = progress.stageIndex ?? STAGE_ORDER.indexOf(progress.stage) + 1;
  const value: Progress = {
    systems: progress.systems,
    batch: progress.batch,
    stage: progress.stage,
    stageLabel: STAGE_LABEL[progress.stage],
    stageIndex,
    stageCount: progress.stageCount ?? STAGE_ORDER.length,
    done: progress.done,
    total: progress.total,
    note: progress.note,
    updated_at: nowIso(),
  };
  writeJsonAtomic(join(batchDir, 'progress.json'), value);
}

export function readProgress(dir: string): Progress | null {
  const p = join(dir, 'progress.json');
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Progress;
  } catch {
    return null;
  }
}

/** 一次跑多个系统时，总体进度单独落在 `_launch/<批次>/`，各系统自己的进度仍写在自己批次目录。 */
export function writeLaunchProgress(launchDir: string, value: Progress): void {
  writeJsonAtomic(join(launchDir, 'progress.json'), value);
}

export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

/** 逐行追加；一行写完才落盘，进程被强杀最多丢最后一行，不会破坏前面已有的行。 */
export function appendJsonl(path: string, row: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const text = `${JSON.stringify(row)}\n`;
  if (!existsSync(path)) {
    writeFileSync(path, text, 'utf8');
    return;
  }
  const prev = readFileSync(path, 'utf8');
  writeFileSync(path, prev.endsWith('\n') ? prev + text : `${prev}\n${text}`, 'utf8');
}
