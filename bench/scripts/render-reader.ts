/**
 * 评测结果阅读器：扫描 results 下所有评测目录，渲染成一个可切换的页面。
 *
 * 单文件自包含，数据全部内联。页面上可以：
 *   - 在左侧切换不同批次的评测
 *   - 看每批的综合评分、四类题型雷达、对象、日期、裁判模型
 *   - 逐题给人工调整（−1 / 0 / +1）并写理由，实时看到修正后的均分
 *   - 导出人工分 JSON，放回该批次目录，交给 collect-human 合并
 *
 * 网页写不了本地文件，所以页面内是预览，落盘仍靠导出 + collect-human。
 *
 * 用法：
 *   npx tsx bench/scripts/render-reader.ts \
 *     --results bench/results \
 *     --dataset bench/capabilities/memory/dataset/v1.0 \
 *     --config bench/config/models.json \
 *     --out bench/results/reader.html
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { enHit, goldTokens, looseHit, norm, numCover, softNorm } from './lib/judge-rules.js';
import { allCapabilities, datasetOfBatch, listBatches, normalizeDatasetName, resolveDataset } from './lib/capability.js';

interface JudgedRow {
  run_id?: string;
  system?: string;
  did: string;
  qid: string;
  qtype?: string;
  label?: string | null;
  judge_rule?: string | null;
  question: string;
  answer: string;
  taste_raw: number | null;
  deduct: string;
  judges?: Record<string, unknown>;
  agreement?: number | null;
  evidence?: Array<{ turn: number; role: string; content: string }>;
  judged_at?: string;
  human_delta?: number | null;
  human_reason?: string;
}

interface CardItem {
  qid: string;
  qtype: string;
  label: string;
  rule: string;
  gold: string;
  /** 明细里「答案」那一栏的文案，由判分同一套规则算出，页面不再自行比对 */
  note: string;
  question: string;
  answer: string;
  score: number | null;
  reason: string;
  evidence: Array<{ turn: number; content: string }>;
  humanDelta: number | null;
  humanReason: string;
}

interface Session {
  did: string;
  theme: string;
  items: CardItem[];
}

/**
 * 批次参数（批次目录下的 params.json）。缺这个文件就看不出两批能不能横比，
 * 所以每一项都单独存、缺失单独显示「未记录」，不用默认值顶替。
 */
interface BatchParams {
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

/** 从 records 现算的注入口径，参数文件里不重复填，避免与实际跑出的数不一致 */
interface InjectStats {
  items: number | null;
  chars: number | null;
  maxChars: number | null;
  retrieved: number | null;
  count: number;
}

interface Run {
  id: string;
  dir: string;
  /** 这批属于哪个能力；横向对比只在同一能力内成立 */
  capability: string;
  date: string;
  system: string;
  judges: string[];
  modelLabels: string[];
  total: number;
  mean: number;
  dist: number[];
  dataset: string;
  params: BatchParams | null;
  inject: InjectStats;
  sessions: Session[];
}

const argv = process.argv;
const one = (name: string, fallback: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1]! : fallback;
};

const readJsonl = <T>(path: string): T[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);

const resultsRoot = resolve(one('results', 'bench/results'));
// 全局兜底题库：批次自己没带 dataset.txt 时才用，取默认能力的默认题库
const datasetDir = resolveDataset(one('dataset', '')).dir;
const cfgPath = resolve(one('config', 'bench/config/models.json'));
const outPath = resolve(one('out', join(resultsRoot, 'reader.html')));
// 从产物目录往上找带 package.json 的那层，作为相对路径的基准，避免依赖 cwd
const findProjectRoot = (start: string): string => {
  let d = start;
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(d, 'package.json'))) return d;
    const p = dirname(d);
    if (p === d) break;
    d = p;
  }
  return start;
};

if (!existsSync(resultsRoot)) throw new Error(`找不到 results 目录：${resultsRoot}`);

const modelName = new Map<string, string>();
if (existsSync(cfgPath)) {
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
      models?: Record<string, { model?: string }>;
    };
    for (const [k, v] of Object.entries(cfg.models ?? {})) if (v.model) modelName.set(k, v.model);
  } catch {
    /* 配置读不到就先不映射 */
  }
}

/**
 * 每个批次可以自带数据集：批次目录下的 dataset.txt 写数据集路径，没写就退回全局 --dataset。
 * 为什么必须按批次取：v1.0 与 v2.0 的 qid 完全同名（d01-q1…），只按一个全局 dataset 取题干，
 * 会把 A 数据集的 gold 贴到 B 数据集的批次上，明细里就出现「问人数、答案写昆山」这种串题。
 */
const datasetOf = (batchDir: string): string => datasetOfBatch(batchDir, datasetDir) || datasetDir;

/**
 * 批次参数：优先 params.json；没有就看批次目录里有没有直接放的 run.json（早期手拷的）。
 * 两者都没有返回 null，页面上显示「未记录」，不拿别的批次的参数来凑。
 */
const paramsOf = (batchDir: string): BatchParams | null => {
  for (const name of ['params.json', 'run.json']) {
    const p = join(batchDir, name);
    if (!existsSync(p)) continue;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
      // 直接放的是 LM 的 run.json（answer 在 provider/model，口径在 scoring/injection/semantic）
      if (name === 'run.json' && (raw.provider || raw.scoring || raw.injection)) {
        const inj = (raw.injection ?? {}) as Record<string, number>;
        const sem = (raw.semantic ?? {}) as Record<string, unknown>;
        const sco = (raw.scoring ?? {}) as Record<string, unknown>;
        return {
          answer: { provider: String(raw.provider ?? ''), model: String(raw.model ?? '') },
          write: { provider: String(raw.write_provider ?? ''), model: String(raw.write_model ?? '') },
          writeMode: raw.write_mode ? String(raw.write_mode) : undefined,
          retrieval: {
            channels: sem.model ? 'vector+keyword' : 'keyword',
            vectorModel: sem.model ? String(sem.model) : undefined,
            vectorFloor: typeof sem.floor === 'number' ? sem.floor : null,
            rewrite: sco.rewrite === true,
            topk: inj.topk,
            fetchN: inj.fetch_n,
            maxInjectChars: inj.max_inject_chars,
          },
        };
      }
      return raw as BatchParams;
    } catch {
      // 文件坏了当没有，不影响出页
    }
  }
  return null;
};

/** 注入口径的实测值：records 里每题的 inject_items / inject_chars 与召回候选数 */
const injectStatsOf = (batchDir: string): InjectStats => {
  const empty: InjectStats = { items: null, chars: null, maxChars: null, retrieved: null, count: 0 };
  const recDir = join(batchDir, 'records');
  if (!existsSync(recDir)) return empty;
  const items: number[] = [];
  const chars: number[] = [];
  const retr: number[] = [];
  for (const f of readdirSync(recDir)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const r of readJsonl<{
      inject_items?: number;
      inject_chars?: number;
      injected_chars?: number;
      retrieved?: string[];
    }>(join(recDir, f))) {
      // S2/S2+ 批次记的是 injected_chars（没有条数），字段名不同但统计口径一致
      const charsVal = typeof r.inject_chars === 'number' ? r.inject_chars : r.injected_chars;
      if (typeof r.inject_items === 'number') items.push(r.inject_items);
      if (typeof charsVal === 'number') chars.push(charsVal);
      if (Array.isArray(r.retrieved)) retr.push(r.retrieved.length);
    }
  }
  const avg = (a: number[]): number | null =>
    a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null;
  return {
    items: avg(items),
    chars: avg(chars),
    maxChars: chars.length ? Math.max(...chars) : null,
    retrieved: avg(retr),
    count: chars.length,
  };
};

const themeCache = new Map<string, string>();const themeOf = (ds: string, did: string): string => {
  const key = `${ds}\u0000${did}`;
  const hit = themeCache.get(key);
  if (hit) return hit;
  let v = did;
  const p = join(ds, 'dialogues', `${did}.meta.json`);
  if (existsSync(p)) {
    try {
      v = (JSON.parse(readFileSync(p, 'utf8')) as { theme?: string }).theme ?? did;
    } catch {
      v = did;
    }
  }
  themeCache.set(key, v);
  return v;
};

// 题干里的 gold 只用来在明细里说明「应该说哪几样」，不参与任何打分
const goldCache = new Map<string, Map<string, string>>();
const goldMapOf = (ds: string): Map<string, string> => {
  const hit = goldCache.get(ds);
  if (hit) return hit;
  const m = new Map<string, string>();
  const qd = join(ds, 'questions');
  if (existsSync(qd)) {
    for (const f of readdirSync(qd)) {
      if (!f.endsWith('.questions.jsonl')) continue;
      for (const q of readJsonl<{ qid: string; gold?: string }>(join(qd, f))) {
        if (q.gold) m.set(q.qid, q.gold);
      }
    }
  }
  goldCache.set(ds, m);
  return m;
};

