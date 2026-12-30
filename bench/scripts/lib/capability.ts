/**
 * 能力（capability）解析：一份能力 = 一套题库 + 一套提示词 + 一套题型与维度声明。
 *
 * 装的是「跑什么」：capability.json、题库、提示词，都在 bench/capabilities/<id>/ 下。
 * 不装的是「怎么跑」：启动页、阅读器、流水线、判分引擎、适配器都在共用层，按 id 读配置。
 *
 * 判分分支本身仍在 lib/judge-rules.ts，按题目 type 分派；capability.json 里的 types
 * 只用于界面文案，两者要一致，改题型定义时一起改。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export interface Label {
  zh: string;
  note?: string;
}

export interface CapabilityFile {
  id: string;
  title: string;
  desc?: string;
  dataset?: { root?: string; default?: string; titles?: Record<string, string> };
  prompts?: { root?: string; default?: string };
  types?: Record<string, Label>;
  behaviors?: Record<string, Label>;
  dimensions?: Array<{ k: string; name: string }>;
  composite?: string;
}

export interface Capability extends CapabilityFile {
  dir: string;
  datasetRoot: string;
  promptsRoot: string;
  datasetDefault: string;
  promptDefault: string;
}

export const CAPABILITY_ROOT = 'bench/capabilities';
export const FALLBACK_CAPABILITY = 'memory';
export const RESULTS_ROOT = 'bench/results';

const ID_RE = /^[\w.-]+$/;

export function capabilityIds(root = CAPABILITY_ROOT): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
    .filter((d) => existsSync(join(root, d.name, 'capability.json')))
    .map((d) => d.name)
    .sort();
}

export function loadCapability(id: string, root = CAPABILITY_ROOT): Capability {
  if (!id || !ID_RE.test(id)) throw new Error(`能力名不合法：${id || '(空)'}`);
  const dir = join(root, id);
  const file = join(dir, 'capability.json');
  if (!existsSync(file)) throw new Error(`没有这个能力：${id}（缺 ${file}）`);
  const meta = JSON.parse(readFileSync(file, 'utf8')) as CapabilityFile;
  return {
    ...meta,
    id,
    dir,
    datasetRoot: join(dir, meta.dataset?.root ?? 'dataset'),
    promptsRoot: join(dir, meta.prompts?.root ?? 'prompts'),
    datasetDefault: meta.dataset?.default ?? '',
    promptDefault: meta.prompts?.default ?? '',
  };
}

export function allCapabilities(root = CAPABILITY_ROOT): Capability[] {
  return capabilityIds(root).map((id) => loadCapability(id, root));
}

/** 默认能力：优先记忆，没有就用第一个 */
export function defaultCapability(root = CAPABILITY_ROOT): Capability {
  const ids = capabilityIds(root);
  if (ids.length === 0) throw new Error(`bench/capabilities 下没有能力，先建一份 capability.json`);
  const id = ids.includes(FALLBACK_CAPABILITY) ? FALLBACK_CAPABILITY : ids[0]!;
  return loadCapability(id, root);
}

