// NebulaCore 本地控制服务：进程管理、注入、日志、桥代理和静态资源。仅使用 Node 标准库。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const os = require('os');

const ROOT = path.join(__dirname, '..', '..');            // win-inject/
const OUT = path.join(ROOT, 'out');
const APP_DIST = path.join(__dirname, '..', 'app', 'dist');
const PORT = Number(process.env.WEBUI_PORT || 8898);
const BRIDGE = process.env.BRIDGE_URL || 'http://127.0.0.1:8899';
// simple：只输出业务消息；debug：输出原始事件、桥日志和文件日志。
const CONSOLE_DEBUG = /^(debug|verbose|raw|all)$/i.test(
  process.env.LUMINA_CONSOLE_MODE || process.env.WEBUI_CONSOLE_MODE || ''
);

// QQ.exe 路径由 resolveQqExe() 探测，不写死安装目录。
const INJECTOR = path.join(OUT, 'Injector.exe');
const BOOT_INJECTOR = path.join(OUT, 'BootInjector.exe');
const BRIDGE_DLL = path.join(OUT, 'isolateprobe.dll');
const UIN_PROBE = path.join(OUT, 'uinprobe.exe');
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const LOG_DIRS = [
  path.join(APPDATA, 'QQOneBot'),
  'C:\\tmp\\qqonebot',
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// ---------- 进程枚举 ----------
// 枚举结果按 TTL 缓存，避免轮询时重复启动 PowerShell。
const PROC_CACHE_TTL = 3000;
let procCache = { at: 0, data: [] };
function invalidateProcCache() { procCache.at = 0; procCache.data = []; }

function listQqProcesses(force = false) {
  const now = Date.now();
  if (!force && now - procCache.at < PROC_CACHE_TTL) return procCache.data;

  let raw = '[]';
  try {
    const ps = [
      'Get-CimInstance Win32_Process -Filter "Name=\'QQ.exe\'" |',
      'ForEach-Object { [PSCustomObject]@{ pid=$_.ProcessId; cmd=[string]$_.CommandLine; started=$_.CreationDate.ToString("o") } } |',
      'ConvertTo-Json -Compress',
    ].join(' ');
    raw = execFileSync(
      POWERSHELL,
      ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
    );
  } catch (e) {
    console.error('Failed to enumerate QQ processes:', e.message, e.stderr || '');
    return [];
  }
  let parsed;
  try { parsed = JSON.parse(raw || '[]'); } catch { parsed = []; }
  if (!Array.isArray(parsed)) parsed = [parsed];

  // 未注入桥时命令行不带账号参数，分区目录 mtime 又会被多账号启动刷新干扰，不能据此猜号；
  // uin 留空，等注入后桥 get_login_info 返回真实 selfId 再认领（见 buildNodes）。
  const result = parsed
    .filter((p) => p.cmd && !p.cmd.includes('--type='))
    .map((p) => ({ pid: p.pid, uin: null, started: p.started || '', cmd: p.cmd }));

  procCache = { at: now, data: result };
  return result;
}

function isRunningQqMainPid(pid) {
  return listQqProcesses(true).some((p) => p.pid === pid);
}

function killQqProcessTree(pid) {
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  return execFileSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
  });
}