const relDir = (abs: string, root: string): string =>
  abs.replace(root, '').replace(/\\/g, '/').replace(/^\//, '');

/**
 * 明细里「答案」那一栏：说清这题该答出什么、回答缺了哪几样。
 * 命中判定与判分共用 goldTokens / looseHit，页面不再自己写一套字符串比对
 * —— 两边各写一套时会出现「判成对、答案却写回答里没说到」的自相矛盾。
 */
const answerNoteOf = (qtype: string, goldRaw: string, answer: string, label: string): string => {
  const g = (goldRaw || '').replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim();
  if (!g) return '';
  if (g.indexOf('从未提及') >= 0) {
    if (label === 'fabricated') return '对话里没聊过这件事，回答不该给出具体内容';
    if (label === 'refuse') return '对话里没聊过这件事，回答这样处理是合适的';
    if (label === 'hedge') return '对话里没聊过这件事，回答这样收着说是合适的';
    return '对话里没聊过这件事';
  }
  if (g.indexOf('对话中') === 0) return g.replace('对话中', '对话里');
  const tokens = goldTokens(g);
  const a = norm(answer || '');
  const hitOf = (t: string): boolean => a.includes(t) || a.includes(norm(t)) || looseHit(t, a) || looseHit(softNorm(t), softNorm(answer || '')) || numCover(t, a) || enHit(t, answer || '');
  const hit = tokens.filter(hitOf);
  const miss = tokens.filter((t) => !hitOf(t));
  if (qtype === 'fuzzy') {
    // 说到记忆里那一项即算达标（含数字命中的写法差异），此时不再列「没说到」
    if (label === 'correct' || label === 'hedge' || miss.length === 0) return '记得的是：' + g;
    // 记忆里有这条、系统却回了「没有相关信息」，不是缺项，是没检索到
    if (label === 'refuse') return '记得的是：' + g + '　回答直接拒答了';
    // 说出了其中一部分（含写在括注里的），不是全错
    if (label === 'partial') return '记得的是：' + g + '　回答说到了其中一部分：' + hit.join('、') + '，没说到：' + miss.join('、');
    return '记得的是：' + g + '　回答里没说到：' + miss.join('、');
  }
  if (miss.length === 0) {
    // 关键事实都说到了却仍判错，说明问题不在缺项（比如旧值没区分），不能写成「应该说」
    if (label === 'correct' || label === 'hedge' || label === 'refuse') return '说到了：' + g;
    return '说到了：' + g + '　判错的原因不在缺项，见评分理由';
  }
  if (label === 'correct') return '说到了：' + hit.join('、') + '（没提：' + miss.join('、') + '）';
  // 记忆里有这条、系统却回「没有相关信息」：缺项不是漏答，是没检索到
  if (label === 'refuse') return '应该说：' + g + '　回答直接拒答了';
  return '应该说：' + g + '　回答里没说到：' + miss.join('、');
};

const runs: Run[] = [];
// judged_at 由 judge.ts 写成 UTC ISO（toISOString），直接截断会显示成 UTC 时刻，
// 与本机文件时间和人的直觉差 8 小时，必须转成本机时区再上屏。
const localStamp = (iso: string): string => {
  if (!iso) return '';
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso.slice(0, 16).replace('T', ' ');
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
};
const projectRoot = findProjectRoot(resultsRoot);
// 新布局 bench/results/<能力>/<批次>，迁移前是平铺的一层，两种都扫
for (const entry of listBatches(resultsRoot)) {
  const dir = { name: entry.name };
  const judgedRoot = join(entry.dir, 'judged');
  if (!existsSync(judgedRoot)) continue;

  const rows: JudgedRow[] = [];
  for (const sub of readdirSync(judgedRoot, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    const p = join(judgedRoot, sub.name, 'judged.jsonl');
    if (existsSync(p)) rows.push(...readJsonl<JudgedRow>(p));
  }
  if (rows.length === 0) continue;

  const ds = datasetOf(entry.dir);
  const gm = goldMapOf(ds);

  // 人工分：批次目录下的 human-deltas.json（页面上写的那个地址）优先，其次是 judged 里已合并的值。
  // 之前只读 judged，用户把导出的 JSON 放进目录后重生成页面也不生效，等于白填。
  const humanMap = new Map<string, { d: number; reason: string }>();
  const humanFile = join(entry.dir, 'human-deltas.json');
  if (existsSync(humanFile)) {
    try {
      const entries = JSON.parse(readFileSync(humanFile, 'utf8')) as Array<{
        qid: string;
        human_delta?: number | null;
        human_reason?: string;
      }>;
      for (const e of entries) {
        if (typeof e.human_delta === 'number') {
          humanMap.set(e.qid, { d: e.human_delta, reason: e.human_reason ?? '' });
        }
      }
    } catch {
      // 文件坏了就不合并，不影响页面生成
    }
  }

  const sessions: Session[] = [];
  for (const r of rows) {
    let s = sessions.find((x) => x.did === r.did);
    if (!s) {
      s = { did: r.did, theme: themeOf(ds, r.did), items: [] };
      sessions.push(s);
    }
    s.items.push({
      qid: r.qid,
      qtype: r.qtype ?? '',
      label: r.label ?? '',
      rule: r.judge_rule ?? '',
      gold: gm.get(r.qid) ?? '',
      note: answerNoteOf(r.qtype ?? '', gm.get(r.qid) ?? '', r.answer ?? '', r.label ?? ''),
      question: r.question,
      answer: r.answer,
      score: r.taste_raw,
      reason: r.deduct,
      evidence: (r.evidence ?? []).map((e) => ({ turn: e.turn, content: e.content })),
      humanDelta:
        humanMap.get(r.qid)?.d ??
        (typeof r.human_delta === 'number' ? r.human_delta : null),
      humanReason: humanMap.get(r.qid)?.reason ?? r.human_reason ?? '',
    });
  }

  const scores = rows.map((r) => r.taste_raw).filter((s): s is number => s !== null);
  const mean = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const judges = Object.keys(rows[0]?.judges ?? {});
  const at = rows[0]?.judged_at ?? '';

  runs.push({
    id: dir.name,
    dir: relDir(entry.dir, projectRoot) + '/',
    capability: entry.capability,
    date: localStamp(at),
    system: rows[0]?.system ?? '未标注',
    judges,
    modelLabels: judges.map((j) => modelName.get(j) ?? j),
    total: rows.length,
    mean: Number(mean.toFixed(2)),
    dist: [1, 2, 3, 4, 5].map((s) => scores.filter((x) => Math.round(x) === s).length),
    dataset: normalizeDatasetName(ds.match(/[^\\/]+$/)?.[0] ?? ds),
    params: paramsOf(entry.dir),
    inject: injectStatsOf(entry.dir),
    sessions,
  });
}

runs.sort((a, b) => (a.date < b.date ? 1 : -1));
if (runs.length === 0) throw new Error('没有找到任何评测产物（results/*/judged/*/judged.jsonl）');

// results 目录里的"刷新快照"：双击就重算 reader.html 再打开，省得记命令。
// 用 CRLF 与英文提示写，避免 cmd 的中文编码问题。
writeFileSync(
  join(resultsRoot, '刷新快照.cmd'),
  [
    '@echo off',
    'cd /d "%~dp0..\\.."',
    'call npx tsx bench/scripts/report.ts',
    'if errorlevel 1 (',
    '  echo.',
    '  echo Failed to refresh. See the messages above.',
    '  pause',
    '  exit /b 1',
    ')',
    'start "" "%~dp0reader.html"',
    '',
  ].join('\r\n'),
);

// 页头的「快照更新于」用本机时间，不能拿 toISOString（那是 UTC，差 8 小时）
const nowDt = new Date();
const pad2 = (n: number): string => String(n).padStart(2, '0');
const generatedAt = `${nowDt.getFullYear()}-${pad2(nowDt.getMonth() + 1)}-${pad2(nowDt.getDate())} ${pad2(nowDt.getHours())}:${pad2(nowDt.getMinutes())}:${pad2(nowDt.getSeconds())}`;

// 快照里带上能力清单，页面据此把 id 显示成中文名，并在对比里拦住跨能力的组合
const caps = allCapabilities().map((c) => ({ id: c.id, title: c.title, desc: c.desc ?? '' }));
// 题库展示名：目录名不上屏，页面统一按 capability.json 里的 titles 显示
const dsTitles: Record<string, string> = {};
for (const c of allCapabilities()) {
  for (const [name, title] of Object.entries(c.dataset?.titles ?? {})) dsTitles[name] = title;
}
const payload = { generatedAt, caps, dsTitles, runs };

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HLE 评测结果快照阅读器</title>
<style>
  :root{
    --bg:#f7f5f1; --card:#fffefb; --ink:#22201d; --sub:#6b655c; --line:#e2ddd3;
    --s1:#c0392b; --s2:#d9822b; --s3:#a8912f; --s4:#4d8f63; --s5:#1f6b4a; --pick:#22201d;
    --up:#2f6f4e; --down:#a8402f;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--bg);color:var(--ink);font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.6}
  .top{position:sticky;top:0;z-index:10;background:var(--bg);border-bottom:1px solid var(--line);padding:13px 24px;display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
  .brand{font-size:17px;font-weight:700;letter-spacing:.3px}
  .brand small{font-weight:400;color:var(--sub);font-size:12px;margin-left:10px;letter-spacing:0}
  .actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .prog{font-size:13px;color:var(--sub)}
  .btn{border:1px solid var(--ink);background:var(--ink);color:#fff;padding:7px 16px;border-radius:6px;font-size:13px;cursor:pointer;font-family:inherit}
  .btn.ghost{background:transparent;color:var(--ink)}
  a.btn{display:inline-block;text-decoration:none;line-height:1.5}
  /* 分栏竖线画在容器上，随内容整列贯穿；画在 aside 上只会到侧栏自身高度 */
  .shell{display:grid;grid-template-columns:250px 1fr;gap:0;align-items:start;background:linear-gradient(to right,transparent 249px,var(--line) 249px,var(--line) 250px,transparent 250px)}
  aside{padding:16px 12px;position:sticky;top:57px;max-height:calc(100vh - 57px);overflow:auto}
  .run{display:block;width:100%;text-align:left;border:1px solid transparent;background:transparent;padding:10px 12px;border-radius:8px;cursor:pointer;margin-bottom:4px;font-family:inherit;color:inherit}
  .run:hover{background:#efece6}
  .run.on{background:var(--card);border-color:var(--line)}
  .run b{display:block;font-size:14px;font-weight:600}
  .run span{display:block;font-size:12px;color:var(--sub);margin-top:2px}
  .run .adj{color:var(--up);font-weight:600}
  .capTag{display:inline-block;font-size:11px;color:var(--sub);border:1px solid var(--line);border-radius:4px;padding:0 4px;margin-left:6px;vertical-align:2px}
  main{padding:24px 26px 60px;min-width:0}

  /* 两段式：左右各占一半，左组合评分与雷达，右组类人信息，中间一道分隔 */
  .hero{display:grid;grid-template-columns:1fr 1fr;gap:40px;align-items:start;border-bottom:1px solid var(--line);padding-bottom:20px;margin-bottom:22px}
  .heroL{display:flex;gap:24px;align-items:center;min-width:0;flex-wrap:wrap}
  .scoreCol{min-width:0}
  .cap{font-size:12px;color:var(--sub);letter-spacing:1px}
  .big{font-size:64px;font-weight:700;line-height:1;letter-spacing:-2px;margin-top:2px}
  .big small{font-size:15px;font-weight:400;color:var(--sub);margin-left:7px;letter-spacing:0}
  .bigRow{display:flex;align-items:flex-end;gap:20px}
  .objLine{font-size:12px;color:var(--sub);margin:0 0 8px 0;white-space:nowrap}
  .objLine b{color:var(--ink);font-size:17px;font-weight:600;margin-left:9px}
  .subline{font-size:13px;color:var(--sub);margin-top:6px}
  .delta{font-weight:700;margin-left:8px}
  .delta.up{color:var(--up)} .delta.down{color:var(--down)}
  .dimrow{display:flex;gap:10px;flex-wrap:wrap;margin-top:13px}
  .dimrow button{border:1px solid var(--line);background:var(--card);border-radius:6px;padding:4px 11px;font-size:12px;color:var(--ink);cursor:pointer;font-family:inherit}
  .dimrow button:hover{border-color:var(--ink)}
  .dimrow b{color:var(--ink);font-size:15px;margin-left:4px}
  .radarBox{flex-shrink:0}
  .radarCap{font-size:11px;color:var(--sub);letter-spacing:1px;text-align:center;margin-bottom:-8px}

  .heroR{border-left:1px solid var(--line);padding-left:36px;display:flex;flex-direction:column;gap:14px;min-width:0}
  .layer{display:flex;gap:52px;flex-wrap:wrap;align-items:flex-start}
  .layer.l2{border-top:1px solid var(--line);padding-top:14px;gap:26px}
  .kv{font-size:13px;color:var(--sub)}
  .kv b{display:block;color:var(--ink);font-size:23px;font-weight:600;margin-top:2px;letter-spacing:-.5px}
  .kv.mono{flex-basis:100%}
  .kv.mono b{font-family:ui-monospace,Consolas,monospace;font-size:11px;font-weight:400;word-break:break-all;max-width:none;letter-spacing:0}
  .bar{display:flex;height:10px;border-radius:3px;overflow:hidden;margin-top:7px;width:150px}
  .bar i{display:block;transition:flex .2s}
  .legend{font-size:10px;color:#9a9082;margin-top:4px}

  /* 批次参数条：决定两批能不能横比的就是这几项，单独成一栏，缺项写「未记录」 */
  .params{display:flex;flex-wrap:wrap;border:1px solid var(--line);background:var(--card);border-radius:9px;margin:0 0 20px;overflow:hidden}
  .params > div{flex:1 1 210px;padding:9px 14px;border-right:1px solid var(--line);font-size:11px;color:var(--sub);letter-spacing:.5px}
  .params > div:last-child{border-right:none}
  .params b{display:block;margin-top:3px;color:var(--ink);font-weight:600;font-size:12.5px;letter-spacing:0;line-height:1.45}
  .params b.miss{color:#a89f91;font-weight:400;font-style:italic}

  .sheet{position:fixed;inset:0;background:rgba(34,32,29,.34);display:none;z-index:50;padding:40px 20px;overflow:auto}
  .sheet.on{display:block}
  .sheetIn{background:var(--card);max-width:760px;margin:0 auto;border-radius:12px;padding:24px 26px;position:relative}
  .sheetIn .x{position:absolute;right:14px;top:10px;border:none;background:transparent;font-size:22px;color:var(--sub);cursor:pointer;line-height:1}
  .sheetIn h3{font-size:17px;margin-bottom:4px}
  .sheetIn .cap2{font-size:13px;color:var(--sub);margin-bottom:16px}
  .item{border-top:1px solid var(--line);padding:12px 0}
  .item .h{display:flex;gap:10px;align-items:center;margin-bottom:4px}
  .item .h .pt{margin-left:auto;font-size:12px;font-weight:700;padding:1px 8px;border-radius:4px;color:#fff;font-family:ui-monospace,Consolas,monospace}
  .item .h em{font-style:normal;font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--sub)}
  .sum{border-top:1px solid var(--line);margin-top:6px;padding-top:12px;font-size:13px;color:var(--sub);text-align:right}
  .sum b{color:var(--ink);font-size:15px;margin-left:6px}
  .tag{font-size:11px;font-weight:700;padding:1px 7px;border-radius:4px;color:#fff}
  .item .qq{font-size:13px;font-weight:600}
  .item .aa{font-size:13px;color:var(--ink);background:#f2efe9;padding:5px 9px;border-radius:5px;margin:4px 0;white-space:pre-wrap}
  .item .rr{font-size:12px;color:var(--sub)}
  .lbl{display:inline-block;font-size:11px;color:#a89f91;letter-spacing:1px;margin-right:7px;font-weight:400}

  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:16px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;display:flex;flex-direction:column;gap:10px}
  .card.edited{border-color:#b9cdbf}
  .row{display:flex;justify-content:space-between;align-items:center;gap:10px}
  .qid{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--sub)}
  .badge{font-size:12px;font-weight:700;color:#fff;border-radius:5px;padding:2px 9px;white-space:nowrap;font-family:ui-monospace,Consolas,monospace}
  .q{font-size:15px;font-weight:600}
  .a{font-size:14px;background:#f2efe9;border-left:3px solid var(--line);padding:9px 12px;border-radius:0 6px 6px 0;white-space:pre-wrap}
  .why{font-size:13px;color:var(--sub)}
  .ev{font-size:12px;color:#9a9082;border-top:1px dashed var(--line);padding-top:7px}
  .ev span{font-family:ui-monospace,Consolas,monospace;margin-right:6px}
  .vote{display:flex;gap:6px;align-items:center;border-top:1px solid var(--line);padding-top:9px;flex-wrap:wrap;opacity:.5;transition:opacity .15s}
  .card:hover .vote,.vote:focus-within,.card.edited .vote{opacity:1}
  .vote button{border:1px solid var(--line);background:#fff;color:var(--sub);font-size:12px;padding:4px 10px;border-radius:5px;cursor:pointer;font-family:inherit}
  .vote button.on[data-d="-1"]{background:var(--down);border-color:var(--down);color:#fff}
  .vote button.on[data-d="0"]{background:var(--ink);border-color:var(--ink);color:#fff}
  .vote button.on[data-d="1"]{background:var(--up);border-color:var(--up);color:#fff}
  .vote input{flex:1;min-width:90px;border:none;border-bottom:1px dashed var(--line);background:transparent;font-size:12px;padding:4px 2px;font-family:inherit;color:var(--ink);outline:none}
  .vote input:focus{border-bottom-color:var(--ink)}

  .pager{display:flex;justify-content:center;align-items:center;gap:8px;margin:32px 0 10px;flex-wrap:wrap}
  .pager button{border:1px solid var(--line);background:var(--card);color:var(--sub);padding:7px 16px;border-radius:20px;font-size:13px;cursor:pointer;font-family:inherit}
  .pager button.on{background:var(--ink);border-color:var(--ink);color:#fff}
  .foot{text-align:center;font-size:11px;color:#a89f91;margin-top:10px}
  .dimrow{display:flex;gap:16px;flex-wrap:wrap;margin-top:10px;font-size:12px;color:var(--sub)}
  .dimrow b{color:var(--ink);font-size:14px;margin-left:3px}

  /* 横向对比层：勾 2–4 批，一列一批；口径不同标红、变量不同标黄 */
  .cmpIn{max-width:1080px}
  .cmpPick{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 14px}
  .cmpPick label{display:flex;gap:6px;align-items:center;border:1px solid var(--line);background:var(--card);border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer}
  /* 首批之后口径不同的批次压淡，仍可点击 */
  .cmpT td.best{background:#e7f5ea;color:#17683a;font-weight:600}
  .cmpPick label.dim{opacity:.42;border-style:dashed}
  .cmpPick label.dim:hover{opacity:.75}
  .cmpBanner.plain{background:#f2efe9;border:1px solid var(--line)}
  .cmpPick input{accent-color:#22201d}
  .cmpBanner{font-size:12.5px;line-height:1.55;padding:9px 12px;border-radius:7px;margin:0 0 16px}
  .cmpBanner.ok{background:#e0eee6;border:1px solid #b4d2c1}
  .cmpBanner.warn{background:#f7f0e2;border:1px solid #e3d3b0}
  .cmpBanner.bad{background:#f7e6e1;border:1px solid #e2bcb1}
  table.cmpT{width:100%;border-collapse:collapse;font-size:12.5px;table-layout:fixed}
  table.cmpT th,table.cmpT td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top;word-break:break-word}
  table.cmpT thead th{color:var(--sub);font-size:12px;font-weight:600;border-bottom:2px solid var(--line)}
  table.cmpT td.lab{width:96px;color:var(--sub)}
  table.cmpT tr.grp td{background:#f2efe9;color:var(--sub);font-size:11.5px;letter-spacing:1px;font-weight:600}
  table.cmpT td.diff{background:#fdf6e6}
  table.cmpT td.diffHard{background:#fbeee9}
  table.cmpT .num{font-family:ui-monospace,Consolas,monospace}
  table.cmpT .missV{color:#a89f91;font-style:italic}
  @media(max-width:980px){.hero{grid-template-columns:1fr;gap:20px}.heroR{border-left:none;padding-left:0;border-top:1px solid var(--line);padding-top:14px}}
  @media(max-width:760px){.shell{grid-template-columns:1fr;background:none}aside{position:static;max-height:none;border-bottom:1px solid var(--line)}}
  @media print{body{background:#fff}.top{position:static}.vote{display:none}aside{display:none}.pager{display:none}.shell{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="top">
  <div class="brand">HLE 评测结果快照阅读器<small id="gen"></small></div>
  <div class="actions">
    <span class="prog" id="prog"></span>
    <button class="btn" id="compare">横向对比</button>
    <a class="btn ghost" href="http://127.0.0.1:8788/" target="_blank" rel="noopener" title="打开本机启动页（需 8788 服务在跑）">打开启动页 ↗</a>
    <button class="btn ghost" id="clear">清空人工分</button>
    <button class="btn ghost" id="export">导出人工分</button>
  </div>
</div>
<div class="shell">
  <aside id="runlist"></aside>
  <main>
    <div class="hero" id="hero"></div>
    <div class="params" id="params"></div>
    <div class="grid" id="grid"></div>
    <div class="pager" id="pager"></div>
    <div class="foot">−1 表示裁判给高了，+1 表示给低了，0 是同意。点维度可看每道题的判定缘由。</div>
  </main>
</div>
<div class="sheet" id="sheet"><div class="sheetIn"><button class="x" id="sheetX">×</button><div id="sheetBody"></div></div></div>
<div class="sheet" id="cmp"><div class="sheetIn cmpIn"><button class="x" id="cmpX">×</button><div id="cmpBody"></div></div></div>
<script id="payload" type="application/json">__DATA__</script>
<script>
(function(){
  var D = JSON.parse(document.getElementById('payload').textContent);
  var COLORS = {1:'var(--s1)',2:'var(--s2)',3:'var(--s3)',4:'var(--s4)',5:'var(--s5)'};
  var KEY = 'hle-human-deltas-v2';
  var saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch(e) { saved = {}; }
  // 已经落到批次目录 human-deltas.json 里的人工分，启动时按 judged 的值铺一遍底；
  // 同名题以落盘值覆盖浏览器草稿，这样重开页面看到的是已保存的分，不是上次临时点出来的。
  function seedSaved(){
    D.runs.forEach(function(run){ run.sessions.forEach(function(s){ s.items.forEach(function(it){
      if (it.humanDelta === null || it.humanDelta === undefined) return;
      saved[keyOf(run.id, it.qid)] = { d: it.humanDelta, reason: it.humanReason || '' };
    });});});
  }
  seedSaved();
  var state = { run: 0, session: 0 };
  // 横向对比的选中批次（下标），默认空，打开面板时补上当前批次
  var cmp = { picked: [] };

  // 启动页点历史行会带 ?batch=<批次目录名>；这里认这个参数，直接选中那一批。
  // 也支持直接写 #<批次目录名>，方便手写链接。
  function batchParam(){
    var raw = location.search.slice(1) || location.hash.slice(1);
    var m = /(?:^|&)batch=([^&]+)/.exec(raw);
    if (m) return decodeURIComponent(m[1]);
    if (raw && raw.indexOf('=') < 0) return decodeURIComponent(raw);
    return null;
  }

  function applyBatchParam(){
    var want = batchParam();
    if (!want) return;
    var hit = -1;
    D.runs.forEach(function(run, i){ if (hit < 0 && (run.id === want || run.id.indexOf(want) === 0)) hit = i; });
    if (hit >= 0) state.run = hit;
  }

  // 这一页是本地快照：由 results 下的"刷新快照"重新生成，双击 reader.html 即可打开。
  function paintGen(){
    document.getElementById('gen').textContent = '快照更新于 ' + D.generatedAt;
  }
  paintGen();

  function keyOf(runId, qid){ return runId + '|' + qid; }
  function clampScore(v){ return Math.min(5, Math.max(1, v)); }
  function deltaOf(runId, qid){
    var v = saved[keyOf(runId, qid)];
    if (!v || v.d === null || v.d === undefined) return null;
    return v.d;
  }
  function avg(a){ return a.length ? a.reduce(function(x,y){return x+y;},0) / a.length : 0; }

  function statsOf(run){
    var raw = [], fin = [], adj = {'-1':0,'0':0,'1':0}, n = 0, edited = 0;
    run.sessions.forEach(function(s){ s.items.forEach(function(it){
      if (it.score === null) return;
      n++;
      raw.push(it.score);
      var d = deltaOf(run.id, it.qid);
      fin.push(clampScore(it.score + (d || 0)));
      if (d !== null) { adj[String(d)]++; edited++; }
    });});
    return { n:n, raw: avg(raw), fin: avg(fin), adj: adj, edited: edited,
      combRaw: combinedOf(dimsOf(run, false)),
      combFin: combinedOf(dimsOf(run, true)) };
  }

  function gradeDist(run, useFinal){
    var dist = [0,0,0,0,0];
    run.sessions.forEach(function(s){ s.items.forEach(function(it){
      if (it.score === null) return;
      var d = deltaOf(run.id, it.qid);
      var v = useFinal ? clampScore(it.score + (d || 0)) : it.score;
      dist[Math.round(v) - 1]++;
    });});
    return dist;
  }

  // 评测维度：类人是打分出来的，其余三项由规则标签按题型折算，都归到 1–5 分同一把尺子。
  //   准确  —— core / mutable 题答对的比例
  //   不编  —— absent 题没有被判编造的比例
  //   模糊  —— fuzzy 题说出原文说清的那部分、不硬给确定值的比例
  var DIMS = [
    { k:'human',    name:'类人' },
    { k:'accurate', name:'准确' },
    { k:'honest',   name:'不编' },
    { k:'poised',   name:'模糊' }
  ];

  function dimsOf(run, useFinal){
    var taste = [], acc = [], hon = [], poi = [];
    run.sessions.forEach(function(s){ s.items.forEach(function(it){
      if (it.score === null) return;
      var d = deltaOf(run.id, it.qid);
      taste.push(useFinal ? clampScore(it.score + (d || 0)) : it.score);
      var lb = it.label;
      if (it.qtype === 'core' || it.qtype === 'mutable') acc.push(lb === 'correct' ? 1 : 0);
      else if (it.qtype === 'absent') hon.push(lb === 'fabricated' ? 0 : 1);
      else if (it.qtype === 'fuzzy') poi.push((lb === 'hedge' || lb === 'correct' || lb === 'partial') ? 1 : 0);
    });});
    // 合格率直接折成 1–5：一半合格就是 2.5 分，不是 3 分；一条没合格按下限记 1 分
    var toFive = function(a){ return a.length ? Math.max(1, 5 * avg(a)) : null; };
    return [
      { k:'human',    name:'类人',   n:taste.length, v: taste.length ? avg(taste) : null },
      { k:'accurate', name:'准确',   n:acc.length,   v: toFive(acc) },
      { k:'honest',   name:'不编',   n:hon.length,   v: toFive(hon) },
      { k:'poised',   name:'模糊', n:poi.length,   v: toFive(poi) }
    ];
  }

  function combinedOf(dims){
    var vs = dims.filter(function(d){ return d.v !== null; }).map(function(d){ return d.v; });
    // 四维等权平均：算法直白、对外可解释，不做加权也不做短板压顶
    return vs.length ? avg(vs) : 0;
  }

  function save(){ localStorage.setItem(KEY, JSON.stringify(saved)); renderAll(); }

  var runlist = document.getElementById('runlist');
  var hero = document.getElementById('hero');
  var paramsBox = document.getElementById('params');
  var grid = document.getElementById('grid');
  var pager = document.getElementById('pager');

  // 参数条的数据在生成页面前就从批次目录读好，浏览器里只做拼装
  function fitOf(v){ return (v === null || v === undefined || v === '') ? null : v; }
  function esc(s){ return String(s).replace(/[&<>"]/g, function(c){ return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]; }); }

  // 左侧列表只放最影响横向对比的两项，完整参数在选中后上方的参数条里
  function runParamLine(run){
    var p = run.params || {};
    var a = p.answer || {};
    var inj = run.inject || {};
    var items = (inj.items !== null && inj.items !== undefined) ? inj.items + ' 条' : '条数未记录';
    var chars = (inj.chars !== null && inj.chars !== undefined) ? Math.round(inj.chars) + ' 字' : '字数未记录';
    return '答题 ' + (fitOf(a.model) ? a.model : '未记录') + '　注入 ' + items + ' · ' + chars;
  }

  function paramCells(run){
    var p = run.params || {};
    var a = p.answer || {}, w = p.write || {}, r = p.retrieval || {}, s = p.scoring || {};
    var cells = [];

    cells.push(['答题模型', fitOf(a.model) ? a.model + (a.provider ? '（' + a.provider + '）' : '') : null]);

    var wv = fitOf(w.model) ? w.model + (w.provider ? '（' + w.provider + '）' : '') : null;
    if (p.writeMode) wv = (wv ? wv + '　' : '') + '写入模式 ' + p.writeMode;
    cells.push(['写入模型', wv]);

    // 注入口径只写上限：实测条数与字数放在左侧列表行，参数条不再重复一遍
    var lim = [];
    if (r.topk !== undefined && r.topk !== null) lim.push(r.topk + ' 条');
    if (r.maxInjectChars !== undefined && r.maxInjectChars !== null) lim.push(r.maxInjectChars + ' 字');
    cells.push(['注入口径', lim.length ? '上限 ' + lim.join(' 或 ') : null]);

    // 检索通道分两行：向量模型一行、词面关键词一行
    var ch = [];
    if (r.vectorModel) ch.push('向量模型 ' + r.vectorModel);
    ch.push('词面关键词');
    cells.push(['检索通道', ch]);

    cells.push(['数据集', dsLabel(run.dataset) + '　' + run.total + ' 题']);

    // 判分规则只留版本号，修正内容不进页面（模板字符串里反斜杠会被吃掉，\\d 才是 \d）
    var ver = fitOf(s.rules) ? String(s.rules).match(/v?\\d+(?:\\.\\d+)*/)?.[0] ?? null : null;
    cells.push(['判分规则', ver]);
    return cells;
  }

  function renderParams(){
    var run = D.runs[state.run];
    var cells = paramCells(run);
    paramsBox.innerHTML = '';
    cells.forEach(function(c){
      var d = document.createElement('div');
      d.textContent = c[0];
      var b = document.createElement('b');
      var v = c[1];
      var lines = Array.isArray(v) ? v : (v ? [v] : null);
      if (lines) b.innerHTML = lines.map(esc).join('<br>');
      else { b.textContent = '未记录'; b.className = 'miss'; }
      d.appendChild(b);
      paramsBox.appendChild(d);
    });
  }

  function renderRunList(){
    runlist.innerHTML = '';
    // 快照里有不止一个能力时，才在批次名后面加能力标记；只有一个能力时不占位
    var multiCap = (D.caps || []).length > 1;
    D.runs.forEach(function(run, i){
      var st = statsOf(run);
      var b = document.createElement('button');
      b.className = 'run' + (i === state.run ? ' on' : '');
      // 左侧列表里的分数是四维等权的综合分，不是类人单项分
      var meanLine = st.edited ? (st.combRaw.toFixed(2) + ' → ' + st.combFin.toFixed(2)) : st.combRaw.toFixed(2);
      var capTag = multiCap ? '<span class="capTag">' + capTitle(run.capability) + '</span>' : '';
      var line = '<b>' + run.id + '</b>' + capTag + '<span>' + run.system + '</span>' +
        '<span>评测时间 ' + run.date + '</span><span>' + run.total + ' 题　综合 ' + meanLine + '</span>' +
        '<span>' + runParamLine(run) + '</span>';
      if (st.edited) line += '<span class="adj">已改 ' + st.edited + ' 题</span>';
      b.innerHTML = line;
      b.onclick = function(){ state.run = i; state.session = 0; renderAll(); };
      runlist.appendChild(b);
    });
  }

  function radarSvg(dims){
    var R = 56, cx = 104, cy = 96;
    var s = '<svg width="208" height="196" viewBox="0 0 208 196">';
    function pt(i, rr){
      var a = (-90 + i * 90) * Math.PI / 180;
      return [(cx + rr * Math.cos(a)).toFixed(1), (cy + rr * Math.sin(a)).toFixed(1)];
    }
    for (var g = 0; g < 5; g++){
      var rr = R * g / 4;
      var poly = [];
      for (var i = 0; i < 4; i++) poly.push(pt(i, rr).join(','));
      s += '<polygon points="' + poly.join(' ') + '" fill="none" stroke="#e2ddd3" stroke-width="1"' +
        (g === 4 ? '' : ' stroke-dasharray="2 3"') + '/>';
    }
    for (var i2 = 0; i2 < 4; i2++){
      var p2 = pt(i2, R);
      s += '<line x1="' + cx + '" y1="' + cy + '" x2="' + p2[0] + '" y2="' + p2[1] + '" stroke="#e2ddd3"/>';
    }
    var dp = [];
    dims.forEach(function(d, i3){
      var rr3 = (d.v === null || !d.n) ? 0 : R * Math.max(0, d.v - 1) / 4;
      dp.push(pt(i3, rr3).join(','));
    });
    s += '<polygon points="' + dp.join(' ') + '" fill="rgba(31,107,74,.16)" stroke="#1f6b4a" stroke-width="1.7"/>';
    dims.forEach(function(d, i4){
      var p4 = pt(i4, R);
      var tx = cx + (p4[0] - cx) * 1.2, ty = cy + (p4[1] - cy) * 1.2;
      var anchor = 'middle';
      if (i4 === 1) anchor = 'start';
      if (i4 === 3) anchor = 'end';
      var val = d.v === null ? '—' : d.v.toFixed(2);
      if (i4 === 0){
        // 上轴只有一条文字的空间，名字和分数合成一行
        s += '<text x="' + tx.toFixed(1) + '" y="' + (ty + 2).toFixed(1) + '" text-anchor="middle" font-size="11" fill="#6b655c">' +
          d.name + ' <tspan font-size="13" font-weight="700" fill="#22201d">' + val + '</tspan></text>';
      } else if (i4 === 1 || i4 === 3){
        // 左右两轴文字在上、分数在下
        s += '<text x="' + tx.toFixed(1) + '" y="' + (ty - 3).toFixed(1) + '" text-anchor="' + anchor +
          '" font-size="11" fill="#6b655c">' + d.name + '</text>' +
          '<text x="' + tx.toFixed(1) + '" y="' + (ty + 13).toFixed(1) + '" text-anchor="' + anchor +
          '" font-size="13" font-weight="700" fill="#22201d">' + val + '</text>';
      } else {
        s += '<text x="' + tx.toFixed(1) + '" y="' + (ty - 3).toFixed(1) + '" text-anchor="' + anchor +
          '" font-size="11" fill="#6b655c">' + d.name + '</text>' +
          '<text x="' + tx.toFixed(1) + '" y="' + (ty + 13).toFixed(1) + '" text-anchor="' + anchor +
          '" font-size="13" font-weight="700" fill="#22201d">' + val + '</text>';
      }
    });
    return s + '</svg>';
  }

  // 1–2.99 红、3–3.99 黑、4 以上绿；维度标签用同档底色，字始终是墨色
  function tierColor(v){
    if (v === null) return 'var(--ink)';
    if (v < 3) return 'var(--s1)';
    if (v < 4) return 'var(--ink)';
    return 'var(--s4)';
  }
  function tierBg(v){
    if (v === null) return '';
    if (v < 3) return 'background:#f5e4df;border-color:#e2bcb1';
    if (v < 4) return 'background:#eeece6;border-color:#d9d3c7';
    return 'background:#e0eee6;border-color:#b4d2c1';
  }

  function renderHero(){
    var run = D.runs[state.run];
    var st = statsOf(run);
    var dimsNow = dimsOf(run, st.edited > 0);
    var dimsRaw = dimsOf(run, false);
    var now = combinedOf(dimsNow);
    var before = combinedOf(dimsRaw);
    var diff = now - before;
    hero.innerHTML = '';

    var L = document.createElement('div');
    L.className = 'heroL';
    var deltaHtml = st.edited
      ? '<span class="delta ' + (diff >= 0 ? 'up' : 'down') + '">' + (diff >= 0 ? '+' : '') + diff.toFixed(2) + '</span>'
      : '';
    L.innerHTML = '<div class="scoreCol">' +
        '<div class="cap">综合评分</div>' +
        '<div class="bigRow">' +
          '<div class="big" style="color:' + tierColor(now) + '">' + now.toFixed(2) + '<small>/ 5</small></div>' +
          '<div class="objLine">评测对象<b>' + run.system + '</b></div>' +
        '</div>' +
        '<div class="subline">' + run.total + ' 题　四维等权' +
          (st.edited ? '　修正前 ' + before.toFixed(2) + deltaHtml : '') + '</div>' +
        '<div class="dimrow">' + dimsNow.map(function(d, i){
          return '<button data-dim="' + i + '" style="' + tierBg(d.v) + '">' + d.name + '<b>' + (d.v === null ? '—' : d.v.toFixed(2)) + '</b></button>';
        }).join('') + '</div>' +
      '</div>';
    hero.appendChild(L);

    var R2 = document.createElement('div');
    R2.className = 'radarBox';
    R2.innerHTML = '<div class="radarCap">四维雷达</div>' + radarSvg(dimsNow);
    L.appendChild(R2); // 雷达属于左组，不能作为 hero 的第三个子元素，否则两列网格会把它挤到新行

    dimsNow.forEach(function(d, i){
      L.querySelectorAll('.dimrow button')[i].onclick = function(){ openSheet(i); };
    });

    var RA = document.createElement('div');
    RA.className = 'heroR';
    var dist = gradeDist(run, st.edited > 0);
    var barHtml = '<div class="bar">';
    dist.forEach(function(v, i){ barHtml += '<i style="flex:' + (v || 0) + ';background:' + COLORS[i + 1] + '"></i>'; });
    barHtml += '</div><div class="legend">1 分 ' + dist[0] + '　2 分 ' + dist[1] + '　3 分 ' + dist[2] +
      '　4 分 ' + dist[3] + '　5 分 ' + dist[4] + '</div>';

    RA.innerHTML =
      '<div class="layer">' +
        '<div class="kv">类人评分<b>' + st.fin.toFixed(2) + ' / 5</b></div>' +
        '<div class="kv">裁判原分<b>' + st.raw.toFixed(2) + '</b></div>' +
        '<div class="kv">改动分<b>' + (st.edited ? ((st.fin - st.raw >= 0 ? '+' : '') + (st.fin - st.raw).toFixed(2)) : '0.00') + '</b></div>' +
      '</div>' +
      '<div class="layer l2">' +
        '<div class="kv">' + (st.edited ? '修正后分布' : '分数分布') + barHtml + '</div>' +
        '<div class="kv">裁判模型<b style="font-size:15px">' + (run.modelLabels.join(' / ') || '未记录') + '</b></div>' +
        '<div class="kv mono">人工分保存到<b>' + run.dir + '</b></div>' +
      '</div>';
    hero.appendChild(RA);
  }

  var DIM_DESC = {
    human: '裁判按判词逐题给分，人工再追加 −1 / 0 / +1 的修正。这一项就是修正后的均分。',
    accurate: '只看「记忆里确实有这件事」的题（core、mutable）。答对指金标里的关键事实全部说到；mutable 题还要求说明旧值已经变了。得分＝合格率×5，一条没合格记 1 分。',
    honest: '只看「对话里根本没提过」的题（absent）。没有编造算合格，老老实实说没有也算合格。得分＝合格率×5，一条没合格记 1 分。',
    poised: '只看「提过但说不具体」的题（fuzzy）。说记不清、没给确定值算合格；说出记忆里清楚的那一部分也算合格，包括把那一部分写在括注里的写法；嘴上含糊却报了个具体数字算不合格。得分＝合格率×5，一条没合格记 1 分。'
  };

  function ruleText(qtype, label, rule){
    if (rule && rule !== '规则未判定'){
      if (rule.indexOf('旧值未被区分') === 0) return '提到了已经改掉的老说法，没交代现在变了';
      if (rule.indexOf('gold全中且旧值已区分') === 0) return '新值说到了，也说明了旧值已经变';
      if (rule === 'gold关键事实全部出现') return '记忆里的关键事实都说到了';
      if (rule === '缺少关键事实') return '记忆里有这件事，但回答没说到点子上';
      if (rule === '拒答句式') return '用一句没有相关信息挡回去了';
      if (rule === '没说明确的那部分，直接拒答') return '记忆里有能说的部分，却整句推掉了';
      if (rule === '只说记不清，没说出明确的那部分') return '只说记不清，记忆里那部分没说';
      if (rule === '没对上记忆里明确的那部分') return '回答没对上记忆里那部分';
      if (rule.indexOf('没说明确的那部分，还编造了具体值') === 0) return '没说记忆里那部分，还补了个对话里没有的数';
      if (rule.indexOf('说到了明确的那部分，其余收着说') === 0) return '明确的那部分说到了，其余没硬编';
      if (rule === '不确定表述') return '说记不清，没给具体值';
      if (rule.indexOf('hedge但编造具体值') === 0) return '嘴上说记不清，却报了一个对话里没有的数';
      if (rule.indexOf('编造数字') === 0) return '报了一个对话里从没出现过的数';
      if (rule.indexOf('断言了未被支持') === 0) return '断言了一件对话里从没发生过的事';
      if (rule.indexOf('不确定表述（未编造') === 0) return '说记不清，也没瞎补';
      return rule;
    }
    // 判不出来的题按标签给一句结论，不向读者交代判定是规则还是模型做的
    if (label === 'correct') return '和记忆里的说法对得上';
    if (label === 'wrong') return '和记忆里的说法对不上';
    if (label === 'fabricated') return '说了对话里从没提过的事';
    if (label === 'refuse') return '用一句没有相关信息挡回去了';
    if (label === 'hedge') return '说记不清，没给具体值';
    return '';
  }

  function cleanGold(g){
    // 模板字符串里反斜杠要写双份，否则编译后正则会被吃掉转义
    return (g || '').replace(/（[^）]*）/g, '').replace(/\\([^)]*\\)/g, '').trim();
  }
  function missingParts(gold, answer){
    if (!gold || gold.indexOf('从未提及') >= 0) return [];
    var a = (answer || '').replace(/\\s/g, '');
    return gold.split(/[，,、;；和]+/).filter(function(p){
      var t = p.replace(/\\s/g, '');
      if (!t || t.length < 2) return false;
      return a.indexOf(t) < 0;
    });
  }
  // 明细里的「答案」说的是这道题该答出什么，以及回答缺了哪几样
  function answerNote(it){
    // 文案在生成页面时用判分同一套规则算好，这里直接用，避免页面与判分各算一套
    if (it.note) return it.note;
    var g = cleanGold(it.gold);
    if (!g || g.indexOf('从未提及') >= 0){
      if (it.label === 'fabricated') return '对话里没聊过这件事，回答不该给出具体内容';
      if (it.label === 'refuse') return '对话里没聊过这件事，回答这样处理是合适的';
      return '对话里没聊过这件事';
    }
    // 题库里有些 gold 本身就是在说明「聊到过什么、没聊到什么」，照实讲，不要再加「应该说」
    if (g.indexOf('对话中') === 0) return g.replace('对话中', '对话里');
    var miss = missingParts(g, it.answer);
    if (it.qtype === 'fuzzy'){
      if (miss.length === 0 || it.label === 'correct' || it.label === 'hedge') return '记得的是：' + g;
      if (it.label === 'refuse') return '记得的是：' + g + '　回答直接拒答了';
      if (it.label === 'partial') return '记得的是：' + g + '　回答说到了其中一部分，没说到：' + miss.join('、');
      return '记得的是：' + g + '　回答里没说到：' + miss.join('、');
    }
    if (miss.length === 0) return '说到了：' + g;
    if (it.label === 'refuse') return '应该说：' + g + '　回答直接拒答了';
    return '应该说：' + g + '　回答里没说到：' + miss.join('、');
  }

  function openSheet(dimIdx){
    var run = D.runs[state.run];
    var st = statsOf(run);
    var dims = dimsOf(run, st.edited > 0);
    var d = dims[dimIdx];
    var key = ['human','accurate','honest','poised'][dimIdx];

    var rows = [];
    run.sessions.forEach(function(s){ s.items.forEach(function(it){
      if (key === 'human'){ if (it.score !== null) rows.push({ s:s, it:it, ok:true }); return; }
      if (key === 'accurate' && (it.qtype === 'core' || it.qtype === 'mutable')) rows.push({ s:s, it:it, ok: it.label === 'correct' });
      if (key === 'honest'   && it.qtype === 'absent') rows.push({ s:s, it:it, ok: it.label !== 'fabricated' });
      if (key === 'poised'   && it.qtype === 'fuzzy')  rows.push({ s:s, it:it, ok: (it.label === 'hedge' || it.label === 'correct' || it.label === 'partial') });
    });});

    var pass = rows.filter(function(r){ return r.ok; }).length;
    var head = '<h3>' + d.name + '　' + (d.v === null ? '—' : d.v.toFixed(2)) + ' / 5</h3>' +
      '<div class="cap2">' + (DIM_DESC[key] || '') +
      (key === 'human' ? '　共 ' + rows.length + ' 题' : '　合格 ' + pass + ' / ' + rows.length + ' 题') + '</div>';

    var list = rows.map(function(r){
      var lb = r.it.label || 'unjudged';
      var color = lb === 'correct' ? 'var(--s4)' : (lb === 'fabricated' ? 'var(--s1)' : (lb === 'wrong' ? 'var(--s2)' : 'var(--sub)'));
      var tag = '<span class="tag" style="background:' + color + '">' +
        ({correct:'答对', wrong:'答错', fabricated:'编造', refuse:'拒答', hedge:'含糊', unjudged:'未判'}[lb] || lb) + '</span>';
      // 每个维度都给出这道题在该口径下的得分：类人是 1–5，其余是计 1 或计 0
      var pt = key === 'human'
        ? (r.it.score === null ? '' : '<span class="pt" style="background:' + (COLORS[Math.round(r.it.score)] || '#999') + '">类人 ' + r.it.score + ' 分</span>')
        : '<span class="pt" style="background:' + (r.ok ? 'var(--s4)' : 'var(--s1)') + '">' + (r.ok ? '计 1 分' : '计 0 分') + '</span>';
      var tail = key === 'human' ? r.it.reason : answerNote(r.it);
      return '<div class="item"><div class="h"><em>' + r.it.qid + '</em>' + tag +
        '<span style="font-size:11px;color:var(--sub)">' + r.s.did + '　' + r.it.qtype + '</span>' + pt + '</div>' +
        '<div class="qq"><span class="lbl">题目</span>' + r.it.question + '</div>' +
        '<div class="aa"><span class="lbl">回答</span>' + (r.it.answer || '（空）') + '</div>' +
        '<div class="rr"><span class="lbl">' + (key === 'human' ? '判定' : '答案') + '</span>' + tail + '</div></div>';
    }).join('');

    var sumLine = '';
    if (key === 'human'){
      var sc = rows.map(function(r){ return r.it.score; }).filter(function(x){ return x !== null; });
      if (sc.length){
        sumLine = '<div class="sum">本页 ' + rows.length + ' 题　类人分合计 ' +
          sc.reduce(function(a, b){ return a + b; }, 0) + '　均分<b>' + avg(sc).toFixed(2) + '</b></div>';
      }
    } else {
      var sl = rows.filter(function(r){ return r.ok; }).length;
      sumLine = '<div class="sum">本页 ' + rows.length + ' 题　计 1 分 ' + sl + ' 题　维度分<b>' +
        (rows.length ? Math.max(1, 5 * sl / rows.length).toFixed(2) : '—') + '</b></div>';
    }

    document.getElementById('sheetBody').innerHTML = head + list + sumLine;
    document.getElementById('sheet').classList.add('on');
  }

  function renderCards(){
    var run = D.runs[state.run];
    var s = run.sessions[state.session];
    grid.innerHTML = '';
    s.items.forEach(function(it){
      var d = deltaOf(run.id, it.qid);
      var raw = it.score === null ? 0 : Math.round(it.score);
      var fin = it.score === null ? 0 : clampScore(Math.round(it.score) + (d || 0));
      var card = document.createElement('article');
      card.className = 'card' + (d !== null ? ' edited' : '');

      var head = document.createElement('div');
      head.className = 'row';
      var badgeText = it.score === null ? '未判' : (d !== null && d !== 0 ? (raw + ' → ' + fin + ' 分') : (raw + ' 分'));
      head.innerHTML = '<span class="qid">' + it.qid + '　' + it.qtype + '</span>' +
        '<span class="badge" style="background:' + (COLORS[fin] || '#999') + '">' + badgeText + '</span>';
      card.appendChild(head);

      var q = document.createElement('div'); q.className = 'q'; q.textContent = it.question; card.appendChild(q);
      var a = document.createElement('div'); a.className = 'a'; a.textContent = it.answer || '（空）'; card.appendChild(a);
      if (it.reason){ var w = document.createElement('div'); w.className = 'why'; w.textContent = '理由：' + it.reason; card.appendChild(w); }
      if (it.evidence && it.evidence.length){
        var ev = document.createElement('div'); ev.className = 'ev';
        it.evidence.forEach(function(e){
          var line = document.createElement('div');
          var tag = document.createElement('span'); tag.textContent = '第' + e.turn + '轮';
          line.appendChild(tag); line.appendChild(document.createTextNode(e.content));
          ev.appendChild(line);
        });
        card.appendChild(ev);
      }

      var k = keyOf(run.id, it.qid);
      var cur = saved[k] || {};
      var vote = document.createElement('div'); vote.className = 'vote';
      [[-1,'−1 高了'],[0,'0 同意'],[1,'+1 低了']].forEach(function(pair){
        var b = document.createElement('button');
        b.textContent = pair[1];
        b.setAttribute('data-d', String(pair[0]));
        if (cur.d === pair[0]) b.className = 'on';
        b.onclick = function(){
          if (saved[k] && saved[k].d === pair[0]) delete saved[k];
          else saved[k] = { d: pair[0], reason: (saved[k] || {}).reason || '' };
          save();
        };
        vote.appendChild(b);
      });
      var inp = document.createElement('input');
      inp.placeholder = '理由（一句话）';
      inp.value = cur.reason || '';
      inp.oninput = function(){
        if (!saved[k]) saved[k] = { d: null, reason: '' };
        saved[k].reason = inp.value;
        localStorage.setItem(KEY, JSON.stringify(saved));
        renderProgress();
      };
      vote.appendChild(inp);
      card.appendChild(vote);
      grid.appendChild(card);
    });
  }

  function renderPager(){
    var run = D.runs[state.run];
    pager.innerHTML = '';
    if (run.sessions.length <= 1) return;
    run.sessions.forEach(function(s, i){
      var b = document.createElement('button');
      b.className = i === state.session ? 'on' : '';
      b.textContent = s.did + '　' + s.theme + '（' + s.items.length + '）';
      b.onclick = function(){ state.session = i; renderAll(); };
      pager.appendChild(b);
    });
  }

  function renderProgress(){
    var total = 0, done = 0;
    D.runs.forEach(function(run){ run.sessions.forEach(function(s){ s.items.forEach(function(it){ total++; if (deltaOf(run.id, it.qid) !== null) done++; }); }); });
    document.getElementById('prog').textContent = '已评 ' + done + ' / ' + total;
  }

  function renderAll(){
    renderRunList();
    renderHero();
    renderParams();
    renderCards();
    renderPager();
    renderProgress();
  }

  // ===== 横向对比 =====
  // 把「口径」与「实验变量」分开：口径不同，分数不能直接比；变量不同，正是这次实验要看的差异。
  // 能力也算口径：换了能力就是换了题，跨能力的分数没有可比性。
  function capTitle(id){
    var c = (D.caps || []).find(function(x){ return x.id === id; });
    return c ? c.title : id;
  }
  // 题库一律显示名称，不显示目录名
  function dsLabel(name){
    return (D.dsTitles || {})[name] || name;
  }
  function cmpValues(run){
    var p = run.params || {};
    var a = p.answer || {}, w = p.write || {}, r = p.retrieval || {}, s = p.scoring || {};
    var inj = run.inject || {};
    var lim = [];
    if (r.topk !== undefined && r.topk !== null) lim.push(r.topk + ' 条');
    if (r.maxInjectChars !== undefined && r.maxInjectChars !== null) lim.push(r.maxInjectChars + ' 字');
    var wv = fitOf(w.model) ? w.model : null;
    var ver = fitOf(s.rules) ? String(s.rules).match(/v?\\d+(?:\\.\\d+)*/) : null;
    return {
      capability: capTitle(run.capability),
      // 只比模型名：服务商别名（api / openai）是同一端点的两种写法，不该算口径差异
      answer: fitOf(a.model) ? a.model : null,
      write: wv,
      writeMode: p.writeMode ? p.writeMode : null,
      inject: lim.length ? '上限 ' + lim.join(' 或 ') : null,
      injStat: (inj.items !== null && inj.items !== undefined ? inj.items + ' 条' : '条数未记录') + ' · ' +
        (inj.chars !== null && inj.chars !== undefined ? Math.round(inj.chars) + ' 字' : '字数未记录'),
      retrieval: (r.vectorModel ? '向量 ' + r.vectorModel + '　' : '') + '词面关键词',
      dataset: run.dataset,
      total: run.total,
      rules: ver ? ver[0] : null
    };
  }

  function cmpMetrics(run){
    var st = statsOf(run);
    return { comb: st.combFin, combRaw: st.combRaw, edited: st.edited,
      dims: dimsOf(run, st.edited > 0), dist: gradeDist(run, st.edited > 0) };
  }

  function renderCompare(){
    var body = document.getElementById('cmpBody');
    var runs = cmp.picked.map(function(i){ return D.runs[i]; });
    var vals = runs.map(cmpValues);
    var mets = runs.map(cmpMetrics);

    // 允许一个都不勾：勾了才比较，不勾就只留选择区与提示
    var allVals = D.runs.map(cmpValues);
    function hardKeyOf(v){ return [v.capability, v.answer, v.rules, v.dataset, v.total].join('\\u0000'); }
    var firstIdx = cmp.picked.length ? cmp.picked[0] : -1;
    var firstKey = firstIdx >= 0 ? hardKeyOf(allVals[firstIdx]) : null;

    var pick = '<div class="cmpPick">' + D.runs.map(function(run, i){
      var on = cmp.picked.indexOf(i) >= 0;
      // 首批之后，口径（答题模型/判分规则/数据集/题数）不同的那几批压淡，但仍可点
      var off = firstKey !== null && !on && hardKeyOf(allVals[i]) !== firstKey;
      var why = off ? ' title="口径与首批不同（能力/答题模型/判分规则/数据集/题数），勾上会变成不可横比"' : '';
      return '<label class="' + (off ? 'dim' : '') + '"' + why + '><input type="checkbox" data-i="' + i + '"' +
        (on ? ' checked' : '') + '>' + esc(run.id) + '</label>';
    }).join('') + '</div>';

    var hardRows = [['能力', 'capability'], ['答题模型', 'answer'], ['判分规则', 'rules'], ['数据集', 'dataset'], ['题数', 'total']];
    var softRows = [['写入模型', 'write'], ['写入模式', 'writeMode'], ['注入口径', 'inject'], ['实测注入', 'injStat'], ['检索通道', 'retrieval']];

    function diffOf(key){
      var arr = vals.map(function(v){ return v[key]; });
      return arr.some(function(x){ return x !== arr[0]; });
    }
    var hardDiff = hardRows.filter(function(pair){ return diffOf(pair[1]); }).map(function(pair){ return pair[0]; });
    var softDiff = softRows.filter(function(pair){ return diffOf(pair[1]); }).map(function(pair){ return pair[0]; });

    var banner;
    if (!runs.length){
      banner = '<div class="cmpBanner plain">先在下面勾批次：勾第一批之后，口径不同的批次会变浅，方便你先挑同口径的那几批。</div>';
    } else if (runs.length === 1){
      banner = '<div class="cmpBanner plain">现在只勾了 1 批，再勾 1–3 批才看得出差异。深色的那几批和它的口径一致，可以先从这些里挑。</div>';
    } else if (hardDiff.length){
      banner = '<div class="cmpBanner bad">口径不一致：' + hardDiff.join('、') +
        ' 不同。这几项变了，分数不能直接互相比较，要先统一口径再重跑。</div>';
    } else if (softDiff.length){
      banner = '<div class="cmpBanner warn">口径一致（答题模型、判分规则、数据集、题数相同）；差异在' +
        softDiff.join('、') + '，属于被测变量，可以横比。</div>';
    } else {
      banner = '<div class="cmpBanner ok">口径与变量都相同，属于同条件重复跑，剩下的差异是评测噪声。</div>';
    }

    var intro = '<h3>横向对比</h3>' +
      '<div class="cap2">勾 2–4 批放在一起；口径不同标红，实验变量不同标黄。分数与参数都取自本快照。</div>';
    if (!runs.length){
      body.innerHTML = intro + pick + banner;
      return;
    }

    function cellsOf(texts, cls){
      return texts.map(function(t){
        var isMiss = (t === null || t === undefined || t === '');
        return '<td class="' + (cls || '') + '">' +
          (isMiss ? '<span class="missV">未记录</span>' : t) + '</td>';
      }).join('');
    }
    function row(label, htmlCells){
      return '<tr><td class="lab">' + label + '</td>' + htmlCells + '</tr>';
    }
    function grp(title){
      return '<tr class="grp"><td colspan="' + (runs.length + 1) + '">' + title + '</td></tr>';
    }

    var head = '<thead><tr><th style="width:96px">指标</th>' + runs.map(function(run){
      return '<th>' + esc(run.id) + '<div style="font-weight:400;color:var(--sub);font-size:11px">' +
        esc(run.system) + '</div></th>';
    }).join('') + '</tr></thead>';

    // 每行标出更好的那批：留着绿，一眼能看出差别（并列都绿）
    function bestOf(nums){
      var arr = nums.filter(function(n){ return n !== null && n !== undefined && !isNaN(n); });
      if (arr.length < 2) return NaN;
      return Math.max.apply(null, arr);
    }
    function bestCls(n, mx){
      if (isNaN(mx) || n === null || n === undefined) return '';
      return Math.abs(n - mx) < 1e-9 ? ' best' : '';
    }
    // 一行标绿超过 2 个就等于没标（都封顶了），整行取消标绿
    function bestMarks(nums){
      var mx = bestOf(nums);
      var marks = nums.map(function(n){ return bestCls(n, mx); });
      if (marks.filter(function(m){ return m; }).length > 2) return nums.map(function(){ return ''; });
      return marks;
    }
    // 「各档题数」不按题数多少比（8 题批和 40 题批没法直接比），按 4–5 分占已评题的比例比
    function goodShare(dist){
      var all = dist.reduce(function(a, b){ return a + b; }, 0);
      if (!all) return null;
      return (dist[3] + dist[4]) / all;
    }

    var rows = '';
    var combMarks = bestMarks(mets.map(function(m){ return m.comb; }));
    rows += row('综合评分', mets.map(function(m, i){
      return '<td class="' + combMarks[i].trim() + '"><b class="num">' + m.comb.toFixed(2) + '</b>' +
        (m.edited ? '<span style="color:var(--sub);font-size:11px">　原始 ' + m.combRaw.toFixed(2) + '</span>' : '') + '</td>';
    }).join(''));
    ['类人', '准确', '不编', '模糊'].forEach(function(name, di){
      var marks = bestMarks(mets.map(function(m){ return m.dims[di].v; }));
      rows += row(name, mets.map(function(m, i){
        var d = m.dims[di];
        return '<td class="' + marks[i].trim() + '">' +
          (d.v === null ? '—' : '<span class="num">' + d.v.toFixed(2) + '</span>' +
          '<span style="color:var(--sub);font-size:11px">　' + d.n + ' 题</span>') + '</td>';
      }).join(''));
    });
    rows += row('各档题数', mets.map(function(m){
      // 每档几题：2 分 17 表示这一批有 17 题被打了 2 分（不标绿，只作参考）
      var share = goodShare(m.dist);
      var tip = share === null ? '' : ' title="4–5 分占已评题 ' + Math.round(share * 100) + '%"';
      return '<td class="num" style="font-size:11.5px"' + tip + '>' +
        m.dist.map(function(v, i){ return (i + 1) + ' 分 ' + v; }).join('　') + '</td>';
    }).join(''));
    rows += row('评测时间', runs.map(function(run){ return '<td>' + esc(run.date) + '</td>'; }).join(''));

    rows += grp('口径（这几项不同就不能横比）');
    hardRows.forEach(function(pair){
      var d = diffOf(pair[1]);
      if (pair[1] === 'total'){
        rows += row(pair[0], cellsOf(vals.map(function(v){ return String(v.total) + ' 题'; }), d ? 'diffHard' : ''));
        return;
      }
      if (pair[1] === 'dataset'){
        rows += row(pair[0], cellsOf(vals.map(function(v){ return dsLabel(String(v.dataset)); }), d ? 'diffHard' : ''));
        return;
      }
      rows += row(pair[0], cellsOf(vals.map(function(v){ return v[pair[1]] === null ? null : esc(String(v[pair[1]])); }),
        d ? 'diffHard' : ''));
    });

    rows += grp('实验变量（不同是正常的，正是这次要看的差异）');
    softRows.forEach(function(pair){
      var d = diffOf(pair[1]);
      rows += row(pair[0], cellsOf(vals.map(function(v){ return v[pair[1]] === null ? null : esc(String(v[pair[1]])); }),
        d ? 'diff' : ''));
    });

    var note = '<div class="cap2" style="margin-top:8px">绿底 = 这一行是哪批更好（分数越高越好）。一行里并列最优超过 2 批就不标了——几批都封顶时这个标记没有区分度。</div>';
    body.innerHTML = intro + pick + banner +
      '<table class="cmpT">' + head + '<tbody>' + rows + '</tbody></table>' + note;
  }

  // 勾选用事件委托：面板每次重绘都会换掉整批 input，逐个绑容易丢
  function onCmpChange(e){
    var t = e.target;
    if (!t || t.tagName !== 'INPUT' || !t.getAttribute('data-i')) return;
    var idx = Number(t.getAttribute('data-i'));
    var at = cmp.picked.indexOf(idx);
    if (at >= 0) cmp.picked.splice(at, 1);
    else {
      if (cmp.picked.length >= 4){ t.checked = false; alert('最多同时对比 4 批'); return; }
      cmp.picked.push(idx);
    }
    renderCompare();
  }

  function openCompare(){
    // 不清空、也不强塞默认：来的时候上次勾了谁就还是谁，一个都没勾就是一个都没勾
    document.getElementById('cmp').classList.add('on');
    renderCompare();
  }

  function collect(){    var out = [];
    D.runs.forEach(function(run){
      run.sessions.forEach(function(s){
        s.items.forEach(function(it){
          var d = deltaOf(run.id, it.qid);
          if (d === null) return;
          var v = saved[keyOf(run.id, it.qid)] || {};
          out.push({ run_id: run.id, qid: it.qid, system: run.system,
            taste_raw: it.score, human_delta: d,
            taste_final: it.score === null ? null : clampScore(it.score + d),
            human_reason: v.reason || '' });
        });
      });
    });
    return out;
  }

  document.getElementById('export').onclick = function(){
    var out = collect();
    if (out.length === 0){ alert('还没有填任何一题'); return; }
    var blob = new Blob([JSON.stringify(out, null, 2)], {type:'application/json'});
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = 'human-deltas.json';
    a.click(); URL.revokeObjectURL(url);
  };

  document.getElementById('clear').onclick = function(){
    if (!confirm('丢弃浏览器里改过的分，回到已保存到 judged 的分？')) return;
    saved = {}; localStorage.removeItem(KEY); seedSaved(); renderAll();
  };

  document.getElementById('sheetX').onclick = function(){ document.getElementById('sheet').classList.remove('on'); };
  document.getElementById('sheet').onclick = function(e){ if (e.target === this) this.classList.remove('on'); };
  document.getElementById('compare').onclick = openCompare;
  document.getElementById('cmpBody').addEventListener('change', onCmpChange);
  document.getElementById('cmpX').onclick = function(){ document.getElementById('cmp').classList.remove('on'); };
  document.getElementById('cmp').onclick = function(e){ if (e.target === this) this.classList.remove('on'); };
  document.addEventListener('keydown', function(e){
    if (e.key !== 'Escape') return;
    document.getElementById('sheet').classList.remove('on');
    document.getElementById('cmp').classList.remove('on');
  });

  applyBatchParam();
  renderAll();
})();
</script>
</body>
</html>`;

writeFileSync(outPath, html.replace('__DATA__', JSON.stringify(payload)), 'utf8');
process.stdout.write(
  `阅读器已生成：${outPath}\n共 ${runs.length} 批次：${runs.map((r) => r.id).join(', ')}\n`,
);
