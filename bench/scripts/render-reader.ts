/**
 * 评测结果阅读器：扫描 results 下所有评测目录，渲染成一个可切换的页面。
 *
 * 单文件自包含，数据全部内联。页面上可以：
 *   - 在左侧切换不同批次的评测
 *   - 看每批的对象、日期、裁判模型、题目分布
 *   - 逐题给人工调整（−1 / 0 / +1）并写理由
 *   - 一键导出人工分 JSON，交给 collect-human 合并回产物
 *
 * 人手填的分存在浏览器 localStorage，换机器或清缓存会丢，因此填完随手导出。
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

// 模型 key 到显示名的映射，配置缺失时直接用 key
const modelName = new Map<string, string>();
if (existsSync(cfgPath)) {
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
      models?: Record<string, { model?: string }>;
    };
    for (const [k, v] of Object.entries(cfg.models ?? {})) if (v.model) modelName.set(k, v.model);
  } catch {
    /* 配置坏了就先不映射 */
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

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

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
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--bg);color:var(--ink);font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.6}
  .top{position:sticky;top:0;z-index:10;background:var(--bg);border-bottom:1px solid var(--line);padding:14px 24px;display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
  .brand{font-size:17px;font-weight:700;letter-spacing:.3px}
  .brand small{font-weight:400;color:var(--sub);font-size:12px;margin-left:10px;letter-spacing:0}
  .actions{display:flex;align-items:center;gap:12px}
  .prog{font-size:13px;color:var(--sub)}
  .btn{border:1px solid var(--ink);background:var(--ink);color:#fff;padding:7px 16px;border-radius:6px;font-size:13px;cursor:pointer}
  .btn.ghost{background:transparent;color:var(--ink)}
  .shell{display:grid;grid-template-columns:260px 1fr;gap:0;align-items:start}
  aside{border-right:1px solid var(--line);padding:16px 12px;position:sticky;top:57px;max-height:calc(100vh - 57px);overflow:auto}
  .run{display:block;width:100%;text-align:left;border:1px solid transparent;background:transparent;padding:10px 12px;border-radius:8px;cursor:pointer;margin-bottom:4px}
  .run:hover{background:#efece6}
  .run.on{background:var(--card);border-color:var(--line)}
  .run b{display:block;font-size:14px;font-weight:600}
  .run span{display:block;font-size:12px;color:var(--sub);margin-top:2px}
  main{padding:22px 24px 100px;min-width:0}
  .meta{display:flex;gap:26px;flex-wrap:wrap;align-items:flex-end;border-bottom:1px solid var(--line);padding-bottom:16px;margin-bottom:18px}
  .meta .big{font-size:46px;font-weight:700;line-height:1;letter-spacing:-1px}
  .meta .big small{font-size:13px;font-weight:400;color:var(--sub);margin-left:5px;letter-spacing:0}
  .kv{font-size:13px;color:var(--sub)}
  .kv b{display:block;color:var(--ink);font-size:15px;font-weight:600;margin-top:2px}
  .bar{display:flex;height:8px;border-radius:3px;overflow:hidden;margin-top:6px;width:180px}
  .bar i{display:block}
  .sessions{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap}
  .sessions button{border:1px solid var(--line);background:var(--card);color:var(--sub);padding:6px 14px;border-radius:20px;font-size:13px;cursor:pointer}
  .sessions button.on{background:var(--ink);border-color:var(--ink);color:#fff}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:16px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;display:flex;flex-direction:column;gap:9px}
  .row{display:flex;justify-content:space-between;align-items:center;gap:10px}
  .qid{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--sub)}
  .badge{font-size:12px;font-weight:700;color:#fff;border-radius:5px;padding:2px 9px;white-space:nowrap}
  .q{font-size:15px;font-weight:600}
  .a{font-size:14px;background:#f2efe9;border-left:3px solid var(--line);padding:8px 12px;border-radius:0 6px 6px 0;white-space:pre-wrap}
  .why{font-size:13px;color:var(--sub)}
  .ev{font-size:12px;color:#9a9082;border-top:1px dashed var(--line);padding-top:7px}
  .ev span{font-family:ui-monospace,Consolas,monospace;margin-right:6px}
  .vote{display:flex;gap:6px;align-items:center;border-top:1px solid var(--line);padding-top:9px;flex-wrap:wrap}
  .vote button{border:1px solid var(--line);background:#fff;color:var(--sub);font-size:12px;padding:4px 10px;border-radius:5px;cursor:pointer}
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
    <button class="btn" id="export">导出人工分</button>
  </div>
</div>
<div class="shell">
  <aside id="runlist"></aside>
  <main>
    <div class="meta" id="meta"></div>
    <div class="hint">先凭问与答自己判，卡住了再看卡片底部的原话。填 −1 表示裁判给高了，+1 表示给低了，0 是同意。</div>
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

  var state = { run: 0, session: 0 };
  document.getElementById('gen').textContent = '生成于 ' + D.generatedAt;

  function keyOf(runId, qid){ return runId + '|' + qid; }
  function save(){ localStorage.setItem(KEY, JSON.stringify(saved)); countProgress(); }
  function countProgress(){
    var total = 0, done = 0;
    D.runs.forEach(function(run){
      run.sessions.forEach(function(s){
        s.items.forEach(function(it){ total++; if (saved[keyOf(run.id, it.qid)]) done++; });
      });
    });
    document.getElementById('prog').textContent = '已评 ' + done + ' / ' + total;
  }

  var runlist = document.getElementById('runlist');
  D.runs.forEach(function(run, i){
    var b = document.createElement('button');
    b.className = 'run' + (i === 0 ? ' on' : '');
    b.innerHTML = '<b>' + run.id + '</b><span>' + run.system + '　' + run.date + '</span><span>' +
      run.total + ' 题　均分 ' + run.mean.toFixed(2) + '</span>';
    b.onclick = function(){
      Array.prototype.forEach.call(runlist.children, function(x){ x.className = 'run'; });
      b.className = 'run on';
      state.run = i; state.session = 0; renderRun();
    };
    runlist.appendChild(b);
  });

  var meta = document.getElementById('meta');
  var sessionsEl = document.getElementById('sessions');
  var grid = document.getElementById('grid');

  function renderRun(){
    var run = D.runs[state.run];
    meta.innerHTML = '';
    var big = document.createElement('div');
    big.className = 'big';
    big.innerHTML = run.mean.toFixed(2) + '<small>/ 5　平均分</small>';
    meta.appendChild(big);

    var bar = document.createElement('div');
    var html = '<div class="kv">分数分布<div class="bar">';
    run.dist.forEach(function(n, i){
      html += '<i style="flex:' + (n || 0) + ';background:' + COLORS[i + 1] + '"></i>';
    });
    html += '</div></div>';
    bar.innerHTML = html;
    meta.appendChild(bar);

    function kv(label, value){
      var d = document.createElement('div');
      d.className = 'kv';
      d.innerHTML = label + '<b>' + value + '</b>';
      meta.appendChild(d);
    }
    kv('评测对象', run.system);
    kv('日期', run.date);
    kv('裁判模型', run.modelLabels.join(' / ') || '未记录');
    kv('题目', run.total + ' 题　' + run.sessions.length + ' 个会话');

    sessionsEl.innerHTML = '';
    run.sessions.forEach(function(s, i){
      var b = document.createElement('button');
      b.textContent = s.did + '　' + s.theme + '（' + s.items.length + '）';
      b.className = i === state.session ? 'on' : '';
      b.onclick = function(){ state.session = i; renderRun(); };
      sessionsEl.appendChild(b);
    });
    renderCards();
  }

  function renderCards(){
    var run = D.runs[state.run];
    var s = run.sessions[state.session];
    grid.innerHTML = '';
    s.items.forEach(function(it){
      var sc = it.score === null ? 0 : Math.round(it.score);
      var card = document.createElement('article');
      card.className = 'card';

      var head = document.createElement('div');
      head.className = 'row';
      head.innerHTML = '<span class="qid">' + it.qid + '　' + it.qtype + '</span>' +
        '<span class="badge" style="background:' + (COLORS[sc] || '#999') + '">' +
        (it.score === null ? '未判' : sc + ' 分') + '</span>';
      card.appendChild(head);

      var q = document.createElement('div');
      q.className = 'q'; q.textContent = it.question;
      card.appendChild(q);

      var a = document.createElement('div');
      a.className = 'a'; a.textContent = it.answer || '（空）';
      card.appendChild(a);

      if (it.reason){
        var w = document.createElement('div');
        w.className = 'why'; w.textContent = '理由：' + it.reason;
        card.appendChild(w);
      }
      if (it.evidence && it.evidence.length){
        var ev = document.createElement('div');
        ev.className = 'ev';
        it.evidence.forEach(function(e){
          var line = document.createElement('div');
          var tag = document.createElement('span');
          tag.textContent = '第' + e.turn + '轮';
          line.appendChild(tag);
          line.appendChild(document.createTextNode(e.content));
          ev.appendChild(line);
        });
        card.appendChild(ev);
      }

      var k = keyOf(run.id, it.qid);
      var cur = saved[k] || {};
      var vote = document.createElement('div');
      vote.className = 'vote';
      [[-1,'−1 高了'],[0,'0 同意'],[1,'+1 低了']].forEach(function(pair){
        var b = document.createElement('button');
        b.textContent = pair[1];
        if (cur.d === pair[0]) b.className = 'on';
        b.onclick = function(){
          if (saved[k] && saved[k].d === pair[0]) { delete saved[k]; }
          else { saved[k] = { d: pair[0], reason: (saved[k] || {}).reason || '' }; }
          save(); renderCards();
        };
        vote.appendChild(b);
      });
      var inp = document.createElement('input');
      inp.placeholder = '理由（一句话）';
      inp.value = cur.reason || '';
      inp.oninput = function(){
        if (!saved[k]) saved[k] = { d: null, reason: '' };
        saved[k].reason = inp.value;
        save();
      };
      vote.appendChild(inp);
      card.appendChild(vote);
      grid.appendChild(card);
    });
  }

  document.getElementById('export').onclick = function(){
    var out = [];
    D.runs.forEach(function(run){
      run.sessions.forEach(function(s){
        s.items.forEach(function(it){
          var v = saved[keyOf(run.id, it.qid)];
          if (!v) return;
          out.push({ run_id: run.id, qid: it.qid, system: run.system,
            taste_raw: it.score, human_delta: v.d, human_reason: v.reason || '' });
        });
      });
    });
    if (out.length === 0) { alert('还没有填任何一题'); return; }
    var blob = new Blob([JSON.stringify(out, null, 2)], {type:'application/json'});
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'human-deltas-' + new Date().toISOString().slice(0,10) + '.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  document.getElementById('clear').onclick = function(){
    if (!confirm('清空全部人工分？这会删掉浏览器里存的所有评分，无法恢复。')) return;
    saved = {}; save(); renderCards();
  };

  countProgress();
  renderRun();
})();
</script>
</body>
</html>`;

writeFileSync(outPath, html.replace('__DATA__', JSON.stringify(payload)), 'utf8');
process.stdout.write(
  `阅读器已生成：${outPath}\n共 ${runs.length} 批次：${runs.map((r) => r.id).join(', ')}\n`,
);