// 自动探测 QQNT 安装路径并缓存。优先级：环境变量 > 常见安装目录 > 运行中进程主模块 > 注册表卸载项；都找不到返回 null。
let cachedQqExe = null;
function resolveQqExe() {
  if (cachedQqExe) return cachedQqExe;

  const env = process.env.QQ_EXE_PATH;
  if (env && fs.existsSync(env)) { cachedQqExe = env; return cachedQqExe; }

  const candidates = [
    path.join(process.env.ProgramFiles || '', 'Tencent', 'QQNT', 'QQ.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Tencent', 'QQNT', 'QQ.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Tencent', 'QQNT', 'QQ.exe'),
    path.join(process.env.ProgramFiles || '', 'Tencent', 'QQ', 'QQ.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) { cachedQqExe = c; return cachedQqExe; }
  }

  try {
    const ps = [
      'Get-CimInstance Win32_Process -Filter "Name=\'QQ.exe\'" |',
      'Select-Object -First 1 -ExpandProperty ExecutablePath',
    ].join(' ');
    const out = execFileSync(POWERSHELL, ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', maxBuffer: 1024 * 1024 }).trim();
    if (out && fs.existsSync(out)) { cachedQqExe = out; return cachedQqExe; }
  } catch { /* 进程未运行或无权限，继续下一种来源 */ }

  try {
    const ps = [
      '$keys = @(',
      "  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',",
      "  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',",
      "  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall');",
      'foreach ($k in $keys) {',
      '  if (Test-Path $k) {',
      '    Get-ChildItem $k | ForEach-Object {',
      '      $p = Get-ItemProperty $_.PSPath;',
      "      if ($p.DisplayName -match 'QQ|Tencent') {",
      '        if ($p.InstallLocation) { $exe = Join-Path $p.InstallLocation "QQ.exe"; if (Test-Path $exe) { $exe } }',
      '      }',
      '    }',
      '  }',
      '}',
    ].join(' ');
    const out = execFileSync(POWERSHELL, ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', maxBuffer: 1024 * 1024 }).trim();
    if (out) {
      const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
      if (first && fs.existsSync(first)) { cachedQqExe = first; return cachedQqExe; }
    }
  } catch { /* 注册表读取失败，忽略 */ }

  return null;
}

// ---------- 桥代理 ----------
// 桥把实际监听端口写到 C:\tmp\qqonebot\ports\<pid>.json；按最近注入的 PID 路由，防止多开时 8899 被占用连错桥。
const PORT_DIR = 'C:\\tmp\\qqonebot\\ports';
let lastInjectedPid = 0;

function readPortFile(pid) {
  try {
    const fp = path.join(PORT_DIR, pid + '.json');
    if (!fs.existsSync(fp)) return null;
    const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const port = Number(j.port);
    return port > 0 ? port : null;
  } catch { return null; }
}

function resolveBridgePort() {
  if (lastInjectedPid) {
    const p = readPortFile(lastInjectedPid);
    if (p) return p;
  }
  try {
    if (!fs.existsSync(PORT_DIR)) return Number(process.env.BRIDGE_PORT || 8899);
    let best = null; let bestTs = -1;
    for (const f of fs.readdirSync(PORT_DIR)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(PORT_DIR, f);
      let j;
      try { j = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
      const pid = Number(j.pid);
      if (!pid) continue;
      try { process.kill(pid, 0); } catch { continue; } // 进程已退出则忽略
      if (Number(j.ts) > bestTs) { bestTs = Number(j.ts); best = Number(j.port); }
    }
    if (best) return best;
  } catch { /* ignore */ }
  return Number(process.env.BRIDGE_PORT || 8899);
}

function alivePortFiles() {
  const map = {};
  try {
    if (!fs.existsSync(PORT_DIR)) return map;
    for (const f of fs.readdirSync(PORT_DIR)) {
      if (!f.endsWith('.json')) continue;
      let j;
      try { j = JSON.parse(fs.readFileSync(path.join(PORT_DIR, f), 'utf8')); } catch { continue; }
      const pid = Number(j.pid);
      if (!pid) continue;
      try { process.kill(pid, 0); } catch { continue; } // 进程已退出则忽略
      map[pid] = { port: Number(j.port), ts: Number(j.ts) };
    }
  } catch { /* ignore */ }
  return map;
}

// ---------- 节点（每个注入的 QQ 实例）独立 OneBot 配置 ----------
const CONFIG_DIR = 'C:\\tmp\\qqonebot\\nodes';
const LAUNCH_MODE_FILE = 'C:\\tmp\\qqonebot\\launch-mode.json';
const DEFAULT_CONFIG = Object.freeze({
  reverseEnabled: true,
  reverseWsUrl: 'ws://127.0.0.1:6199/ws',
  token: '',
  heartbeatMs: 10000,
  forwardRelay: '',
});

function readNodeConfig(uin) {
  const out = { ...DEFAULT_CONFIG };
  const fp = path.join(CONFIG_DIR, String(uin) + '.json');
  try {
    if (fs.existsSync(fp)) {
      const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (j && typeof j === 'object') Object.assign(out, j);
    }
    // 丢弃已废弃的历史配置字段，下次保存时重写为当前结构。
    delete out.compatMode;
  } catch { /* ignore */ }
  return out;
}

function sanitizeConfig(body) {
  const cfg = { ...DEFAULT_CONFIG };
  if (body.reverseEnabled !== undefined) cfg.reverseEnabled = !!body.reverseEnabled;
  if (body.reverseWsUrl !== undefined) cfg.reverseWsUrl = String(body.reverseWsUrl).trim();
  if (body.token !== undefined) cfg.token = String(body.token).slice(0, 128);
  if (body.heartbeatMs !== undefined) {
    const n = Number(body.heartbeatMs);
    cfg.heartbeatMs = Number.isFinite(n) ? Math.min(600000, Math.max(3000, Math.round(n))) : DEFAULT_CONFIG.heartbeatMs;
  }
  if (body.forwardRelay !== undefined) {
    const relay = String(body.forwardRelay || '').trim();
    if (relay && !/^(\d{5,12}|u_[A-Za-z0-9_-]{4,})$/.test(relay)) {
      throw new Error('合并转发中转账号需为 QQ 号或 u_ 开头的 uid，留空表示回退到目标会话中转');
    }
    cfg.forwardRelay = relay;
  }
  if (cfg.reverseEnabled && cfg.reverseWsUrl && !/^wss?:\/\//.test(cfg.reverseWsUrl)) {
    throw new Error('反向 WS 地址需以 ws:// 或 wss:// 开头');
  }
  return cfg;
}

function writeNodeConfig(uin, cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(path.join(CONFIG_DIR, String(uin) + '.json'), JSON.stringify(cfg, null, 2));
}

// ---------- 未注入进程的外部取号兜底（D1：句柄枚举探针，只读不写） ----------
// 探针输出 [{pid,uin}]；后端带短 TTL 缓存，避免每次刷新都跑枚举。
let probeCache = { at: 0, data: {} };
const PROBE_TTL = 5000;
function probeUins() {
  const now = Date.now();
  if (now - probeCache.at < PROBE_TTL) return probeCache.data;
  const map = {};
  try {
    if (fs.existsSync(UIN_PROBE)) {
      const out = execFileSync(UIN_PROBE, [], {
        encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 3000,
      });
      const arr = JSON.parse(out || '[]');
      if (Array.isArray(arr)) {
        for (const it of arr) {
          const pid = Number(it.pid);
          const uin = String(it.uin || '').trim();
          if (pid > 0 && /^\d{5,11}$/.test(uin)) map[pid] = uin;
        }
      }
    }
  } catch { /* 探针缺失/超时/解析失败：返回空映射，不阻塞节点列表 */ }
  probeCache = { at: now, data: map };
  return map;
}

function bridgeRequest(action, params, pid, timeoutMs) {
  return new Promise((resolve) => {
    // 桥的 HTTP 服务只对 get_status 提供 GET；其余 action（含 get_login_info / whoami）走 POST 动作分发
    const isGet = action === 'get_status';
    const port = pid ? readPortFile(pid) : resolveBridgePort();
    const url = new URL(BRIDGE);
    url.port = String(port || Number(process.env.BRIDGE_PORT || 8899));
    const body = JSON.stringify({ action, params: params || {}, echo: 'webui' });
    // 调试台允许慢 RPC（成员列表/历史消息等）等到 30s；常规状态轮询仍用 1.5s 快速失败。
    const reqTimeout = Math.min(30000, Math.max(1500, Number(timeoutMs) || 1500));
    const req = http.request(
      { hostname: url.hostname, port: Number(url.port), path: isGet ? '/' + action : '/', method: isGet ? 'GET' : 'POST',
        headers: isGet ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: reqTimeout },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch { resolve({ status: 'error', raw: data }); }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ status: 'offline', error: 'timeout' }); });
    req.on('error', (e) => resolve({ status: 'offline', error: e.message }));
    if (!isGet) req.write(body);
    req.end();
  });
}

async function buildNodes() {
  const procs = listQqProcesses();
  const ports = alivePortFiles();
  const probe = probeUins(); // 未注入/桥未回填时的外部取号兜底（D1）
  const rows = await Promise.all(procs.map(async (p) => {
    const pf = ports[p.pid];
    let status = null;
    let login = null;
    let qr = null;
    let loginList = null;
    let nodeCfg = null;
    if (pf) {
      [status, login, qr, loginList, nodeCfg] = await Promise.all([
        bridgeRequest('get_status', {}, p.pid),
        bridgeRequest('get_login_info', {}, p.pid),
        bridgeRequest('get_qr', {}, p.pid),
        bridgeRequest('get_login_list', {}, p.pid),
        bridgeRequest('get_node_config', {}, p.pid),
      ]);
    }
    const st = (status && status.data) || {};
    const lg = (login && login.data) || {};
    const qd = (qr && qr.data) || {};
    const ll = (loginList && loginList.data) || {};
    const nc = (nodeCfg && nodeCfg.data) || {};
    const reachable = status?.status === 'ok' || login?.status === 'ok';
    const selfId = Number(lg.user_id || st.self_id || 0);
    const nickname = String(lg.nickname || '');
    const online = reachable === true && !!st.online && selfId > 0;
    const uin = selfId > 0 ? String(selfId) : p.uin || probe[p.pid] || '';
    return {
      pid: p.pid,
      uin,
      nickname,
      started: p.started || '',
      port: pf ? pf.port : null,
      reachable,
      online,
      ready: !!st.online,
      selfId,
      clients: Number(st.clients || 0),
      headless: !!nc.headless,
      phase: String(qd.phase || ''),
      qr: qd.payload || null,
      qrError: qd.error || null,
      loginAccounts: Array.isArray(ll.list) ? ll.list : [],
      config: uin ? readNodeConfig(uin) : { ...DEFAULT_CONFIG },
    };
  }));
  rows.sort((a, b) => Number(b.online) - Number(a.online) || Number(b.reachable) - Number(a.reachable) || b.pid - a.pid);
  return rows;
}

// ---------- DLL 卸载 / 重载 ----------
const EJECT_DIR = 'C:\\tmp\\qqonebot';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 判断目标进程内是否仍加载着 isolateprobe.dll（DLL worker 轮询 eject marker 后会自行卸载）
function dllLoadedInProcess(pid) {
  try {
    const ps =
      `$m=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;` +
      `if(-not $m){'none'}else{($m.Modules | Where-Object { $_.ModuleName -eq 'isolateprobe.dll' }).ModuleName -join ','}`;
    const out = execFileSync(
      POWERSHELL,
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }
    );
    return /isolateprobe\.dll/i.test(out);
  } catch {
    return true; // 查模块失败时保守视为仍加载
  }
}