/** 从任意路径里认出属于哪个能力：…/capabilities/<id>/… */
export function capabilityOfPath(path: string): string | null {
  const m = path.replace(/\\/g, '/').match(/bench\/capabilities\/([^/]+)\//);
  return m && ID_RE.test(m[1]!) ? m[1]! : null;
}

/**
 * 旧路径回退：
 * 1. 迁移前数据集在 bench/dataset、提示词在 bench/prompts；
 * 2. 迁移后题库曾按版本命名，v2.0 已改为 base。
 * 批次目录里的 dataset.txt 存的是当时的绝对路径，路径失效时按这两层映射重指一次，
 * 否则历史批次在阅读器里取不到金标、看起来像没分。
 */
const DATASET_ALIAS: Record<string, string> = { 'v2.0': 'base', 'v2.0-ling': 'base' };

/** 对目录末段做改名映射：…/dataset/v2.0 → …/dataset/base */
export function aliasDatasetPath(path: string): string {
  if (existsSync(path)) return path;
  const norm = path.replace(/\\/g, '/');
  const segs = norm.split('/');
  const last = segs[segs.length - 1];
  const renamed = DATASET_ALIAS[last ?? ''];
  if (!renamed) return path;
  const alt = norm.slice(0, norm.length - (last ?? '').length) + renamed;
  const out = path.includes('/') || path.includes('\\') ? alt.replace(/\//g, '\\') : alt;
  return existsSync(out) ? out : path;
}

export function remapLegacyPath(path: string): string {
  if (existsSync(path)) return path;
  const norm = path.replace(/\\/g, '/');
  const m = norm.match(/(?:^|\/)bench\/(dataset|prompts)\/(.*)$/);
  let cur = path;
  if (m) {
    const moved = resolve(join(CAPABILITY_ROOT, FALLBACK_CAPABILITY, m[1]!, m[2]!));
    if (existsSync(moved)) cur = moved;
    else {
      // 旧路径 → 能力目录 → 再按改名映射（v2.0 → base）
      const renamed = resolve(join(CAPABILITY_ROOT, FALLBACK_CAPABILITY, m[1]!, aliasSeg(m[2]!)));
      if (existsSync(renamed)) cur = renamed;
    }
  }
  return cur === path ? aliasDatasetPath(path) : cur;
}

/** 只在最后一段做改名：v2.0/x → base/x */
function aliasSeg(rest: string): string {
  const [head, ...tail] = rest.split('/');
  return [DATASET_ALIAS[head ?? ''] ?? head, ...tail].join('/');
}

/** 解析 --dataset：给了就按它，没给用默认能力的默认题库 */
export function resolveDataset(p?: string): { dir: string; capability: string; cap: Capability } {
  if (p && p.trim()) {
    const dir = resolve(p.trim());
    const id = capabilityOfPath(dir) ?? FALLBACK_CAPABILITY;
    return { dir, capability: id, cap: loadCapability(id) };
  }
  const cap = defaultCapability();
  if (!cap.datasetDefault) throw new Error(`能力 ${cap.id} 没有声明默认题库（capability.json 的 dataset.default）`);
  return { dir: resolve(join(cap.datasetRoot, cap.datasetDefault)), capability: cap.id, cap };
}

/** 解析 --prompt：给了就按它，没给用该能力的默认提示词 */
export function resolvePrompt(p: string | undefined, cap: Capability): string {
  if (p && p.trim()) return resolve(p.trim());
  if (!cap.promptDefault) throw new Error(`能力 ${cap.id} 没有声明默认提示词（capability.json 的 prompts.default）`);
  return resolve(join(cap.promptsRoot, cap.promptDefault));
}

/** 某能力的批次根：bench/results/<id> */
export function resultsRootOf(capability: string, base = RESULTS_ROOT): string {
  return join(base, capability);
}

export interface BatchEntry {
  /** 批次目录名（批次__系统） */
  name: string;
  dir: string;
  capability: string;
  /** 迁移前平铺在 bench/results 下的批次 */
  legacy: boolean;
}

/** 一个目录像不像批次：有 judged、records 或 pipeline.json */
function looksLikeBatch(dir: string): boolean {
  return ['judged', 'records', 'pipeline.json'].some((f) => existsSync(join(dir, f)));
}

/**
 * 扫结果目录：既有新的 <capability>/<批次> 两层，也有迁移前平铺的一层。
 * 平铺批次的归属由它自己 dataset.txt 指向哪份题库决定，认不出来算默认能力。
 */
export function listBatches(resultsRoot = RESULTS_ROOT): BatchEntry[] {
  if (!existsSync(resultsRoot)) return [];
  const out: BatchEntry[] = [];
  const caps = new Set(capabilityIds());
  for (const d of readdirSync(resultsRoot, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('_') || d.name.startsWith('.')) continue;
    const dir = join(resultsRoot, d.name);
    if (caps.has(d.name)) {
      for (const sub of readdirSync(dir, { withFileTypes: true })) {
        if (!sub.isDirectory() || sub.name.startsWith('_') || sub.name.startsWith('.')) continue;
        const subDir = join(dir, sub.name);
        if (!looksLikeBatch(subDir)) continue;
        out.push({ name: sub.name, dir: subDir, capability: d.name, legacy: false });
      }
      continue;
    }
    if (!looksLikeBatch(dir)) continue;
    out.push({ name: d.name, dir, capability: capabilityOfBatch(dir), legacy: true });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 批次自带的 dataset.txt：失效的旧路径按 memory 重指，认不出能力就算默认能力 */
export function datasetOfBatch(batchDir: string, fallback?: string): string {
  const p = join(batchDir, 'dataset.txt');
  const raw = existsSync(p) ? readFileSync(p, 'utf8').trim() : '';
  if (raw) return remapLegacyPath(resolve(raw));
  return fallback ? resolve(fallback) : '';
}

export function capabilityOfBatch(batchDir: string): string {
  const ds = datasetOfBatch(batchDir);
  return (ds && capabilityOfPath(ds)) || FALLBACK_CAPABILITY;
}

/** 能力目录的展示名：给页面和报告用 */
export function capLabel(capability: string): string {
  try {
    return loadCapability(capability).title;
  } catch {
    return capability;
  }
}

/** 题库展示名：capability.json 里给了 titles 就按它，没给就退回目录名 */
export function datasetLabel(capability: string, name: string): string {
  try {
    const titles = loadCapability(capability).dataset?.titles ?? {};
    return titles[name] ?? name;
  } catch {
    return name;
  }
}

/** 目录名归一：历史批次记的是 v2.0，现在这份叫 base，比对与显示都要先归一 */
export function normalizeDatasetName(name: string): string {
  return DATASET_ALIAS[name] ?? name;
}

export function dirName(path: string): string {
  return basename(path) || dirname(path);
}
