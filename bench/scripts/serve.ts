// 本地阅读器服务：只用本机文件，不向外发布任何东西。
// 打开 http://127.0.0.1:<port> 就是最新结果；bench/results 有变化时自动重算再返回，没有变化直接给缓存。
// 用法：npm run serve   （HLE_PORT 可改端口，默认 8787）
import { createServer } from 'node:http';
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const resultsRoot = join(root, 'bench', 'results');
const readerPath = join(resultsRoot, 'reader.html');
const port = Number(process.env.HLE_PORT ?? 8787);

/** 结果目录里最新的改动时刻，用来判断要不要重算 */
function latestStamp(dir: string): number {
  let stamp = 0;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'reader.html') continue;
    const p = join(dir, ent.name);
    try {
      if (ent.isDirectory()) stamp = Math.max(stamp, latestStamp(p));
      else stamp = Math.max(stamp, statSync(p).mtimeMs);
    } catch {
      /* 并发删除时忽略 */
    }
  }
  return stamp;
}

function rebuild(): string {
  const r = spawnSync('npx', ['tsx', 'bench/scripts/report.ts'], { cwd: root, encoding: 'utf8', shell: true });
  if (r.status !== 0) {
    console.error((r.stdout ?? '') + (r.stderr ?? ''));
    throw new Error('重新生成失败，看上面的报错');
  }
  return readFileSync(readerPath, 'utf8');
}

let cache = { html: '', stamp: -1 };

function current(): string {
  const stamp = latestStamp(resultsRoot);
  if (cache.html && stamp === cache.stamp) return cache.html;
  const html = rebuild();
  cache = { html, stamp: latestStamp(resultsRoot) };
  return html;
}

if (!existsSync(resultsRoot)) {
  console.error(`找不到 ${resultsRoot}`);
  process.exit(1);
}

console.log('首次生成中…');
current();

const server = createServer((req, res) => {
  if (req.url === '/' || req.url?.startsWith('/index')) {
    try {
      const html = current();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(String((e as Error).message));
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('只有根路径可访问');
});

server.listen(port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${port}/`;
  console.log(`阅读器已就绪：${url}\n读完按 Ctrl+C 停止。`);
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  else spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
});