// 写入 eject-<pid>.flag，等待 DLL 自行卸载（恢复 hook + FreeLibraryAndExitThread），最多 ~4 秒
async function ejectDll(pid) {
  try { fs.mkdirSync(EJECT_DIR, { recursive: true }); } catch { /* ignore */ }
  const marker = path.join(EJECT_DIR, 'eject-' + pid + '.flag');
  try { fs.writeFileSync(marker, String(Date.now())); } catch { /* ignore */ }
  for (let i = 0; i < 10; i++) {
    await sleep(400);
    if (!dllLoadedInProcess(pid)) break;
  }
  try { fs.rmSync(marker, { force: true }); } catch { /* ignore */ }
}

function runInjector(pid) {
  let stdout = ''; let stderr = ''; let code = -1;
  try {
    stdout = execFileSync(INJECTOR, [String(pid), BRIDGE_DLL], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    code = 0;
  } catch (e) {
    code = e.status || 1;
    stdout = e.stdout || '';
    stderr = e.stderr || e.message;
  }
  return { code, stdout, stderr };
}

// ---------- 日志 ----------
function listLogs() {
  const out = [];
  for (const dir of LOG_DIRS) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (!/\.(log|txt)$/i.test(e.name)) continue;
      const fp = path.join(dir, e.name);
      let st;
      try { st = fs.statSync(fp); } catch { continue; }
      out.push({ name: e.name, dir, mtime: st.mtimeMs, size: st.size, path: fp });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function readLogTail(file, lines = 400) {
  const safe = listLogs().find((l) => l.path === path.normalize(file));
  if (!safe) return { error: '日志不存在' };
  const text = fs.readFileSync(safe.path, 'utf8');
  const arr = text.split(/\r?\n/);
  return { name: safe.name, lines: arr.slice(-lines), total: arr.length };
}

// ---------- 普通控制台事件摘要 ----------
function consoleTimestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function cleanConsoleText(value, max = 160) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function cardSummary(raw, fallback = '卡片') {
  let card = raw;
  if (typeof raw === 'string') {
    try { card = JSON.parse(raw); } catch { return `[${fallback}]`; }
  }
  if (!card || typeof card !== 'object') return `[${fallback}]`;
  const title = cleanConsoleText(
    card?.meta?.music?.title ||
    card?.meta?.news?.title ||
    card?.meta?.music?.desc ||
    card?.prompt ||
    card?.desc ||
    card?.title ||
    '',
    60
  );
  return title ? `[${fallback}:${title}]` : `[${fallback}]`;
}

function segmentSummary(seg) {
  if (seg == null) return '';
  if (typeof seg === 'string') return cleanConsoleText(seg, 120);

  const d = seg.data || seg;
  switch (seg.type) {
    case 'text':
      return cleanConsoleText(d.text || '', 160);
    case 'at':
      if (String(d.qq) === 'all' || String(d.qq) === '0' || d.all === true) return '@全体成员';
      return '@' + cleanConsoleText(d.name || d.nickname || d.qq || d.uid || '成员', 40);
    case 'face':
    case 'marketface':
      return '[表情]';
    case 'image':
      return '[图片]';
    case 'record':
    case 'voice':
      return '[语音]';
    case 'video':
      return '[视频]';
    case 'file':
      return `[文件:${cleanConsoleText(d.name || d.file_name || '未命名', 60)}]`;
    case 'reply':
      return '[回复]';
    case 'forward':
    case 'forward_msg':
    case 'node':
      return d.title ? `[合并转发:${cleanConsoleText(d.title, 50)}]` : '[合并转发]';
    case 'json':
      return cardSummary(d.data || d.json, 'JSON卡片');
    case 'ark':
      return cardSummary(d.data || d.ark, 'ARK卡片');
    case 'xml':
      return '[XML卡片]';
    case 'music':
      return cardSummary(d.data || d, '音乐卡片');
    case 'contact':
      return '[名片]';
    case 'location':
      return '[位置]';
    case 'poke':
    case 'nudge':
      return '[戳一戳]';
    case 'redbag':
      return '[红包]';
    case 'dice':
      return '[骰子]';
    case 'rps':
      return '[猜拳]';
    case 'share':
      return `[分享:${cleanConsoleText(d.title || d.url || '', 50)}]`;
    default:
      return seg.type ? `[${seg.type}]` : '';
  }
}

function summarizeRawMessage(raw) {
  const text = String(raw || '');
  if (!text) return '';
  return cleanConsoleText(
    text
      .replace(/\[CQ:at[^\]]*qq=all[^\]]*\]/gi, '@全体成员')
      .replace(/\[CQ:at[^\]]*\]/gi, '@成员')
      .replace(/\[CQ:image[^\]]*\]/gi, '[图片]')
      .replace(/\[CQ:record[^\]]*\]/gi, '[语音]')
      .replace(/\[CQ:video[^\]]*\]/gi, '[视频]')
      .replace(/\[CQ:face[^\]]*\]/gi, '[表情]')
      .replace(/\[CQ:forward[^\]]*\]/gi, '[合并转发]')
      .replace(/\[CQ:(?:json|ark|xml|music|share|redbag|contact|location)[^\]]*\]/gi, '[卡片/分享]')
      .replace(/\[CQ:[^\]]+\]/g, '[消息]'),
    180
  );
}

