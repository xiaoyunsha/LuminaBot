// 将 server.js 内联进 inject.js，避免重复 eval 时命中旧模块缓存。
'use strict';

const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, 'dist');
let server = fs.readFileSync(path.join(dir, 'lumina', 'server.js'), 'utf8');
let inj = fs.readFileSync(path.join(dir, 'inject.js'), 'utf8');

// 删除 CommonJS 样板和占位导出。
function stripCommonJs(src) {
  return src
    .replace(/"use strict";\r?\n/, '')
    .replace(/Object\.defineProperty\(exports, "__esModule"[^\r\n]*\r?\n/, '')
    .replace(/(?:exports\.[A-Za-z0-9_]+ = )+void 0;\r?\n/, '');
}

// ---- server ----
server = stripCommonJs(server)
  // fs/crypto 由 inject 段提供
  .replace(/const fs = require\("fs"\);\r?\n/, '')
  .replace(/const crypto = require\("crypto"\);\r?\n/, '')
  // 日志阈值使用 inject 段常量
  .replace(/const MAX_LOG_BYTES = [^\r\n]*\r?\n/, '')
  .replace(/exports\.OneBotServer = OneBotServer;\s*$/, 'var __OneBot = OneBotServer;');

if (!/var __OneBot = OneBotServer;/.test(server)) {
  throw new Error('server.js 导出替换失败，未找到 OneBotServer 赋值行');
}

// ---- inject ----
const before = inj;
inj = inj.replace(
  /const server_1 = require\("\.\/lumina\/server"\);/,
  'const server_1 = { OneBotServer: __OneBot };'
);
if (inj === before) {
  throw new Error('inject.js 未匹配到 require("./lumina/server") 行');
}

const combined = server.trimEnd() + '\n' + inj;
fs.writeFileSync(path.join(dir, 'inject.js'), combined);
console.log('[build-dist] inject.js 已内联 server.js，bytes=' + combined.length);
