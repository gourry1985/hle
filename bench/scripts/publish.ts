// 把已生成的 reader.html 发布到线上的豆包 html 应用，并等到发布生效。
// 用法：npm run report && npm run publish
// 说明：阅读器是数据内嵌的静态快照，页面上那个"更新快照"按钮只能取回线上已发布的版本，
//      本地新跑出来的结果必须经过这一步发布，别人打开页面或点按钮才看得到。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const APP_ID = process.env.HLE_READER_APP_ID ?? 'app_17mt4cfpvnm';
const resultsDir = join(process.cwd(), 'bench', 'results');
const file = join(resultsDir, 'reader.html');

if (!existsSync(file)) {
  console.error(`找不到 ${file}，先跑 npm run report`);
  process.exit(1);
}

type Run = { status: number; stdout: string; stderr: string };
function cli(args: string[], cwd: string): Run {
  const r = spawnSync('lark-cli', args, { cwd, encoding: 'utf8', shell: true });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const dep = cli(['apps', '+deploy', '--file-path', './reader.html', '--app-id', APP_ID], resultsDir);
if (dep.status !== 0) {
  console.error(dep.stdout.trim() || dep.stderr.trim());
  process.exit(dep.status);
}
const releaseId = /"release_id"\s*:\s*"([^"]+)"/.exec(dep.stdout)?.[1];
if (!releaseId) {
  console.error('发布已提交，但没取到 release_id，请手动核对：\n' + dep.stdout.trim());
  process.exit(1);
}
console.log(`已提交发布 release ${releaseId}，等待生效…`);

for (let i = 0; i < 40; i++) {
  const r = cli(['apps', '+release-get', '--release-id', releaseId, '--app-id', APP_ID], resultsDir);
  const status = /"status"\s*:\s*"([^"]+)"/.exec(r.stdout)?.[1];
  if (status === 'finished') {
    console.log(`发布完成：release ${releaseId}`);
    process.exit(0);
  }
  if (status === 'failed') {
    console.error(`发布失败：release ${releaseId}\n${r.stdout.trim()}`);
    process.exit(1);
  }
  await new Promise((res) => setTimeout(res, 3000));
}

console.error(`等了 2 分钟仍未 finished，release ${releaseId} 请稍后手动核对`);
process.exit(1);