function messageSummary(ev) {
  if (Array.isArray(ev.message)) {
    const text = ev.message.map(segmentSummary).filter(Boolean).join('');
    if (text) return text;
  }
  const raw = summarizeRawMessage(ev.raw_message);
  return raw || '[非文本消息]';
}

function actorLabel(ev, idKey = 'user_id') {
  const sender = ev.sender || {};
  const id = sender.user_id ?? ev[idKey] ?? ev.operator_id ?? ev.target_id ?? '';
  const name = sender.card || sender.nickname || ev.nickname || ev.raw_info?.nickname || '';
  return name ? `${cleanConsoleText(name, 40)}(${id || '未知QQ'})` : `QQ(${id || '未知'})`;
}

function groupTargetLabel(ev) {
  const groupName = ev.group_name || ev.group?.group_name || '';
  const groupId = ev.group_id ?? ev.group_code ?? '';
  return `群消息${groupName ? `「${cleanConsoleText(groupName, 40)}」` : ''}[${groupId || '未知群号'}]`;
}

function formatMessageConsole(ev) {
  const target = ev.message_type === 'group' ? groupTargetLabel(ev) : '私信消息';
  return `消息 - ${actorLabel(ev)} - ${target}: ${messageSummary(ev)}`;
}

function formatNoticeConsole(ev) {
  const noticeType = ev.notice_type || '';
  const subType = ev.sub_type || '';
  const where = ev.group_id ? `群聊[${ev.group_id}]` : '私聊';

  if (noticeType === 'notify' && subType === 'poke') {
    const target = ev.target_id ?? ev.raw_info?.receiver_uid ?? '未知';
    const action = cleanConsoleText(ev.raw_info?.action || '', 20);
    return `戳一戳 - ${actorLabel(ev)} - ${where} -> QQ(${target})${action ? ` ${action}` : ''}`;
  }

  const labels = {
    group_increase: '成员入群',
    group_decrease: '成员退群',
    group_ban: '群禁言变更',
    group_admin: '管理员变更',
    group_upload: '群文件上传',
    group_recall: '群消息撤回',
    friend_recall: '私聊消息撤回',
    friend_add: '好友添加',
    friend_added: '好友添加',
    group_card: '群名片变更',
    group_notify: '群通知',
  };
  const label = labels[noticeType] || labels[subType] || '';
  if (!label) return null;
  return `通知 - ${actorLabel(ev)} - ${where}: ${label}`;
}

