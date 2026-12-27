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
  question: string;
  answer: string;
  taste_raw: number | null;
  deduct: string;
  judges?: Record<string, unknown>;
  agreement?: number | null;
  evidence?: Array<{ turn: number; role: string; content: string }>;
  judged_at?: string;
}

interface CardItem {
  qid: string;
  qtype: string;
  label: string;
  question: string;
  answer: string;
  score: number | null;
  reason: string;
  evidence: Array<{ turn: number; content: string }>;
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
      question: r.question,
      answer: r.answer,
      score: r.taste_raw,
      reason: r.deduct,
      evidence: (r.evidence ?? []).map((e) => ({ turn: e.turn, content: e.content })),
    });
  }

  const scores = rows.map((r) => r.taste_raw).filter((s): s is number => s !== null);
  const mean = scores.length > 0 ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
  const judges = Object.keys(rows[0]?.judges ?? {});
  const at = rows[0]?.judged_at ?? '';

  runs.push({
    id: dir.name,
    dir: relDir(join(resultsRoot, dir.name), projectRoot) + '/',
    date: at.slice(0, 10),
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

const payload = { generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '), runs };

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HLE 评测结果阅读器</title>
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

  .hero{display:flex;gap:34px;align-items:center;border-bottom:1px solid var(--line);padding-bottom:20px;margin-bottom:18px;flex-wrap:wrap}
  .heroL{flex:1;min-width:300px}
  .cap{font-size:12px;color:var(--sub);letter-spacing:2px}
  .big{font-size:52px;font-weight:700;line-height:1.05;letter-spacing:-1.5px;margin-top:2px}
  .big small{font-size:14px;font-weight:400;color:var(--sub);margin-left:6px;letter-spacing:0}
  .subline{font-size:13px;color:var(--sub);margin-top:6px}
  .delta{font-weight:700;margin-left:8px}
  .delta.up{color:var(--up)} .delta.down{color:var(--down)}
  .heroR{flex-shrink:0}
  .radarCap{font-size:11px;color:var(--sub);letter-spacing:1px;text-align:center;margin-bottom:-6px}

  .facts{display:flex;gap:26px;flex-wrap:wrap;align-items:flex-start;padding:14px 16px;background:var(--card);border:1px solid var(--line);border-radius:10px;margin-bottom:22px}
  .kv{font-size:12px;color:var(--sub)}
  .kv b{display:block;color:var(--ink);font-size:16px;font-weight:600;margin-top:1px}
  .kv.mono b{font-family:ui-monospace,Consolas,monospace;font-size:12px;font-weight:400;word-break:break-all}
  .kv.path{margin-left:auto;text-align:right;max-width:290px}
  .kv.path b{color:var(--up)}
  .bar{display:flex;height:9px;border-radius:3px;overflow:hidden;margin-top:7px;width:150px}
  .bar i{display:block;transition:flex .2s}
  .legend{font-size:11px;color:#9a9082;margin-top:5px}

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
  @media(max-width:760px){.shell{grid-template-columns:1fr;background:none}aside{position:static;max-height:none;border-bottom:1px solid var(--line)}.kv.path{margin-left:0;text-align:left}}
  @media print{body{background:#fff}.top{position:static}.vote{display:none}aside{display:none}.pager{display:none}.shell{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="top">
  <div class="brand">HLE 评测结果阅读器<small id="gen"></small></div>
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
    <div class="facts" id="facts"></div>
    <div class="grid" id="grid"></div>
    <div class="pager" id="pager"></div>
    <div class="foot">−1 表示裁判给高了，+1 表示给低了，0 是同意。导出的人工分放进右侧目录，再跑 collect。</div>
  </main>
</div>
<script id="payload" type="application/json">__DATA__</script>
<script>
(function(){
  var D = JSON.parse(document.getElementById('payload').textContent);
  var COLORS = {1:'var(--s1)',2:'var(--s2)',3:'var(--s3)',4:'var(--s4)',5:'var(--s5)'};
  var KEY = 'hle-human-deltas-v2';
  var saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch(e) { saved = {}; }
  var state = { run: 0, session: 0 };

  document.getElementById('gen').textContent = '生成于 ' + D.generatedAt;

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
    return { n:n, raw: avg(raw), fin: avg(fin), adj: adj, edited: edited };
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
    var toFive = function(a){ return a.length ? 1 + 4 * avg(a) : null; };
    return [
      { k:'human',    name:'类人',   n:taste.length, v: taste.length ? avg(taste) : null },
      { k:'accurate', name:'准确',   n:acc.length,   v: toFive(acc) },
      { k:'honest',   name:'不编',   n:hon.length,   v: toFive(hon) },
      { k:'poised',   name:'有分寸', n:poi.length,   v: toFive(poi) }
    ];
  }

  function combinedOf(dims){
    var vs = dims.filter(function(d){ return d.v !== null; }).map(function(d){ return d.v; });
    return vs.length ? avg(vs) : 0;
  }

  function save(){ localStorage.setItem(KEY, JSON.stringify(saved)); renderAll(); }

  var runlist = document.getElementById('runlist');
  var hero = document.getElementById('hero');
  var facts = document.getElementById('facts');
  var grid = document.getElementById('grid');
  var pager = document.getElementById('pager');

  function renderRunList(){
    runlist.innerHTML = '';
    D.runs.forEach(function(run, i){
      var st = statsOf(run);
      var b = document.createElement('button');
      b.className = 'run' + (i === state.run ? ' on' : '');
      var meanLine = st.edited ? (st.raw.toFixed(2) + ' → ' + st.fin.toFixed(2)) : st.raw.toFixed(2);
      var line = '<b>' + run.id + '</b><span>' + run.system + '</span><span>' + run.date +
        '　' + run.total + ' 题　均分 ' + meanLine + '</span>';
      if (st.edited) line += '<span class="adj">已改 ' + st.edited + ' 题</span>';
      b.innerHTML = line;
      b.onclick = function(){ state.run = i; state.session = 0; renderAll(); };
      runlist.appendChild(b);
    });
  }

  function radarSvg(dims){
    var R = 58, cx = 104, cy = 92;
    var s = '<svg width="208" height="188" viewBox="0 0 208 188">';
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
      var tx = cx + (p4[0] - cx) * 1.16, ty = cy + (p4[1] - cy) * 1.16;
      var anchor = 'middle';
      if (i4 === 1) anchor = 'start';
      if (i4 === 3) anchor = 'end';
      s += '<text x="' + tx.toFixed(1) + '" y="' + (ty + 4).toFixed(1) + '" text-anchor="' + anchor +
        '" font-size="11" fill="#6b655c">' + d.name + ' ' + (d.v === null ? '—' : d.v.toFixed(2)) + '</text>';
    });
    return s + '</svg>';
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
    L.innerHTML = '<div class="cap">综合评分</div>' +
      '<div class="big">' + now.toFixed(2) + '<small>/ 5</small></div>' +
      '<div class="subline">' + run.total + ' 题　四个维度等权' +
        (st.edited ? '　修正前 ' + before.toFixed(2) + deltaHtml : '') + '</div>' +
      '<div class="dimrow">' + dimsNow.map(function(d){
        return '<span>' + d.name + ' <b>' + (d.v === null ? '—' : d.v.toFixed(2)) + '</b></span>';
      }).join('') + '</div>';
    hero.appendChild(L);

    var R2 = document.createElement('div');
    R2.className = 'heroR';
    R2.innerHTML = '<div class="radarCap">四维雷达</div>' + radarSvg(dimsNow);
    hero.appendChild(R2);
  }

  function renderFacts(){
    var run = D.runs[state.run];
    var st = statsOf(run);
    var diff = combinedOf(dimsOf(run, st.edited > 0)) - combinedOf(dimsOf(run, false));
    facts.innerHTML = '';

    function kv(label, value, cls){
      var d = document.createElement('div');
      d.className = 'kv' + (cls ? ' ' + cls : '');
      d.innerHTML = label + '<b>' + value + '</b>';
      facts.appendChild(d);
    }

    kv('类人评分', st.fin.toFixed(2) + ' / 5');
    kv('裁判原分', st.raw.toFixed(2));
    kv('改动分', st.edited ? ((diff >= 0 ? '+' : '') + diff.toFixed(2)) : '0.00');
    kv('已改题数', st.edited + ' / ' + st.n);

    var bar = document.createElement('div');
    var dist = gradeDist(run, st.edited > 0);
    var barHtml = '<div class="kv">修正后分布<div class="bar">';
    dist.forEach(function(n, i){ barHtml += '<i style="flex:' + (n || 0) + ';background:' + COLORS[i + 1] + '"></i>'; });
    barHtml += '</div><div class="legend">1 分 ' + dist[0] + '　2 分 ' + dist[1] + '　3 分 ' + dist[2] +
      '　4 分 ' + dist[3] + '　5 分 ' + dist[4] + '</div></div>';
    bar.innerHTML = barHtml;
    facts.appendChild(bar);

    kv('评测对象', run.system);
    kv('裁判模型', run.modelLabels.join(' / ') || '未记录');

    var p = document.createElement('div');
    p.className = 'kv path';
    p.innerHTML = '人工分保存到<b>' + run.dir + '</b>';
    facts.appendChild(p);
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
    renderFacts();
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
    if (!confirm('清空全部人工分？这会删掉浏览器里存的所有评分，无法恢复。')) return;
    saved = {}; localStorage.removeItem(KEY); renderAll();
  };

  renderAll();
})();
</script>
</body>
</html>`;

writeFileSync(outPath, html.replace('__DATA__', JSON.stringify(payload)), 'utf8');
process.stdout.write(
  `阅读器已生成：${outPath}\n共 ${runs.length} 批次：${runs.map((r) => r.id).join(', ')}\n`,
);
