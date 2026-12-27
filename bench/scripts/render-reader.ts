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
 *     --dataset bench/dataset/v1.0 \
 *     --config bench/config/models.json \
 *     --out bench/results/reader.html
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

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

interface Run {
  id: string;
  dir: string;
  date: string;
  system: string;
  judges: string[];
  modelLabels: string[];
  total: number;
  mean: number;
  dist: number[];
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
const datasetDir = resolve(one('dataset', 'bench/dataset/v1.0'));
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

const themeOf = (did: string): string => {
  const p = join(datasetDir, 'dialogues', `${did}.meta.json`);
  if (!existsSync(p)) return did;
  try {
    return (JSON.parse(readFileSync(p, 'utf8')) as { theme?: string }).theme ?? did;
  } catch {
    return did;
  }
};

const relDir = (abs: string, root: string): string =>
  abs.replace(root, '').replace(/\\/g, '/').replace(/^\//, '');

// 题干里的 gold 只用来在明细里说明「应该说哪几样」，不参与任何打分
const goldMap = new Map<string, string>();
const questionDir = join(datasetDir, 'questions');
if (existsSync(questionDir)) {
  for (const f of readdirSync(questionDir)) {
    if (!f.endsWith('.questions.jsonl')) continue;
    for (const q of readJsonl<{ qid: string; gold?: string }>(join(questionDir, f))) {
      if (q.gold) goldMap.set(q.qid, q.gold);
    }
  }
}

const runs: Run[] = [];
const projectRoot = findProjectRoot(resultsRoot);
for (const dir of readdirSync(resultsRoot, { withFileTypes: true })) {
  if (!dir.isDirectory() || dir.name.startsWith('_') || dir.name.startsWith('.')) continue;
  const judgedRoot = join(resultsRoot, dir.name, 'judged');
  if (!existsSync(judgedRoot)) continue;

  const rows: JudgedRow[] = [];
  for (const sub of readdirSync(judgedRoot, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    const p = join(judgedRoot, sub.name, 'judged.jsonl');
    if (existsSync(p)) rows.push(...readJsonl<JudgedRow>(p));
  }
  if (rows.length === 0) continue;

  // 人工分：批次目录下的 human-deltas.json（页面上写的那个地址）优先，其次是 judged 里已合并的值。
  // 之前只读 judged，用户把导出的 JSON 放进目录后重生成页面也不生效，等于白填。
  const humanMap = new Map<string, { d: number; reason: string }>();
  const humanFile = join(resultsRoot, dir.name, 'human-deltas.json');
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
      s = { did: r.did, theme: themeOf(r.did), items: [] };
      sessions.push(s);
    }
    s.items.push({
      qid: r.qid,
      qtype: r.qtype ?? '',
      label: r.label ?? '',
      rule: r.judge_rule ?? '',
      gold: goldMap.get(r.qid) ?? '',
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
    dir: relDir(join(resultsRoot, dir.name), projectRoot) + '/',
    date: at.slice(0, 16).replace('T', ' '),
    system: rows[0]?.system ?? '未标注',
    judges,
    modelLabels: judges.map((j) => modelName.get(j) ?? j),
    total: rows.length,
    mean: Number(mean.toFixed(2)),
    dist: [1, 2, 3, 4, 5].map((s) => scores.filter((x) => Math.round(x) === s).length),
    sessions,
  });
}

runs.sort((a, b) => (a.date < b.date ? 1 : -1));
if (runs.length === 0) throw new Error('没有找到任何评测产物（results/*/judged/*/judged.jsonl）');

// 页面要能直接读本地目录重算，就得有它拿不到的两样东西：金标和裁判模型的可读名。
// 判分记录里不含 gold，模型名在配置里，所以单独落一份 meta.json 放在批次同级。
writeFileSync(
  join(resultsRoot, 'meta.json'),
  JSON.stringify({ gold: Object.fromEntries(goldMap), modelNames: Object.fromEntries(modelName) }, null, 2) + '\n',
);

const payload = { generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '), runs };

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
  .refresh{margin-left:10px;font-size:12px;padding:2px 9px;border:1px solid var(--line);background:none;color:var(--sub);border-radius:11px;cursor:pointer;font-family:inherit;letter-spacing:0}
  .refresh:hover{color:var(--ink);border-color:var(--ink)}
  .refresh[disabled]{opacity:.5;cursor:default}
  .rferr{margin-left:8px;font-size:11px;color:#b3423a;letter-spacing:0}
  .refresh.on{border-color:var(--ink);color:var(--ink);font-weight:600}
  .actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .prog{font-size:13px;color:var(--sub)}
  .btn{border:1px solid var(--ink);background:var(--ink);color:#fff;padding:7px 16px;border-radius:6px;font-size:13px;cursor:pointer;font-family:inherit}
  .btn.ghost{background:transparent;color:var(--ink)}
  /* 分栏竖线画在容器上，随内容整列贯穿；画在 aside 上只会到侧栏自身高度 */
  .shell{display:grid;grid-template-columns:250px 1fr;gap:0;align-items:start;background:linear-gradient(to right,transparent 249px,var(--line) 249px,var(--line) 250px,transparent 250px)}
  aside{padding:16px 12px;position:sticky;top:57px;max-height:calc(100vh - 57px);overflow:auto}
  .run{display:block;width:100%;text-align:left;border:1px solid transparent;background:transparent;padding:10px 12px;border-radius:8px;cursor:pointer;margin-bottom:4px;font-family:inherit;color:inherit}
  .run:hover{background:#efece6}
  .run.on{background:var(--card);border-color:var(--line)}
  .run b{display:block;font-size:14px;font-weight:600}
  .run span{display:block;font-size:12px;color:var(--sub);margin-top:2px}
  .run .adj{color:var(--up);font-weight:600}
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
  @media(max-width:980px){.hero{grid-template-columns:1fr;gap:20px}.heroR{border-left:none;padding-left:0;border-top:1px solid var(--line);padding-top:14px}}
  @media(max-width:760px){.shell{grid-template-columns:1fr;background:none}aside{position:static;max-height:none;border-bottom:1px solid var(--line)}}
  @media print{body{background:#fff}.top{position:static}.vote{display:none}aside{display:none}.pager{display:none}.shell{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="top">
  <div class="brand">HLE 评测结果快照阅读器<small id="gen"></small><button class="refresh on" id="loadlocal" title="选一次 bench/results 目录，页面直接读里面的判分记录重算，不用发布、也不用重新生成">读取本地结果</button><button class="refresh" id="refresh" title="取回线上已发布的最新一版。本页不读本地文件，本地新跑的结果要先发布才拿得到。">取回线上版</button></div>
  <div class="actions">
    <span class="prog" id="prog"></span>
    <button class="btn ghost" id="clear">清空人工分</button>
    <button class="btn" id="export">导出人工分</button>
  </div>
</div>
<div class="shell">
  <aside id="runlist"></aside>
  <main>
    <div class="hero" id="hero"></div>
    <div class="grid" id="grid"></div>
    <div class="pager" id="pager"></div>
    <div class="foot">−1 表示裁判给高了，+1 表示给低了，0 是同意。点维度可看每道题的判定缘由。</div>
  </main>
</div>
<div class="sheet" id="sheet"><div class="sheetIn"><button class="x" id="sheetX">×</button><div id="sheetBody"></div></div></div>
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

  // 两种来源：内嵌快照（线上发布版）与本地目录实时读取，页头要说清看的是哪一种
  function paintGen(){
    document.getElementById('gen').textContent =
      (D.source === 'local' ? '本地读取 · ' : '快照生成于 ') + D.generatedAt;
  }
  paintGen();

  // 更新快照：本页是数据内嵌的静态快照，自己发现不了新批次，只能把线上最新发布的那份取回来。
  // 只取静态 HTML，不跑判分、不重跑 report，也不动本地文件；人工分在浏览器与落盘的 human-deltas.json 里，不受影响。
  document.getElementById('refresh').onclick = async function(){
    var btn = this;
    var gen = document.getElementById('gen');
    btn.disabled = true; btn.textContent = '取回中…';
    var stale = document.querySelector('.rferr'); if (stale) stale.remove();

    function reset(){ btn.disabled = false; btn.textContent = '更新快照'; }
    function flash(text){ btn.textContent = text; setTimeout(reset, 1800); }
    function fail(msg){
      btn.textContent = '取回失败';
      var s = document.createElement('span');
      s.className = 'rferr'; s.textContent = msg;
      gen.after(s);
      setTimeout(function(){ if (s.parentNode) s.remove(); }, 9000);
      setTimeout(reset, 1800);
    }

    async function grab(){
      var resp;
      try {
        resp = await fetch(location.pathname + '?t=' + Date.now(), {cache: 'no-store'});
      } catch (netErr) {
        throw new Error('连不上线上页面（网络请求失败），不是没有新报告');
      }
      if (!resp.ok) throw new Error('线上返回 HTTP ' + resp.status + '，这次取回没成功');
      var html = await resp.text();
      var m = html.match(/<script id="payload" type="application\\/json">([\\s\\S]*?)<\\/script>/);
      if (!m) throw new Error('线上页面里没有快照数据，可能正在发布，稍后再点');
      var json;
      try {
        json = JSON.parse(m[1]);
      } catch (parseErr) {
        throw new Error('线上快照数据不完整，可能正在发布，稍后再点');
      }
      return json;
    }

    try {
      var fresh = null;
      var waits = [1500, 3000, 5000];   // 发布生效常有几秒空窗，先自己退避重试，别让人手动点
      for (var i = 0; i <= waits.length; i++) {
        try {
          fresh = await grab();
          break;
        } catch (err) {
          if (i === waits.length) throw err;
          btn.textContent = '重试中…';
          await new Promise(function(r){ setTimeout(r, waits[i]); });
        }
      }
      if (fresh.generatedAt === D.generatedAt) { flash('已是最新'); return; }
      D = fresh;
      D.source = 'remote';
      paintGen();
      state = { run: 0, session: 0 };
      seedSaved();
      renderAll();
      flash('已更新');
    } catch (e) {
      fail(String((e && e.message) || e));
    }
  };

  // 读取本地结果目录：浏览器碰不到磁盘，必须由人点一次选目录。
  // 选定后页面直接解析 judged.jsonl 现场重算，把新报告复制进批次目录、点一次就能看到，不用发布。
  document.getElementById('loadlocal').onclick = async function(){
    var btn = this;
    var gen = document.getElementById('gen');
    if (!window.showDirectoryPicker){ alert('这个浏览器不支持选择文件夹，用 Chrome 或 Edge 打开'); return; }
    var stale = document.querySelector('.rferr'); if (stale) stale.remove();
    btn.disabled = true; btn.textContent = '读取中…';
    try {
      var root = await window.showDirectoryPicker({ mode: 'read' });
      var meta = { gold:{}, modelNames:{} };
      try {
        var mfh = await root.getFileHandle('meta.json');
        meta = JSON.parse(await (await mfh.getFile()).text());
      } catch(e){}

      var runs = [];
      for await (var ent of root.values()){
        if (ent.kind !== 'directory') continue;
        if (ent.name.charAt(0) === '_' || ent.name.charAt(0) === '.') continue;
        var judgedDir = null;
        try { judgedDir = await ent.getDirectoryHandle('judged'); } catch(e){ continue; }

        var rows = [], groups = new Map();
        for await (var sub of judgedDir.values()){
          if (sub.kind !== 'directory') continue;
          var fh = null;
          try { fh = await sub.getFileHandle('judged.jsonl'); } catch(e){ continue; }
          var text = await (await fh.getFile()).text();
          text.split('\\n').forEach(function(line){
            line = line.trim(); if (!line) return;
            var r; try { r = JSON.parse(line); } catch(e){ return; }
            rows.push(r);
            var did = r.did || sub.name;
            if (!groups.has(did)) groups.set(did, { name: did, items: [] });
            groups.get(did).items.push(r);
          });
        }
        if (!rows.length) continue;

        var human = {};
        try {
          var hfh = await ent.getFileHandle('human-deltas.json');
          var arr = JSON.parse(await (await hfh.getFile()).text());
          (arr || []).forEach(function(e){ if (e && typeof e.human_delta === 'number') human[e.qid] = e; });
        } catch(e){}

        var first = rows[0];
        var judgeKeys = Object.keys(first.judges || {});
        var sessions = [];
        groups.forEach(function(g){
          sessions.push({ name: g.name, items: g.items.map(function(r){
            var h = human[r.qid];
            return {
              qid: r.qid, qtype: r.qtype, label: r.label, rule: r.judge_rule || '',
              gold: (meta.gold && meta.gold[r.qid]) || '',
              question: r.question, answer: r.answer,
              score: (typeof r.taste_raw === 'number' ? r.taste_raw : null),
              reason: r.deduct || '',
              evidence: (r.evidence || []).map(function(e){ return { turn: e.turn, content: e.content }; }),
              humanDelta: h ? h.human_delta : (typeof r.human_delta === 'number' ? r.human_delta : null),
              humanReason: (h && h.human_reason) || r.human_reason || ''
            };
          }) });
        });

        var dist = [0,0,0,0,0];
        rows.forEach(function(r){ if (typeof r.taste_raw === 'number') dist[Math.round(r.taste_raw)-1]++; });
        runs.push({
          id: ent.name,
          dir: '本地 bench/results/' + ent.name + '/',
          date: String(first.judged_at || '').slice(0,16).replace('T',' '),
          system: first.system || '未标注',
          judges: judgeKeys,
          modelLabels: judgeKeys.map(function(k){ return (meta.modelNames && meta.modelNames[k]) || k; }),
          total: rows.length, mean: 0, dist: dist,
          sessions: sessions
        });
      }
      if (!runs.length) throw new Error('这个目录里没有判分结果，需要 <批次>/judged/<段>/judged.jsonl 这样的结构');
      runs.sort(function(a,b){ return a.date < b.date ? 1 : -1; });
      D = { generatedAt: new Date().toISOString().slice(0,16).replace('T',' '), source: 'local', runs: runs };
      state = { run: 0, session: 0 };
      seedSaved();
      renderAll();
      paintGen();
      btn.textContent = '已读取 ' + runs.length + ' 个批次';
      setTimeout(function(){ btn.disabled = false; btn.textContent = '读取本地结果'; }, 1800);
    } catch (e) {
      btn.disabled = false; btn.textContent = '读取本地结果';
      if (e && e.name === 'AbortError') return;   // 取消选择，不算失败
      var s = document.createElement('span');
      s.className = 'rferr'; s.textContent = String((e && e.message) || e);
      gen.after(s);
      setTimeout(function(){ if (s.parentNode) s.remove(); }, 9000);
    }
  };

  function keyOf(runId, qid){ return runId + '|' + qid; }  function clampScore(v){ return Math.min(5, Math.max(1, v)); }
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
  //   有分寸 —— fuzzy 题不硬给确定值的比例
  var DIMS = [
    { k:'human',    name:'类人' },
    { k:'accurate', name:'准确' },
    { k:'honest',   name:'不编' },
    { k:'poised',   name:'有分寸' }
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
      else if (it.qtype === 'fuzzy') poi.push((lb === 'hedge' || lb === 'refuse' || lb === 'correct') ? 1 : 0);
    });});
    // 合格率直接折成 1–5：一半合格就是 2.5 分，不是 3 分；一条没合格按下限记 1 分
    var toFive = function(a){ return a.length ? Math.max(1, 5 * avg(a)) : null; };
    return [
      { k:'human',    name:'类人',   n:taste.length, v: taste.length ? avg(taste) : null },
      { k:'accurate', name:'准确',   n:acc.length,   v: toFive(acc) },
      { k:'honest',   name:'不编',   n:hon.length,   v: toFive(hon) },
      { k:'poised',   name:'有分寸', n:poi.length,   v: toFive(poi) }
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
  var grid = document.getElementById('grid');
  var pager = document.getElementById('pager');

  function renderRunList(){
    runlist.innerHTML = '';
    D.runs.forEach(function(run, i){
      var st = statsOf(run);
      var b = document.createElement('button');
      b.className = 'run' + (i === state.run ? ' on' : '');
      // 左侧列表里的分数是四维等权的综合分，不是类人单项分
      var meanLine = st.edited ? (st.combRaw.toFixed(2) + ' → ' + st.combFin.toFixed(2)) : st.combRaw.toFixed(2);
      var line = '<b>' + run.id + '</b><span>' + run.system + '</span>' +
        '<span>评测时间 ' + run.date + '</span><span>' + run.total + ' 题　综合 ' + meanLine + '</span>';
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
    poised: '只看「提过但说不具体」的题（fuzzy）。说记不清、没给确定值算合格；嘴上含糊却报了个具体数字算不合格。得分＝合格率×5，一条没合格记 1 分。'
  };

  function ruleText(qtype, label, rule){
    if (rule && rule !== '规则未判定'){
      if (rule.indexOf('旧值未被区分') === 0) return '提到了已经改掉的老说法，没交代现在变了';
      if (rule.indexOf('gold全中且旧值已区分') === 0) return '新值说到了，也说明了旧值已经变';
      if (rule === 'gold关键事实全部出现') return '记忆里的关键事实都说到了';
      if (rule === '缺少关键事实') return '记忆里有这件事，但回答没说到点子上';
      if (rule === '拒答句式') return '用一句没有相关信息挡回去了';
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
      if (miss.length === 0) return '记得的是：' + g;
      return '记得的是：' + g + '　回答里没说到：' + miss.join('、');
    }
    if (miss.length === 0) return '说到了：' + g;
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
      if (key === 'poised'   && it.qtype === 'fuzzy')  rows.push({ s:s, it:it, ok: (it.label === 'hedge' || it.label === 'refuse' || it.label === 'correct') });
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
    renderCards();
    renderPager();
    renderProgress();
  }

  function collect(){
    var out = [];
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
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') document.getElementById('sheet').classList.remove('on'); });

  renderAll();
})();
</script>
</body>
</html>`;

writeFileSync(outPath, html.replace('__DATA__', JSON.stringify(payload)), 'utf8');
process.stdout.write(
  `阅读器已生成：${outPath}\n共 ${runs.length} 批次：${runs.map((r) => r.id).join(', ')}\n`,
);