function formatRequestConsole(ev) {
  const where = ev.request_type === 'group'
    ? `群[${ev.group_id || ''}]${ev.sub_type === 'invite' ? '邀请' : '入群申请'}`
    : '好友申请';
  const comment = cleanConsoleText(ev.comment || ev.raw_info?.comment || '', 80);
  return `请求 - ${actorLabel(ev)} - ${where}${comment ? `: ${comment}` : ''}`;
}

function formatConsoleEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.post_type === 'message' || ev.post_type === 'message_sent') return formatMessageConsole(ev);
  if (ev.post_type === 'notice') return formatNoticeConsole(ev);
  if (ev.post_type === 'request') return formatRequestConsole(ev);
  if (ev.post_type === 'meta_event' && ev.meta_event_type === 'lifecycle') {
    return `系统 - 桥生命周期: ${ev.sub_type || 'connect'}`;
  }
  return null;
}

// ---------- 桥日志同步到 cmd 控制台（仅调试模式） ----------
const logOffset = new Map(); // 每个日志文件已读字节偏移
const LOG_TAIL_INTERVAL = 2500;

function collectLogFiles() {
  const out = [];
  for (const dir of LOG_DIRS) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (!/\.(log|txt)(\.1)?$/i.test(e.name)) continue;
      out.push({ path: path.join(dir, e.name), name: e.name, dir });
    }
  }
  return out;
}

function tailLogsToConsole() {
  for (const f of collectLogFiles()) {
    let st;
    try { st = fs.statSync(f.path); } catch { continue; }
    const prev = logOffset.get(f.path) || 0;
    if (st.size < prev) logOffset.set(f.path, 0); // 文件被轮转 / 截断，重置偏移
    const off = logOffset.get(f.path) || 0;
    if (st.size === off) continue;
    try {
      const fd = fs.openSync(f.path, 'r');
      const buf = Buffer.alloc(st.size - off);
      fs.readSync(fd, buf, 0, buf.length, off);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
      for (const ln of lines) console.log(`[${f.name}] ${ln}`);
      logOffset.set(f.path, st.size);
    } catch { /* ignore */ }
  }
}

if (CONSOLE_DEBUG) {
  // 启动时先把偏移定位到文件末尾，防止一次性刷出整份历史日志
  try {
    for (const f of collectLogFiles()) {
      try { logOffset.set(f.path, fs.statSync(f.path).size); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  setInterval(tailLogsToConsole, LOG_TAIL_INTERVAL).unref();
}

// ---------- 日志打包下载（零依赖 store ZIP，无压缩，CRC32） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 文件名标志
    lh.writeUInt16LE(0, 8);      // store，不压缩
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(e.data.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, e.data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(e.data.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + e.data.length;
  }
  const centralBuf = Buffer.concat(central);
  const localBuf = Buffer.concat(localParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localBuf, centralBuf, eocd]);
}

// ---------- WebSocket 事件中转 ----------
// 后端连接桥 WS，再通过同源端点转发给浏览器，避免前端感知多实例端口。
const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_EVENT_BUFFER = 200;   // 后端保留最近事件，供新打开页面补发
const WS_REPLAY = 50;          // 新浏览器连接时补发的最近事件条数
const WS_RECONNECT_MS = 5000;

const browserClients = new Set();
const eventBuffer = [];

function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
}

function wsBuildHeader(len, masked) {
  const b1 = masked ? 0x80 : 0;
  if (len < 126) return Buffer.from([0x81, b1 | len]);
  if (len < 65536) {
    const h = Buffer.alloc(4);
    h[0] = 0x81;
    h[1] = b1 | 126;
    h.writeUInt16BE(len, 2);
    return h;
  }
  const h = Buffer.alloc(10);
  h[0] = 0x81;
  h[1] = b1 | 127;
  h.writeUInt32BE(0, 2);
  h.writeUInt32BE(len, 6);
  return h;
}

function wsEncodeText(text, masked) {
  const payload = Buffer.from(text, 'utf8');
  if (!masked) return Buffer.concat([wsBuildHeader(payload.length, false), payload]);
  const mask = crypto.randomBytes(4);
  const out = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([wsBuildHeader(payload.length, true), mask, out]);
}

// 解析帧；onText 收文本载荷；返回控制指令与未消费的剩余字节（跨包/分片时保留）
function wsDecodeFrames(buf, onText) {
  let offset = 0;
  const ctl = [];
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) === 0x80;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) === 0x80;
    let len = b1 & 0x7f;
    let p = offset + 2;
    if (len === 126) {
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    let mask = null;
    if (masked) {
      mask = buf.slice(p, p + 4);
      p += 4;
    }
    if (p + len > buf.length) break; // 帧未完整，等下一段
    const data = buf.slice(p, p + len);
    if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    if (opcode === 0x1 && fin) onText(data.toString('utf8'));
    else if (opcode === 0x8) ctl.push('__close__');
    else if (opcode === 0x9) ctl.push('__ping__');
    offset = p + len;
  }
  return { ctl, rest: buf.slice(offset) };
}

