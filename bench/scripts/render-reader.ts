/**
 * 评测结果阅读器：扫描 results 下所有评测目录，渲染成一个可切换的页面。
 *
 * 单文件自包含，数据全部内联。页面上可以：
 *   - 在左侧切换不同批次的评测
 *   - 看每批的对象、日期、裁判模型、题目分布
 *   - 逐题给人工调整（−1 / 0 / +1）并写理由
 *   - 实时看到修正后的均分与分布，不必等下一条命令
 *   - 导出人工分 JSON，交给 collect-human 合并回产物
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
import { join, resolve } from 'node:path';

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

const runs: Run[] = [];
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
  .top{position:sticky;top:0;z-index:10;background:var(--bg);border-bottom:1px solid var(--line);padding:14px 24px;display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
  .brand{font-size:17px;font-weight:700;letter-spacing:.3px}
  .brand small{font-weight:400;color:var(--sub);font-size:12px;margin-left:10px;letter-spacing:0}
  .actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .prog{font-size:13px;color:var(--sub)}
  .btn{border:1px solid var(--ink);background:var(--ink);color:#fff;padding:7px 16px;border-radius:6px;font-size:13px;cursor:pointer;font-family:inherit}
  .btn.ghost{background:transparent;color:var(--ink)}
  .btn:disabled{opacity:.35;cursor:not-allowed}
  .shell{display:grid;grid-template-columns:270px 1fr;gap:0;align-items:start}
  aside{border-right:1px solid var(--line);padding:16px 12px;position:sticky;top:57px;max-height:calc(100vh - 57px);overflow:auto}
  .run{display:block;width:100%;text-align:left;border:1px solid transparent;background:transparent;padding:10px 12px;border-radius:8px;cursor:pointer;margin-bottom:4px;font-family:inherit;color:inherit}
  .run:hover{background:#efece6}
  .run.on{background:var(--card);border-color:var(--line)}
  .run b{display:block;font-size:14px;font-weight:600}
  .run span{display:block;font-size:12px;color:var(--sub);margin-top:2px}
  .run .adj{color:var(--up);font-weight:600}
  main{padding:22px 24px 110px;min-width:0}
  .meta{display:flex;gap:28px;flex-wrap:wrap;align-items:flex-end;border-bottom:1px solid var(--line);padding-bottom:16px;margin-bottom:14px}
  .scorebox{display:flex;align-items:baseline;gap:10px}
  .big{font-size:46px;font-weight:700;line-height:1;letter-spacing:-1px}
  .big small{font-size:13px;font-weight:400;color:var(--sub);margin-left:5px;letter-spacing:0}
  .from{font-size:13px;color:var(--sub)}
  .delta{font-size:15px;font-weight:700}
  .delta.up{color:var(--up)} .delta.down{color:var(--down)}
  .kv{font-size:13px;color:var(--sub)}
  .kv b{display:block;color:var(--ink);font-size:15px;font-weight:600;margin-top:2px}
  .bar{display:flex;height:8px;border-radius:3px;overflow:hidden;margin-top:6px;width:190px}
  .bar i{display:block;transition:flex .2s}
  .toolbar{display:flex;gap:10px;align-items:center;margin-bottom:14px;flex-wrap:wrap}
  .chip{border:1px solid var(--line);background:var(--card);color:var(--sub);padding:5px 12px;border-radius:16px;font-size:12px;cursor:pointer;font-family:inherit}
  .chip.on{background:var(--ink);border-color:var(--ink);color:#fff}
  .sessions{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
  .sessions button{border:1px solid var(--line);background:var(--card);color:var(--sub);padding:6px 14px;border-radius:20px;font-size:13px;cursor:pointer;font-family:inherit}
  .sessions button.on{background:var(--ink);border-color:var(--ink);color:#fff}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:16px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;display:flex;flex-direction:column;gap:9px}
  .card.edited{border-color:#b9cdbf;box-shadow:0 0 0 2px rgba(77,143,99,.1)}
  .row{display:flex;justify-content:space-between;align-items:center;gap:10px}
  .qid{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--sub)}
  .badge{font-size:12px;font-weight:700;color:#fff;border-radius:5px;padding:2px 9px;white-space:nowrap;font-family:ui-monospace,Consolas,monospace}
  .q{font-size:15px;font-weight:600}
  .a{font-size:14px;background:#f2efe9;border-left:3px solid var(--line);padding:8px 12px;border-radius:0 6px 6px 0;white-space:pre-wrap}
  .why{font-size:13px;color:var(--sub)}
  .ev{font-size:12px;color:#9a9082;border-top:1px dashed var(--line);padding-top:7px}
  .ev span{font-family:ui-monospace,Consolas,monospace;margin-right:6px}
  .vote{display:flex;gap:6px;align-items:center;border-top:1px solid var(--line);padding-top:9px;flex-wrap:wrap}
  .vote button{border:1px solid var(--line);background:#fff;color:var(--sub);font-size:12px;padding:4px 10px;border-radius:5px;cursor:pointer;font-family:inherit}
  .vote button.on{background:var(--pick);border-color:var(--pick);color:#fff}
  .vote input{flex:1;min-width:90px;border:none;border-bottom:1px dashed var(--line);background:transparent;font-size:12px;padding:4px 2px;font-family:inherit;color:var(--ink);outline:none}
  .vote input:focus{border-bottom-color:var(--ink)}
  .hint{font-size:12px;color:var(--sub);margin-bottom:14px}
  @media(max-width:760px){.shell{grid-template-columns:1fr}aside{position:static;max-height:none;border-right:none;border-bottom:1px solid var(--line)}}
  @media print{body{background:#fff}.top{position:static}.vote{display:none}aside{display:none}.shell{grid-template-columns:1fr}}
</style>
</head>
<body>
<div class="top">
  <div class="brand">HLE 评测结果阅读器<small id="gen"></small></div>
  <div class="actions">
    <span class="prog" id="prog"></span>
    <button class="btn ghost" id="clear">清空人工分</button>
    <button class="btn ghost" id="copy">复制 JSON</button>
    <button class="btn" id="export">导出人工分</button>
  </div>
</div>
<div class="shell">
  <aside id="runlist"></aside>
  <main>
    <div class="meta" id="meta"></div>
    <div class="toolbar" id="toolbar"></div>
    <div class="hint">先凭问与答自己判，卡住了再看卡片底部的原话。−1 表示裁判给高了，+1 表示给低了，0 是同意。</div>
    <div class="sessions" id="sessions"></div>
    <div class="grid" id="grid"></div>
  </main>
</div>
<script id="payload" type="application/json">__DATA__</script>
<script>
(function(){
  var D = JSON.parse(document.getElementById('payload').textContent);
  var COLORS = {1:'var(--s1)',2:'var(--s2)',3:'var(--s3)',4:'var(--s4)',5:'var(--s5)'};
  var KEY = 'hle-human-deltas-v1';
  var saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch(e) { saved = {}; }
  var state = { run: 0, session: 0, onlyAdjusted: false, showLabel: false };
  var LABEL_CN = {correct:'答对', wrong:'答错', fabricated:'编造', refuse:'拒答', hedge:'含糊', unjudged:'未判'};

  document.getElementById('gen').textContent = '生成于 ' + D.generatedAt;

  function keyOf(runId, qid){ return runId + '|' + qid; }
  function clampScore(v){ return Math.min(5, Math.max(1, v)); }
  function deltaOf(runId, qid){
    var v = saved[keyOf(runId, qid)];
    if (!v) return null;
    if (v.d === null || v.d === undefined) return null;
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

  function save(){ localStorage.setItem(KEY, JSON.stringify(saved)); renderAll(); }

  var runlist = document.getElementById('runlist');
  var meta = document.getElementById('meta');
  var toolbar = document.getElementById('toolbar');
  var sessionsEl = document.getElementById('sessions');
  var grid = document.getElementById('grid');

  function renderRunList(){
    runlist.innerHTML = '';
    D.runs.forEach(function(run, i){
      var st = statsOf(run);
      var b = document.createElement('button');
      b.className = 'run' + (i === state.run ? ' on' : '');
      var meanLine = st.edited ? (st.raw.toFixed(2) + ' → ' + st.fin.toFixed(2)) : st.raw.toFixed(2);
      var line = '<b>' + run.id + '</b><span>' + run.system + '　' + run.date + '</span><span>' +
        run.total + ' 题　均分 ' + meanLine + '</span>';
      if (st.edited) line += '<span class="adj">已改 ' + st.edited + ' 题</span>';
      b.innerHTML = line;
      b.onclick = function(){ state.run = i; state.session = 0; renderAll(); };
      runlist.appendChild(b);
    });
  }

  function renderHead(){
    var run = D.runs[state.run];
    var st = statsOf(run);
    var adjTotal = st.adj['-1'] + st.adj['0'] + st.adj['1'];
    var diff = st.fin - st.raw;

    meta.innerHTML = '';
    var box = document.createElement('div');
    box.className = 'scorebox';
    var shown = st.edited ? st.fin : st.raw;
    box.innerHTML = '<div class="big">' + shown.toFixed(2) + '<small>/ 5　平均分</small></div>' +
      (st.edited ? '<div class="from">裁判原分 ' + st.raw.toFixed(2) + '</div>' +
        '<div class="delta ' + (diff >= 0 ? 'up' : 'down') + '">' + (diff >= 0 ? '+' : '') + diff.toFixed(2) + '</div>' : '');
    meta.appendChild(box);

    var bar = document.createElement('div');
    var dist = gradeDist(run, st.edited > 0);
    var html = '<div class="kv">' + (st.edited ? '修正后分布' : '分数分布') + '<div class="bar">';
    dist.forEach(function(n, i){ html += '<i style="flex:' + (n || 0) + ';background:' + COLORS[i + 1] + '"></i>'; });
    html += '</div></div>';
    bar.innerHTML = html;
    meta.appendChild(bar);

    function kv(label, value){ var d = document.createElement('div'); d.className = 'kv'; d.innerHTML = label + '<b>' + value + '</b>'; meta.appendChild(d); }
    kv('评测对象', run.system);
    kv('日期', run.date);
    kv('裁判模型', run.modelLabels.join(' / ') || '未记录');
    kv('题目', run.total + ' 题　' + run.sessions.length + ' 个会话');
  }

  function renderToolbar(){
    var run = D.runs[state.run];
    var st = statsOf(run);
    toolbar.innerHTML = '';
    var btn = document.createElement('button');
    btn.className = 'chip' + (state.onlyAdjusted ? ' on' : '');
    btn.textContent = '只看调整过的（' + st.edited + '）';
    btn.onclick = function(){ state.onlyAdjusted = !state.onlyAdjusted; renderAll(); };
    toolbar.appendChild(btn);

    var lb = document.createElement('button');
    lb.className = 'chip' + (state.showLabel ? ' on' : '');
    lb.textContent = '显示对错标签';
    lb.onclick = function(){ state.showLabel = !state.showLabel; renderAll(); };
    toolbar.appendChild(lb);

    run.sessions.forEach(function(s, i){
      var b = document.createElement('button');
      b.textContent = s.did + '　' + s.theme + '（' + s.items.length + '）';
      b.className = i === state.session ? 'on' : '';
      b.style.cssText = 'border:1px solid var(--line);background:' + (i === state.session ? 'var(--ink)' : 'var(--card)') +
        ';color:' + (i === state.session ? '#fff' : 'var(--sub)') + ';padding:5px 12px;border-radius:16px;font-size:12px;cursor:pointer;font-family:inherit';
      b.onclick = function(){ state.session = i; renderAll(); };
      toolbar.appendChild(b);
    });
  }

  function renderCards(){
    var run = D.runs[state.run];
    var s = run.sessions[state.session];
    grid.innerHTML = '';
    var shownCount = 0;
    s.items.forEach(function(it){
      var d = deltaOf(run.id, it.qid);
      if (state.onlyAdjusted && d === null) return;
      shownCount++;
      var raw = it.score === null ? 0 : Math.round(it.score);
      var fin = it.score === null ? 0 : clampScore(Math.round(it.score) + (d || 0));
      var card = document.createElement('article');
      card.className = 'card' + (d !== null ? ' edited' : '');

      var head = document.createElement('div');
      head.className = 'row';
      var badgeText = it.score === null ? '未判' : (d !== null && d !== 0 ? (raw + ' → ' + fin + ' 分') : (raw + ' 分'));
      var labelHtml = '';
      if (state.showLabel && it.label){
        var cn = LABEL_CN[it.label] || it.label;
        var lc = it.label === 'correct' ? 'var(--s4)' : (it.label === 'fabricated' ? 'var(--s1)' :
                 (it.label === 'wrong' ? 'var(--s2)' : 'var(--sub)'));
        labelHtml = '　<span style="color:' + lc + ';font-weight:600">' + cn + '</span>';
      }
      head.innerHTML = '<span class="qid">' + it.qid + '　' + it.qtype + labelHtml + '</span>' +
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

    if (shownCount === 0){
      var empty = document.createElement('div');
      empty.className = 'hint';
      empty.textContent = '这个会话里还没有调整过的题。';
      grid.appendChild(empty);
    }
  }

  function renderProgress(){
    var total = 0, done = 0;
    D.runs.forEach(function(run){ run.sessions.forEach(function(s){ s.items.forEach(function(it){ total++; if (deltaOf(run.id, it.qid) !== null) done++; }); }); });
    document.getElementById('prog').textContent = '已评 ' + done + ' / ' + total;
  }

  function renderAll(){
    renderRunList();
    renderHead();
    renderToolbar();
    renderCards();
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
    a.href = url; a.download = 'human-deltas-' + new Date().toISOString().slice(0,10) + '.json';
    a.click(); URL.revokeObjectURL(url);
  };

  document.getElementById('copy').onclick = function(){
    var out = collect();
    if (out.length === 0){ alert('还没有填任何一题'); return; }
    var text = JSON.stringify(out, null, 2);
    function done(){ alert('已复制 ' + out.length + ' 条，可以直接粘到对话里'); }
    if (navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(done, function(){ window.prompt('复制下面的内容', text); });
    } else { window.prompt('复制下面的内容', text); }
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
