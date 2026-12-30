/**
 * 判分结果面板：把 judged.jsonl 渲染成一页可截图展示的 HTML。
 *
 * 数据内联，单文件自包含，双击可开。用途是复核与对外展示，
 * 因此按会话分组、按分数着色，并把当时那句原话放在卡片底部。
 *
 * 用法：
 *   npx tsx bench/scripts/render-panel.ts \
 *     --judged bench/results/20261227-d01d02/judged/d01/judged.jsonl \
 *     --judged bench/results/20261227-d01d02/judged/d02/judged.jsonl \
 *     --dataset bench/capabilities/memory/dataset/v1.0 \
 *     --out bench/results/20261227-d01d02/panel.html \
 *     --title "HLE 首轮试评"
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

interface JudgedRow {
  did: string;
  qid: string;
  qtype?: string;
  question: string;
  answer: string;
  taste_raw: number | null;
  deduct: string;
  system?: string;
  evidence?: Array<{ turn: number; role: string; content: string }>;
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

interface Group {
  did: string;
  theme: string;
  items: CardItem[];
}

const argv = process.argv;
const takeAll = (name: string): string[] => {
  const out: string[] = [];
  argv.forEach((v, i) => {
    if (v === `--${name}` && argv[i + 1] !== undefined) out.push(argv[i + 1]!);
  });
  return out;
};
const one = (name: string, fallback: string): string => takeAll(name)[0] ?? fallback;

const readJsonl = <T>(path: string): T[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);

const judgedPaths = takeAll('judged').map((p) => resolve(p));
if (judgedPaths.length === 0) throw new Error('至少给一个 --judged');
for (const p of judgedPaths) if (!existsSync(p)) throw new Error(`找不到判分产物：${p}`);

const datasetDir = resolve(one('dataset', 'bench/capabilities/memory/dataset/v1.0'));
const outPath = resolve(one('out', 'bench/results/panel.html'));
const title = one('title', '记忆系统类人评测');

const rows = judgedPaths.flatMap((p) => readJsonl<JudgedRow>(p));

// 会话主题从 meta 取，取不到就用编号
const themeOf = (did: string): string => {
  const p = join(datasetDir, 'dialogues', `${did}.meta.json`);
  if (!existsSync(p)) return did;
  try {
    const meta = JSON.parse(readFileSync(p, 'utf8')) as { theme?: string };
    return meta.theme ?? did;
  } catch {
    return did;
  }
};

const groups: Group[] = [];
for (const r of rows) {
  let g = groups.find((x) => x.did === r.did);
  if (!g) {
    g = { did: r.did, theme: themeOf(r.did), items: [] };
    groups.push(g);
  }
  g.items.push({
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
const dist = [1, 2, 3, 4, 5].map((s) => scores.filter((x) => Math.round(x) === s).length);
const systems = [...new Set(rows.map((r) => r.system).filter(Boolean))] as string[];

const payload = {
  title,
  date: new Date().toISOString().slice(0, 10),
  system: systems.join(' / ') || '未标注',
  total: rows.length,
  mean: Number(mean.toFixed(2)),
  dist,
  groups,
};

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root{
    --bg:#f7f5f1; --card:#fffefb; --ink:#22201d; --sub:#6b655c; --line:#e2ddd3;
    --s1:#c0392b; --s2:#d9822b; --s3:#a8912f; --s4:#4d8f63; --s5:#1f6b4a;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--bg);color:var(--ink);font-family:-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.65;padding:40px 24px 80px}
  .wrap{max-width:1080px;margin:0 auto}
  header{border-bottom:2px solid var(--ink);padding-bottom:20px;margin-bottom:28px}
  h1{font-size:30px;font-weight:700;letter-spacing:.5px}
  .sub{margin-top:8px;color:var(--sub);font-size:14px}
  .summary{display:flex;gap:32px;align-items:flex-end;margin-bottom:36px;flex-wrap:wrap}
  .big{font-size:64px;font-weight:700;line-height:1;letter-spacing:-1px}
  .big small{font-size:18px;font-weight:500;color:var(--sub);margin-left:6px;letter-spacing:0}
  .dist{flex:1;min-width:260px}
  .bar{display:flex;height:26px;border-radius:4px;overflow:hidden;border:1px solid var(--line)}
  .bar i{display:block}
  .legend{display:flex;gap:14px;margin-top:8px;font-size:12px;color:var(--sub);flex-wrap:wrap}
  .legend b{color:var(--ink);font-weight:600}
  nav{display:flex;gap:8px;margin-bottom:22px;flex-wrap:wrap}
  nav button{border:1px solid var(--line);background:var(--card);color:var(--sub);padding:7px 16px;border-radius:20px;font-size:14px;cursor:pointer}
  nav button.on{background:var(--ink);border-color:var(--ink);color:#fff}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:16px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px;display:flex;flex-direction:column;gap:10px}
  .row{display:flex;justify-content:space-between;align-items:center;gap:10px}
  .qid{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--sub);letter-spacing:.5px}
  .badge{font-size:13px;font-weight:700;color:#fff;border-radius:6px;padding:2px 10px;white-space:nowrap}
  .q{font-size:16px;font-weight:600}
  .a{font-size:15px;background:#f2efe9;border-left:3px solid var(--line);padding:8px 12px;border-radius:0 6px 6px 0;white-space:pre-wrap}
  .why{font-size:13px;color:var(--sub)}
  .ev{font-size:12px;color:#9a9082;border-top:1px dashed var(--line);padding-top:8px}
  .ev span{font-family:ui-monospace,Consolas,monospace;margin-right:6px}
  footer{margin-top:44px;padding-top:16px;border-top:1px solid var(--line);font-size:12px;color:var(--sub);display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
  @media print{body{background:#fff;padding:0}.card{break-inside:avoid}}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1 id="ttl"></h1>
    <div class="sub" id="sub"></div>
  </header>
  <section class="summary">
    <div class="big"><span id="mean"></span><small>/ 5　平均分</small></div>
    <div class="dist">
      <div class="bar" id="bar"></div>
      <div class="legend" id="legend"></div>
    </div>
  </section>
  <nav id="nav"></nav>
  <main class="grid" id="grid"></main>
  <footer>
    <span id="foot"></span>
    <span>评分口径：1 客服话术　2 有话术残留或纯罗列　3 只答被问的一项　4 多给一样相关的　5 多给且说得自然</span>
  </footer>
</div>
<script id="payload" type="application/json">__DATA__</script>
<script>
(function(){
  var D = JSON.parse(document.getElementById('payload').textContent);
  var COLORS = {1:'var(--s1)',2:'var(--s2)',3:'var(--s3)',4:'var(--s4)',5:'var(--s5)'};
  document.getElementById('ttl').textContent = D.title;
  document.getElementById('sub').textContent = D.date + '　被测：' + D.system + '　共 ' + D.total + ' 题　' + D.groups.length + ' 个会话';
  document.getElementById('mean').textContent = D.mean.toFixed(2);

  var bar = document.getElementById('bar'), legend = document.getElementById('legend');
  D.dist.forEach(function(n, i){
    var s = i + 1;
    var seg = document.createElement('i');
    seg.style.flex = n || 0;
    seg.style.background = COLORS[s];
    if (n) { seg.title = s + ' 分：' + n + ' 题'; }
    bar.appendChild(seg);
    var lg = document.createElement('span');
    lg.innerHTML = '<b style="color:' + COLORS[s] + '">' + s + '</b> 分 ' + n + ' 题';
    legend.appendChild(lg);
  });

  var nav = document.getElementById('nav'), grid = document.getElementById('grid');
  function render(idx){
    grid.innerHTML = '';
    var g = D.groups[idx];
    g.items.forEach(function(it){
      var card = document.createElement('article');
      card.className = 'card';
      var s = it.score === null ? 0 : Math.round(it.score);
      var head = document.createElement('div');
      head.className = 'row';
      head.innerHTML = '<span class="qid">' + it.qid + '</span>' +
        '<span class="badge" style="background:' + (COLORS[s] || '#999') + '">' + (it.score === null ? '未判' : s + ' 分') + '</span>';
      card.appendChild(head);

      var q = document.createElement('div');
      q.className = 'q';
      q.textContent = it.question;
      card.appendChild(q);

      var a = document.createElement('div');
      a.className = 'a';
      a.textContent = it.answer || '（空）';
      card.appendChild(a);

      if (it.reason) {
        var w = document.createElement('div');
        w.className = 'why';
        w.textContent = '理由：' + it.reason;
        card.appendChild(w);
      }
      if (it.evidence && it.evidence.length) {
        var ev = document.createElement('div');
        ev.className = 'ev';
        it.evidence.forEach(function(e){
          var line = document.createElement('div');
          line.innerHTML = '<span>第' + e.turn + '轮</span>';
          line.appendChild(document.createTextNode(e.content));
          ev.appendChild(line);
        });
        card.appendChild(ev);
      }
      grid.appendChild(card);
    });
  }

  D.groups.forEach(function(g, i){
    var b = document.createElement('button');
    b.textContent = g.did + '　' + g.theme + '（' + g.items.length + '）';
    b.className = i === 0 ? 'on' : '';
    b.onclick = function(){
      Array.prototype.forEach.call(nav.children, function(x){ x.className = ''; });
      b.className = 'on';
      render(i);
    };
    nav.appendChild(b);
  });
  render(0);

  document.getElementById('foot').textContent =
    'HLE · Memory System Human-Like Evaluation　判分：' +
    (D.groups.reduce(function(a,g){return a + g.items.length;},0)) + ' 题';
})();
</script>
</body>
</html>`;

writeFileSync(outPath, html.replace('__DATA__', JSON.stringify(payload)), 'utf8');
process.stdout.write(`面板已生成：${outPath}\n平均分 ${payload.mean}，${payload.total} 题，${groups.length} 个会话\n`);
