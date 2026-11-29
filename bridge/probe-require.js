// 路线 A 探针：验证 Electron 主进程是否通过 --require / NODE_OPTIONS 加载外部 JS
// 被加载后仅写本地日志，不触碰 QQ 业务。
const fs = require('fs');
const path = require('path');
const os = require('os');

try {
  const dir = path.join(process.env.APPDATA || os.homedir(), 'QQOneBot');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    '=== require probe loaded ===',
    'time: ' + new Date().toISOString(),
    'pid: ' + process.pid,
    'process.version: ' + process.version,
    'process.execPath: ' + process.execPath,
    'versions.electron: ' + (process.versions.electron || '(none)'),
    'versions.node: ' + process.versions.node,
    'versions.chrome: ' + (process.versions.chrome || '(none)'),
    'argv: ' + JSON.stringify(process.argv),
    'cwd: ' + process.cwd(),
    'env.NODE_OPTIONS: ' + (process.env.NODE_OPTIONS || '(none)'),
  ];
  fs.writeFileSync(path.join(dir, 'require-probe.log'), lines.join('\n') + '\n', 'utf8');
} catch (e) {
  // 兜底：写不到 AppData 就写到临时目录
  try {
    fs.writeFileSync(path.join(os.tmpdir(), 'qqonebot-probe-error.log'), String(e && e.stack || e));
  } catch (_) {}
}