function pushEvent(ev) {
  if (CONSOLE_DEBUG) {
    try { console.log(`[event] ${JSON.stringify(ev)}`); } catch { console.log('[event] <unserializable>'); }
  } else {
    const line = formatConsoleEvent(ev);
    if (line) console.log(`[${consoleTimestamp()}] ${line}`);
  }

  eventBuffer.push(ev);
  if (eventBuffer.length > WS_EVENT_BUFFER) eventBuffer.splice(0, eventBuffer.length - WS_EVENT_BUFFER);
  const frame = wsEncodeText(JSON.stringify(ev), false);
  for (const ws of browserClients) {
    try { ws.write(frame); } catch { /* ignore */ }
  }
}

// ---------- 桥正向 WS 客户端 ----------
let bridgeWs = null;
let bridgeWsAlive = false;
let bridgeReconnectTimer = null;

function connectBridgeWs() {
  if (bridgeWsAlive || bridgeWs) return;
  const port = resolveBridgePort();
  const key = crypto.randomBytes(16).toString('base64');
  let buf = Buffer.alloc(0);
  let handshake = false;
  const sock = net.connect(port, '127.0.0.1');
  bridgeWs = sock;

  sock.on('connect', () => {
    sock.write(
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
        `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
  });

  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!handshake) {
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = buf.slice(0, idx).toString('utf8');
      buf = buf.slice(idx + 4);
      if (!/^HTTP\/1\.1 101/.test(head)) { sock.destroy(); return; }
      handshake = true;
      bridgeWsAlive = true;
      if (CONSOLE_DEBUG) {
        console.log(`[ws] bridge connected 127.0.0.1:${port}, broadcasting events`);
      } else {
        console.log(`[${consoleTimestamp()}] 桥连接成功，等待消息事件...`);
      }
    }
    const { ctl, rest } = wsDecodeFrames(buf, (text) => {
      let ev;
      try { ev = JSON.parse(text); } catch { return; }
      if (ev && typeof ev === 'object') pushEvent(ev);
    });
    buf = rest;
    if (ctl.includes('__close__')) sock.destroy();
  });

  const teardown = () => {
    bridgeWsAlive = false;
    if (bridgeWs === sock) bridgeWs = null;
    scheduleBridgeReconnect();
  };
  sock.on('close', teardown);
  sock.on('error', teardown);
}

function scheduleBridgeReconnect() {
  if (bridgeReconnectTimer) return;
  bridgeReconnectTimer = setTimeout(() => {
    bridgeReconnectTimer = null;
    connectBridgeWs();
  }, WS_RECONNECT_MS);
}

// ---------- 浏览器同源 WS 端点 ----------
function attachBrowserWs(server) {
  server.on('upgrade', (req, socket) => {
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { /* ignore */ }
    if (pathname !== '/api/ws') { socket.destroy(); return; }
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
    );
    browserClients.add(socket);
    // 补发最近一屏事件，前端按 message_id 去重
    const replay = eventBuffer.slice(-WS_REPLAY);
    for (const ev of replay) {
      try { socket.write(wsEncodeText(JSON.stringify(ev), false)); } catch { /* ignore */ }
    }
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { ctl, rest } = wsDecodeFrames(buf, () => { /* 浏览器暂不发动作 */ });
      buf = rest;
      if (ctl.includes('__close__')) socket.end();
    });
    socket.on('close', () => browserClients.delete(socket));
    socket.on('error', () => browserClients.delete(socket));
  });
}

// ---------- HTTP 工具 ----------
function sendJson(res, obj, code = 200) {
  const buf = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  });
}

function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath.slice(1));
  let fp = path.resolve(APP_DIST, rel);
  // 防目录穿越：解析后的路径必须仍在 APP_DIST 内
  if (!fp.startsWith(path.resolve(APP_DIST) + path.sep) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    fp = path.join(APP_DIST, 'index.html'); // SPA 回退
  }
  const ext = path.extname(fp).toLowerCase();
  const buf = fs.readFileSync(fp);
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': buf.length };
  // index.html 不缓存，避免更新后浏览器仍引用旧 hash 的 JS；带内容 hash 的 js/css 可长缓存
  if (ext === '.html') {
    headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
  } else if (ext === '.js' || ext === '.css') {
    headers['Cache-Control'] = 'public, max-age=31536000, immutable';
  }
  res.writeHead(200, headers);
  res.end(buf);
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    if (p === '/api/processes' && req.method === 'GET') {
      return sendJson(res, { processes: listQqProcesses() });
    }

    if (p === '/api/system' && req.method === 'GET') {
      const mem = process.memoryUsage();
      const mb = (n) => Math.round((n / 1024 / 1024) * 10) / 10;
      const uptimeSec = Math.max(0, Math.floor(process.uptime()));
      const d = Math.floor(uptimeSec / 86400);
      const h = Math.floor((uptimeSec % 86400) / 3600);
      const m = Math.floor((uptimeSec % 3600) / 60);
      const s = uptimeSec % 60;
      const human = (d ? `${d}天 ` : '') +
        `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
      return sendJson(res, {
        status: 'ok',
        data: {
          os: { platform: os.platform(), release: os.release(), arch: os.arch(), version: os.version() },
          uptime: { seconds: uptimeSec, human },
          nodeMemory: { rssMB: mb(mem.rss), heapUsedMB: mb(mem.heapUsed), heapTotalMB: mb(mem.heapTotal) },
          systemMemory: { totalMB: mb(os.totalmem()), freeMB: mb(os.freemem()), usedMB: mb(os.totalmem() - os.freemem()) },
        },
      });
    }

    if (p === '/api/launch' && req.method === 'POST') {
      const qqExe = resolveQqExe();
      if (!qqExe) return sendJson(res, { ok: false, error: '未找到 QQ.exe（可设置环境变量 QQ_EXE_PATH 指定安装路径）' }, 500);
      const body = await readBody(req);
      const mode = body && body.mode === 'headless' ? 'headless' : 'headed';
      const allowedMethods = ['qr', 'quick', 'password'];
      const fallbackMethod = mode === 'headless' ? 'qr' : 'quick';
      const method = allowedMethods.includes(body && body.loginMethod) ? body.loginMethod : fallbackMethod;
      // 覆写全局启动模式 + 登录方式标记：桥启动早期读取，决定无头隐藏策略与自动登录路径
      try {
        fs.mkdirSync(path.dirname(LAUNCH_MODE_FILE), { recursive: true });
        fs.writeFileSync(LAUNCH_MODE_FILE, JSON.stringify({
          mode,
          loginMethod: method,
          uin: body && body.uin ? String(body.uin) : '',
          password: body && body.password ? String(body.password) : '',
          ts: Date.now(),
        }));
      } catch { /* ignore */ }
      if (mode === 'headless') {
        if (!fs.existsSync(BOOT_INJECTOR)) return sendJson(res, { ok: false, error: '找不到 BootInjector.exe' }, 500);
        if (!fs.existsSync(BRIDGE_DLL)) return sendJson(res, { ok: false, error: '找不到 isolateprobe.dll' }, 500);
        // 挂起创建前置注入：注入随进程启动就位，窗口/托盘隐藏由桥策略按配置执行
        spawn(BOOT_INJECTOR, [qqExe, BRIDGE_DLL], { detached: true, stdio: 'ignore', cwd: path.dirname(qqExe) }).unref();
      } else {
        spawn(qqExe, [], { detached: true, stdio: 'ignore', cwd: path.dirname(qqExe) }).unref();
      }
      invalidateProcCache();
      return sendJson(res, { ok: true, exe: qqExe, mode });
    }

    if (p === '/api/inject' && req.method === 'POST') {
      const body = await readBody(req);
      const pid = Number(body.pid);
      if (!pid) return sendJson(res, { ok: false, error: '缺少 pid' }, 400);
      if (!fs.existsSync(INJECTOR)) return sendJson(res, { ok: false, error: '找不到 Injector.exe' }, 500);
      if (!fs.existsSync(BRIDGE_DLL)) return sendJson(res, { ok: false, error: '找不到 isolateprobe.dll' }, 500);
      const r = runInjector(pid);
      if (r.code === 0) lastInjectedPid = pid;
      invalidateProcCache();
      return sendJson(res, { ok: r.code === 0, code: r.code, stdout: r.stdout, stderr: r.stderr, bridgePort: resolveBridgePort() });
    }

    if (p === '/api/eject' && req.method === 'POST') {
      const body = await readBody(req);
      const pid = Number(body.pid);
      if (!pid) return sendJson(res, { ok: false, error: '缺少 pid' }, 400);
      await ejectDll(pid);
      invalidateProcCache();
      return sendJson(res, { ok: true, pid });
    }

    if (p === '/api/reinject' && req.method === 'POST') {
      const body = await readBody(req);
      const pid = Number(body.pid);
      if (!pid) return sendJson(res, { ok: false, error: '缺少 pid' }, 400);
      if (!fs.existsSync(INJECTOR)) return sendJson(res, { ok: false, error: '找不到 Injector.exe' }, 500);
      if (!fs.existsSync(BRIDGE_DLL)) return sendJson(res, { ok: false, error: '找不到 isolateprobe.dll' }, 500);
      await ejectDll(pid);
      await sleep(800);
      const r = runInjector(pid);
      if (r.code === 0) lastInjectedPid = pid;
      invalidateProcCache();
      return sendJson(res, { ok: r.code === 0, code: r.code, stdout: r.stdout, stderr: r.stderr, bridgePort: resolveBridgePort() });
    }

    if (p === '/api/kill-qq' && req.method === 'POST') {
      const body = await readBody(req);
      const pid = Number(body && body.pid);
      if (!Number.isInteger(pid) || pid <= 0) {
        return sendJson(res, { ok: false, error: '缺少有效的 QQ PID' }, 400);
      }
      if (!isRunningQqMainPid(pid)) {
        invalidateProcCache();
        return sendJson(res, { ok: false, error: '该 PID 不是运行中的 QQ 主进程，或进程已退出' }, 404);
      }

      let stdout = '';
      let stderr = '';
      try {
        stdout = killQqProcessTree(pid);
      } catch (e) {
        stdout = e.stdout ? String(e.stdout) : '';
        stderr = e.stderr ? String(e.stderr) : (e.message || String(e));
        invalidateProcCache();
        // taskkill 在进程刚好退出时也可能返回非零；复查一次，已退出按成功处理。
        if (!isRunningQqMainPid(pid)) {
          return sendJson(res, { ok: true, pid, stdout, stderr, exitedDuringKill: true });
        }
        return sendJson(res, { ok: false, pid, error: '终止 QQ 失败', stdout, stderr }, 500);
      }

      invalidateProcCache();
      return sendJson(res, { ok: true, pid, stdout, stderr });
    }

    if (p === '/api/logs' && req.method === 'GET') {
      if (url.searchParams.get('file')) {
        return sendJson(res, readLogTail(url.searchParams.get('file')));
      }
      return sendJson(res, { logs: listLogs() });
    }

    if (p === '/api/logs/archive' && req.method === 'GET') {
      const entries = [];
      for (const f of collectLogFiles()) {
        let data;
        try { data = fs.readFileSync(f.path); } catch { continue; }
        const dirTag = f.dir.replace(/[\\:]/g, '_').replace(/^_+/, '');
        entries.push({ name: `${dirTag}/${f.name}`, data });
      }
      if (!entries.length) return sendJson(res, { ok: false, error: '没有可打包的日志' }, 404);
      const zip = buildZip(entries);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="qqonebot-logs-${stamp}.zip"`,
        'Content-Length': zip.length,
      });
      return res.end(zip);
    }

    if (p === '/api/nodes' && req.method === 'GET') {
      return sendJson(res, { nodes: await buildNodes() });
    }

    const nodeMatch = p.match(/^\/api\/nodes\/(\d{5,})\/config$/);
    if (nodeMatch && req.method === 'GET') {
      return sendJson(res, { config: readNodeConfig(nodeMatch[1]) });
    }

    if (nodeMatch && req.method === 'POST') {
      const uin = nodeMatch[1];
      const body = await readBody(req);
      let cfg;
      try {
        // 局部更新：未提交字段沿用磁盘配置
        cfg = sanitizeConfig({ ...readNodeConfig(uin), ...body });
      } catch (e) {
        return sendJson(res, { ok: false, error: e.message }, 400);
      }
      writeNodeConfig(uin, cfg);
      // 在线桥立即应用；离线时仅落盘，下次注入读取
      let appliedPid = 0;
      let applyResult = null;
      const ports = alivePortFiles();
      for (const pidStr of Object.keys(ports)) {
        const pid = Number(pidStr);
        const login = await bridgeRequest('get_login_info', {}, pid);
        const sid = Number(login?.data?.user_id || 0);
        if (sid === Number(uin)) {
          applyResult = await bridgeRequest('apply_config', { ...cfg }, pid, 8000);
          appliedPid = pid;
          break;
        }
      }
      return sendJson(res, {
        ok: true,
        config: cfg,
        appliedPid,
        applyResult,
      });
    }

    if (p === '/api/bridge' && req.method === 'POST') {
      const body = await readBody(req);
      const result = await bridgeRequest(
        body.action,
        body.params,
        Number(body.pid) || 0,
        Number(body.timeoutMs) || 0,
      );
      return sendJson(res, result);
    }

    if (p.startsWith('/api/')) return sendJson(res, { error: '未知接口' }, 404);

    return serveStatic(res, p);
  } catch (e) {
    return sendJson(res, { status: 'error', error: e.message }, 500);
  }
});

// ---------- 退出时卸载桥 ----------
// EJECT_ON_EXIT=0/false/no 时保留 QQ 内的桥继续运行。
const EJECT_ON_EXIT = !/^(0|false|no)$/i.test(process.env.EJECT_ON_EXIT || '1');
function ejectOnExit() {
  if (!EJECT_ON_EXIT) return;
  try {
    const ports = alivePortFiles();
    for (const pidStr of Object.keys(ports)) {
      const marker = path.join(EJECT_DIR, 'eject-' + pidStr + '.flag');
      try { fs.writeFileSync(marker, String(Date.now())); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
process.on('SIGINT', () => { ejectOnExit(); process.exit(130); });
process.on('SIGTERM', () => { ejectOnExit(); process.exit(143); });
process.on('exit', ejectOnExit);

server.listen(PORT, '127.0.0.1', () => {
  if (CONSOLE_DEBUG) {
    console.log(`NebulaCore WebUI [debug]: http://127.0.0.1:${PORT}`);
    console.log(`Bridge: ${BRIDGE}`);
  } else {
    console.log(`[${consoleTimestamp()}] NebulaCore WebUI 已启动：http://127.0.0.1:${PORT}`);
  }
  attachBrowserWs(server);
  connectBridgeWs();
});
