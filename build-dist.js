// tsc 之后运行：把 onebot.js 内联进 inject.js，消除独立 require 与 Node 模块缓存残留。
// 背景：DLL 在同一 QQ 进程内重复 eval 时，require('./onebot') 命中旧模块缓存，
// 导致新编译的 OneBotServer 类（含 applyConfig/getNodeConfig）不会生效。
'use strict';

const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, 'dist');
let ob = fs.readFileSync(path.join(dir, 'onebot.js'), 'utf8');
let inj = fs.readFileSync(path.join(dir, 'inject.js'), 'utf8');

// 去掉 CommonJS 导出样板，保留类本体
ob = ob
  .replace(/"use strict";\r?\n/, '')
  .replace(/Object\.defineProperty\(exports, "__esModule"[^\r\n]*\r?\n/, '')
  .replace(/exports\.OneBotServer = void 0;\r?\n/, '')
  // inject.js 已声明 fs / crypto，去掉重复声明（http / net 由 onebot 保留）
  .replace(/const fs = require\("fs"\);\r?\n/, '')
  .replace(/const crypto = require\("crypto"\);\r?\n/, '')
  // 日志滚动阈值在 inject.js 侧统一声明，去掉 onebot 侧重复常量
  .replace(/const MAX_LOG_BYTES = [^\r\n]*\r?\n/, '')
  .replace(/exports\.OneBotServer = OneBotServer;\s*$/, 'var __OneBot = OneBotServer;');

if (!/var __OneBot = OneBotServer;/.test(ob)) {
  throw new Error('onebot.js 导出替换失败，未找到 OneBotServer 赋值行');
}

// inject.js 不再 require('./onebot')，直接使用内联类
const before = inj;
inj = inj.replace(
  /const onebot_1 = require\("\.\/onebot"\);/,
  'const onebot_1 = { OneBotServer: __OneBot };'
);
if (inj === before) {
  throw new Error('inject.js 未匹配到 require("./onebot") 行');
}

const combined = ob.trimEnd() + '\n' + inj;
fs.writeFileSync(path.join(dir, 'inject.js'), combined);
console.log('[build-dist] inject.js 已内联 onebot.js，bytes=' + combined.length);
