// NebulaCore 原生 OneBot 11 服务端（HTTP + 正向/反向 WebSocket），运行时零第三方依赖。
// 编译成 CommonJS JS 供 QQ 内置 Node 加载。
const http = require("http");
const net = require("net");
const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const LOG_DIR = '/tmp/qqonebot';
const LOG = LOG_DIR + '/ws.log';
try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
}
catch { /* ignore */ }
const log = (s) => {
    try {
        let st = null;
        try {
            st = fs.statSync(LOG);
        }
        catch {
            st = null;
        }
        if (st && st.size >= MAX_LOG_BYTES) {
            try {
                fs.renameSync(LOG, LOG + '.1');
            }
            catch { /* ignore */ }
        }
        fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${s}\n`);
    }
    catch {
        /* ignore */
    }
    try {
        console.log(`[ws] ${s}`);
    }
    catch { /* ignore */ }
};
// 64 位长整型消息 ID 必须以字符串保留精度；JSON 数字落到 double 会丢低位（如 ...37827 -> ...38000）
function parseJsonSafe(text) {
    const safe = String(text).replace(/"(message_id|message_seq|id|reply_msg_id|msg_id)"\s*:\s*(\d{15,})/g, '"$1":"$2"');
    return JSON.parse(safe);
}
function errorText(value) {
    if (!value)
        return '';
    if (typeof value === 'string')
        return value.split('\n')[0].trim();
    if (typeof value === 'object') {
        const v = value;
        return errorText(v.message || v.errMsg || v.error || v.stack);
    }
    return String(value);
}
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : null;
}
// 部分桥 handler 会把内核失败包在 data 里返回；统一识别，避免 OneBot 外层仍报 retcode=0。
function actionFailureMessage(data) {
    const d = asRecord(data);
    if (!d)
        return null;
    const response = asRecord(d.response);
    const meta = asRecord(d.meta) || asRecord(response?.meta);
    const payload = asRecord(d.payload) || asRecord(response?.payload);
    if (d.timeout === true || response?.timeout === true) {
        return 'QQ kernel RPC timeout';
    }
    if (meta?.promiseStatue === 'fail') {
        return errorText(payload) || 'QQ kernel call failed';
    }
    if (payload) {
        if (typeof payload.result === 'number' && payload.result !== 0) {
            return `QQ kernel result=${payload.result}${payload.errMsg ? `:${errorText(payload.errMsg)}` : ''}`;
        }
        if (typeof payload.errCode === 'number' && payload.errCode !== 0) {
            return `QQ kernel errCode=${payload.errCode}${payload.errMsg ? `:${errorText(payload.errMsg)}` : ''}`;
        }
    }
    if (d.ok === false) {
        return errorText(d.error || d.message || d.errMsg) || 'action returned ok=false';
    }
    if (d.status === 'failed') {
        return errorText(d.message || d.error) || 'action returned failed';
    }
    return null;
}
function acceptKey(key) {
    return crypto.createHash('sha1').update(key + MAGIC).digest('base64');
}
function buildHeader(len, masked) {
    const b1 = masked ? 0x80 : 0;
    let header;
    if (len < 126) {
        header = Buffer.from([0x81, b1 | len]);
    }
    else if (len < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = b1 | 126;
        header.writeUInt16BE(len, 2);
    }
    else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = b1 | 127;
        header.writeUInt32BE(0, 2);
        header.writeUInt32BE(len, 6);
    }
    return header;
}
function encodeText(text, masked) {
    const payload = Buffer.from(text, 'utf8');
    if (!masked)
        return Buffer.concat([buildHeader(payload.length, false), payload]);
    const mask = crypto.randomBytes(4);
    const maskedPayload = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++)
        maskedPayload[i] = payload[i] ^ mask[i % 4];
    return Buffer.concat([buildHeader(payload.length, true), mask, maskedPayload]);
}
function encodeFrame(text) {
    return encodeText(text, false);
}
function decodeClientFrames(buf, onText) {
    // 仅处理完整文本帧
    let offset = 0;
    const out = [];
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
        }
        else if (len === 127) {
            len = Number(buf.readBigUInt64BE(p));
            p += 8;
        }
        let mask = null;
        if (masked) {
            mask = buf.slice(p, p + 4);
            p += 4;
        }
        if (p + len > buf.length)
            break;
        const data = buf.slice(p, p + len);
        if (mask)
            for (let i = 0; i < data.length; i++)
                data[i] ^= mask[i % 4];
        if (opcode === 0x1 && fin)
            onText(data.toString('utf8'));
        else if (opcode === 0x8)
            out.push('__close__');
        offset = p + len;
    }
    return out;
}
class OneBotServer {
    port;
    token;
    reverseUrl;
    clients;
    actions;
    reverse = null;
    reverseAlive = false;
    reverseSelfId = '0';
    reverseTimer = null;
    selfId = 0;
    ready = false;
    server = null;
    heartbeat = null;
    heartbeatMs = 10000;
    hideMainWindow = false;
    hideTray = false;
    headless = false;
    // 自定义内容节点的合并转发中转账号（QQ号或 uid）：中间记录会先发到该私聊再撤回，避免污染目标会话
    forwardRelay = '';
    constructor(opts = {}) {
        this.port = opts.port || 8899;
        this.token = opts.token || '';
        this.reverseUrl = opts.reverseWsUrl || '';
        this.clients = new Set();
        this.actions = new Map(); // OneBot action -> handler(params)
    }
    hasAction(action) {
        return this.actions.has(action);
    }
    on(action, handler) {
        this.actions.set(action, handler);
    }
    reverseSend(obj) {
        if (!this.reverseAlive || !this.reverse)
            return;
        const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
        try {
            this.reverse.write(encodeText(text, true));
        }
        catch {
            /* ignore */
        }
    }
    broadcast(event) {
        const text = JSON.stringify(event);
        for (const ws of this.clients) {
            try {
                ws.write(encodeFrame(text));
            }
            catch {
                /* ignore */
            }
        }
        this.reverseSend(text);
        if (event.meta_event_type !== 'heartbeat')
            log('broadcast ' + text.slice(0, 200));
    }
    reply(ws, echo, data, status = 'ok', retcode = 0, message = '') {
        const masked = ws === this.reverse; // 反向 WS：客户端→服务端帧必须掩码
        try {
            const envelope = { status, retcode, data, echo };
            if (message)
                envelope.message = message;
            ws.write(encodeText(JSON.stringify(envelope), masked));
        }
        catch {
            /* ignore */
        }
    }
    async handleAction(ws, payload) {
        const { action, params = {}, echo } = payload;
        const h = this.actions.get(action);
        if (!h) {
            return this.reply(ws, echo, null, 'failed', 1404, 'unknown action');
        }
        try {
            const data = await h(params);
            const failure = actionFailureMessage(data);
            if (failure)
                this.reply(ws, echo, data, 'failed', 1200, failure);
            else
                this.reply(ws, echo, data);
        }
        catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            this.reply(ws, echo, null, 'failed', 1200, msg);
        }
    }
    scheduleReconnect() {
        if (this.reverseTimer)
            return;
        this.reverseTimer = setTimeout(() => {
            this.reverseTimer = null;
            this.connectReverse();
        }, 5000);
    }
    // self_id 变化后重连，刷新握手头
    refreshReverse() {
        if (!this.reverseUrl)
            return;
        const want = String(this.selfId || '0');
        if (this.reverseAlive && this.reverseSelfId !== want) {
            log('refresh reverse ws, self_id=' + want);
            try {
                if (this.reverse)
                    this.reverse.destroy();
            }
            catch {
                /* ignore */
            }
            this.reverse = null;
            this.reverseAlive = false;
            this.connectReverse();
        }
    }
    connectReverse() {
        if (!this.reverseUrl)
            return;
        let u;
        try {
            u = new URL(this.reverseUrl);
        }
        catch (e) {
            log('reverse ws bad url: ' + (e instanceof Error ? e.message : String(e)));
            return;
        }
        const host = u.hostname;
        const port = Number(u.port || 80);
        const path = u.pathname || '/ws';
        const key = crypto.randomBytes(16).toString('base64');
        this.reverseSelfId = String(this.selfId || '0');
        const sock = net.connect(port, host);
        this.reverse = sock;
        let handshake = false;
        let buf = Buffer.alloc(0);
        sock.on('connect', () => {
            sock.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\n` +
                `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
                `X-Client-Role: universal\r\nX-Self-ID: ${this.reverseSelfId}\r\n\r\n`);
        });
        sock.on('data', (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            if (!handshake) {
                const idx = buf.indexOf('\r\n\r\n');
                if (idx < 0)
                    return;
                const head = buf.slice(0, idx).toString('utf8');
                buf = buf.slice(idx + 4);
                if (!/^HTTP\/1\.1 101/.test(head.split('\r\n')[0])) {
                    log('reverse ws handshake failed: ' + head.split('\r\n')[0]);
                    sock.destroy();
                    return;
                }
                handshake = true;
                this.reverseAlive = true;
                log('reverse ws connected: ' + this.reverseUrl);
                this.reverseSend({
                    post_type: 'meta_event',
                    meta_event_type: 'lifecycle',
                    sub_type: 'connect',
                    self_id: this.selfId,
                    time: Math.floor(Date.now() / 1000),
                });
            }
            const ctl = decodeClientFrames(buf, (text) => {
                let p = null;
                try {
                    p = parseJsonSafe(text);
                }
                catch {
                    return;
                }
                if (p && typeof p === 'object' && 'action' in p) {
                    this.handleAction(sock, p);
                }
            });
            buf = Buffer.alloc(0);
            if (ctl.includes('__close__')) {
                try {
                    sock.end();
                }
                catch {
                    /* ignore */
                }
            }
        });
        sock.on('close', () => {
            const isCurrent = this.reverse === sock;
            this.reverseAlive = false;
            if (isCurrent)
                this.reverse = null;
            if (isCurrent) {
                log('reverse ws closed, reconnect in 5s');
                this.scheduleReconnect();
            }
            else
                log('reverse ws old socket closed');
        });
        sock.on('error', (e) => {
            const isCurrent = this.reverse === sock;
            this.reverseAlive = false;
            if (isCurrent) {
                this.reverse = null;
                log('reverse ws error: ' + e.message);
                this.scheduleReconnect();
            }
        });
    }
    start() {
        const server = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            if (req.method === 'GET' && req.url && req.url.startsWith('/get_status')) {
                return res.end(JSON.stringify({
                    status: 'ok',
                    retcode: 0,
                    data: { online: this.ready, good: true, self_id: this.selfId, clients: this.clients.size },
                }));
            }
            if (req.method === 'POST') {
                let body = '';
                req.on('data', (c) => {
                    body += c;
                });
                req.on('end', async () => {
                    let p = {};
                    try {
                        p = parseJsonSafe(body || '{}');
                    }
                    catch {
                        return res.end(JSON.stringify({ status: 'failed', retcode: 1400 }));
                    }
                    if (this.token && req.headers.authorization !== `Bearer ${this.token}`) {
                        return res.end(JSON.stringify({ status: 'failed', retcode: 1401 }));
                    }
                    const action = String(p.action);
                    const params = (p.params || {});
                    const h = this.actions.get(action);
                    if (!h) {
                        return res.end(JSON.stringify({ status: 'failed', retcode: 1404, message: 'unknown action', data: null, echo: p.echo }));
                    }
                    try {
                        const data = await h(params);
                        const failure = actionFailureMessage(data);
                        if (failure) {
                            res.end(JSON.stringify({ status: 'failed', retcode: 1200, message: failure, data, echo: p.echo }));
                        }
                        else {
                            res.end(JSON.stringify({ status: 'ok', retcode: 0, data, echo: p.echo }));
                        }
                    }
                    catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        res.end(JSON.stringify({ status: 'failed', retcode: 1200, message: msg, data: null, echo: p.echo }));
                    }
                });
                return;
            }
            res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { name: 'nebulacore-selfmade', port: this.port } }));
        });
        server.on('upgrade', (req, socket) => {
            const key = req.headers['sec-websocket-key'];
            if (!key) {
                socket.destroy();
                return;
            }
            const headers = [
                'HTTP/1.1 101 Switching Protocols',
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Accept: ${acceptKey(key)}`,
                '',
                '',
            ].join('\r\n');
            socket.write(headers);
            this.clients.add(socket);
            log('ws client connected, total=' + this.clients.size);
            if (this.ready) {
                socket.write(encodeFrame(JSON.stringify({
                    post_type: 'meta_event',
                    meta_event_type: 'lifecycle',
                    sub_type: 'connect',
                    self_id: this.selfId,
                    time: Math.floor(Date.now() / 1000),
                })));
            }
            socket.on('data', (buf) => {
                const ctl = decodeClientFrames(buf, (text) => {
                    let p = null;
                    try {
                        p = parseJsonSafe(text);
                    }
                    catch {
                        return;
                    }
                    if (p && typeof p === 'object' && 'action' in p) {
                        this.handleAction(socket, p);
                    }
                });
                if (ctl.includes('__close__')) {
                    try {
                        socket.end();
                    }
                    catch {
                        /* ignore */
                    }
                }
            });
            socket.on('close', () => {
                this.clients.delete(socket);
                log('ws client closed, total=' + this.clients.size);
            });
            socket.on('error', () => {
                this.clients.delete(socket);
            });
        });
        const basePort = this.port;
        let bump = 0;
        // 端口占用时顺延，并写入 ports/<pid>.json
        const bind = (port) => {
            const onErr = (e) => {
                server.removeListener('error', onErr);
                if (e && e.code === 'EADDRINUSE' && bump < 20) {
                    bump++;
                    bind(port + 1);
                    return;
                }
                log('onebot listen failed on ' + port + ': ' + (e && e.message));
            };
            server.once('error', onErr);
            server.listen(port, '127.0.0.1', () => {
                server.removeListener('error', onErr);
                this.port = port;
                log(`onebot http+ws listening on 127.0.0.1:${port}`);
                try {
                    if (!fs.existsSync('/tmp/qqonebot/ports'))
                        fs.mkdirSync('/tmp/qqonebot/ports', { recursive: true });
                    fs.writeFileSync(`/tmp/qqonebot/ports/${process.pid}.json`, JSON.stringify({ pid: process.pid, port, ts: Date.now() }));
                }
                catch {
                    /* ignore */
                }
            });
        };
        bind(basePort);
        this.server = server;
        if (this.reverseUrl)
            this.connectReverse();
        this.startHeartbeat(this.heartbeatMs);
        return server;
    }
    startHeartbeat(ms) {
        try {
            if (this.heartbeat)
                clearInterval(this.heartbeat);
        }
        catch {
            /* ignore */
        }
        this.heartbeatMs = Math.min(600000, Math.max(3000, Math.round(ms || 10000)));
        this.heartbeat = setInterval(() => {
            this.broadcast({
                post_type: 'meta_event',
                meta_event_type: 'heartbeat',
                time: Math.floor(Date.now() / 1000),
                self_id: this.selfId || 0,
                status: { online: this.ready, good: true },
                interval: this.heartbeatMs,
            });
        }, this.heartbeatMs);
    }
    // 热应用节点配置；反向 WS 地址变化时重建连接
    applyConfig(cfg = {}) {
        if (typeof cfg.token === 'string')
            this.token = cfg.token;
        if (Number(cfg.heartbeatMs) >= 3000)
            this.startHeartbeat(Number(cfg.heartbeatMs));
        if (cfg.hideMainWindow !== undefined)
            this.hideMainWindow = !!cfg.hideMainWindow;
        if (cfg.hideTray !== undefined)
            this.hideTray = !!cfg.hideTray;
        if (cfg.headless !== undefined)
            this.headless = !!cfg.headless;
        if (cfg.forwardRelay !== undefined)
            this.forwardRelay = String(cfg.forwardRelay || '').trim();
        // 未传反向字段时保留当前连接
        if (cfg.reverseEnabled !== undefined || cfg.reverseWsUrl !== undefined) {
            let url;
            if (cfg.reverseEnabled === false) {
                url = '';
            }
            else if (cfg.reverseWsUrl !== undefined) {
                url = String(cfg.reverseWsUrl || '');
            }
            else {
                url = this.reverseUrl;
            }
            if (url !== this.reverseUrl) {
                this.reverseUrl = url;
                try {
                    if (this.reverse)
                        this.reverse.destroy();
                }
                catch {
                    /* ignore */
                }
                this.reverse = null;
                this.reverseAlive = false;
                if (this.reverseUrl)
                    this.connectReverse();
            }
        }
    }
    getNodeConfig() {
        return {
            reverseEnabled: !!this.reverseUrl,
            reverseWsUrl: this.reverseUrl,
            token: this.token,
            heartbeatMs: this.heartbeatMs,
            hideMainWindow: this.hideMainWindow,
            hideTray: this.hideTray,
            headless: this.headless,
            forwardRelay: this.forwardRelay,
            clients: this.clients.size,
            port: this.port,
        };
    }
    getHideMainWindow() {
        return this.hideMainWindow;
    }
    getHideTray() {
        return this.hideTray;
    }
    getHeadless() {
        return this.headless;
    }
    // 关闭监听、WS 和定时器，避免重复 eval 后资源叠加
    close() {
        try {
            if (this.heartbeat)
                clearInterval(this.heartbeat);
        }
        catch {
            /* ignore */
        }
        this.heartbeat = null;
        try {
            if (this.reverseTimer)
                clearTimeout(this.reverseTimer);
        }
        catch {
            /* ignore */
        }
        this.reverseTimer = null;
        try {
            if (this.reverse)
                this.reverse.destroy();
        }
        catch {
            /* ignore */
        }
        this.reverse = null;
        this.reverseAlive = false;
        for (const c of this.clients) {
            try {
                c.destroy();
            }
            catch {
                /* ignore */
            }
        }
        this.clients.clear();
        try {
            if (this.server)
                this.server.close();
        }
        catch {
            /* ignore */
        }
        this.server = null;
    }
}
var __OneBot = OneBotServer;
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// 自研 OneBot for QQ：主进程注入入口 v2（TypeScript 版）
// 由 CommonJS inject.js 迁移，编译成 CommonJS JS 供 QQ 内置 Node 加载。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const server_1 = { OneBotServer: __OneBot };
// 桥注入启动时刻（eval 时打点）；运行时间按桥自身算，不含 QQ 进程存活时长
const injectBootAt = Date.now();
// 项目名与版本号，#NC 卡片/版本接口/帮助文本统一取这里
const BOT_NAME = 'NebulaCore';
const BOT_VERSION = '0.0.2-beta';
const G = globalThis;
// ---------- 账号身份识别工具 ----------
const UIN_RE = /^\d{5,10}$/;
function validUin(v) {
    const s = String(v == null ? '' : v).trim();
    return UIN_RE.test(s) ? s : '';
}
function extractLoginIdentity(payload) {
    if (!payload || typeof payload !== 'object')
        return null;
    const containers = [payload, payload && payload.payload, payload.response, payload.data, payload.result].filter(Boolean);
    const candidates = [];
    for (const c of containers) {
        if (!c || typeof c !== 'object')
            continue;
        const rawList = c.LocalLoginInfoList;
        const list = Array.isArray(rawList)
            ? rawList
            : rawList && typeof rawList === 'object'
                ? Object.values(rawList)
                : [];
        for (const e of list) {
            const uin = validUin(e && (e.uin || e.account || e.localUin));
            if (uin)
                candidates.push({ e, uin });
        }
        const topUin = validUin(c.account || c.uin);
        if (topUin)
            return { uin: topUin, uid: String(c.uid || ''), nick: String(c.nickName || c.nick || '') };
    }
    if (!candidates.length)
        return null;
    // LocalLoginInfoList 是本机历史账号；优先取 isUserLogin=true 的当前登录项，别误取列表首项
    const active = candidates.find((x) => x.e && x.e.isUserLogin === true) || candidates[0];
    const e = active.e;
    return {
        uin: active.uin,
        uid: String((e && (e.uid || e.localUid)) || ''),
        nick: String((e && (e.nickName || e.nickname || e.nick)) || ''),
    };
}
// 按 uin 在登录列表里找身份，用于回填昵称 / uid
function findLoginIdentity(payload, uin) {
    if (!payload || typeof payload !== 'object' || !uin)
        return null;
    const containers = [payload, payload && payload.payload, payload.response, payload.data, payload.result].filter(Boolean);
    for (const c of containers) {
        const rawList = c && c.LocalLoginInfoList;
        const list = Array.isArray(rawList)
            ? rawList
            : rawList && typeof rawList === 'object'
                ? Object.values(rawList)
                : [];
        for (const e of list) {
            const euin = validUin(e && (e.uin || e.account || e.localUin));
            if (euin === uin) {
                return {
                    uin: euin,
                    uid: String((e && (e.uid || e.localUid)) || ''),
                    nick: String((e && (e.nickName || e.nickname || e.nick)) || ''),
                };
            }
        }
    }
    return null;
}
function partitionUin() {
    try {
        const parts = path.join(process.env.APPDATA || '', 'QQ', 'Partitions');
        if (!fs.existsSync(parts))
            return '';
        let bestUin = '';
        let bestMt = -Infinity;
        for (const d of fs.readdirSync(parts)) {
            if (!d.startsWith('qqnt_'))
                continue;
            const uin = validUin(d.slice('qqnt_'.length));
            if (!uin)
                continue;
            const st = fs.statSync(path.join(parts, d));
            if (st.mtimeMs > bestMt) {
                bestMt = st.mtimeMs;
                bestUin = uin;
            }
        }
        return bestUin;
    }
    catch {
        return '';
    }
}
const STATE = '/tmp/qqonebot';
fs.mkdirSync(STATE, { recursive: true });
// 托盘拦截标记：存在则探针 DLL 拦截 Shell_NotifyIconW/A 的 ADD/MODIFY，机制同 eject flag
const TRAY_FLAG = path.join(STATE, 'tray-block.flag');
// 启动模式 + 登录方式标记：后端 /api/launch 拉起时覆写，桥启动早期读取，决定是否隐藏登录窗及续接路径
const LAUNCH_MODE_FILE = path.join(STATE, 'launch-mode.json');
function readLaunchPref() {
    const pref = { mode: 'headed', loginMethod: 'qr', uin: '', password: '' };
    try {
        if (fs.existsSync(LAUNCH_MODE_FILE)) {
            const j = JSON.parse(fs.readFileSync(LAUNCH_MODE_FILE, 'utf8'));
            if (j && j.mode === 'headless')
                pref.mode = 'headless';
            if (j && (j.loginMethod === 'qr' || j.loginMethod === 'quick' || j.loginMethod === 'password'))
                pref.loginMethod = j.loginMethod;
            pref.uin = String((j && j.uin) || '');
            pref.password = String((j && j.password) || '');
        }
    }
    catch { /* ignore */ }
    return pref;
}
function readLaunchMode() {
    return readLaunchPref().mode;
}
// 日志超阈值轮转：当前文件改名 <name>.1（覆盖旧轮转）后新建写入，防止长期运行占满磁盘
const MAX_LOG_BYTES = 2 * 1024 * 1024;
function appendLog(file, s) {
    const fp = path.join(STATE, file);
    try {
        let st = null;
        try {
            st = fs.statSync(fp);
        }
        catch {
            st = null;
        }
        if (st && st.size >= MAX_LOG_BYTES) {
            try {
                fs.renameSync(fp, fp + '.1');
            }
            catch { /* ignore */ }
        }
        fs.appendFileSync(fp, `[${new Date().toISOString()}] ${s}\n`);
    }
    catch {
        /* ignore */
    }
}
const w = (f, s) => {
    appendLog(f, s);
    try {
        console.log(`[${f}] ${s}`);
    }
    catch { /* ignore */ }
};
w('boot.log', '=== inject entered pid=' + process.pid);
// ---------- 内核初始化参数探针（可选，默认不落盘）：设置 QQONEBOT_PROBE_DIR 才输出 ----------
try {
    const PROBE_OUT = process.env.QQONEBOT_PROBE_DIR
        ? path.join(process.env.QQONEBOT_PROBE_DIR, 'init-args.json')
        : '';
    const patchEngine = (exp, tag) => {
        try {
            if (!exp || !exp.NodeIQQNTWrapperEngine)
                return false;
            const P = exp.NodeIQQNTWrapperEngine.prototype;
            if (P.__probeHooked)
                return true;
            P.__probeHooked = 1;
            const origInit = P.initWithDeskTopConfig;
            P.initWithDeskTopConfig = function (...args) {
                try {
                    if (PROBE_OUT) {
                        fs.writeFileSync(PROBE_OUT, JSON.stringify(args, (k, v) => {
                            if (typeof v === 'function')
                                return '[[Function]]';
                            if (typeof v === 'string' && v.length > 1200)
                                return v.slice(0, 1200) + '...';
                            return v;
                        }, 2));
                    }
                    // 捕获 Engine 实例 this：顺 Engine→Session→ForwardMgr 链路找打包算子
                    G.__engineInstance = this;
                    w('engine-probe.log', 'Engine instance captured via ' + tag + ' methods=[' + protoMethods(this).join(',') + ']');
                    w('boot.log', '[probe] initWithDeskTopConfig captured via ' + tag);
                }
                catch (e) {
                    w('boot.log', '[probe] write err ' + e.message);
                }
                return origInit.apply(this, args);
            };
            w('boot.log', '[probe] engine hooked via ' + tag);
            return true;
        }
        catch {
            return false;
        }
    };
    G.__probePatchEngine = patchEngine;
    const M = require('module');
    const origMLoad = M._load;
    M._load = function (request, parent, isMain) {
        const ret = origMLoad.apply(this, arguments);
        try {
            if (typeof request === 'string' && request.indexOf('wrapper.node') >= 0)
                patchEngine(ret, 'require:' + request);
        }
        catch {
            /* ignore */
        }
        return ret;
    };
    w('boot.log', '[probe] installed');
}
catch (e) {
    w('boot.log', '[probe] install err ' + e.message);
}
// ---------- 发送限速：两次外发 RPC 最小间隔，防限频 / 重复刷屏 ----------
const SEND_MIN_GAP = 800; // ms
let sendChain = Promise.resolve();
let lastSendAt = 0;
function enqueueSend(fn) {
    return new Promise((resolve, reject) => {
        sendChain = sendChain
            .then(async () => {
            const wait = lastSendAt + SEND_MIN_GAP - Date.now();
            if (wait > 0)
                await new Promise((r) => setTimeout(r, wait));
            lastSendAt = Date.now();
            try {
                resolve(await fn());
            }
            catch (e) {
                reject(e);
            }
        })
            .catch(() => { });
    });
}
// ---------- 入站去抖：3 秒内同 peer / 发送人 / 文本的重复推送丢弃 ----------
const recentMsg = new Map();
function isDuplicate(peer, sender, text) {
    const key = String(peer) + '|' + String(sender) + '|' + String(text);
    const now = Date.now();
    for (const [k, t] of recentMsg)
        if (now - t > 3000)
            recentMsg.delete(k);
    if (recentMsg.has(key))
        return true;
    recentMsg.set(key, now);
    return false;
}
// ---------- 消息缓存：msgId -> 归一化记录，供 get_msg 和出站引用气泡查表 ----------
const msgCache = new Map();
const MSG_CACHE_MAX = 300;
function cacheMessage(ev, m) {
    try {
        const rec = {
            message_id: ev.message_id,
            message_seq: ev.message_seq || '',
            time: ev.time || Math.floor(Date.now() / 1000),
            message_type: ev.message_type,
            group_id: ev.group_id,
            user_id: ev.user_id,
            uid: ev.uid || (ev.sender && ev.sender.uid) || '',
            sender_uid: m.senderUid || '',
            sender_uin: ev.sender && ev.sender.user_id,
            sender_nickname: ev.sender && ev.sender.nickname,
            peer_uid: m.peerUid || '',
            chat_type: Number(m.chatType) || 1,
            client_seq: String(m.clientSeq || '0'),
            segs: ev.message,
            raw_message: ev.raw_message || '',
            has_pic: Array.isArray(ev.message) && ev.message.some((s) => s && s.type === 'image'),
        };
        msgCache.set(ev.message_id, rec);
        if (msgCache.size > MSG_CACHE_MAX)
            msgCache.delete(msgCache.keys().next().value);
    }
    catch {
        /* ignore */
    }
}
const mediaCache = new Map();
const mediaMsgElem = new Map(); // msgId:elemId -> uuid
const MEDIA_CACHE_MAX = 800;
function mediaKey(msgId, elemId) {
    return String(msgId || '') + ':' + String(elemId || '');
}
function rememberMedia(patch) {
    try {
        const uuid = String(patch.uuid || '');
        const key = mediaKey(patch.msgId, patch.elemId);
        let entry;
        if (uuid && mediaCache.has(uuid))
            entry = mediaCache.get(uuid);
        else if (key !== ':' && mediaMsgElem.has(key))
            entry = mediaCache.get(mediaMsgElem.get(key));
        if (!entry) {
            entry = {
                uuid, msgId: String(patch.msgId || ''), elemId: String(patch.elemId || ''),
                peerUid: '', chatType: 0, path: '', thumbPath: '', md5: '',
                width: 0, height: 0, size: 0, fileName: '', updatedAt: Date.now(),
            };
        }
        if (uuid)
            entry.uuid = uuid;
        if (patch.msgId != null)
            entry.msgId = String(patch.msgId);
        if (patch.elemId != null)
            entry.elemId = String(patch.elemId);
        if (patch.peerUid != null)
            entry.peerUid = String(patch.peerUid);
        if (patch.chatType != null)
            entry.chatType = Number(patch.chatType) || 0;
        if (patch.path)
            entry.path = String(patch.path);
        if (patch.thumbPath)
            entry.thumbPath = String(patch.thumbPath);
        if (patch.md5)
            entry.md5 = String(patch.md5);
        if (patch.width != null)
            entry.width = Number(patch.width) || 0;
        if (patch.height != null)
            entry.height = Number(patch.height) || 0;
        if (patch.size != null)
            entry.size = Number(patch.size) || 0;
        if (patch.fileName)
            entry.fileName = String(patch.fileName);
        entry.updatedAt = Date.now();
        if (uuid) {
            mediaCache.set(uuid, entry);
            mediaMsgElem.set(mediaKey(entry.msgId, entry.elemId), uuid);
        }
        while (mediaCache.size > MEDIA_CACHE_MAX)
            mediaCache.delete(mediaCache.keys().next().value);
    }
    catch {
        /* ignore */
    }
}
function lookupMedia(uuid, msgId, elemId) {
    const u = String(uuid || '');
    if (u && mediaCache.has(u))
        return mediaCache.get(u);
    const key = mediaKey(msgId, elemId);
    if (key !== ':' && mediaMsgElem.has(key))
        return mediaCache.get(mediaMsgElem.get(key)) || null;
    return null;
}
// thumbPath 运行时可能是字符串路径，也可能是 {path/url} 对象；统一抽路径
function mediaPathOf(v) {
    if (v == null)
        return '';
    if (typeof v === 'string')
        return v;
    if (typeof v === 'object')
        return String(v.path || v.localPath || v.filePath || v.url || '');
    return '';
}
// 本地文件是否真实落盘；注入实例里 fs 调用需容错，路径不存在/无权限都按未下载处理
function fileExists(p) {
    if (!p)
        return false;
    try {
        return fs.existsSync(p);
    }
    catch {
        return false;
    }
}
// 下载完成事件：原图/原文件落 path，缩略图落 thumbPath；消息到达时还没下完的，后续用此缓存回填
function handleRichMediaComplete(payload) {
    try {
        const info = (payload && payload.notifyInfo) || payload || {};
        const cf = info.commonFileInfo || {};
        const downType = Number(info.fileDownType != null ? info.fileDownType : 0);
        const filePath = String(info.filePath || cf.filePath || '');
        const patch = {
            uuid: String(cf.uuid || info.fileId || ''),
            msgId: cf.msgId || info.msgId || '',
            elemId: cf.elemId || info.msgElementId || '',
            peerUid: cf.peerUid || '',
            chatType: cf.chatType != null ? Number(cf.chatType) : 0,
            md5: cf.md5 || info.md5 || '',
            fileName: cf.fileName || info.fileName || '',
            size: Number(cf.fileSize || info.totalSize || 0),
            width: Number(cf.fileWidth || info.fileWidth || 0),
            height: Number(cf.fileHeight || info.fileHeight || 0),
        };
        if (downType === 2)
            patch.thumbPath = filePath;
        else
            patch.path = filePath;
        rememberMedia(patch);
    }
    catch (e) {
        w('msgdbg.log', 'richMediaComplete err ' + (e && e.message));
    }
}
// 入站图片段：优先取元素自带本地路径/尺寸，缓存兜底；不拼公网 URL
function picSegment(pe, m) {
    const uuid = String(pe.fileUuid || '');
    const cached = lookupMedia(uuid, m && m.msgId, '');
    const path = String(pe.sourcePath || cached?.path || '');
    const thumb = mediaPathOf(pe.thumbPath) || cached?.thumbPath || '';
    return {
        type: 'image',
        data: {
            file: uuid || pe.fileName || '',
            url: pe.originImageUrl || '',
            file_uuid: uuid,
            md5: pe.md5HexStr || cached?.md5 || '',
            sub_type: pe.picSubType != null ? Number(pe.picSubType) : undefined,
            name: pe.fileName || '',
            path,
            thumb_path: thumb,
            width: Number(pe.picWidth) || cached?.width || 0,
            height: Number(pe.picHeight) || cached?.height || 0,
            size: Number(pe.fileSize) || cached?.size || 0,
            transfer_status: Number(pe.transferStatus) || 0,
            downloaded: fileExists(path),
        },
    };
}
function recordSegment(pt) {
    const uuid = String(pt.fileUuid || '');
    return {
        type: 'record',
        data: {
            file: uuid, file_uuid: uuid, name: pt.fileName || '',
            path: mediaPathOf(pt.sourcePath || pt.filePath) || '',
            size: Number(pt.fileSize) || 0,
            transfer_status: Number(pt.transferStatus) || 0,
        },
    };
}
function videoSegment(ve) {
    const uuid = String(ve.fileUuid || '');
    return {
        type: 'video',
        data: {
            file: uuid, file_uuid: uuid, name: ve.fileName || '',
            path: ve.filePath || '', md5: ve.videoMd5 || '',
            size: Number(ve.fileSize) || 0,
            width: Number(ve.thumbWidth) || 0, height: Number(ve.thumbHeight) || 0,
            thumb_path: mediaPathOf(ve.thumbPath) || '',
            transfer_status: Number(ve.transferStatus) || 0,
        },
    };
}
// ---------- 深拷贝序列化：带上非枚举字段 ----------
function deep(v, depth = 0, seen = new WeakSet(), max = 3) {
    if (v === null || v === undefined)
        return v;
    const t = typeof v;
    if (t === 'function')
        return '[fn ' + (v.name || '') + ']';
    if (t !== 'object')
        return v;
    if (seen.has(v))
        return '[circular]';
    seen.add(v);
    const out = {};
    let keys = [];
    try {
        keys = Reflect.ownKeys(v).filter((k) => typeof k === 'string');
    }
    catch {
        /* ignore */
    }
    for (const k of keys) {
        let val;
        try {
            val = v[k];
        }
        catch {
            out[k] = '[getter err]';
            continue;
        }
        if (typeof val === 'function')
            out[k] = '[fn ' + (val.name || '') + ']';
        else if (val && typeof val === 'object')
            out[k] = depth < max ? deep(val, depth + 1, seen, max) : '[obj]';
        else
            out[k] = val;
    }
    // 不写 __proto：赋值会改原型链，序列化后只剩 "__proto":"Object" 噪声
    return out;
}
// 把 Buffer/Uint8Array 转成 {__b64, __len} 快照，防大二进制被深拷贝破坏
function collectBuffers(obj, depth = 0, seen = new WeakSet(), maxDepth = 4) {
    if (obj === null || obj === undefined)
        return obj;
    if (Buffer.isBuffer(obj))
        return { __b64: obj.toString('base64'), __len: obj.length };
    if (obj instanceof Uint8Array)
        return { __b64: Buffer.from(obj).toString('base64'), __len: obj.length };
    if (typeof obj !== 'object')
        return obj;
    if (seen.has(obj))
        return '[circular]';
    seen.add(obj);
    if (depth > maxDepth)
        return '[obj]';
    const out = {};
    let keys = [];
    try {
        keys = Reflect.ownKeys(obj).filter((k) => typeof k === 'string');
    }
    catch {
        /* ignore */
    }
    for (const k of keys) {
        let val;
        try {
            val = obj[k];
        }
        catch {
            continue;
        }
        out[k] = collectBuffers(val, depth + 1, seen, maxDepth);
    }
    return out;
}
// 沿原型链枚举方法名（只读，不调用任何 native 方法）
function protoMethods(obj, depth = 4) {
    const seen = new Set();
    let cur = obj;
    let d = 0;
    while (cur && d < depth) {
        for (const k of Object.getOwnPropertyNames(cur)) {
            try {
                if (typeof cur[k] === 'function')
                    seen.add(k);
            }
            catch { /* ignore */ }
        }
        cur = Object.getPrototypeOf(cur);
        d++;
    }
    return Array.from(seen).sort();
}
const electron = require('electron');
const { ipcMain, app, BrowserWindow } = electron;
// ---------- 1. 启动自研 OneBot 服务 ----------
// 重复 eval（DLL 卸载后重新注入）：先关停上一轮实例，避免旧端口、心跳定时器、反向 WS 叠加
const PREV_OB = G.__obBridge;
if (PREV_OB) {
    try {
        if (PREV_OB.__probeTimer)
            clearInterval(PREV_OB.__probeTimer);
    }
    catch { /* ignore */ }
    try {
        if (typeof PREV_OB.close === 'function')
            PREV_OB.close();
    }
    catch { /* ignore */ }
}
// 上一轮给 webContents.send 套的拦截必须还原：否则旧闭包继续吃推送，新实例永远收不到
try {
    const prev = G.__qqSendWraps;
    if (prev) {
        for (const [wc, rec] of prev) {
            try {
                wc.send = rec.orig;
            }
            catch { /* ignore */ }
        }
        prev.clear();
    }
}
catch { /* ignore */ }
const ob = new server_1.OneBotServer({
    port: 8899,
    token: '',
    reverseWsUrl: process.env.OB_REVERSE_WS || 'ws://127.0.0.1:6199/ws',
});
ob.start();
G.__obBridge = ob;
w('boot.log', 'onebot server started on 8899');
// 启动早期先按全局启动模式标记应用无头策略；节点配置在身份解析后再热应用覆盖
const launchPref = readLaunchPref();
ob.applyConfig({ headless: launchPref.mode === 'headless' });
w('boot.log', 'launch mode=' + launchPref.mode + ' loginMethod=' + launchPref.loginMethod + (launchPref.uin ? ' uin=' + launchPref.uin : ''));
// ---------- 节点配置（按 QQ 号持久化到 C:\tmp\qqonebot\nodes\<uin>.json，身份解析后读取并热应用） ----------
const NODE_CONFIG_DIR = process.platform === 'win32'
    ? path.join(process.env.SystemDrive || 'C:', 'tmp', 'qqonebot', 'nodes')
    : '/tmp/qqonebot/nodes';
const NODE_CONFIG_DEFAULTS = {
    reverseEnabled: true,
    reverseWsUrl: process.env.OB_REVERSE_WS || 'ws://127.0.0.1:6199/ws',
    token: '',
    heartbeatMs: 10000,
    hideMainWindow: false,
    hideTray: false,
    forwardRelay: '',
};
function readNodeConfigFile(uin) {
    const out = { ...NODE_CONFIG_DEFAULTS };
    try {
        const fp = path.join(NODE_CONFIG_DIR, String(uin) + '.json');
        if (fs.existsSync(fp))
            Object.assign(out, JSON.parse(fs.readFileSync(fp, 'utf8')));
    }
    catch {
        /* ignore */
    }
    return out;
}
function applyPersistedNodeConfig() {
    if (!ob || !ob.selfId)
        return;
    const configFile = path.join(NODE_CONFIG_DIR, String(ob.selfId) + '.json');
    let configMtime = 'missing';
    try {
        if (fs.existsSync(configFile))
            configMtime = fs.statSync(configFile).mtime.toISOString();
    }
    catch {
        /* ignore */
    }
    try {
        const cfg = readNodeConfigFile(ob.selfId);
        // 隐藏类开关只由启动模式决定：有头拉起时强制显示主窗/后台池窗/托盘，不被节点配置里
        // 残留的 hideMainWindow/hideTray=true 覆盖；无头模式由窗口策略层 headless 兜底强制隐藏。
        if (readLaunchMode() === 'headed') {
            cfg.hideMainWindow = false;
            cfg.hideTray = false;
        }
        if (typeof ob.applyConfig === 'function')
            ob.applyConfig(cfg);
        w('boot.log', 'node config applied uin=' + ob.selfId + ' file=' + configFile + ' mtime=' + configMtime + ' reverse=' + (cfg.reverseEnabled ? cfg.reverseWsUrl : 'off'));
    }
    catch (e) {
        w('boot.log', 'node config apply failed file=' + configFile + ': ' + (e && e.message));
    }
}
// ---------- 2. 捕获 ipcMain 注册的处理器（可直接派发请求） ----------
const handlers = new Map(); // channel -> listener[]
const origOn = ipcMain.on.bind(ipcMain);
// 抓渲染进程 -> 主进程的真实请求：在每个通道注册时顺手 prepend 一个记录器
const reqHooked = new Set();
function hookReqChannel(ch) {
    if (reqHooked.has(ch))
        return;
    reqHooked.add(ch);
    try {
        ipcMain.prependListener(ch, (ev, req, cmd) => {
            try {
                const nm = (cmd && cmd.cmdName) || '';
                const payloadSnap = deep(cmd && cmd.payload, 0, new WeakSet(), 6);
                const logCmd = /^(info|debug|warn|error|log|LogApi|LogInfo|QLogger|logInfo|consoleLog|verbose)$/i.test(nm);
                const nameHit = /forward|multiMsg|combineMsg|longMsg|flashTransfer|generateMsg|multiForward/i.test(nm);
                const structHit = !logCmd && /multiForwardMsgElement|forwardMsgElement|viewMultiMsg|srcMsgIds/.test(JSON.stringify(payloadSnap));
                if (nameHit || structHit) {
                    // 打包 / 合集动作探针：完整落盘，不受普通请求限额影响
                    w('forward-probe.log', 'REQ ' + ch + ' | ' + nm + ' | ' + JSON.stringify(payloadSnap));
                }
                if (!G.__reqCap)
                    G.__reqCap = 0;
                if (G.__reqCap >= 50000)
                    return;
                G.__reqCap++;
                w('req.log', ch + ' | ' + nm + ' | ' + JSON.stringify(cmd && cmd.payload).slice(0, 4000));
            }
            catch {
                /* ignore */
            }
        });
    }
    catch {
        /* ignore */
    }
}
// 补漏：把注入之前就已经注册好的通道也挂上记录器
try {
    const existing = ipcMain.eventNames ? ipcMain.eventNames() : [];
    existing.forEach((ch) => {
        if (typeof ch === 'string')
            hookReqChannel(ch);
    });
    w('boot.log', 'pre-existing ipc channels hooked=' + existing.length);
}
catch (e) {
    w('boot.log', 'pre-existing channel hook failed: ' + e.message);
}
ipcMain.on = function (ch, fn) {
    if (!handlers.has(ch))
        handlers.set(ch, []);
    handlers.get(ch).push(fn);
    hookReqChannel(ch);
    w('probe.log', 'ipcMain.on registered: ' + ch + ' fn=' + (fn && fn.name));
    return origOn(ch, fn);
};
// invoke/handle 型同样记录
try {
    const origHandle = ipcMain.handle ? ipcMain.handle.bind(ipcMain) : null;
    if (origHandle) {
        ipcMain.handle = function (ch, fn) {
            hookReqChannel(ch);
            w('probe.log', 'ipcMain.handle registered: ' + ch);
            const wrapped = async (...args) => {
                try {
                    const reqArg = args[args.length - 1];
                    const nm = (reqArg && reqArg.cmdName) || '';
                    if (!G.__reqCap)
                        G.__reqCap = 0;
                    if (G.__reqCap < 50000) {
                        G.__reqCap++;
                        w('req.log', 'HANDLE ' + ch + ' | ' + nm + ' | args=' + args.length + ' | ' + JSON.stringify(deep(reqArg, 0, new WeakSet(), 6)).slice(0, 4000));
                    }
                }
                catch { /* ignore */ }
                return fn.apply(this, args);
            };
            return origHandle(ch, wrapped);
        };
    }
}
catch {
    /* ignore */
}
// 响应捕获：所有发往渲染进程的 RM_IPCFROM_MAIN* 都过一遍
const pending = new Map(); // callbackId -> resolve
function watchSend(ch, meta, payload) {
    try {
        const cmd = payload;
        const nm = (cmd && cmd.cmdName) || '';
        // 从观察到的 IPC 推送里直接识别账号（登录回包 / GlobalDataApi 等）
        try {
            const li = extractLoginIdentity(cmd) || extractLoginIdentity(cmd && cmd.payload);
            if (li && li.uin && ob && !ob.selfId) {
                ob.selfId = Number(li.uin) || 0;
                ob.selfUid = li.uid;
                ob.nickname = li.nick;
                if (ob.refreshReverse)
                    ob.refreshReverse();
                applyPersistedNodeConfig();
                scheduleGroupWarmup();
                w('boot.log', 'self(observed)=' + ob.selfId + ' nick=' + ob.nickname);
            }
            else if (ob && ob.selfId && !ob.nickname) {
                // 身份已定、昵称未回填时，按 uin 从登录列表补取昵称 / uid
                const mi = findLoginIdentity(cmd, String(ob.selfId)) || findLoginIdentity(cmd && cmd.payload, String(ob.selfId));
                if (mi) {
                    if (mi.uid)
                        ob.selfUid = mi.uid;
                    if (mi.nick)
                        ob.nickname = mi.nick;
                }
            }
        }
        catch { /* ignore */ }
        // SSO 回包专用观测：任何包含 sso 字样的主进程→渲染层推送都落盘（调试 sendSsoCmdReqByContend 用）
        try {
            const ssoSnap = JSON.stringify(deep(cmd && cmd.payload !== undefined ? cmd.payload : cmd, 0, new WeakSet(), 4));
            if (/sso/i.test(nm) || /sso/i.test(ssoSnap)) {
                w('sso.log', ch + ' | ' + nm + ' | meta=' + JSON.stringify(deep(meta, 0, new WeakSet(), 3)).slice(0, 600) + ' | payload=' + String(ssoSnap).slice(0, 6000));
            }
        }
        catch { /* ignore */ }
        // 全通道统计：main -> renderer 每条推送的 通道|命令名
        try {
            if (!G.__sendStats)
                G.__sendStats = {};
            const key = String(ch) + '|' + nm;
            G.__sendStats[key] = (G.__sendStats[key] || 0) + 1;
            if (!G.__sendLogCount)
                G.__sendLogCount = 0;
            if (G.__sendLogCount < 2000) {
                G.__sendLogCount++;
                w('sendall.log', key + ' | ' + JSON.stringify(cmd && cmd.payload).slice(0, 500));
            }
        }
        catch {
            /* ignore */
        }
        // 登录事件：出码 / 已扫码 / 成功 / 失败，阶段供 Web UI 展示
        if (/^nodeIKernelLoginListener\//.test(nm)) {
            const snap = collectBuffers(cmd && cmd.payload);
            if (nm === 'nodeIKernelLoginListener/onQRCodeGetPicture') {
                G.__qrPayload = snap;
                G.__loginPhase = 'waiting_qrcode';
                G.__loginError = null;
                w('qr.log', 'onQRCodeGetPicture ' + JSON.stringify(snap).slice(0, 4000));
            }
            else if (nm === 'nodeIKernelLoginListener/onQRCodeSessionUserScaned') {
                G.__loginPhase = 'scanned';
                w('qr.log', 'onQRCodeSessionUserScaned ' + JSON.stringify(snap).slice(0, 500));
            }
            else if (nm === 'nodeIKernelLoginListener/onQRCodeLoginSucceed') {
                G.__loginPhase = 'succeed';
                const li = extractLoginIdentity(snap);
                if (li && li.uin) {
                    ob.selfId = Number(li.uin) || 0;
                    ob.selfUid = li.uid;
                    ob.nickname = li.nick;
                    if (ob.refreshReverse)
                        ob.refreshReverse();
                    applyPersistedNodeConfig();
                    scheduleGroupWarmup();
                }
                w('qr.log', 'onQRCodeLoginSucceed ' + JSON.stringify(snap).slice(0, 500));
            }
            else if (nm === 'nodeIKernelLoginListener/onUserLoggedIn' || nm === 'nodeIKernelLoginListener/onLoginSucceed') {
                // 快捷登录 / 本地态续接成功走该事件（与扫码成功同构回填身份）
                G.__loginPhase = 'succeed';
                const li = extractLoginIdentity(snap);
                if (li && li.uin) {
                    ob.selfId = Number(li.uin) || 0;
                    ob.selfUid = li.uid;
                    ob.nickname = li.nick;
                    if (ob.refreshReverse)
                        ob.refreshReverse();
                    applyPersistedNodeConfig();
                    scheduleGroupWarmup();
                }
                w('qr.log', nm + ' ' + JSON.stringify(snap).slice(0, 500));
            }
            else if (nm === 'nodeIKernelLoginListener/onQRCodeSessionFailed') {
                G.__loginPhase = 'failed';
                G.__loginError = snap;
                w('qr.log', 'onQRCodeSessionFailed ' + JSON.stringify(snap).slice(0, 500));
            }
        }
        if (/^nodeIKernelMsgListener\/(onRecvActiveMsg|onActiveMsgInfoUpdate|onMsgInfoListUpdate)$/.test(nm)) {
            handleMsgList(cmd.payload);
        }
        if (/onRichMediaDownloadComplete$/.test(nm)) {
            handleRichMediaComplete(cmd.payload);
        }
        // 命令名统计：定位 QQ 自己拉历史走哪条命令
        try {
            if (!G.__cmdStats)
                G.__cmdStats = {};
            G.__cmdStats[nm] = (G.__cmdStats[nm] || 0) + 1;
            if (/Msg|Aio|History|Conv/.test(nm)) {
                if (!G.__msgCmdCap)
                    G.__msgCmdCap = 0;
                if (G.__msgCmdCap < 400) {
                    G.__msgCmdCap++;
                    w('msgcmd.log', nm + ' | ' + JSON.stringify(deep(cmd.payload, 0, new WeakSet(), 5)).slice(0, 1200));
                }
            }
        }
        catch {
            /* ignore */
        }
        if (/onRecvActiveMsg|onActiveMsgInfoUpdate|onMsgInfoListUpdate|onRecvMsg/.test(nm)) {
            if (!G.__msgCap)
                G.__msgCap = 0;
            if (G.__msgCap < 30) {
                G.__msgCap++;
                w('msgs.log', 'EV ' + nm + ' ' + JSON.stringify(deep(cmd.payload, 0, new WeakSet(), 6)).slice(0, 8000));
            }
        }
        // 同一事件在不同通道可能带/不带 "nodeIKernelXxxListener/" 前缀，按后缀匹配
        if (/onGroupListUpdate$/.test(nm)) {
            try {
                mergeGroupList(cmd.payload);
            }
            catch {
                /* ignore */
            }
        }
        if (/onGroupDetailInfoChange$/.test(nm)) {
            try {
                mergeGroupDetailInfo(cmd.payload);
            }
            catch {
                /* ignore */
            }
        }
        if (/onBuddyListChange$/.test(nm)) {
            try {
                mergeBuddyList(cmd.payload);
            }
            catch {
                /* ignore */
            }
        }
        // 昵称 / uin 的真实来源：onProfileSimpleChanged 的 profiles 映射
        if (/onProfileSimpleChanged$/.test(nm)) {
            try {
                mergeProfiles(cmd.payload);
            }
            catch {
                /* ignore */
            }
        }
        if (nm === 'nodeIKernelGroupListener/onGroupSingleScreenNotifies') {
            try {
                mergeGroupNotify(cmd.payload);
            }
            catch {
                /* ignore */
            }
        }
        if (nm === 'nodeIKernelBuddyListener/onBuddyReqChange') {
            try {
                mergeBuddyReq(cmd.payload);
            }
            catch {
                /* ignore */
            }
        }
        // Store/Group/Contact 推送统一缓存落盘，供群列表等只读接口取用
        if (nm && /Store|Group|Contact|Conv|Buddy/.test(nm)) {
            try {
                G.__storeCache = G.__storeCache || {};
                G.__storeCache[nm] = collectBuffers(cmd.payload);
                w('store.log', 'EMIT ' + (meta && meta.eventName) + ' ' + nm + ' ' + JSON.stringify(deep(cmd.payload, 0, new WeakSet(), 4)).slice(0, 4000));
            }
            catch {
                /* ignore */
            }
        }
    }
    catch {
        /* ignore */
    }
    try {
        if (meta && typeof meta === 'object' && meta.callbackId) {
            if (pending.has(meta.callbackId)) {
                const r = pending.get(meta.callbackId);
                pending.delete(meta.callbackId);
                r({ meta, payload });
            }
            else if (!G.__respCap || G.__respCap < 300) {
                // 带 callbackId 但没有等待方：历史/异步命令的回包常走这里，留样本对齐结构
                G.__respCap = (G.__respCap || 0) + 1;
                w('resp.log', ch + ' | ' + JSON.stringify(deep(meta, 0, new WeakSet(), 3)) + ' | payload=' + safeJson(payload, 600));
            }
        }
    }
    catch {
        /* ignore */
    }
}
// 拦截 webContents.send：既观察 main→renderer 推送，也负责把 RPC 回包交给 pending。
// 关键：注入往往晚于窗口创建，必须补挂已存在的 webContents，否则回包全部丢失。
// 包装登记到 G.__qqSendWraps：重复 eval 时上一轮会被还原，避免新旧实例争抢同一 webContents。
function wrapWebContents(wc) {
    if (!wc)
        return;
    if (!G.__qqSendWraps)
        G.__qqSendWraps = new Map();
    if (G.__qqSendWraps.has(wc))
        return;
    // 必须取原型上的原始 send：实例上的 send 可能是上一轮（甚至上一版代码）套的包装，
    // 直接 bind 会把旧闭包串进来，导致旧实例继续吃推送、新实例收不到。
    let orig;
    try {
        const proto = Object.getPrototypeOf(wc);
        if (proto && typeof proto.send === 'function')
            orig = proto.send.bind(wc);
    }
    catch { /* ignore */ }
    if (!orig) {
        try {
            orig = wc.send.bind(wc);
        }
        catch {
            return;
        }
    }
    try {
        wc.__qqSendWrapped = 1;
    }
    catch { /* ignore */ }
    try {
        wc.send = function (ch, ...args) {
            watchSend(ch, args[0], args[1]);
            return orig(ch, ...args);
        };
    }
    catch {
        return;
    }
    G.__qqSendWraps.set(wc, { orig });
}
app.on('browser-window-created', (e, win) => {
    try {
        wrapWebContents(win.webContents);
    }
    catch { /* ignore */ }
});
try {
    const { webContents: wcs } = electron;
    const all = wcs && wcs.getAllWebContents ? wcs.getAllWebContents() : [];
    let n = 0;
    for (const wc of all) {
        if (!G.__qqSendWraps || !G.__qqSendWraps.has(wc))
            n++;
        wrapWebContents(wc);
    }
    w('boot.log', 'webContents.send wrapped(existing)=' + n);
}
catch (e) {
    w('boot.log', 'wrap existing webContents failed: ' + (e && e.message));
}
// 派发 ntApi 请求到主进程 QQ RPC 处理器并等回包
function rpcCall(method, params, opts = {}) {
    return new Promise((resolve) => {
        const peerId = opts.peerId || 1;
        const eventName = opts.eventName || 'ntApi';
        const field = opts.field || 'payload'; // payload | data | params
        const inner = opts.inner || 'params'; // params | args | data
        const ch = 'RM_IPCFROM_RENDERER' + peerId;
        const list = handlers.get(ch) || handlers.get('RM_IPCFROM_RENDERER1') || [];
        if (!list.length)
            return resolve({ error: 'no handler for ' + ch });
        const cb = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
        const timer = setTimeout(() => {
            pending.delete(cb);
            resolve({ timeout: true, callbackId: cb });
        }, 5000);
        pending.set(cb, (d) => {
            clearTimeout(timer);
            resolve(d);
        });
        const req = { type: 'request', callbackId: cb, eventName, peerId };
        if (opts.shallow)
            Object.assign(req, opts.extra || {});
        else
            req[field] = { method, [inner]: params };
        if (opts.extra && !opts.shallow)
            Object.assign(req, opts.extra);
        const fakeEvent = {
            sender: { send: (c, d) => watchSend(c, d), isDestroyed: () => false, id: 1 },
            senderFrame: null,
            processId: 1,
            frameId: 1,
            reply: () => { },
            returnValue: undefined,
            ports: [],
            type: 'ipc',
        };
        w('action.log', 'RPC >> ' + ch + ' ' + JSON.stringify(deep(req)).slice(0, 1500));
        try {
            list.forEach((fn) => (opts.arg2 !== undefined ? fn(fakeEvent, req, opts.arg2) : fn(fakeEvent, req)));
        }
        catch (e) {
            pending.delete(cb);
            clearTimeout(timer);
            resolve({ error: 'handler threw: ' + e.message });
        }
    });
}
ob.rpcCall = rpcCall;
// 从音乐卡片 JSON 中抽取 标题 / 歌手 / 跳转链接
function extractMusicMeta(card) {
    if (!card || typeof card !== 'object')
        return { title: '', singer: '', url: '' };
    const m = (card.meta && card.meta.music) || {};
    return {
        title: m.title || card.title || '',
        singer: m.desc || m.singer || card.singer || '',
        url: m.jumpUrl || m.musicUrl || m.url || '',
    };
}
// ob11 json / ark 段（签名音乐卡片）→ 纯文本兜底
function jsonSegmentSummary(d) {
    const raw = d.data || d.json || d.ark || '';
    let card = null;
    if (typeof raw === 'string') {
        try {
            card = JSON.parse(raw);
        }
        catch {
            card = null;
        }
    }
    else if (typeof raw === 'object')
        card = raw;
    const m = extractMusicMeta(card);
    if (!m.title && !m.url)
        return '[音乐卡片]';
    let s = '🎵 ' + m.title;
    if (m.singer)
        s += ' - ' + m.singer;
    if (m.url)
        s += '\n' + m.url;
    return s;
}
// ob11 music 段（自定义音乐分享）→ 纯文本兜底
function musicSegmentSummary(d) {
    let s = '🎵 ' + (d.title || '音乐');
    if (d.singer)
        s += ' - ' + d.singer;
    const url = d.url || d.audio || '';
    if (url)
        s += '\n' + url;
    return s;
}
// ob11 出站消息 → 纯文本：兼容字符串、单段对象、段对象数组
function messageToText(message) {
    if (message == null)
        return '';
    if (typeof message === 'string')
        return message;
    const arr = Array.isArray(message) ? message : [message];
    const parts = [];
    for (const seg of arr) {
        if (seg == null)
            continue;
        if (typeof seg === 'string') {
            parts.push(seg);
            continue;
        }
        const d = seg.data || {};
        if (seg.type === 'text')
            parts.push(d.text || '');
        else if (seg.type === 'at')
            parts.push('@' + (d.name || d.qq || d.uin || d.uid || ''));
        else if (seg.type === 'face')
            parts.push('[表情]');
        else if (seg.type === 'image')
            parts.push('[图片]');
        else if (seg.type === 'record')
            parts.push('[语音]');
        else if (seg.type === 'video')
            parts.push('[视频]');
        else if (seg.type === 'json' || seg.type === 'ark')
            parts.push(jsonSegmentSummary(d));
        else if (seg.type === 'music')
            parts.push(musicSegmentSummary(d));
        // reply / button 等阶段一不展开，忽略
    }
    return parts.join('');
}
// 出站本地图片元素：仅当 file/path 指向本机已存在文件时构造 picElement（elementType 2）。
// 远程 URL、base64、纯 fileUuid 场景本轮不上传、不回发，返回 null 并落探针日志，待内核上传会话样本对齐。
function outLocalImageElement(d) {
    const raw = String(d.file || d.path || d.image || '');
    if (!raw)
        return null;
    if (/^https?:\/\//i.test(raw) || /^base64:\/\//i.test(raw))
        return null;
    const fp = raw.replace(/^file:\/\//i, '');
    let abs = fp;
    try {
        if (!path.isAbsolute(abs))
            abs = path.resolve(abs);
    }
    catch { /* ignore */ }
    let size = 0;
    try {
        if (!fs.existsSync(abs))
            return null;
        size = fs.statSync(abs).size;
    }
    catch {
        return null;
    }
    const name = path.basename(abs);
    return {
        elementType: 2,
        elementId: '',
        picElement: {
            picSubType: 0,
            picSubSubType: null,
            fileName: name,
            fileSize: String(size),
            picWidth: 0,
            picHeight: 0,
            original: true,
            md5HexStr: '',
            sourcePath: abs,
            thumbPath: null,
            transferStatus: 0,
            progress: 0,
            picType: 1000,
            invalidState: 0,
            fileUuid: '',
        },
    };
}
// 构造出站 msgElements：文本段走 textElement；json/ark 段走 arkElement
// （bytesData 为卡片 JSON 字符串，与入站 arkElement.bytesData 对称）
function buildOutboundElements(message) {
    const arr = message == null ? [] : Array.isArray(message) ? message : [message];
    const out = [];
    const arkElements = [];
    let replyEl = null;
    let textBuf = '';
    const flushText = () => {
        if (!textBuf)
            return;
        out.push({ elementType: 1, elementId: '', textElement: { content: textBuf, atType: 0, atUid: '', atTxt: '', linkSilk: '' } });
        textBuf = '';
    };
    // 出站 @ 元素：atType 1=全体成员，2=成员；atUid=uin，atNtUid=uid（与入站 textElement 结构对称）
    const pushAt = (qq, uid, name) => {
        let atUin = String(qq || '');
        let atNtUid = String(uid || '');
        name = String(name || '');
        const allTokens = ['0', 'all', 'All', 'ALL', '全体成员', '全体', '@all', '@全体成员'];
        const isAll = allTokens.includes(atUin) || /^全体/.test(name) || atNtUid === 'all';
        if (isAll) {
            atUin = '0';
            atNtUid = '';
            name = '全体成员';
        }
        else {
            // 兼容下游把内部 uid 错放进 qq，或只传 uid、只传 uin 的情况。
            if (/^u_/.test(atUin)) {
                atNtUid = atUin;
                atUin = '';
            }
            if (/^u_/.test(atNtUid)) {
                if (!atUin)
                    atUin = uinForUid(atNtUid) || '';
            }
            else if (atUin) {
                atNtUid = atNtUid || uidForUin(atUin) || '';
            }
            if (!name)
                name = nickForAt(atNtUid, atUin);
        }
        const nick = name || atUin || atNtUid;
        flushText();
        out.push({
            elementType: 1,
            elementId: '',
            textElement: {
                content: '@' + nick,
                atType: isAll ? 1 : 2,
                atUid: atUin,
                atTinyId: '0',
                atNtUid,
                subElementType: 0,
                atChannelId: '0',
                linkInfo: null,
                atRoleId: '0',
                atRoleColor: 0,
                atRoleName: '',
                atTxt: nick,
                needNotify: 0,
                linkSilk: '',
            },
        });
    };
    // 纯文本兜底：内嵌的 @数字号 / @uid / @全体成员 也拆成 at 元素，防止退化成纯文本号
    const pushText = (raw) => {
        if (!raw)
            return;
        const re = /@(u_[A-Za-z0-9_-]{8,}|\d{5,12}|全体成员|全体|all)/gi;
        let last = 0;
        let m;
        while ((m = re.exec(raw))) {
            if (m.index > last)
                textBuf += raw.slice(last, m.index);
            if (/^(全体|all)/i.test(m[1]))
                pushAt('0', '', '全体成员');
            else
                pushAt(m[1], '', '');
            last = re.lastIndex;
        }
        if (last < raw.length)
            textBuf += raw.slice(last);
    };
    for (const seg of arr) {
        if (seg == null)
            continue;
        if (typeof seg === 'string') {
            pushText(seg);
            continue;
        }
        const d = seg.data || {};
        if (seg.type === 'reply') {
            const rid = String(d.id || d.message_id || '');
            const rec = rid && msgCache.get(rid);
            if (rec) {
                const seq = Number(rec.message_seq) || 0;
                const uin = rec.sender_uin || rec.user_id || 0;
                replyEl = {
                    elementType: 7,
                    elementId: '',
                    replyElement: {
                        replayMsgId: String(rec.message_id || '0'),
                        replayMsgSeq: String(seq),
                        replayMsgRootSeq: '0',
                        replayMsgRootMsgId: '0',
                        replayMsgRootCommentCnt: '0',
                        sourceMsgIdInRecords: String(rec.message_id || ''),
                        sourceMsgText: rec.raw_message || '',
                        senderUid: String(uin),
                        senderUidStr: rec.sender_uid || rec.uid || '',
                        senderUin: Number(uin) || 0,
                        replyMsgSeq: seq,
                        replyMsgTime: Number(rec.time) || 0,
                        replyMsgClientSeq: Number(rec.client_seq) || 0,
                        replyMsgRevokeType: 0,
                        sourceMsgIsIncPic: !!rec.has_pic,
                        sourceMsgExpired: false,
                    },
                };
            }
            continue;
        }
        if (seg.type === 'json' || seg.type === 'ark') {
            const raw = d.data || d.json || d.ark || '';
            const card = typeof raw === 'string' ? raw : JSON.stringify(raw);
            arkElements.push({ elementType: 10, elementId: '', arkElement: { bytesData: card } });
        }
        else if (seg.type === 'text')
            pushText(d.text || '');
        else if (seg.type === 'at')
            pushAt(d.qq || d.uin || '', d.uid || d.atNtUid || '', d.name || '');
        else if (seg.type === 'face')
            textBuf += '[表情]';
        else if (seg.type === 'image') {
            const picEl = outLocalImageElement(d);
            if (picEl) {
                flushText();
                out.push(picEl);
            }
            else {
                textBuf += '[图片]';
                try {
                    w('media-out-probe.log', 'image outbound unsupported: ' + JSON.stringify(d).slice(0, 500));
                }
                catch { /* ignore */ }
            }
        }
        else if (seg.type === 'record') {
            textBuf += '[语音]';
            try {
                w('media-out-probe.log', 'record outbound unsupported: ' + JSON.stringify(d).slice(0, 500));
            }
            catch { /* ignore */ }
        }
        else if (seg.type === 'video') {
            textBuf += '[视频]';
            try {
                w('media-out-probe.log', 'video outbound unsupported: ' + JSON.stringify(d).slice(0, 500));
            }
            catch { /* ignore */ }
        }
        else if (seg.type === 'file') {
            textBuf += '[文件]';
            try {
                w('media-out-probe.log', 'file outbound unsupported: ' + JSON.stringify(d).slice(0, 500));
            }
            catch { /* ignore */ }
        }
    }
    flushText();
    const els = [];
    if (replyEl)
        els.push(replyEl);
    for (const e of out)
        els.push(e);
    for (const ae of arkElements)
        els.push(ae);
    if (!els.length)
        els.push({ elementType: 1, elementId: '', textElement: { content: '[不支持的消息类型]', atType: 0, atUid: '', atTxt: '', linkSilk: '' } });
    return els;
}
const HELP_ACTIONS = [
    { action: 'help', desc: '查看全部可用指令与参数说明' },
    { action: 'get_status', desc: '运行状态', params: {} },
    { action: 'get_system_status', desc: '系统状态（操作系统 / 内存 / 运行时间）', params: {} },
    { action: 'system_status', desc: 'get_system_status 别名', params: {} },
    { action: 'get_version_info', desc: '实现版本与协议版本', params: {} },
    { action: 'get_login_info', desc: '当前账号', params: {} },
    { action: 'get_node_config', desc: '本节点 OneBot 运行配置', params: {} },
    { action: 'apply_config', desc: '热应用节点配置（反向 WS / Token / 心跳 / 窗口策略）', params: { reverseEnabled: 'true/false', reverseWsUrl: 'ws://…', token: '…', heartbeatMs: '10000' } },
    { action: 'get_group_list', desc: '群列表', params: {} },
    { action: 'get_group_info', desc: '单个群资料（群名/成员数/上限/群主/备注/创建时间/介绍；介绍需详情回调回填）', params: { group_id: '群号' } },
    { action: 'get_group_member_list', desc: '群成员列表', params: { group_id: '群号' } },
    { action: 'get_group_member_info', desc: '单个群成员资料', params: { group_id: '群号', user_id: 'QQ 号或 uid' } },
    { action: 'get_stranger_info', desc: '陌生人资料（好友/群成员缓存）', params: { user_id: 'QQ 号或 uid' } },
    { action: 'get_friend_list', desc: '好友列表', params: {} },
    { action: 'get_msg', desc: '按 message_id 取回缓存消息（引用回复用）', params: { message_id: '消息 ID' } },
    { action: 'get_forward_msg', desc: '读取合并转发（合并聊天记录）内容：传 forward 段的 id，或外层消息的 message_id', params: { message_id: '合并转发 forward 段 id 或外层消息 message_id' } },
    { action: 'delete_msg', desc: '撤回近期缓存内的消息（message_id 需在消息缓存中；撤回结果以内核回包为准）', params: { message_id: '消息 ID' } },
    { action: 'mark_msg_as_read', desc: '标记会话已读（传 group_id/user_id，或缓存内 message_id）', params: { group_id: '群号', user_id: 'QQ 号或 uid', message_id: '可选消息 ID' } },
    { action: 'mark_group_msg_as_read', desc: '标记群会话已读', params: { group_id: '群号' } },
    { action: 'mark_private_msg_as_read', desc: '标记私聊会话已读', params: { user_id: 'QQ 号或 uid' } },
    { action: 'set_group_kick', desc: '踢出群成员（user_id 或 user_ids；reject_add_request 拉黑再加）', params: { group_id: '群号', user_id: 'QQ 号', user_ids: 'QQ 号数组', reject_add_request: 'bool', reason: '理由' } },
    { action: 'set_group_ban', desc: '群成员禁言/解禁（duration 秒，0=解禁；时长口径待真机确认）', params: { group_id: '群号', user_id: 'QQ 号', duration: '秒' } },
    { action: 'set_group_whole_ban', desc: '全员禁言开关', params: { group_id: '群号', enable: 'bool' } },
    { action: 'set_group_card', desc: '设置/清空群名片（card 空串清空）', params: { group_id: '群号', user_id: 'QQ 号', card: '名片' } },
    { action: 'set_group_name', desc: '修改群名', params: { group_id: '群号', group_name: '名称' } },
    { action: 'set_group_leave', desc: '退群；群主且 is_dismiss=true 时解散群', params: { group_id: '群号', is_dismiss: 'bool' } },
    { action: 'get_group_msg_history', desc: '群历史消息（本地缓存 + 内核历史 RPC）', params: { group_id: '群号', count: '可选 1-50' } },
    { action: 'get_friend_msg_history', desc: '私聊历史消息（本地缓存 + 内核历史 RPC）', params: { user_id: 'QQ 号或 uid', count: '可选 1-50' } },
    { action: 'send_group_msg', desc: '发送群消息', params: { group_id: '群号', message: '文本/消息段' } },
    { action: 'send_private_msg', desc: '发送私聊消息（好友可传 user_id=uin，或 peerUid）', params: { user_id: '好友 QQ 号（或 peerUid）', message: '文本/消息段' } },
    { action: 'send_msg', desc: '按 message_type 分发到群/私聊发送', params: { message_type: 'group|private', group_id: '群号', user_id: 'QQ 号或 uid', message: '文本/消息段' } },
    { action: 'send_group_forward_msg', desc: '发送群合并转发（合并聊天记录）：支持引用真实消息（data.id）或自定义内容节点（data.content，name/uin 仅占位，展示为当前账号）', params: { group_id: '群号', messages: 'node 数组：[{"type":"node","data":{"id":"消息ID"}}] 或 [{"type":"node","data":{"name":"昵称","uin":"QQ号","content":"文本或消息段数组"}}]', message_ids: '可选：消息 ID 列表（数组或换行/逗号分隔的字符串）', src_group_id: '可选：消息所在来源群（跨群转发时传）', relay_user_id: '可选：自定义节点的中转账号 QQ 号（也可在节点配置 forwardRelay 里设）' } },
    { action: 'send_private_forward_msg', desc: '发送私聊合并转发（合并聊天记录）：支持引用真实消息或自定义内容节点', params: { user_id: 'QQ 号或 peerUid', messages: 'node 数组：[{"type":"node","data":{"id":"消息ID"}}] 或 [{"type":"node","data":{"name":"昵称","uin":"QQ号","content":"文本或消息段数组"}}]', message_ids: '可选：消息 ID 列表', src_group_id: '可选：消息所在来源群', relay_user_id: '可选：自定义节点的中转账号 QQ 号' } },
    { action: 'send_forward_msg', desc: '按 message_type 分发到群/私聊的合并转发（支持引用真实消息或自定义内容节点）', params: { message_type: 'group|private', group_id: '群号', user_id: 'QQ 号或 uid', messages: 'node 数组', message_ids: '可选：消息 ID 列表', src_group_id: '可选：来源群' } },
    { action: 'forward_group_single_msg', desc: '转发单条消息到群（等效合并转发 1 条）', params: { group_id: '群号', message_id: '要转发的消息 ID', src_group_id: '可选：消息所在来源群' } },
    { action: 'forward_friend_single_msg', desc: '转发单条消息到好友（等效合并转发 1 条）', params: { user_id: 'QQ 号或 peerUid', message_id: '要转发的消息 ID', src_group_id: '可选：消息所在来源群' } },
    { action: 'poke', desc: '戳一戳某人（群传 group_id+user_id；私聊传 user_id）；别名 send_poke / friend_poke / group_poke', params: { group_id: '群号（私聊省略）', user_id: '目标 QQ 号或 uid' } },
    { action: 'resolve_contact', desc: 'uid/uin 双向解析（好友缓存）', params: { user_id: 'QQ 号或 uid' } },
    { action: 'set_group_add_request', desc: '接受/拒绝群入群或邀请请求', params: { flag: '请求标识', approve: 'true/false', reason: '可选备注' } },
    { action: 'group_notify_list', desc: '待处理的群入群/邀请请求（调试用）', params: {} },
    { action: 'friend_notify_list', desc: '好友加好友请求列表（调试用）', params: {} },
    { action: 'set_friend_add_request', desc: '同意/拒绝好友申请（flag 或 friend_uid+req_time）', params: { flag: 'uid|reqTime', approve: 'bool', remark: '审批后备注暂未接' } },
    { action: 'delete_friend', desc: '删除好友（默认双向删除；block=拉黑）', params: { user_id: 'QQ 号或 uid', block: 'bool', both_del: 'bool' } },
    { action: 'send_like', desc: '名片点赞（times 次数，默认 1）', params: { user_id: 'QQ 号或 uid', times: '次数' } },
    { action: 'get_qr', desc: '获取登录二维码与登录阶段（桥私有接口）', params: {} },
    { action: 'refresh_qr', desc: '主动拉取新二维码（桥私有接口）', params: {} },
    { action: 'quick_login', desc: '按本机已有凭证 uin 快捷登录（桥私有接口）', params: { uin: '本机历史登录 QQ 号' } },
    { action: 'password_login', desc: '账号密码登录（桥私有接口；验证码/新设备链路未完成）', params: { uin: 'QQ 号', password: '密码' } },
    { action: 'get_login_list', desc: '本机历史登录账号列表（桥私有接口）', params: {} },
    { action: 'group_dump', desc: '群调试信息（含群主 uid/uin/昵称）', params: { group_id: '可选，群号' } },
    { action: 'whoami', desc: '各渲染进程 peer 映射（调试用）', params: {} },
    { action: 'win_windows', desc: '枚举/控制主进程窗口（调试：hide/show/skip/restoreTaskbar）', params: { op: 'hide|show|skip|restoreTaskbar', wc_id: '可选 webContents id' } },
    { action: 'rc_list', desc: '列出 Electron webContents（调试探针）', params: {} },
    { action: 'rc_eval', desc: '在指定 webContents 执行 JS（私有高风险探针）', params: { wc_id: 'webContents id', expr: 'JS 表达式', timeout_ms: '可选超时毫秒' } },
    { action: 'service_dump', desc: '枚举 session/Engine 各 get*Service 返回对象方法表、字段与签名（只读调试探针）', params: {} },
    { action: 'engine_dump', desc: '枚举 wrapper/major 导出与 Engine/Session/Service 原型方法（调试探针）', params: {} },
    { action: 'raw_rpc', desc: '直发任意内核命令（私有高风险探针）', params: { cmd: 'nodeIKernelXxxService/method', payload: 'RPC 参数数组', opts: '可选 peerId 等' } },
];
function helpPayload() {
    return {
        name: BOT_NAME,
        version: BOT_VERSION,
        backend: 'Windows QQ NT 附加注入 + ntApi',
        transport: 'HTTP/WS  127.0.0.1:8899',
        self_id: ob.selfId || 0,
        nickname: ob.nickname || '',
        online: !!ob.ready,
        usage: 'POST http://127.0.0.1:8899  body={"action":"<指令>","params":{...},"echo":"<任意ID>"}',
        actions: HELP_ACTIONS,
        notes: [
            '基础接口：get_status / get_version_info / get_login_info / get_group_list / get_friend_list / send_group_msg / send_private_msg(好友传 user_id=uin，非好友传 peerUid)',
            '群请求审批：set_group_add_request(flag, approve, reason)；flag 来自 group_notify_list 或 request 事件',
            '群消息 chatType=2，私聊 chatType=1；peerUid 为内部标识',
        ],
    };
}
ob.on('help', async () => helpPayload());
ob.on('get_help', async () => helpPayload());
ob.on('get_login_info', async () => ({ user_id: ob.selfId || 0, nickname: ob.nickname || '', online: !!ob.ready }));
ob.on('get_status', async () => ({ online: !!ob.ready, good: true, self_id: ob.selfId || 0 }));
ob.on('get_node_config', async () => (typeof ob.getNodeConfig === 'function' ? ob.getNodeConfig() : {}));
ob.on('apply_config', async (p) => {
    if (typeof ob.applyConfig === 'function')
        ob.applyConfig(p || {});
    const config = typeof ob.getNodeConfig === 'function' ? ob.getNodeConfig() : {};
    return { ok: true, config };
});
ob.on('get_version_info', async () => ({
    app_name: BOT_NAME,
    app_version: BOT_VERSION,
    protocol_version: '11',
    platform: process.platform,
    backend: 'Windows QQ NT 附加注入 + ntApi',
}));
// 系统状态：操作系统 / 内存占用 / 运行时长，供状态指令与面板统计用
// 系统名精简：只留 Windows 11 / 10 主版本，去掉 IoT / LTSC / 架构后缀
function shortOsName() {
    const v = String(os.version() || '');
    if (/Windows\s*11/i.test(v))
        return 'Windows 11';
    if (/Windows\s*10/i.test(v))
        return 'Windows 10';
    if (os.platform() === 'win32') {
        const minor = Number(String(os.release() || '').split('.')[2] || 0);
        return minor >= 22000 ? 'Windows 11' : 'Windows 10';
    }
    return os.platform();
}
async function systemStatusHandler() {
    const mem = process.memoryUsage();
    const mb = (n) => Math.round((n / 1024 / 1024) * 10) / 10;
    const uptimeSec = Math.max(0, Math.floor((Date.now() - injectBootAt) / 1000));
    const d = Math.floor(uptimeSec / 86400);
    const h = Math.floor((uptimeSec % 86400) / 3600);
    const m = Math.floor((uptimeSec % 3600) / 60);
    const s = uptimeSec % 60;
    const human = (d ? `${d}天 ` : '') +
        `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    const osInfo = { platform: os.platform(), release: os.release(), arch: os.arch(), version: os.version() };
    const memInfo = {
        rssMB: mb(mem.rss),
        heapUsedMB: mb(mem.heapUsed),
        heapTotalMB: mb(mem.heapTotal),
        externalMB: mb(mem.external),
        systemTotalMB: mb(os.totalmem()),
        systemFreeMB: mb(os.freemem()),
        systemUsedMB: mb(os.totalmem() - os.freemem()),
    };
    const osShort = shortOsName();
    const memLabel = `进程 RSS ${memInfo.rssMB} MB / 堆 ${memInfo.heapUsedMB} MB；系统已用 ${memInfo.systemUsedMB} MB / 共 ${memInfo.systemTotalMB} MB`;
    const text = `${BOT_NAME}（${BOT_VERSION}）\n操作系统：${osShort}\n内存：${memLabel}\n运行时间：${human}`;
    return { os: osInfo, osShort, memory: memInfo, uptime: { seconds: uptimeSec, human }, text };
}
ob.on('get_system_status', systemStatusHandler);
ob.on('system_status', systemStatusHandler);
// 登录二维码：返回出码载荷 + 当前登录阶段（waiting_qrcode / scanned / succeed / failed）
ob.on('get_qr', async () => ({
    ok: !!G.__qrPayload,
    phase: G.__loginPhase || 'initializing',
    payload: G.__qrPayload || null,
    error: G.__loginError || null,
    ts: Date.now(),
}));
// 主动拉下一张二维码（二维码过期 / 刷新）
ob.on('refresh_qr', async () => {
    const r = await rpcCmd('nodeIKernelLoginService/getQRCodePicture', [], { peerId: mainPeer() || 2 });
    return { ok: true, result: collectBuffers(r) };
});
// 快速登录：选本机已有凭证账号直接登录
ob.on('quick_login', async (p) => {
    const uin = String((p && p.uin) || '').trim();
    if (!uin)
        return { ok: false, error: 'need uin' };
    const r = await rpcCmd('nodeIKernelLoginService/quickLoginWithUin', [uin], { peerId: mainPeer() || 2 });
    return { ok: true, result: collectBuffers(r) };
});
// 账号密码登录：密码桥内 MD5，签名数组先空占位；回包按 result 区分成功 / 需验证码 / 新设备验证
function passwordLoginArg(uin, pwd) {
    const passwordMd5 = crypto.createHash('md5').update(pwd, 'utf8').digest('hex');
    const empty = [];
    return {
        uin,
        passwordMd5,
        step: 0,
        newDeviceLoginSig: empty,
        proofWaterSig: empty,
        proofWaterRand: empty,
        proofWaterSid: empty,
        unusualDeviceCheckSig: empty,
    };
}
async function doPasswordLogin(uin, pwd) {
    const r = await rpcCmd('nodeIKernelLoginService/passwordLogin', [passwordLoginArg(uin, pwd)], { peerId: mainPeer() || 2 });
    return { raw: r, snap: collectBuffers(r) };
}
// 密码登录结果判定：0 成功；140022008 验证码 / 140022010 新设备 / 140022011 异常设备均需回退扫码
function passwordLoginOutcome(pl) {
    const code = String((pl && pl.result) ?? '');
    const err = (pl && pl.loginErrorInfo && pl.loginErrorInfo.errMsg) || '';
    const needVerify = code === '140022008' || code === '140022010' || code === '140022011';
    return { ok: code === '0' && !needVerify, code, err };
}
ob.on('password_login', async (p) => {
    const uin = String((p && p.uin) || '').trim();
    const pwd = String((p && p.password) || '');
    if (!uin || !pwd)
        return { ok: false, error: 'need uin and password' };
    const { snap } = await doPasswordLogin(uin, pwd);
    return { ok: true, result: snap };
});
// 拉取本机历史登录账号（快速登录与自动续接共用）；rpcCmd 回包 { meta, payload }，
// 内核数据在 payload，个别接口再套 response/data/result/payload，递归下钻找 LocalLoginInfoList。
async function fetchLoginList() {
    const r = await rpcCmd('nodeIKernelLoginService/getLoginList', [], { peerId: mainPeer() || 2 });
    const snap = collectBuffers(r);
    const list = [];
    const seen = new Set();
    const queue = [snap];
    let rawList = null;
    while (queue.length && rawList == null) {
        const c = queue.shift();
        if (!c || typeof c !== 'object' || seen.has(c))
            continue;
        seen.add(c);
        if (c.LocalLoginInfoList != null) {
            rawList = c.LocalLoginInfoList;
            break;
        }
        for (const k of ['payload', 'response', 'data', 'result']) {
            if (c[k] && typeof c[k] === 'object')
                queue.push(c[k]);
        }
    }
    const arr = Array.isArray(rawList) ? rawList : rawList && typeof rawList === 'object' ? Object.values(rawList) : [];
    for (const e of arr) {
        const uin = validUin(e && (e.uin || e.account || e.localUin));
        if (uin) {
            list.push({
                uin,
                uid: String((e && (e.uid || e.localUid)) || ''),
                nick: String((e && (e.nickName || e.nickname || e.nick)) || ''),
                faceUrl: String((e && e.faceUrl) || ''),
                displayAccount: String((e && (e.displayAccount || e.account)) || ''),
                isQuickLogin: !!e.isQuickLogin,
                isAutoLogin: !!e.isAutoLogin,
                loginType: e.loginType,
            });
        }
    }
    return list;
}
ob.on('get_login_list', async () => ({ ok: true, list: await fetchLoginList() }));
// ---------- 本地态自动续接 ----------
// 未在线时：唯一可快捷账号 -> 自动 quickLoginWithUin；多账号 / 无可快捷账号 -> 回退出码由前端选号或扫码。
// 密码登录二次验证链路本次不做，快捷登录失败同样回退出码。
let autoLoginTried = false;
let autoLoginScheduled = false;
async function ensureQrCode() {
    try {
        const r = await rpcCmd('nodeIKernelLoginService/getQRCodePicture', [], { peerId: mainPeer() || 2 });
        const snap = collectBuffers(r);
        if (snap && !G.__qrPayload)
            G.__qrPayload = snap;
        if (!G.__loginPhase)
            G.__loginPhase = 'waiting_qrcode';
    }
    catch (e) {
        w('qr.log', 'ensureQrCode err ' + (e && e.message));
    }
}
function quickLoginOk(pl) {
    if (!pl || typeof pl !== 'object')
        return false;
    const err = pl.loginErrorInfo && pl.loginErrorInfo.errMsg;
    return String(pl.result) === '0' && !err;
}
async function tryAutoLogin() {
    if (autoLoginTried)
        return;
    autoLoginTried = true;
    const pref = readLaunchPref();
    // 预选扫码：只出码，不主动快捷 / 密码
    if (pref.loginMethod === 'qr') {
        w('boot.log', 'auto login: method=qr, wait for scan');
        await ensureQrCode();
        return;
    }
    // 预选密码登录：桥就绪后自动提交账号密码；需验证码 / 新设备验证则回退出码
    if (pref.loginMethod === 'password') {
        if (!pref.uin || !pref.password) {
            w('boot.log', 'auto login: method=password but missing uin/password, fallback to qrcode');
            await ensureQrCode();
            return;
        }
        w('boot.log', 'auto login: method=password uin=' + pref.uin);
        G.__loginPhase = 'password_logging';
        try {
            const { raw, snap } = await doPasswordLogin(pref.uin, pref.password);
            const outcome = passwordLoginOutcome(raw && raw.payload);
            w('qr.log', 'passwordLogin ' + JSON.stringify(snap).slice(0, 1000));
            if (!outcome.ok) {
                G.__loginPhase = 'failed';
                G.__loginError = snap;
                w('boot.log', 'auto login password code=' + outcome.code + ' err=' + outcome.err + ', fallback to qrcode');
                await ensureQrCode();
            }
            // 成功后身份由 onUserLoggedIn / onLoginSucceed 事件回填
        }
        catch (e) {
            w('boot.log', 'auto login password rpc err ' + (e && e.message));
            G.__loginPhase = 'failed';
            await ensureQrCode();
        }
        return;
    }
    // 默认 quick：本机凭证自动续接（唯一可快捷号主动登；多账号 / 无可快捷回退出码）
    let list = [];
    try {
        list = await fetchLoginList();
    }
    catch (e) {
        w('boot.log', 'auto login list err ' + (e && e.message));
    }
    const quick = list.filter((x) => x.isQuickLogin);
    if (quick.length !== 1) {
        w('boot.log', 'auto login: quick accounts=' + quick.length + ', fallback to qrcode');
        if (quick.length > 1)
            G.__loginPhase = 'choose_account';
        await ensureQrCode();
        return;
    }
    const target = quick[0];
    w('boot.log', 'auto login quick uin=' + target.uin + ' nick=' + target.nick);
    G.__loginPhase = 'quick_logging';
    try {
        const r = await rpcCmd('nodeIKernelLoginService/quickLoginWithUin', [target.uin], { peerId: mainPeer() || 2 });
        const snap = collectBuffers(r);
        w('qr.log', 'quickLoginWithUin ' + JSON.stringify(snap).slice(0, 1000));
        if (!quickLoginOk(r && r.payload)) {
            G.__loginPhase = 'failed';
            G.__loginError = snap;
            await ensureQrCode();
        }
        // 成功后身份由 onUserLoggedIn / onQRCodeLoginSucceed 事件回填
    }
    catch (e) {
        w('boot.log', 'auto login rpc err ' + (e && e.message));
        G.__loginPhase = 'failed';
        await ensureQrCode();
    }
}
// ---------- 群列表（onGroupListChange 推送合并缓存）----------
const groupMap = new Map(); // groupCode/uin -> 群原始记录
const groupDetailMap = new Map(); // groupCode/uin -> 群完整详情（onGroupDetailInfoChange 推送）
let groupLastPushAt = 0; // 最近一次收到群列表推送的时间（用于“拉取后等推送”）
let groupFetching = false; // 拉取互斥，避免轮询把请求叠起来
const groupActivateCooldown = new Map(); // 新群激活去重冷却
const pendingGroupActivations = new Map(); // 防抖合并待激活群
let groupActivateTimer = null;
let groupWarmupScheduled = false;
const GROUP_ACTIVATE_COOLDOWN_MS = 10 * 60 * 1000;
const GROUP_ACTIVATE_DEBOUNCE_MS = 300;
function groupRecordKey(g) {
    return String((g && (g.groupCode || g.groupUin || g.groupId)) || '');
}
function hasGroupRecord(g) {
    const code = String((g && g.groupCode) || '');
    const uin = String((g && g.groupUin) || '');
    if (!code && !uin)
        return false;
    for (const r of groupMap.values()) {
        if (code && String(r.groupCode) === code)
            return true;
        if (uin && String(r.groupUin) === uin)
            return true;
    }
    return false;
}
async function activateGroupSession(g) {
    const key = groupRecordKey(g);
    const peerUid = String((g && (g.groupCode || g.groupUin || g.groupId)) || '');
    if (!key || !peerUid)
        return;
    groupActivateCooldown.set(key, Date.now());
    const peer = { chatType: 2, peerUid, guildId: '' };
    try {
        let r = await rpcCmd('nodeIKernelMsgService/getAioFirstViewLatestMsgsAndAddActiveChat', [{ peer, cnt: 1 }, null]);
        if (!r || r.error || r.timeout) {
            const anchor = { peer, msgId: '0', cnt: 1, queryOrder: true, appid: '' };
            r = await rpcCmd('nodeIKernelMsgService/getMsgsIncludeSelfAndAddActiveChat', [anchor, null]);
        }
        const ok = !!(r && !r.error && !r.timeout);
        w('action.log', 'group activate key=' + key + ' peer=' + peerUid + ' ok=' + ok + ' <- ' + safeJson(r, 300));
        // 会话激活成功后预热成员表，避免首批消息因 uid→uin 冷缓存把 u_ 原始 uid 广播出去
        if (ok) {
            try {
                warmGroupMembers(peerUid);
            }
            catch { /* ignore */ }
        }
    }
    catch (e) {
        w('action.log', 'group activate failed key=' + key + ' peer=' + peerUid + ' err=' + (e && e.message));
    }
}
function flushGroupActivations() {
    groupActivateTimer = null;
    const pending = Array.from(pendingGroupActivations.values());
    pendingGroupActivations.clear();
    for (const g of pending)
        void activateGroupSession(g);
}
function queueGroupActivation(g) {
    const key = groupRecordKey(g);
    if (!key)
        return;
    const now = Date.now();
    const last = groupActivateCooldown.get(key) || 0;
    if (now - last < GROUP_ACTIVATE_COOLDOWN_MS)
        return;
    pendingGroupActivations.set(key, g);
    if (groupActivateTimer)
        return;
    groupActivateTimer = setTimeout(flushGroupActivations, GROUP_ACTIVATE_DEBOUNCE_MS);
}
function scheduleGroupWarmup() {
    if (groupWarmupScheduled)
        return;
    groupWarmupScheduled = true;
    setTimeout(() => {
        fetchGroupList().catch((e) => w('action.log', 'group warmup err ' + (e && e.message)));
    }, 1500);
}
function mergeGroupList(payload) {
    const gl = payload && (payload.groupList || payload.list || payload.groupInfos || payload.groupInfoList);
    if (!gl)
        return;
    const arr = Array.isArray(gl) ? gl : Object.values(gl);
    const updateType = payload && payload.updateType;
    let added = 0;
    for (const g of arr) {
        if (!g || typeof g !== 'object')
            continue;
        const key = g.groupCode || g.groupUin || g.groupId;
        if (!key)
            continue;
        const existed = hasGroupRecord(g);
        groupMap.set(String(key), g);
        if (!existed) {
            added++;
            // 4 类空载荷通常是退群/移除事件；新增群才进入单次激活队列。
            if (updateType !== 4)
                queueGroupActivation(g);
        }
    }
    if (added)
        groupLastPushAt = Date.now();
    else if (arr.length)
        groupLastPushAt = Date.now();
}
// onGroupDetailInfoChange 回调：载荷可能是裸详情对象，也可能包一层 { detailInfo } / { result, detailInfo }
function mergeGroupDetailInfo(payload) {
    const d = payload && (payload.detailInfo || payload.groupDetailInfo) || payload;
    if (!d || typeof d !== 'object')
        return;
    const code = d.groupCode || d.groupUin || d.groupId;
    if (!code)
        return;
    groupDetailMap.set(String(code), d);
    if (d.groupUin)
        groupDetailMap.set(String(d.groupUin), d);
    w('action.log', 'groupDetail cached code=' + code + ' keys=' + Object.keys(d).join(','));
}
function detailOf(g) {
    const code = g.groupCode || g.groupUin || g.groupId;
    if (!code)
        return null;
    return groupDetailMap.get(String(code)) || (g.groupUin ? groupDetailMap.get(String(g.groupUin)) : null) || null;
}
function normGroup(g) {
    const d = detailOf(g) || {};
    const uin = g.groupUin || g.groupCode || g.groupId || g.peerUid || g.uin || '';
    const code = g.groupCode || g.groupUin || '';
    const owner = d.groupExt && d.groupExt.groupOwnerId || g.groupOwnerId || {};
    const ownerUid = d.ownerUid || owner.memberUid || '';
    // 群主的 memberUin 常为 "0"，此时只保留 uid（数字 QQ 号留给 owner_id 兜底，避免前端显示一长串 uid）
    const ownerUin = d.ownerUin || (owner.memberUin && String(owner.memberUin) !== '0' ? String(owner.memberUin) : '');
    const ownerBuddy = ownerUid ? buddyByUid(ownerUid) : null;
    const ownerNick = (ownerBuddy && ownerBuddy.coreInfo && ownerBuddy.coreInfo.nick) || '';
    const memberCount = d.memberNum != null ? d.memberNum : g.memberCount != null ? g.memberCount : g.memberCountInGroup;
    const maxMember = d.maxMemberNum != null ? d.maxMemberNum : g.maxMember != null ? g.maxMember : g.maxMemberCount;
    const shutupRaw = d.shutUpAllTimestamp != null ? d.shutUpAllTimestamp
        : g.groupShutupExpireTime != null ? g.groupShutupExpireTime
            : g.shutUpAllTimestamp != null ? g.shutUpAllTimestamp
                : g.groupShutupTime;
    const shutup = Number(shutupRaw) || 0;
    const createTime = Number(d.groupCreateTime != null ? d.groupCreateTime : g.createTime) || 0;
    // 群简介仅取详情回调里的可读文本 fingerMemo/richFingerMemo；groupMemo 是摘要通道的字节 map，与简介不是同一字段，禁止回填
    const description = d.fingerMemo || d.richFingerMemo || '';
    return {
        group_id: Number(uin) || uin,
        group_code: code,
        group_name: d.groupName || g.groupName || g.name || g.groupRemark || '',
        member_count: Number(memberCount) || 0,
        max_member_count: Number(maxMember) || 0,
        owner_id: Number(ownerUin) || 0,
        owner_uid: ownerUid || '',
        owner_nickname: ownerNick,
        group_remark: d.remarkName || g.remarkName || '',
        group_create_time: createTime,
        group_description: description,
        group_all_shut: shutup > 0 ? -1 : 0,
        is_top: !!(d.isTop != null ? d.isTop : g.isTop),
    };
}
function safeJson(v, max = 800) {
    try {
        const s = JSON.stringify(deep(v, 0, new WeakSet(), 2));
        return String(s === undefined ? v : s).slice(0, max);
    }
    catch {
        return '[unserializable]';
    }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchGroupList() {
    const snapshot = () => Array.from(groupMap.values()).map(normGroup);
    // 1) 缓存命中：登录后 QQ 推过一次全量 + 增量就够用
    if (groupMap.size) {
        w('action.log', 'get_group_list cached=' + groupMap.size);
        return snapshot();
    }
    // 前端 3 秒轮询，拉取未完成时不再叠加第二轮
    if (groupFetching)
        return snapshot();
    groupFetching = true;
    try {
        // 2) 缓存空（注入晚于推送 / 重载后丢失）：主动触发一次拉取，结果仍由 listener 推送回来
        const before = groupLastPushAt;
        const r = await rpcCmd('nodeIKernelGroupService/getGroupList', [{ forceFetch: true }]);
        w('action.log', 'get_group_list rpc=' + safeJson(r, 600));
        // 3) 等推送落地（最多 3s，200ms 一次）
        for (let i = 0; i < 15; i++) {
            if (groupMap.size)
                break;
            await sleep(200);
        }
        w('action.log', 'get_group_list resolved cached=' + groupMap.size + ' pushed=' + (groupLastPushAt > before));
    }
    finally {
        groupFetching = false;
    }
    return snapshot();
}
ob.on('get_group_list', async () => fetchGroupList());
// 调试口：直发任意内核命令，用于对齐新接口（只读调试，不参与业务）
ob.on('raw_rpc', async (p) => {
    const cmd = String((p && p.cmd) || '');
    if (!cmd)
        return { ok: false, error: 'need cmd' };
    const payload = p && p.payload !== undefined ? p.payload : [];
    const r = await rpcCmd(cmd, payload, p && p.opts ? p.opts : {});
    const md = p && p.maxDepth != null ? Math.max(1, Math.min(20, Number(p.maxDepth))) : 4;
    return { ok: true, cmd, payload, result: collectBuffers(r, 0, new WeakSet(), md) };
});
// 调试口：直发原始 SSO 包（sendSsoCmdReqByContend），用于探测多消息上传/下载协议
// params: { ssoCmd, contentB64?, content_utf8?, peerId? }
ob.on('sso_cmd', async (p) => {
    const ssoCmd = String((p && (p.ssoCmd || p.sso_cmd || p.cmd)) || '');
    if (!ssoCmd)
        return { ok: false, error: 'need ssoCmd' };
    let content = Buffer.alloc(0);
    if (p && p.contentB64 != null && String(p.contentB64) !== '')
        content = Buffer.from(String(p.contentB64), 'base64');
    else if (p && p.content_b64 != null && String(p.content_b64) !== '')
        content = Buffer.from(String(p.content_b64), 'base64');
    else if (p && p.content_utf8 != null)
        content = Buffer.from(String(p.content_utf8), 'utf8');
    else if (p && p.contentHex)
        content = Buffer.from(String(p.contentHex), 'hex');
    const r = await rpcCmd('nodeIKernelMsgService/sendSsoCmdReqByContend', [{ ssoCmd, content }], { peerId: (p && p.peerId) || mainPeer() || 2, timeoutMs: Number((p && p.timeoutMs) || 30000), cmdType: (p && p.cmdType) || undefined, eventName: (p && p.eventName) || undefined });
    w('action.log', 'sso_cmd ' + ssoCmd + ' len=' + content.length + ' <- ' + safeJson(r, 800));
    return { ok: true, ssoCmd, sentLen: content.length, result: collectBuffers(r, 0, new WeakSet(), 8) };
});
// 调试口：直接调用已截获的原生 NodeIKernelMsgService 实例（绕开 RM_IPCFROM_RENDERER 胶水）
// params: { method?: 'sendSsoCmdReqByContend', ssoCmd, contentB64, timeoutMs? }
ob.on('msg_service_direct', async (p) => {
    const method = String((p && p.method) || 'sendSsoCmdReqByContend');
    let ms = G.__msgServiceInstance;
    if (!ms) {
        try {
            const w = require('../wrapper.node');
            const S = w.NodeIQQNTWrapperSession;
            const s = S && typeof S.getNTWrapperSession === 'function' ? S.getNTWrapperSession('nt_1') : null;
            ms = s && typeof s.getMsgService === 'function' ? s.getMsgService() : null;
            if (ms)
                G.__msgServiceInstance = ms;
        }
        catch { /* ignore */ }
    }
    if (!ms)
        return { ok: false, error: 'no msgService instance captured yet', svcCacheKeys: Object.keys(G.__svcCache || {}) };
    if (method === 'sendSsoCmdReqByContend') {
        const ssoCmd = String((p && (p.ssoCmd || p.sso_cmd || p.cmd)) || '');
        if (!ssoCmd)
            return { ok: false, error: 'need ssoCmd' };
        const content = Buffer.from(String((p && p.contentB64) || ''), 'base64');
        const timeoutMs = Number((p && p.timeoutMs) || 15000);
        let timer = null;
        const timeoutP = new Promise((resolve) => { timer = setTimeout(() => resolve({ __timeout: true }), timeoutMs); });
        try {
            const r = await Promise.race([Promise.resolve(ms.sendSsoCmdReqByContend(ssoCmd, content)), timeoutP]);
            if (timer)
                clearTimeout(timer);
            w('action.log', 'direct sso ' + ssoCmd + ' len=' + content.length + ' <- ' + safeJson(r, 1200));
            const rspBuf = r && Buffer.isBuffer(r.rspbuffer) ? r.rspbuffer : null;
            return { ok: true, direct: true, timeout: !!(r && r.__timeout), result: collectBuffers(r, 0, new WeakSet(), 8), rawKeys: r && typeof r === 'object' ? Object.keys(r) : [], rspBufferB64: rspBuf ? rspBuf.toString('base64') : null, rspBufferLen: rspBuf ? rspBuf.length : 0, rspIsBuffer: !!(r && Buffer.isBuffer(r.rsp)), rspbufferIsBuffer: !!rspBuf };
        }
        catch (e) {
            if (timer)
                clearTimeout(timer);
            const msg = String((e && e.message) || e);
            w('action.log', 'direct sso threw: ' + msg);
            return { ok: false, error: msg };
        }
    }
    return { ok: false, error: 'unknown method: ' + method };
});
// 调试口：直接调用真实 nt_1 session 的 msgService 任意方法（JSON 参数，只读/构造类接口探测用）
ob.on('msg_call', async (p) => {
    try {
        const wr = require('../wrapper.node');
        const S = wr.NodeIQQNTWrapperSession;
        const s = S && typeof S.getNTWrapperSession === 'function' ? S.getNTWrapperSession('nt_1') : null;
        const ms = s && typeof s.getMsgService === 'function' ? s.getMsgService() : null;
        if (!ms)
            return { ok: false, error: 'no nt_1 msgService' };
        const method = String((p && p.method) || '');
        if (!method || typeof ms[method] !== 'function')
            return { ok: false, error: 'no such method: ' + method };
        const args = Array.isArray(p && p.args) ? p.args : [];
        let timer = null;
        const r = await Promise.race([
            Promise.resolve(ms[method](...args)),
            new Promise((resolve) => { timer = setTimeout(() => resolve({ __timeout: true }), Number((p && p.timeoutMs) || 8000)); }),
        ]);
        if (timer)
            clearTimeout(timer);
        w('action.log', 'msg_call ' + method + ' args=' + safeJson(args, 800) + ' <- ' + safeJson(r, 1600));
        return { ok: true, result: collectBuffers(r, 0, new WeakSet(), 8), type: typeof r };
    }
    catch (e) {
        const msg = String((e && e.message) || e);
        w('action.log', 'msg_call threw: ' + msg);
        return { ok: false, error: msg, stack: String((e && e.stack) || '').slice(0, 1500) };
    }
});
// 调试口：用通用 Proxy 当参数调用内核方法，记录原生绑定实际访问的属性名（用于逆向接口参数结构）
ob.on('msg_call_proxy', async (p) => {
    const access = [];
    const makeAny = (path) => {
        const fn = function () { return makeAny(path + '()'); };
        const px = new Proxy(fn, {
            get(_t, k) {
                if (k === Symbol.toPrimitive)
                    return (h) => (h === 'number' ? 0 : '');
                if (k === 'then' || k === 'toJSON' || k === 'valueOf' || k === 'toString')
                    return undefined;
                if (k === Symbol.iterator)
                    return undefined;
                if (typeof k === 'string') {
                    access.push(path + '.' + k);
                    return makeAny(path + '.' + k);
                }
                return undefined;
            },
            apply() { access.push(path + '()'); return makeAny(path + '()'); },
            construct() { access.push(path + ' new'); return makeAny(path + ' new'); },
            ownKeys() { access.push(path + ' [ownKeys]'); return []; },
            getOwnPropertyDescriptor() { return { configurable: true, enumerable: true, writable: true, value: px }; },
        });
        return px;
    };
    try {
        const wr = require('../wrapper.node');
        const S = wr.NodeIQQNTWrapperSession;
        const s = S && typeof S.getNTWrapperSession === 'function' ? S.getNTWrapperSession('nt_1') : null;
        const ms = s && typeof s.getMsgService === 'function' ? s.getMsgService() : null;
        if (!ms)
            return { ok: false, error: 'no nt_1 msgService' };
        const method = String((p && p.method) || '');
        if (!method || typeof ms[method] !== 'function')
            return { ok: false, error: 'no such method: ' + method };
        const nArgs = Number((p && p.argc) || 1);
        const args = [];
        for (let i = 0; i < nArgs; i++)
            args.push(makeAny('arg' + i));
        let out = null;
        let err = '';
        try {
            out = await Promise.race([Promise.resolve(ms[method](...args)), new Promise((r) => setTimeout(() => r({ __timeout: true }), Number((p && p.timeoutMs) || 3000)))]);
        }
        catch (e) {
            err = String((e && e.stack) || (e && e.message) || e).slice(0, 800);
        }
        const res = { ok: !err, error: err, access: Array.from(new Set(access)), result: out ? collectBuffers(out, 0, new WeakSet(), 5) : null };
        w('action.log', 'msg_call_proxy ' + method + ' ' + safeJson(res, 2000));
        return res;
    }
    catch (e) {
        return { ok: false, error: String((e && e.stack) || e), access: Array.from(new Set(access)) };
    }
});
// 调试口：尝试按 NapCat 的方式用 sessionId（nt_1 等）从本进程 wrapper.node 取真实 session/msgService
ob.on('session_probe', async () => {
    const out = { ok: true };
    try {
        const w = require('../wrapper.node');
        const S = w.NodeIQQNTWrapperSession;
        out.staticKeys = S ? Object.getOwnPropertyNames(S) : [];
        out.staticSig = {};
        if (S) {
            for (const k of out.staticKeys) {
                try {
                    if (typeof S[k] === 'function')
                        out.staticSig[k] = S[k].length;
                }
                catch { /* ignore */ }
            }
        }
        const tryId = (id, key) => {
            const o = {};
            try {
                const s = S && typeof S.getNTWrapperSession === 'function' ? S.getNTWrapperSession(id) : null;
                o.got = !!s;
                if (s) {
                    try {
                        o.sessionId = typeof s.getSessionId === 'function' ? String(s.getSessionId()) : '(no getSessionId)';
                    }
                    catch (e) {
                        o.sessionIdErr = String(e && e.message || e);
                    }
                    try {
                        const ms = typeof s.getMsgService === 'function' ? s.getMsgService() : null;
                        o.hasMsgService = !!ms;
                        if (ms) {
                            o.msgServiceCtor = ms.constructor && ms.constructor.name;
                            o.hasSendSso = typeof ms.sendSsoCmdReqByContend === 'function';
                            if (typeof ms.sendSsoCmdReqByContend === 'function')
                                o.sendSsoLen = ms.sendSsoCmdReqByContend.length;
                        }
                    }
                    catch (e) {
                        o.msgServiceErr = String(e && e.message || e);
                    }
                }
            }
            catch (e) {
                o.err = String(e && e.message || e);
            }
            out[key] = o;
        };
        tryId('nt_1', 'nt_1');
        tryId('nt_0', 'nt_0');
        tryId('1', 'id_1');
        try {
            const c = G.__ntSession;
            out.cached = c ? { sessionId: typeof c.getSessionId === 'function' ? String(c.getSessionId()) : '?' } : null;
        }
        catch (e) {
            out.cachedErr = String(e && e.message || e);
        }
    }
    catch (e) {
        out.fatal = String(e && e.message || e);
    }
    w('action.log', 'session_probe ' + safeJson(out, 2500));
    return out;
});
// 调试口：枚举 session / msgService 原型上的方法名，定位历史消息等内核接口
ob.on('service_dump', async () => {
    const resolved = probeResolveSession();
    const s = resolved.session;
    let ms = null;
    try {
        ms = s && typeof s.getMsgService === 'function' ? s.getMsgService() : null;
    }
    catch {
        ms = null;
    }
    const out = {
        ok: true,
        resolveTrace: resolved.trace,
        sessionNull: !s,
        sessionType: s ? String(s.constructor && s.constructor.name) : '',
        sessionOwnKeys: s ? Object.getOwnPropertyNames(s).slice(0, 80) : [],
        sessionMethods: s ? protoMethods(s) : [],
        hasMsgService: !!ms,
        msgMethods: ms ? protoMethods(ms) : [],
        msgOwnKeys: ms ? Object.getOwnPropertyNames(ms).slice(0, 60) : [],
        services: {},
        engine: null,
    };
    // 沿原型链收集 get* getter；只读调用取返回对象，不调返回对象的任何方法、不发请求
    const collectGetters = (obj) => {
        const names = new Set();
        let cur = obj;
        for (let d = 0; cur && d < 5; d++) {
            for (const k of Object.getOwnPropertyNames(cur)) {
                if (/^get[A-Z]/.test(k))
                    names.add(k);
            }
            cur = Object.getPrototypeOf(cur);
        }
        return Array.from(names).sort();
    };
    const KEY = /rkey|key|url|link|index|node|fetch|query|sign|ecdh|oidb|msf|remoting|sig|pic|image|rich|packet|sso/i;
    const describe = (svc) => {
        let methods = [];
        try {
            methods = protoMethods(svc);
        }
        catch { /* ignore */ }
        let ownKeys = [];
        try {
            ownKeys = Object.getOwnPropertyNames(svc).slice(0, 60);
        }
        catch { /* ignore */ }
        // napi 方法拿不到参数名，仅记录函数 length（形参个数）与方法名
        let sig = {};
        try {
            for (const m of methods) {
                const f = svc[m];
                if (typeof f === 'function')
                    sig[m] = f.length;
            }
        }
        catch { /* ignore */ }
        return {
            type: String(svc.constructor && svc.constructor.name),
            methods,
            methodsOfInterest: methods.filter((m) => KEY.test(m)),
            ownKeys,
            sig,
            fields: deep(svc, 0, new WeakSet(), 1),
        };
    };
    // session 上各 service getter 返回对象枚举
    if (s) {
        for (const name of collectGetters(s)) {
            let svc = null;
            let err = '';
            try {
                svc = s[name]();
            }
            catch (e) {
                err = String((e && e.message) || e);
            }
            if (svc === null || svc === undefined) {
                out.services[name] = { null: true, err };
                continue;
            }
            try {
                out.services[name] = describe(svc);
                out.services[name].err = err;
            }
            catch (e) {
                out.services[name] = { err: String((e && e.message) || e) };
            }
        }
    }
    // Engine 实例：枚举自身方法与 ECDH/Sig 等 getter 返回对象
    let ei = resolved.engine || G.__engineInstance;
    if (!ei) {
        try {
            const w = require('../wrapper.node');
            const Eng = w.NodeIQQNTWrapperEngine;
            if (Eng && typeof Eng.get === 'function')
                ei = Eng.get();
        }
        catch { /* ignore */ }
    }
    if (ei) {
        G.__engineInstance = ei;
        out.engine = {
            type: String(ei.constructor && ei.constructor.name),
            methods: protoMethods(ei),
            ownKeys: Object.getOwnPropertyNames(ei).slice(0, 80),
            getters: {},
        };
        for (const name of collectGetters(ei)) {
            let svc = null;
            let err = '';
            try {
                svc = ei[name]();
            }
            catch (e) {
                err = String((e && e.message) || e);
            }
            if (svc === null || svc === undefined) {
                out.engine.getters[name] = { null: true, err };
                continue;
            }
            try {
                out.engine.getters[name] = describe(svc);
                out.engine.getters[name].err = err;
            }
            catch (e) {
                out.engine.getters[name] = { err: String((e && e.message) || e) };
            }
        }
    }
    try {
        const w = require('../wrapper.node');
        out.wrapperExports = Object.keys(w).slice(0, 40);
    }
    catch { /* ignore */ }
    return out;
});
// 只读探查：打印内核服务方法 / 会话方法的 JS 源码（Function.prototype.toString），用于逆向新接口的入参结构
ob.on('fn_src', async (p) => {
    const names = Array.isArray(p && p.names) ? p.names.map((x) => String(x)) : [];
    const svcKey = String((p && p.svc) || 'msg');
    const resolved = probeResolveSession();
    const s = resolved.session;
    let ei = resolved.engine || G.__engineInstance;
    if (!ei) {
        try {
            const w = require('../wrapper.node');
            const Eng = w.NodeIQQNTWrapperEngine;
            if (Eng && typeof Eng.get === 'function')
                ei = Eng.get();
        }
        catch { /* ignore */ }
    }
    let svc = null;
    const getter = 'get' + svcKey.charAt(0).toUpperCase() + svcKey.slice(1) + 'Service';
    try {
        if (svcKey === 'session')
            svc = s;
        else if (ei && typeof ei[getter] === 'function')
            svc = ei[getter]();
        if (!svc && s && typeof s[getter] === 'function')
            svc = s[getter]();
    }
    catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
    }
    if (!svc)
        return { ok: false, error: 'service null: ' + getter, hasEngine: !!ei };
    const own = new Set(svc ? protoMethods(svc) : []);
    const out = {};
    for (const n of names) {
        try {
            const f = svc ? svc[n] : null;
            if (typeof f !== 'function') {
                out[n] = { notFn: typeof f, inProto: own.has(n) };
                continue;
            }
            let src = '';
            try {
                src = Function.prototype.toString.call(f);
            }
            catch (e) {
                src = 'toStringErr:' + String((e && e.message) || e);
            }
            out[n] = { len: f.length, srcLen: src.length, src: src.slice(0, Number((p && p.max) || 4000)) };
        }
        catch (e) {
            out[n] = { err: String((e && e.message) || e) };
        }
    }
    return { ok: true, svcKey, out };
});
// 只读探查：用 Proxy 追踪内核 IPC 胶水层对入参对象的属性读取顺序，逆向未知接口的 DTO 结构
ob.on('probe_proxy_rpc', async (p) => {
    const cmd = String((p && p.cmd) || '');
    if (!cmd)
        return { ok: false, error: 'need cmd' };
    const log = [];
    let budget = Math.max(50, Math.min(4000, Number((p && p.budget) || 400)));
    const make = (path) => {
        const target = {};
        const px = new Proxy(target, {
            get(t, k) {
                if (typeof k === 'symbol')
                    return undefined;
                const key = String(k);
                if (key === 'isEvent') {
                    if (budget-- > 0)
                        log.push('get ' + path + '.isEvent');
                    return false;
                }
                if (key === 'then')
                    return undefined;
                if (key === 'toJSON')
                    return () => ({ __proxy: true });
                if (key === 'valueOf')
                    return () => 0;
                if (key === 'toString')
                    return () => '';
                if (key === 'constructor' || key === 'prototype' || key === 'length' || key === 'name')
                    return undefined;
                if (budget-- > 0)
                    log.push('get ' + path + '.' + key);
                return make(path + '.' + key);
            },
            has(t, k) { if (typeof k !== 'symbol' && budget-- > 0)
                log.push('has ' + path + '.' + String(k)); return false; },
            ownKeys(t) { if (budget-- > 0)
                log.push('ownKeys ' + path); return Reflect.ownKeys(t); },
            getOwnPropertyDescriptor(t, k) {
                if (typeof k !== 'symbol' && budget-- > 0)
                    log.push('gopd ' + path + '.' + String(k));
                return Reflect.getOwnPropertyDescriptor(t, k);
            },
            set(t, k) { if (typeof k !== 'symbol' && budget-- > 0)
                log.push('set ' + path + '.' + String(k)); return true; },
        });
        return px;
    };
    const root = make('arg0');
    const payload = Array.isArray(p && p.payload) && p.payload.length ? p.payload : [root];
    let r = null;
    try {
        r = await rpcCmd(cmd, payload, p && p.opts ? p.opts : {});
    }
    catch (e) {
        return { ok: false, err: String((e && e.message) || e), log };
    }
    const pr = r && r.payload ? r.payload : r;
    const msg = pr ? (pr.stack || pr.message || JSON.stringify(pr).slice(0, 400)) : JSON.stringify(r).slice(0, 400);
    return { ok: true, cmd, log, err: String(msg || '').split('\n')[0] };
});
// 只读探查：读取经 getter 钩子截获的真实 service 实例与会话引用，核对 GroupService 是否可直连（只读枚举，不发请求、不注册 listener）
ob.on('group_service_probe', async () => {
    const out = { ok: true, cached: {}, sessions: [] };
    const cache = G.__svcCache || {};
    for (const [name, svc] of Object.entries(cache)) {
        let methods = [];
        let sig = {};
        try {
            methods = protoMethods(svc);
        }
        catch { /* ignore */ }
        try {
            for (const m of methods) {
                const f = svc[m];
                if (typeof f === 'function')
                    sig[m] = f.length;
            }
        }
        catch { /* ignore */ }
        out.cached[name] = {
            type: String(svc.constructor && svc.constructor.name),
            methods,
            listenerMethods: methods.filter((m) => /Listener|listener|Kernel/i.test(m)),
            sig,
            ownKeys: Object.getOwnPropertyNames(svc).slice(0, 40),
        };
    }
    const allSessions = G.__allSessions || [];
    const svcSessions = G.__svcSessions || [];
    const seen = new Set();
    const probeSession = (s, source) => {
        if (!s || seen.has(s))
            return;
        seen.add(s);
        let sid = '';
        try {
            sid = typeof s.getSessionId === 'function' ? String(s.getSessionId()) : '';
        }
        catch (e) {
            sid = 'err:' + (e && e.message);
        }
        let gs = null;
        let gsErr = '';
        let ms = null;
        let msErr = '';
        try {
            gs = typeof s.getGroupService === 'function' ? s.getGroupService() : null;
        }
        catch (e) {
            gsErr = String((e && e.message) || e);
        }
        try {
            ms = typeof s.getMsgService === 'function' ? s.getMsgService() : null;
        }
        catch (e) {
            msErr = String((e && e.message) || e);
        }
        if (gs && !G.__groupServiceInstance) {
            G.__groupServiceInstance = gs;
            if (!G.__svcCache)
                G.__svcCache = {};
            G.__svcCache.getGroupService = gs;
        }
        let gsMethods = [];
        try {
            gsMethods = gs ? protoMethods(gs) : [];
        }
        catch { /* ignore */ }
        out.sessions.push({
            source, type: String(s.constructor && s.constructor.name), sessionId: sid,
            sameAsCached: s === G.__ntSession,
            groupService: gs ? { type: String(gs.constructor && gs.constructor.name), methods: gsMethods } : { null: true, err: gsErr },
            msgService: ms ? { type: String(ms.constructor && ms.constructor.name) } : { null: true, err: msErr },
        });
    };
    allSessions.forEach((s) => probeSession(s, 'all'));
    svcSessions.forEach((s) => probeSession(s, 'svc'));
    if (G.__ntSession)
        probeSession(G.__ntSession, 'cached');
    out.allSessionCount = allSessions.length;
    out.sameSession = !!G.__ntSession && allSessions.length > 0 && G.__ntSession === allSessions[0];
    const gs = cache.getGroupService || G.__groupServiceInstance;
    if (gs) {
        out.groupService = {
            present: true,
            type: String(gs.constructor && gs.constructor.name),
            addListenerArity: typeof gs.addKernelGroupListener === 'function' ? gs.addKernelGroupListener.length : null,
            removeListenerArity: typeof gs.removeKernelGroupListener === 'function' ? gs.removeKernelGroupListener.length : null,
            methods: protoMethods(gs),
        };
    }
    else {
        out.groupService = { present: false };
    }
    return out;
});
// 只读探针：枚举 wrapper/major 顶层导出与 Engine/Session 原型方法表，定位 session 工厂与转发管理器获取入口（不调用 native 方法）
ob.on('engine_dump', async () => {
    const out = { ok: true };
    try {
        const w = require('../wrapper.node');
        out.wrapperExportTypes = Object.keys(w).map((k) => k + ':' + typeof w[k]);
        const Eng = w.NodeIQQNTWrapperEngine;
        const Sess = w.NodeIQQNTWrapperSession;
        if (Eng && Eng.prototype)
            out.engineProtoMethods = protoMethods(Eng.prototype);
        if (Sess && Sess.prototype)
            out.sessionProtoMethods = protoMethods(Sess.prototype);
        // 枚举顶层关键 Service 类原型方法（不依赖 session 实例），找合集打包/上传/拉取算子
        const svcNames = [
            'NodeIKernelMsgService', 'NodeIKernelBatchTransferService', 'NodeIKernelBatchUploadService',
            'NodeIKernelFlashTransferService', 'NodeIKernelRichMediaService', 'NodeIBatchUploadManager',
            // P0 探针核对：群管 / 好友 / 账户资料 / 点赞 / 加好友（仅枚举原型方法名与形参个数，不调用）
            'NodeIKernelGroupService', 'NodeIKernelBuddyService', 'NodeIKernelProfileService',
            'NodeIKernelProfileLikeService', 'NodeIKernelAddBuddyService',
        ];
        out.serviceProtoMethods = {};
        out.serviceProtoSig = {};
        for (const sn of svcNames) {
            const Cls = w[sn];
            try {
                if (Cls && Cls.prototype) {
                    out.serviceProtoMethods[sn] = protoMethods(Cls.prototype);
                    const sig = {};
                    for (const m of out.serviceProtoMethods[sn]) {
                        const f = Cls.prototype[m];
                        if (typeof f === 'function')
                            sig[m] = f.length;
                    }
                    out.serviceProtoSig[sn] = sig;
                }
                else
                    out.serviceProtoMethods[sn] = 'no-prototype';
            }
            catch (e) {
                out.serviceProtoMethods[sn] = 'err:' + String((e && e.message) || e);
            }
        }
        // 类自身静态成员（静态工厂/单例获取入口）
        out.staticMembers = {};
        for (const sn of ['NodeIQQNTWrapperEngine', 'NodeIQQNTWrapperSession', ...svcNames]) {
            const Cls = w[sn];
            try {
                if (Cls)
                    out.staticMembers[sn] = Object.getOwnPropertyNames(Cls).filter((k) => k !== 'prototype' && k !== 'length' && k !== 'name');
            }
            catch { /* ignore */ }
        }
        // Session 静态单例探测：沿构造函数链枚举静态方法，试 get() 单例（复用 QQ 已 init 的 session）
        try {
            out.sessionStaticChain = [];
            let sc = Sess;
            for (let d = 0; sc && d < 3; d++) {
                out.sessionStaticChain.push(Object.getOwnPropertyNames(sc).filter((k) => k !== 'prototype' && k !== 'length' && k !== 'name'));
                sc = Object.getPrototypeOf(sc);
            }
            if (Sess && typeof Sess.get === 'function') {
                let sg = null;
                try {
                    sg = Sess.get();
                }
                catch (e) {
                    out.sessionGetErr = String((e && e.message) || e);
                }
                out.sessionFromGet = { captured: !!sg, type: sg && sg.constructor && sg.constructor.name, methods: sg ? protoMethods(sg) : [] };
                if (sg)
                    G.__ntSession = sg;
            }
            else {
                out.sessionHasGet = false;
            }
        }
        catch (e) {
            out.sessionStaticErr = String((e && e.message) || e);
        }
        // StartupSessionWrapper → sessionIdList → getNTWrapperSession 链路探测（只读；暂不调 start）
        try {
            const Su = w.NodeIQQNTStartupSessionWrapper;
            out.startup = { hasCtor: !!Su, staticMembers: Su ? Object.getOwnPropertyNames(Su).filter((k) => k !== 'prototype' && k !== 'length' && k !== 'name') : [] };
            if (Su) {
                let su = null;
                if (typeof Su.create === 'function') {
                    try {
                        su = Su.create();
                    }
                    catch (e) {
                        out.startup.createErr = String((e && e.message) || e);
                    }
                }
                else {
                    try {
                        su = new Su();
                    }
                    catch (e) {
                        out.startup.newErr = String((e && e.message) || e);
                    }
                }
                out.startup.instanceCaptured = !!su;
                if (su) {
                    out.startup.methods = protoMethods(su);
                    let idMap = null;
                    try {
                        if (typeof su.getSessionIdList === 'function')
                            idMap = su.getSessionIdList();
                    }
                    catch (e) {
                        out.startup.listErr = String((e && e.message) || e);
                    }
                    out.startup.idList = idMap ? collectBuffers(idMap) : null;
                    const entries = idMap instanceof Map ? Array.from(idMap.entries()) : Object.entries(idMap || {});
                    const nt = entries.find(([, v]) => String(v).startsWith('nt_'));
                    const mainId = nt ? nt[1] : (entries[0] ? entries[0][1] : null);
                    out.startup.mainId = mainId;
                    if (mainId != null) {
                        let ss = null;
                        try {
                            ss = Sess.getNTWrapperSession(mainId);
                        }
                        catch (e) {
                            out.startup.sessErr = String((e && e.message) || e);
                        }
                        out.startup.sessionCaptured = !!ss;
                        if (ss) {
                            out.startup.sessionMethods = protoMethods(ss);
                            let ms = null;
                            try {
                                ms = ss.getMsgService();
                            }
                            catch (e) {
                                out.startup.msgSvcErr = String((e && e.message) || e);
                            }
                            out.startup.msgServiceNonNull = !!ms;
                            if (ms) {
                                G.__ntSession = ss;
                                out.startup.msgMethods = protoMethods(ms);
                            }
                        }
                    }
                }
            }
        }
        catch (e) {
            out.startupErr = String((e && e.message) || e);
        }
        // 尝试 Engine 静态工厂 get() 取单例实例（只读探测，不发消息不改状态）
        let ei = G.__engineInstance;
        if (!ei && Eng && typeof Eng.get === 'function') {
            try {
                ei = Eng.get();
                if (ei)
                    G.__engineInstance = ei;
            }
            catch (e) {
                out.engineGetErr = String((e && e.message) || e);
            }
        }
        out.engineInstanceCaptured = !!ei;
        if (ei) {
            out.engineInstanceOwnKeys = Object.getOwnPropertyNames(ei).slice(0, 80);
            out.engineInstanceMethods = protoMethods(ei);
            out.engineInstanceFields = deep(ei, 1, new WeakSet(), 2);
            // 试把 Engine 实例作为参数传给 Session 静态工厂，取 Session 单例（只读探测，断言失败会抛 JS 异常被捕获）
            let sess = null;
            let sessErr = '';
            try {
                sess = Sess.getNTWrapperSession(ei);
            }
            catch (e) {
                sessErr = String((e && e.message) || e);
            }
            out.sessionFromEngine = {
                captured: !!sess,
                err: sessErr,
                type: sess && sess.constructor && sess.constructor.name,
                methods: sess ? protoMethods(sess) : [],
                ownKeys: sess ? Object.getOwnPropertyNames(sess).slice(0, 60) : [],
            };
            if (sess)
                G.__ntSession = sess;
        }
    }
    catch (e) {
        out.wrapperErr = String((e && e.message) || e);
    }
    try {
        const mj = require('../major.node');
        out.majorExportTypes = Object.keys(mj).map((k) => k + ':' + typeof mj[k]);
    }
    catch (e) {
        out.majorErr = String((e && e.message) || e);
    }
    return out;
});
// 调试/扩展：返回合并缓存的群条目（含群主 memberUid；若群主在好友列表则附 uin/昵称）
ob.on('group_dump', async (p) => {
    const gid = p && String(p.group_id || p.groupId || p.group_uin || '');
    const out = Array.from(groupMap.values()).map((g) => {
        const owner = g.groupOwnerId || {};
        const ouid = owner.memberUid || '';
        let onick = '';
        let ouin = '';
        if (ouid && buddyMap.has(ouid)) {
            const b = buddyMap.get(ouid);
            ouin = b.uin || '';
            onick = (b.coreInfo || {}).nick || '';
        }
        return {
            group_id: Number(g.groupUin) || g.groupCode || '',
            group_code: g.groupCode || '',
            group_name: g.groupName || '',
            member_count: g.memberCount != null ? Number(g.memberCount) : 0,
            owner_uid: ouid,
            owner_uin: ouin,
            owner_nickname: onick,
        };
    });
    const filtered = gid ? out.filter((x) => String(x.group_id) === gid || String(x.group_code) === gid) : out;
    return { ok: true, groups: filtered, cached: groupMap.size };
});
// ---------- 群资料 / 群成员（nodeIKernelGroupService/getAllMemberList）----------
function normMember(gid, uid, info) {
    const r = (info && (info.info || info.member || info)) || {};
    const roleNum = Number(r.role != null ? r.role : r.memberRole != null ? r.memberRole : 0);
    const roleName = roleNum === 4 ? 'owner' : roleNum === 3 ? 'admin' : 'member';
    const mUid = r.uid || uid || '';
    const mUin = r.uin || uinForUid(mUid) || '';
    return {
        group_id: Number(gid) || gid,
        user_id: Number(mUin) || mUin,
        uid: mUid,
        nickname: r.nick || r.nickName || '',
        card: r.cardName || r.memberName || r.remark || '',
        role: roleName,
        role_num: roleNum,
        title: r.memberSpecialTitle || r.specialTitle || '',
        level: r.memberLevel != null ? Number(r.memberLevel) : undefined,
        join_time: Number(r.joinTime || r.joinTimestamp || 0),
        last_speak_time: Number(r.lastSpeakTime || 0),
        shut_up_time: Number(r.shutUpTime || 0),
        is_robot: !!r.isRobot,
    };
}
// 群成员昵称缓存：供 get_stranger_info 回退查询（uin/uid 双索引）
const memberNickCache = new Map();
async function fetchGroupMembers(gid) {
    const code = codeForGroup(gid);
    const r = await rpcCmd('nodeIKernelGroupService/getAllMemberList', [{ groupCode: code }], { peerId: 2 });
    const res = r && r.payload && r.payload.result;
    // 成员记录在 infos Map<uid, GroupMember>；ids 仅为 uid/索引包装
    const infos = res && res.infos;
    const ids = res && res.ids;
    const out = [];
    const cacheOne = (m) => {
        if (!m)
            return;
        const entry = { user_id: m.user_id, uid: m.uid || '', nickname: m.nickname || '', card: m.card || '' };
        if (m.user_id !== '' && m.user_id != null)
            memberNickCache.set('uin:' + m.user_id, entry);
        if (m.uid)
            memberNickCache.set('uid:' + m.uid, entry);
    };
    const push = (k, info) => {
        if (info && typeof info === 'object') {
            const m = normMember(gid, k, info);
            out.push(m);
            cacheOne(m);
        }
    };
    if (infos && typeof infos.forEach === 'function') {
        for (const [uid, info] of infos)
            push(uid, info);
    }
    else if (infos && typeof infos === 'object') {
        for (const [uid, info] of Object.entries(infos))
            push(uid, info);
    }
    if (!out.length && ids) {
        if (typeof ids.forEach === 'function') {
            for (const [k, info] of ids.entries())
                push((info && info.uid) || k, info);
        }
        else {
            for (const [k, info] of Object.entries(ids))
                push((info && info.uid) || k, info);
        }
    }
    return out;
}
ob.on('get_group_info', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    for (const g of groupMap.values()) {
        if (String(g.groupUin) === String(gid) || String(g.groupCode) === String(gid)) {
            // 详情未缓存时异步触发一次拉取，结果经 onGroupDetailInfoChange 回填；不阻塞本次响应
            const code = String(g.groupCode || g.groupUin || '');
            if (code && !groupDetailMap.has(code) && !groupDetailMap.has(String(g.groupUin || ''))) {
                rpcCmd('nodeIKernelGroupService/getGroupDetailInfo', [{ groupCode: code }, null]).catch(() => undefined);
            }
            // OneBot v11 标准：data 直接是群字典（详情缓存命中时合并介绍/创建时间等扩展字段）
            return normGroup(g);
        }
    }
    return null;
});
// ---------- 群成员缓存预热 / uid→uin 按需等待 ----------
// 重新注入后 memberNickCache 为空，入站群消息与戳一戳可能只带 uid；
// 下游（如 AstrBot 插件）会对 user_id 直接 int()，透传 u_ 字符串会抛异常。
const memberInflight = new Map();
const memberCooldownUntil = new Map();
function warmGroupMembers(gid) {
    const code = String(codeForGroup(gid) || gid || '');
    if (!code || memberInflight.has(code))
        return;
    if (Date.now() < (memberCooldownUntil.get(code) || 0))
        return;
    const task = fetchGroupMembers(code)
        .then((ms) => {
        memberCooldownUntil.set(code, Date.now() + (ms.length ? 10 * 60 * 1000 : 30 * 1000));
        w('action.log', 'member warm gid=' + code + ' n=' + ms.length);
        return ms;
    })
        .catch((e) => {
        memberCooldownUntil.set(code, Date.now() + 15 * 1000);
        w('action.log', 'member warm failed gid=' + code + ' ' + (e && e.message));
        return [];
    })
        .finally(() => { memberInflight.delete(code); });
    memberInflight.set(code, task);
}
// 未命中时单飞拉取一次群成员并有限等待；超时仍未解析则返回空串，由调用方保留原占位
async function ensureGroupUin(gid, uid, maxWaitMs = 3000) {
    const u = String(uid || '');
    if (!u)
        return '';
    const hit = uinForUid(u);
    if (hit && /^\d+$/.test(String(hit)))
        return String(hit);
    const code = String(codeForGroup(gid) || gid || '');
    if (!code)
        return '';
    warmGroupMembers(code);
    const task = memberInflight.get(code);
    if (task) {
        let timer;
        const timeout = new Promise((r) => { timer = setTimeout(r, maxWaitMs); });
        try {
            await Promise.race([task.catch(() => undefined), timeout]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    const v = uinForUid(u);
    return v && /^\d+$/.test(String(v)) ? String(v) : '';
}
// 群管写动作入参是数字 uin，而 native 写接口要 memberUid；未命中时同样单飞预热成员表
async function ensureGroupUid(gid, uin, maxWaitMs = 3000) {
    const q = String(uin || '');
    if (!q)
        return '';
    if (/^u_/.test(q))
        return q;
    const hit = uidForUin(q);
    if (hit)
        return String(hit);
    const code = String(codeForGroup(gid) || gid || '');
    if (!code)
        return '';
    warmGroupMembers(code);
    const task = memberInflight.get(code);
    if (task) {
        let timer;
        const timeout = new Promise((r) => { timer = setTimeout(r, maxWaitMs); });
        try {
            await Promise.race([task.catch(() => undefined), timeout]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    const uid = uidForUin(q);
    return uid ? String(uid) : '';
}
// 入站载荷偶尔直接带数字 uin（会话变更推送/部分消息类型），顺手固化双向映射与昵称缓存
function rememberUidUin(uid, uin, extra) {
    const u = String(uid || '');
    const q = String(uin || '');
    if (!u || !/^\d+$/.test(q))
        return;
    convertCache.set('uin:' + u, q);
    convertCache.set('uid:' + q, u);
    if (extra && (extra.nickname || extra.card)) {
        const prev = memberNickCache.get('uid:' + u) || memberNickCache.get('uin:' + q) || {};
        const entry = {
            user_id: q,
            uid: u,
            nickname: extra.nickname || prev.nickname || '',
            card: extra.card || prev.card || '',
        };
        memberNickCache.set('uid:' + u, entry);
        memberNickCache.set('uin:' + q, entry);
    }
}
function senderUinFromMsg(m) {
    if (!m)
        return '';
    const si = m.senderInfo || {};
    const direct = m.senderUin || si.uin || si.uinStr || si.senderUin;
    return direct != null && direct !== '' ? String(direct) : '';
}
ob.on('get_group_member_list', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    if (!gid)
        return [];
    const members = await fetchGroupMembers(gid);
    // OneBot v11 标准：data 直接是成员数组
    return members;
});
ob.on('get_group_member_info', async (p) => {
    const gid = p && p.group_id;
    const target = String((p && (p.user_id || p.uid || p.member_uid)) || '');
    const members = await fetchGroupMembers(gid);
    const m = members.find((x) => String(x.user_id) === target || String(x.uid) === target);
    if (!m) {
        // 查不到也返回 200 扁平最小字典，避免适配器 ActionFailed 把整个 At 段丢弃
        return {
            group_id: Number(gid) || gid,
            user_id: Number(target) || target,
            uid: uidForUin(target) || '',
            nickname: '', card: '', role: 'member',
        };
    }
    // OneBot v11 标准：data 直接是成员字典；card 为空时用昵称补位，避免适配器误判后回退陌生人接口
    const card = m.card || m.nickname || '';
    return { ...m, card, nickname: m.nickname || card };
});
ob.on('get_stranger_info', async (p) => {
    const target = String((p && (p.user_id || p.uid || p.nick)) || '');
    let uin = '';
    let uid = '';
    let nickname = '';
    if (/^u_/.test(target)) {
        uid = target;
        uin = uinForUid(uid);
    }
    else if (target) {
        uin = target;
        uid = uidForUin(uin);
    }
    const b = uid ? buddyByUid(uid) : uin ? buddyByUin(uin) : null;
    if (b) {
        const ci = b.coreInfo || {};
        nickname = ci.nick || b.nick || '';
        uin = b.uin || uin;
        uid = b.uid || uid;
    }
    else {
        const cached = memberNickCache.get('uin:' + uin) || memberNickCache.get('uid:' + uid);
        if (cached) {
            nickname = cached.nickname;
            uid = cached.uid || uid;
        }
    }
    return {
        user_id: Number(uin) || uin, uid,
        nickname, nick: nickname, card: '', sex: 'unknown', age: 0, area: '',
    };
});
// OneBot get_msg：从入站消息缓存按 message_id 取回标准消息事件结构
ob.on('get_msg', async (p) => {
    const id = String((p && (p.message_id || p.id)) || '');
    const rec = msgCache.get(id);
    if (rec) {
        const out = {
            post_type: 'message',
            sub_type: 'normal',
            message_id: rec.message_id,
            message_seq: rec.message_seq,
            time: rec.time,
            message_type: rec.message_type,
            message: rec.segs,
            raw_message: rec.raw_message,
            self_id: ob.selfId || 0,
            sender: { user_id: rec.sender_uin || rec.user_id, uid: rec.sender_uid || rec.uid, nickname: rec.sender_nickname || '' },
        };
        if (rec.group_id)
            out.group_id = rec.group_id;
        else
            out.user_id = rec.sender_uin || rec.user_id;
        return out;
    }
    // 未命中也返回最小合法消息事件结构：缺 message_type 会让 Event.from_payload 抛 KeyError，
    // 导致引用回复整条消息被适配器丢弃。这里按上下文 group_id/user_id 推断类型，空段占位。
    const isGroup = p && p.group_id != null;
    const placeholder = {
        post_type: 'message',
        sub_type: 'normal',
        message_type: isGroup ? 'group' : 'private',
        message_id: Number(id) || id,
        message_seq: Number(id) || 0,
        time: Math.floor(Date.now() / 1000),
        message: [],
        raw_message: '',
        self_id: ob.selfId || 0,
        sender: { user_id: 0, uid: '', nickname: '' },
    };
    if (isGroup)
        placeholder.group_id = Number(p.group_id) || p.group_id;
    else
        placeholder.user_id = Number(p.user_id) || p.user_id || 0;
    return placeholder;
});
// ---------- 撤回 / 已读（P0 消息域；方法名经 9.9.38 原型核对，载荷以实测回包为准）----------
function kernelCallOk(r) {
    if (!r || !r.meta || r.meta.promiseStatue !== 'full')
        return false;
    const pl = r.payload;
    if (pl && typeof pl === 'object') {
        if (typeof pl.result === 'number' && pl.result !== 0)
            return false;
        if (typeof pl.errCode === 'number' && pl.errCode !== 0)
            return false;
    }
    return true;
}
function groupPeerOf(gid) {
    return { chatType: 2, peerUid: codeForGroup(String(gid || '')), guildId: '' };
}
function privatePeerOf(target) {
    const q = String(target || '');
    const uid = /^u_/.test(q) ? q : (uidForUin(q) || '');
    return { chatType: 1, peerUid: uid || q, guildId: '' };
}
function peerFromMsgRec(rec) {
    const chatType = Number(rec.chat_type) || (rec.message_type === 'group' ? 2 : 1);
    return {
        chatType,
        peerUid: rec.peer_uid
            || (chatType === 2 ? codeForGroup(rec.group_id) : (rec.sender_uid || rec.uid)),
        guildId: '',
    };
}
async function markPeerRead(peer, label) {
    const r = await rpcCmd('nodeIKernelMsgService/setMsgRead', [peer], { peerId: mainPeer() || 2 });
    const ok = kernelCallOk(r);
    w('action.log', 'mark_read ' + label + ' peer=' + peer.peerUid + ' ok=' + ok + ' <- ' + safeJson(r, 800));
    if (!ok)
        throw new Error('setMsgRead failed: ' + safeJson(r && r.payload, 300));
    return { ok: true };
}
ob.on('delete_msg', async (p) => {
    const id = String((p && (p.message_id || p.id || p.messageId)) || '');
    if (!id)
        throw new Error('missing message_id');
    const rec = msgCache.get(id);
    if (!rec) {
        // 撤回必须带真实 peer 与内核消息 ID；缓存只保留最近消息，未命中时不猜 seq/peer，避免误撤回。
        throw new Error('message not in recent cache; cannot resolve recall peer/msgId: ' + id);
    }
    const peer = peerFromMsgRec(rec);
    if (!peer.peerUid)
        throw new Error('cannot resolve recall peer for message ' + id);
    // 静态线索为 recallMsg(peer, msgIds[])；msgId / msgSeq 哪种被内核接受以 result/errMsg 实测为准。
    const r = await rpcCmd('nodeIKernelMsgService/recallMsg', [peer, [String(rec.message_id)]], { peerId: mainPeer() || 2 });
    const ok = kernelCallOk(r);
    w('action.log', 'delete_msg id=' + id + ' type=' + rec.message_type + ' peer=' + peer.peerUid + ' ok=' + ok + ' <- ' + safeJson(r, 1200));
    if (!ok)
        throw new Error('recallMsg failed: ' + safeJson(r && r.payload, 400));
    return { message_id: id };
});
ob.on('mark_group_msg_as_read', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    if (gid == null || String(gid) === '')
        throw new Error('missing group_id');
    return markPeerRead(groupPeerOf(gid), 'group ' + gid);
});
ob.on('mark_private_msg_as_read', async (p) => {
    const uid = p && (p.user_id || p.uid || p.peerUid);
    if (uid == null || String(uid) === '')
        throw new Error('missing user_id');
    return markPeerRead(privatePeerOf(uid), 'private ' + uid);
});
ob.on('mark_msg_as_read', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    const uid = p && (p.user_id || p.uid || p.peerUid);
    const mid = p && (p.message_id || p.id);
    if (gid != null && String(gid) !== '')
        return markPeerRead(groupPeerOf(gid), 'msg group ' + gid);
    if (uid != null && String(uid) !== '')
        return markPeerRead(privatePeerOf(uid), 'msg private ' + uid);
    if (mid) {
        const rec = msgCache.get(String(mid));
        if (rec)
            return markPeerRead(peerFromMsgRec(rec), 'msg id=' + mid);
    }
    throw new Error('mark_msg_as_read needs group_id/user_id or a cached message_id');
});
// ---------- 群管写动作（P0；方法名/参数顺序来自 9.9.38 原型与路线图附录 A.2，未做真机写验证）----------
async function groupWriteRpc(label, method, args) {
    const r = await rpcCmd('nodeIKernelGroupService/' + method, args, { peerId: mainPeer() || 2 });
    const ok = kernelCallOk(r);
    w('action.log', label + ' args=' + safeJson(args, 700) + ' ok=' + ok + ' <- ' + safeJson(r, 1200));
    if (!ok)
        throw new Error(method + ' failed: ' + safeJson(r && r.payload, 400));
    return { ok: true };
}
async function requireGroupMemberUid(gid, uinOrUid) {
    const q = String(uinOrUid || '');
    if (!q)
        throw new Error('missing user_id');
    if (/^u_/.test(q))
        return q;
    if (!/^\d+$/.test(q))
        throw new Error('bad user_id: ' + q);
    const uid = await ensureGroupUid(gid, q, 3000);
    if (!uid)
        throw new Error('cannot resolve member uid for user_id ' + q + ' (member list unavailable)');
    return uid;
}
ob.on('set_group_kick', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    if (gid == null || String(gid) === '')
        throw new Error('missing group_id');
    const rawTargets = [];
    if (p && p.user_id != null)
        rawTargets.push(p.user_id);
    if (p && Array.isArray(p.user_ids))
        rawTargets.push(...p.user_ids);
    if (!rawTargets.length)
        throw new Error('missing user_id/user_ids');
    const uids = [];
    for (const u of rawTargets)
        uids.push(await requireGroupMemberUid(gid, u));
    const refuseForever = !!(p && (p.reject_add_request ?? p.refuseForever ?? p.block));
    const reason = String((p && (p.reason || p.kick_reason)) || '');
    // 静态线索：kickMember(groupCode, memberUids[], refuseForever, kickReason)。写动作失败不自动换 V2 重试，避免重复踢人。
    await groupWriteRpc('set_group_kick gid=' + gid, 'kickMember', [String(codeForGroup(gid)), uids, refuseForever, reason]);
    return { group_id: gid, user_ids: rawTargets.map(String) };
});
ob.on('set_group_ban', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    if (gid == null || String(gid) === '')
        throw new Error('missing group_id');
    const uid = await requireGroupMemberUid(gid, p && p.user_id);
    let duration = p && (p.duration ?? p.time ?? p.ban_duration);
    duration = duration == null ? 30 * 60 : Number(duration);
    if (!Number.isFinite(duration) || duration < 0)
        throw new Error('bad duration seconds: ' + duration);
    // 路线图静态线索：setMemberShutUp(groupCode, [{uid, timeStamp}])，timeStamp 秒，0=解禁；绝对/相对口径待低危实测确认。
    await groupWriteRpc('set_group_ban gid=' + gid + ' uid=' + uid + ' dur=' + duration, 'setMemberShutUp', [String(codeForGroup(gid)), [{ uid, timeStamp: duration }]]);
    return { group_id: gid, user_id: p.user_id, duration };
});
ob.on('set_group_whole_ban', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    if (gid == null || String(gid) === '')
        throw new Error('missing group_id');
    const enable = p && p.enable != null ? !!p.enable : true;
    await groupWriteRpc('set_group_whole_ban gid=' + gid + ' enable=' + enable, 'setGroupShutUp', [String(codeForGroup(gid)), enable]);
    return { group_id: gid, enable };
});
ob.on('set_group_card', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    if (gid == null || String(gid) === '')
        throw new Error('missing group_id');
    const uid = await requireGroupMemberUid(gid, p && p.user_id);
    const card = String((p && (p.card ?? p.group_card ?? p.nickname)) || '');
    await groupWriteRpc('set_group_card gid=' + gid + ' uid=' + uid, 'modifyMemberCardName', [String(codeForGroup(gid)), uid, card]);
    return { group_id: gid, user_id: p.user_id, card };
});
ob.on('set_group_name', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    if (gid == null || String(gid) === '')
        throw new Error('missing group_id');
    const name = String((p && (p.group_name ?? p.name)) || '');
    if (!name)
        throw new Error('missing group_name');
    // isNormalMember 语义为“是否普通成员改群名”；机器人为管理/群主时传 false，调用方可用 is_normal_member 覆盖。
    const isNormalMember = !!(p && p.is_normal_member);
    await groupWriteRpc('set_group_name gid=' + gid, 'modifyGroupName', [String(codeForGroup(gid)), name, isNormalMember]);
    return { group_id: gid, group_name: name };
});
ob.on('set_group_leave', async (p) => {
    const gid = p && (p.group_id || p.groupId);
    if (gid == null || String(gid) === '')
        throw new Error('missing group_id');
    const dismiss = !!(p && (p.is_dismiss ?? p.dismiss));
    const code = String(codeForGroup(gid));
    // 群主解散走 destroyGroup，成员/管理退群走 quitGroup；失败不自动换 V2，避免解散/退群语义重复触发。
    await groupWriteRpc('set_group_leave gid=' + gid + ' dismiss=' + dismiss, dismiss ? 'destroyGroup' : 'quitGroup', [code]);
    return { group_id: gid, dismiss };
});
ob.on('rc_list', async () => {
    try {
        const { webContents } = require('electron');
        const all = webContents.getAllWebContents ? webContents.getAllWebContents() : [];
        return {
            ok: true,
            count: all.length,
            list: all.map((wc) => {
                let u = '';
                let t = '';
                try {
                    u = wc.getURL() || '';
                }
                catch { /* ignore */ }
                try {
                    t = wc.getTitle ? wc.getTitle() : '';
                }
                catch { /* ignore */ }
                return { id: wc.id, url: String(u).slice(0, 120), title: String(t).slice(0, 60) };
            }),
        };
    }
    catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
    }
});
// ---------- 渲染进程直连：用 Electron webContents.debugger 在渲染进程执行 JS ----------
ob.on('rc_eval', async (p) => {
    try {
        const { webContents } = require('electron');
        const expr = String((p && p.expr) || '1');
        const wantId = p && p.wc_id != null ? Number(p.wc_id) : 2;
        const wc = webContents.getAllWebContents().find((x) => x.id === wantId);
        if (!wc)
            return { ok: false, error: 'no webContents id=' + wantId };
        const url = String(wc.getURL() || '').slice(0, 100);
        const timeoutMs = Number((p && p.timeout_ms) || 10000);
        // 首选 executeJavaScript（不依赖被禁用的 devTools debugger 通道）
        const runExec = () => wc.executeJavaScript(expr, true);
        const runDbg = async () => {
            if (!wc.debugger.isAttached())
                wc.debugger.attach('1.3');
            const r = await wc.debugger.sendCommand('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
            return r && r.result ? r.result.value : undefined;
        };
        const mode = (p && p.mode) || 'exec';
        const task = mode === 'dbg' ? runDbg() : runExec();
        const r = await Promise.race([task, new Promise((res) => setTimeout(() => res({ __timeout: true }), timeoutMs))]);
        if (r && r.__timeout)
            return { ok: false, timeout: true, wc_id: wantId, url, mode };
        let val = r;
        if (typeof val === 'object' && val !== null) {
            try {
                val = JSON.parse(JSON.stringify(val));
            }
            catch { /* ignore */ }
        }
        return { ok: true, wc_id: wantId, url, mode, value: val };
    }
    catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
    }
});
// ---------- 内核 session / msgService 直连（绕开 IPC，JS 直接调 native）----------
// 主动抓 session：既 hook init() 存 this，也 hook 静态 getNTWrapperSession 记录 QQ 自己传的参数；
// 所有出现过的 session 实例都收集到 __allSessions，供探针逐一探测哪个能取到 GroupService。
try {
    const wn = require('../wrapper.node');
    const S = wn.NodeIQQNTWrapperSession;
    if (!G.__allSessions)
        G.__allSessions = [];
    const pushSession = (s) => {
        try {
            if (s && G.__allSessions.indexOf(s) < 0)
                G.__allSessions.push(s);
        }
        catch { /* ignore */ }
    };
    const origInit = S.prototype.init;
    S.prototype.init = function () {
        try {
            G.__ntSession = this;
            pushSession(this);
            w('boot.log', 'SESSION captured via init()');
        }
        catch { /* ignore */ }
        return origInit.apply(this, arguments);
    };
    const origGet = S.getNTWrapperSession;
    S.getNTWrapperSession = function () {
        let r;
        try {
            r = origGet.apply(S, arguments);
        }
        catch (e) {
            w('boot.log', 'getNTWrapperSession threw: ' + e.message + ' args=' + JSON.stringify([].slice.call(arguments)).slice(0, 300));
            throw e;
        }
        try {
            w('boot.log', 'getNTWrapperSession args=' + JSON.stringify([].slice.call(arguments)).slice(0, 300) + ' -> ' + (r ? 'HIT' : 'miss'));
            if (r) {
                G.__ntSession = r;
                pushSession(r);
            }
        }
        catch { /* ignore */ }
        return r;
    };
    w('boot.log', 'session hooks installed');
}
catch (e) {
    w('boot.log', 'session hook failed: ' + e.message);
}
// 关键：QQ 处理 IPC 请求时会在 main 侧 handler 内调 session.getXxxService()；
// 包裹原型 getter：既截 session 实例，也把返回的真实 service 实例缓存下来（占位 session 上 getter 返回 null，
// 但真实会话 handler 调用时返回非空实例，可借此拿到 GroupService 等直连入口）。
try {
    const wn2 = require('../wrapper.node');
    const SP = wn2.NodeIQQNTWrapperSession.prototype;
    let n = 0;
    if (!G.__svcCache)
        G.__svcCache = {}; // getter 名 -> 真实 service 实例（首次非空即缓存）
    if (!G.__svcSessions)
        G.__svcSessions = []; // 经过 getter 的 session 引用，用于区分真实会话与占位
    for (const name of Object.getOwnPropertyNames(SP)) {
        if (!/^get.*Service$/.test(name))
            continue;
        const orig = SP[name];
        if (typeof orig !== 'function')
            continue;
        SP[name] = function () {
            let r;
            try {
                r = orig.apply(this, arguments);
            }
            catch (e) {
                throw e;
            }
            try {
                if (!G.__ntSession) {
                    G.__ntSession = this;
                    w('boot.log', 'SESSION captured via ' + name);
                }
                if (r !== null && r !== undefined) {
                    if (!G.__svcCache[name]) {
                        G.__svcCache[name] = r;
                        w('boot.log', 'SVC cached ' + name + ' type=' + (r.constructor && r.constructor.name));
                    }
                    if (G.__svcSessions.indexOf(this) < 0)
                        G.__svcSessions.push(this);
                }
            }
            catch { /* ignore */ }
            return r;
        };
        n++;
    }
    w('boot.log', 'service getter hooks installed count=' + n);
}
catch (e) {
    w('boot.log', 'service getter hook failed: ' + e.message);
}
// 直连实例截获：main handler 的 service 引用在 native 闭包内，不回 JS 调 session.getXxxService()；
// 但实例调方法仍沿原型链。包裹 GroupService 高频只读方法，首次被调时缓存 this（真实 service 实例），仅透传不改行为。
try {
    const wg = require('../wrapper.node');
    const GS = wg.NodeIKernelGroupService;
    const GP = GS && GS.prototype;
    const probeMethods = [
        'getGroupList', 'getGroupDetailInfo', 'getGroupDetailInfoByFilter', 'getGroupAllInfo',
        'getGroupExtList', 'getGroupProfileCardInfo', 'getGroupMemberCardInfo', 'getMemberInfo',
        'getAllMemberList', 'batchQueryCachedGroupDetailInfo', 'getGroupInfoForJoinGroup',
    ];
    let hooked = 0;
    if (GP) {
        for (const m of probeMethods) {
            const orig = GP[m];
            if (typeof orig !== 'function')
                continue;
            GP[m] = function () {
                try {
                    if (this && this !== GP && !G.__groupServiceInstance) {
                        G.__groupServiceInstance = this;
                        if (!G.__svcCache)
                            G.__svcCache = {};
                        G.__svcCache.getGroupService = this;
                        w('boot.log', 'GROUP SERVICE captured via proto ' + m + ' type=' + (this.constructor && this.constructor.name));
                    }
                }
                catch { /* ignore */ }
                return orig.apply(this, arguments);
            };
            hooked++;
        }
    }
    w('boot.log', 'group service proto hooks installed count=' + hooked);
}
catch (e) {
    w('boot.log', 'group proto hook failed: ' + e.message);
}
// 直连实例截获（MsgService）：QQ 主进程处理 IPC 时会调用真实的 NodeIKernelMsgService 实例上的方法；
// 包裹高频方法记下 this，之后可直接调原生实例方法（如 sendSsoCmdReqByContend(cmd, Buffer)），绕开渲染层胶水的参数转换。
try {
    const wm = require('../wrapper.node');
    const MS = wm.NodeIKernelMsgService;
    const MP = MS && MS.prototype;
    const probeMsgMethods = [
        'sendMsg', 'addSendMsg', 'getMsgsByMsgId', 'getMultiMsg', 'recallMsg', 'deleteMsg',
        'getMsgsBySeqAndCount', 'getAioFirstViewLatestMsgsAndAddActiveChat', 'multiForwardMsgWithComment',
    ];
    let hookedMsg = 0;
    if (MP) {
        for (const m of probeMsgMethods) {
            const orig = MP[m];
            if (typeof orig !== 'function')
                continue;
            MP[m] = function () {
                try {
                    if (this && this !== MP) {
                        if (!G.__msgServiceInstance) {
                            G.__msgServiceInstance = this;
                            if (!G.__svcCache)
                                G.__svcCache = {};
                            G.__svcCache.getMsgService = this;
                            w('boot.log', 'MSG SERVICE captured via proto ' + m);
                        }
                    }
                }
                catch { /* ignore */ }
                return orig.apply(this, arguments);
            };
            hookedMsg++;
        }
    }
    w('boot.log', 'msg service proto hooks installed count=' + hookedMsg);
}
catch (e) {
    w('boot.log', 'msg service proto hook failed: ' + e.message);
}
function ntSession() {
    if (G.__ntSession)
        return G.__ntSession;
    const w = require('../wrapper.node');
    const S = w.NodeIQQNTWrapperSession;
    const s = S.getNTWrapperSession();
    G.__ntSession = s;
    return s;
}
function ntMsgService() {
    const s = ntSession();
    return s && typeof s.getMsgService === 'function' ? s.getMsgService() : null;
}
// 只读探针：带参链路取 session/engine 实例，绕开 ntSession() 无参静态调用（原生断言 needs 1 arguments）。
// 仅供 service_dump 枚举使用：只取实例与方法表，不调返回对象的业务方法、不发请求。
function probeResolveSession() {
    const trace = { steps: [] };
    let session = G.__ntSession || null;
    let engine = G.__engineInstance || null;
    if (session)
        trace.steps.push('cached:__ntSession');
    let w = null;
    try {
        w = require('../wrapper.node');
    }
    catch (e) {
        trace.wrapperErr = String((e && e.message) || e);
    }
    if (w) {
        const Sess = w.NodeIQQNTWrapperSession;
        const Eng = w.NodeIQQNTWrapperEngine;
        // 1) startup 链路：create → getSessionIdList → mainId → getNTWrapperSession(mainId)
        if (!session) {
            try {
                const Su = w.NodeIQQNTStartupSessionWrapper;
                if (Su) {
                    let su = null;
                    if (typeof Su.create === 'function')
                        su = Su.create();
                    else {
                        su = new Su();
                    }
                    if (su && typeof su.getSessionIdList === 'function') {
                        const idMap = su.getSessionIdList();
                        const entries = idMap instanceof Map ? Array.from(idMap.entries()) : Object.entries(idMap || {});
                        const nt = entries.find(([, v]) => String(v).startsWith('nt_'));
                        const mainId = nt ? nt[1] : (entries[0] ? entries[0][1] : null);
                        if (mainId != null && Sess && typeof Sess.getNTWrapperSession === 'function') {
                            session = Sess.getNTWrapperSession(mainId);
                            if (session) {
                                G.__ntSession = session;
                                trace.steps.push('startup:mainId=' + mainId);
                            }
                        }
                    }
                }
            }
            catch (e) {
                trace.startupErr = String((e && e.message) || e);
            }
        }
        // 2) 静态单例 Sess.get()（原型存在才调；不调无参 getNTWrapperSession）
        if (!session && Sess && typeof Sess.get === 'function') {
            try {
                session = Sess.get();
                if (session) {
                    G.__ntSession = session;
                    trace.steps.push('static:get');
                }
            }
            catch (e) {
                trace.staticGetErr = String((e && e.message) || e);
            }
        }
        // 3) Engine.get() 取实例，再把实例传给 getNTWrapperSession(engine)
        if (!engine && Eng && typeof Eng.get === 'function') {
            try {
                engine = Eng.get();
                if (engine)
                    G.__engineInstance = engine;
            }
            catch (e) {
                trace.engineErr = String((e && e.message) || e);
            }
        }
        if (!session && engine && Sess && typeof Sess.getNTWrapperSession === 'function') {
            try {
                session = Sess.getNTWrapperSession(engine);
                if (session) {
                    G.__ntSession = session;
                    trace.steps.push('engine:factory');
                }
            }
            catch (e) {
                trace.fromEngineErr = String((e && e.message) || e);
            }
        }
    }
    return { session, engine, trace };
}
// ---------- 合并转发（合并聊天记录）：索引 resId / 外层 msgId → 回查内容所需的 peer 与根消息 ----------
// 收到的合并转发只带 resId（XML 里的 m_resid），真正取内容必须调用内核 getMultiMsg(peer, rootMsgId, parentMsgId)；
// peer 是「收到这条转发消息的会话」，rootMsgId 是外层消息 msgId —— 入站解析时顺手记下这层映射。
const forwardIndex = new Map();
const FORWARD_INDEX_MAX = 800;
function rememberForward(key, info) {
    if (!key)
        return;
    forwardIndex.set(key, info);
    if (forwardIndex.size > FORWARD_INDEX_MAX)
        forwardIndex.delete(forwardIndex.keys().next().value);
}
function rememberForwardOfMessage(m, fwd) {
    try {
        const resId = String((fwd && (fwd.resId || fwd.msgResid || fwd.resid || fwd.fileUuid)) || '');
        const msgId = String((m && m.msgId) || '');
        if (!resId && !msgId)
            return;
        const peerUid = String((m && (m.peerUid || m.senderUid)) || '');
        if (!peerUid)
            return;
        const info = {
            peer: { chatType: Number(m && m.chatType) || 1, peerUid, guildId: String((m && m.guildId) || '') },
            rootMsgId: msgId,
            parentMsgId: msgId,
            resId,
            fileName: String((fwd && (fwd.fileName || fwd.fileUuid)) || ''),
            at: Date.now(),
        };
        if (resId)
            rememberForward(resId, info);
        if (msgId)
            rememberForward(msgId, info);
    }
    catch { /* ignore */ }
}
function resolveForwardInfo(key) {
    const k = String(key || '').trim();
    if (!k)
        return null;
    const hit = forwardIndex.get(k);
    if (hit)
        return hit;
    // 缓存丢失时兜底：key 若正好是消息缓存里的 message_id，直接用它的会话上下文拼 peer
    const rec = msgCache.get(k);
    if (rec) {
        const peer = peerFromMsgRec(rec);
        if (peer && peer.peerUid)
            return { peer, rootMsgId: k, parentMsgId: k, resId: '', fileName: '', source: 'msgCache' };
    }
    return null;
}
// 内核 getMultiMsg 返回的内部消息 → OneBot 转发节点（sender/time/message 键名与普通消息事件一致）
function forwardNodeFromMsg(m) {
    const hs = historySegs(m);
    const uin = String((m && m.senderUin) || '');
    const uid = String((m && m.senderUid) || '');
    const isGroup = Number(m && m.chatType) === 2;
    return {
        sender: {
            user_id: /^\d+$/.test(uin) ? Number(uin) : (uin || uid),
            uid,
            nickname: (m && (m.sendNickName || m.sendMemberName)) || '',
            card: (m && m.sendMemberName) || '',
        },
        time: Number((m && m.msgTime) || 0) || 0,
        message_type: isGroup ? 'group' : 'private',
        message_id: String((m && m.msgId) || ''),
        message_seq: String((m && m.msgSeq) || ''),
        message: hs.segs,
        raw_message: hs.text,
    };
}
ob.on('get_forward_msg', async (p) => {
    const src = p || {};
    const pick = [src.message_id, src.id, src.res_id, src.resId, src.forward_id, src.forwardId]
        .find((v) => v != null && String(v).trim() !== '');
    const key = String(pick == null ? '' : pick).trim();
    if (!key)
        throw new Error('missing message_id / id: 请传合并转发的 forward 段 id，或外层消息 message_id');
    const info = resolveForwardInfo(key);
    if (!info || !info.peer || !info.peer.peerUid) {
        throw new Error('forward not found in cache: ' + key + '（仅能回查本机最近收到或拉取过的合并转发）');
    }
    const rootMsgId = String(info.rootMsgId || '');
    const reqArg = {
        peer: { chatType: Number(info.peer.chatType) || 1, peerUid: String(info.peer.peerUid), guildId: String(info.peer.guildId || '') },
        rootMsgId,
        parentMsgId: String(info.parentMsgId || rootMsgId),
    };
    const r = await rpcCmd('nodeIKernelMsgService/getMultiMsg', [reqArg], { peerId: (p && p.peerId) || mainPeer() || 2 });
    const ok = kernelCallOk(r);
    if (!ok) {
        w('action.log', 'get_forward_msg FAIL key=' + key + ' req=' + JSON.stringify(reqArg) + ' <- ' + safeJson(r, 800));
        throw new Error('getMultiMsg failed: ' + safeJson(r && (r.payload || r), 400));
    }
    const nodes = toArray(r.payload && r.payload.msgList).map(forwardNodeFromMsg);
    w('action.log', 'get_forward_msg ok key=' + key + ' root=' + rootMsgId + ' count=' + nodes.length);
    return { messages: nodes, message: nodes };
});
// ---------- 历史消息：内核 RPC 拉取 + 本地入站缓存兜底 ----------
function historySegs(m) {
    const els = toArray(m && m.elements).filter(Boolean);
    const segs = [];
    let text = '';
    for (const e of els) {
        if (e.textElement) {
            const te = e.textElement;
            let c = te.content || '';
            if (Number(te.atType) > 0 && (te.atUid || te.atNtUid)) {
                const at = buildAtSeg(te);
                segs.push(at.seg);
                text += at.text;
                c = '';
            }
            if (c) {
                segs.push({ type: 'text', data: { text: c } });
                text += c;
            }
        }
        else if (e.faceElement) {
            const id = e.faceElement.faceIndex != null ? e.faceElement.faceIndex : e.faceElement.faceId || 0;
            segs.push({ type: 'face', data: { id: Number(id) || 0 } });
            text += '[表情]';
        }
        else if (e.picElement) {
            segs.push(picSegment(e.picElement, m));
            text += '[图片]';
        }
        else if (e.pttElement) {
            segs.push(recordSegment(e.pttElement));
            text += '[语音]';
        }
        else if (e.videoElement) {
            segs.push(videoSegment(e.videoElement));
            text += '[视频]';
        }
        else if (e.replyElement) {
            const re = e.replyElement;
            const rid = re.sourceMsgIdInRecords || re.replyMsgId || re.replayMsgId || re.replyMsgSeq || re.replayMsgSeq || '';
            segs.unshift({ type: 'reply', data: { id: String(rid), uid: re.senderUidStr || re.senderUid || '' } });
        }
        else if (e.arkElement) {
            segs.push({ type: 'json', data: { data: '' } });
            text += '[卡片]';
        }
        else if (e.multiForwardMsgElement || e.forwardMsgElement || e.structLongMsgElement) {
            const fwd = e.multiForwardMsgElement || e.forwardMsgElement || e.structLongMsgElement;
            rememberForwardOfMessage(m, fwd);
            const resId = String(fwd.resId || fwd.msgResid || fwd.resid || fwd.fileUuid || '');
            segs.push({ type: 'forward', data: { id: resId, res_id: resId, name: fwd.fileName || '', element_type: Number(e.elementType) } });
            text += '[合并转发]';
        }
        else if (e.marketFaceElement) {
            const mf = e.marketFaceElement;
            segs.push({ type: 'image', data: { file: mf.emojiId || mf.fileUuid || 'marketface', name: mf.faceName || mf.emojiName || '' } });
            text += '[表情]';
        }
    }
    return { segs, text };
}
function historyRowFromMsg(m) {
    if (!m || !m.msgId)
        return null;
    // msgType 1 = kNull（本地删除占位）、5 = 撤回/系统提示（msgType=5 subMsgType=4 为撤回）：不再按原文渲染
    const mt = Number(m.msgType) || 0;
    if (mt === 1 || mt === 5)
        return null;
    const isGroup = Number(m.chatType) === 2;
    const { segs, text } = historySegs(m);
    if (!segs.length)
        return null;
    const senderUin = uinForUid(m.senderUid) || m.senderUin || '';
    const row = {
        message_id: String(m.msgId),
        message_seq: String(m.msgSeq || ''),
        time: Number(m.msgTime) || 0,
        message_type: isGroup ? 'group' : 'private',
        message: segs,
        raw_message: text,
        sender: {
            user_id: Number(senderUin) || senderUin || 0,
            uid: m.senderUid || '',
            nickname: m.sendMemberName || m.sendNickName || '',
        },
    };
    if (isGroup)
        row.group_id = uinForGroupPeer(m.peerUid);
    else {
        row.user_id = Number(senderUin) || senderUin || m.senderUid || '';
        row.uid = m.senderUid || '';
    }
    return row;
}
const HISTORY_MAX = 50;
function clampCount(v, d = 20) {
    return Math.max(1, Math.min(Number(v) || d, HISTORY_MAX));
}
// 拉某会话最新一屏历史：首屏接口（AddActiveChat）优先；未活跃会话返回 -2/空时，
// 回落锚点接口 getMsgsIncludeSelfAndAddActiveChat（msgId="0" 即最新）再查一次。
async function fetchHistoryRpc(chatType, peerUid, cnt) {
    if (!peerUid)
        return [];
    const peer = { chatType, peerUid: String(peerUid), guildId: '' };
    const mapRows = (r) => {
        if (!r || !r.payload)
            return [];
        const list = toArray(r.payload.msgList);
        const rows = [];
        for (const m of list) {
            const row = historyRowFromMsg(m);
            if (row)
                rows.push(row);
        }
        return rows;
    };
    let r = await rpcCmd('nodeIKernelMsgService/getAioFirstViewLatestMsgsAndAddActiveChat', [{ peer, cnt }, null]);
    let rows = mapRows(r);
    if (!rows.length) {
        const anchor = { peer, msgId: '0', cnt, queryOrder: true, appid: '' };
        r = await rpcCmd('nodeIKernelMsgService/getMsgsIncludeSelfAndAddActiveChat', [anchor, null]);
        rows = mapRows(r);
    }
    return rows;
}
function mergeHistory(localRows, rpcRows) {
    const byId = new Map();
    for (const r of [...localRows, ...rpcRows]) {
        if (r && r.message_id)
            byId.set(String(r.message_id), r);
    }
    const out = Array.from(byId.values());
    out.sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0));
    return out;
}
function historyRows(isGroup, target, count) {
    const t = String(target == null ? '' : target);
    const out = [];
    for (const rec of msgCache.values()) {
        const other = String(rec.sender_uin != null ? rec.sender_uin : rec.user_id == null ? '' : rec.user_id);
        if (isGroup) {
            if (String(rec.group_id == null ? '' : rec.group_id) !== t)
                continue;
        }
        else {
            if (rec.group_id)
                continue;
            if (other !== t)
                continue;
        }
        const row = {
            message_id: rec.message_id,
            message_seq: rec.message_seq,
            time: rec.time,
            message_type: rec.message_type,
            message: rec.segs,
            raw_message: rec.raw_message,
            sender: {
                user_id: Number(rec.sender_uin) || rec.sender_uin || 0,
                uid: rec.sender_uid || rec.uid || '',
                nickname: rec.sender_nickname || '',
            },
        };
        if (rec.group_id)
            row.group_id = Number(rec.group_id) || rec.group_id;
        else
            row.user_id = Number(other) || other;
        out.push(row);
    }
    out.sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0));
    const n = clampCount(count, 20);
    return out.slice(0, n);
}
ob.on('get_group_msg_history', async (p) => {
    const gid = p && p.group_id;
    const cnt = clampCount(p && p.count);
    const local = historyRows(true, gid, cnt);
    let rpcRows = [];
    let source = 'local-cache';
    try {
        // 群 peerUid 需用内部 groupCode（groupMap 内 uin↔code 互查）；直接传 groupUin 部分群内核查不到返回空
        const peerCode = codeForGroup(gid);
        rpcRows = await fetchHistoryRpc(2, String(peerCode || ''), cnt);
        if (rpcRows.length)
            source = 'kernel';
    }
    catch (e) {
        w('action.log', 'group history rpc failed: ' + (e && e.message));
    }
    const rows = mergeHistory(local, rpcRows).slice(0, cnt);
    w('action.log', 'get_group_msg_history gid=' + gid + ' rpc=' + rpcRows.length + ' local=' + local.length + ' n=' + rows.length + ' src=' + source);
    return { messages: rows, source };
});
ob.on('get_friend_msg_history', async (p) => {
    const q = String((p && (p.user_id || p.uid || p.peerUid)) || '');
    let uid = /^u_/.test(q) ? q : uidForUin(q);
    if (!uid && q) {
        // 刚重载时好友映射还是空的：先拉一次好友列表把 uin→uid 填上，再走内核历史
        try {
            await fetchBuddyList();
        }
        catch {
            /* ignore */
        }
        uid = uidForUin(q);
    }
    const cnt = clampCount(p && p.count);
    const local = historyRows(false, q, cnt);
    let rpcRows = [];
    let source = 'local-cache';
    if (uid) {
        try {
            rpcRows = await fetchHistoryRpc(1, uid, cnt);
            if (rpcRows.length)
                source = 'kernel';
        }
        catch (e) {
            w('action.log', 'friend history rpc failed: ' + (e && e.message));
        }
    }
    const rows = mergeHistory(local, rpcRows).slice(0, cnt);
    w('action.log', 'get_friend_msg_history q=' + q + ' uid=' + uid + ' rpc=' + rpcRows.length + ' local=' + local.length + ' n=' + rows.length + ' src=' + source);
    return { messages: rows, source };
});
// 调试：dump 成员列表 RPC 的 ids/infos 真实结构（Map 大小、首条记录字段）
// OneBot group_id(=groupUin) → 内部 peerUid(=groupCode)；sendMsg 的 peer.peerUid 要 code
function codeForGroup(gid) {
    const s = String(gid);
    for (const g of groupMap.values()) {
        if (String(g.groupUin) === s || String(g.groupCode) === s)
            return g.groupCode || s;
    }
    return s;
}
// 入向群消息 peerUid 可能是 code 或 uin；统一解析回 ob11 的 groupUin
function uinForGroupPeer(peer) {
    const s = String(peer || '');
    for (const g of groupMap.values()) {
        if (String(g.groupCode) === s || String(g.groupUin) === s)
            return Number(g.groupUin) || g.groupUin || s;
    }
    return Number(s) || s;
}
// ---------- 好友列表（onBuddyListChange 推送合并缓存）----------
const buddyMap = new Map(); // uid -> {uid, uin, coreInfo}
const buddyUidSet = new Set(); // 好友 uid 全集（新版推送只给 uid 列表）
const profileMap = new Map(); // uid -> profile（含陌生人 / 自己）
let buddyInit = false; // 首推为全量，不把存量好友误判为新增
let buddyInitAt = 0; // 首次收到好友列表的时间；QQ 登录后是分批推全量，冷却期内一律不报新增
let buddyLastPushAt = 0;
let buddyFetching = false; // 拉取互斥
const BUDDY_COOLDOWN_MS = 180000;
// 用资料缓存补全一条好友记录（uin / 昵称 / 备注）；资料未到前保留 uid 占位
function hydrateBuddy(uid) {
    if (!uid)
        return;
    const p = profileMap.get(uid);
    const b = buddyMap.get(uid) || { uid, uin: '', coreInfo: {} };
    if (p) {
        if (p.uin)
            b.uin = String(p.uin);
        if (p.coreInfo && typeof p.coreInfo === 'object') {
            b.coreInfo = { ...(b.coreInfo || {}), ...p.coreInfo, nick: p.coreInfo.nick || (b.coreInfo || {}).nick || '' };
        }
    }
    buddyMap.set(uid, b);
}
function mergeProfiles(payload) {
    const profiles = payload && (payload.profiles || payload.profileInfos || payload.userProfiles);
    if (!profiles || typeof profiles !== 'object')
        return;
    for (const [key, p] of Object.entries(profiles)) {
        if (!p || typeof p !== 'object')
            continue;
        const uid = String(p.uid || key);
        profileMap.set(uid, p);
        const uin = String(p.uin || (p.coreInfo && p.coreInfo.uin) || '');
        if (uid && uin) {
            convertCache.set('uin:' + uid, uin);
            convertCache.set('uid:' + uin, uid);
        }
        // 自己的昵称也能从这里补到（get_login_info 用）
        if (ob && ob.selfUid && uid === String(ob.selfUid)) {
            const ci = p.coreInfo || {};
            if (ci.nick)
                ob.nickname = String(ci.nick);
        }
        hydrateBuddy(uid);
    }
}
// 从各种形态里挖出好友分类数组：buddyCategory / data（数字键映射）/ data.buddyCategory
function pickBuddyCats(payload) {
    const out = [];
    const pushList = (v) => {
        if (!v)
            return;
        const arr = Array.isArray(v) ? v : typeof v === 'object' ? Object.values(v) : [];
        for (const c of arr)
            if (c && typeof c === 'object' && c.buddyUids)
                out.push(c);
    };
    if (payload && typeof payload === 'object') {
        pushList(payload.buddyCategory);
        const d = payload.data;
        if (d && typeof d === 'object') {
            if (!Array.isArray(d) && d.buddyCategory)
                pushList(d.buddyCategory);
            pushList(d);
        }
    }
    return out;
}
function mergeBuddyCats(payload) {
    const cats = pickBuddyCats(payload);
    if (!cats.length)
        return false;
    for (const c of cats) {
        const uids = c.buddyUids;
        if (!uids)
            continue;
        const list = Array.isArray(uids) ? uids : typeof uids === 'object' ? Object.values(uids) : [];
        for (const u of list) {
            if (!u)
                continue;
            const uid = String(u);
            buddyUidSet.add(uid);
            hydrateBuddy(uid);
        }
    }
    buddyLastPushAt = Date.now();
    buddyInit = true;
    return true;
}
function mergeBuddyList(payload) {
    if (!payload || typeof payload !== 'object')
        return;
    // 形态 A（旧版）：{ userSimpleInfos: { uid: {...uin, coreInfo} } }
    const infos = payload.userSimpleInfos;
    if (infos && typeof infos === 'object') {
        if (!buddyInitAt)
            buddyInitAt = Date.now();
        const inCooldown = Date.now() - buddyInitAt < BUDDY_COOLDOWN_MS;
        const fresh = [];
        for (const [uid, b] of Object.entries(infos)) {
            if (b && typeof b === 'object') {
                if (buddyInit && !buddyMap.has(uid) && !inCooldown)
                    fresh.push(b);
                buddyUidSet.add(uid);
                buddyMap.set(uid, b);
            }
        }
        buddyLastPushAt = Date.now();
        if (buddyInit && !inCooldown) {
            for (const b of fresh) {
                const ci = b.coreInfo || {};
                const ev = {
                    post_type: 'notice', notice_type: 'friend_add',
                    time: Math.floor(Date.now() / 1000), self_id: ob.selfId || 0,
                    user_id: Number(b.uin) || b.uin, uid: b.uid || '', nickname: ci.nick || '',
                    legacy_notice_type: 'friend_added',
                };
                try {
                    ob.broadcast(ev);
                }
                catch { /* ignore */ }
                w('msgs.log', 'FRIEND_ADDED ' + JSON.stringify(ev).slice(0, 500));
            }
        }
        buddyInit = true;
        return;
    }
    // 形态 B（本机 9.9.36）：{ buddyCategory: [{ categroyName, categroyMbCount, buddyUids }] }
    if (mergeBuddyCats(payload))
        return;
}
function normBuddy(b) {
    const ci = b.coreInfo || {};
    return {
        user_id: Number(b.uin) || 0,
        uid: b.uid || '',
        nickname: ci.nick || b.nick || '',
        remark: ci.remark || '',
    };
}
// 以「好友 uid 全集」为准合成列表；资料未到时依次用 profile 缓存 / uid 占位，避免整列表空白
function assembleFriendList() {
    const out = [];
    const pushOne = (uid, b) => {
        if (!uid || (ob.selfUid && uid === String(ob.selfUid)))
            return;
        out.push(normBuddy(b || { uid, uin: '', coreInfo: {} }));
    };
    for (const uid of buddyUidSet)
        pushOne(uid, buddyMap.get(uid));
    if (!buddyUidSet.size) {
        for (const [uid, b] of buddyMap)
            pushOne(uid, b);
    }
    return out;
}
// 批量拉资料：返回体只给 result:0，真正的 profiles 由 onProfileSimpleChanged 推送回来
async function fetchProfiles(uids) {
    const targets = uids.filter((u) => u && (!profileMap.has(u) || !(profileMap.get(u) || {}).uin));
    if (!targets.length)
        return;
    try {
        await rpcCmd('nodeIKernelProfileService/getUserSimpleInfo', [{ force: true, uids: targets }, null]);
    }
    catch { /* ignore */ }
}
async function fetchBuddyList() {
    const hasUin = Array.from(buddyMap.values()).some((b) => b && b.uin);
    if (buddyUidSet.size && hasUin)
        return assembleFriendList();
    if (buddyFetching)
        return assembleFriendList();
    buddyFetching = true;
    try {
        // 缓存不全（注入晚于推送 / 重载后丢失）：getBuddyListV2 会直接把分类与 uid 列表带回来
        const before = buddyLastPushAt;
        const r = await rpcCmd('nodeIKernelBuddyService/getBuddyListV2', [false, '', false]);
        w('action.log', 'get_friend_list rpc=' + safeJson(r, 900));
        try {
            const cand = [r && r.payload, r];
            for (const p of cand)
                if (p && typeof p === 'object')
                    mergeBuddyList(p);
        }
        catch { /* ignore */ }
        // uid 列表有了但缺 uin/昵称：按 uid 批量请求资料，等 onProfileSimpleChanged 回填
        if (buddyUidSet.size && !Array.from(buddyMap.values()).some((b) => b && b.uin)) {
            await fetchProfiles(Array.from(buddyUidSet));
        }
        for (let i = 0; i < 12; i++) {
            if (buddyUidSet.size && Array.from(buddyMap.values()).some((b) => b && b.uin))
                break;
            await sleep(200);
        }
        w('action.log', 'get_friend_list resolved uids=' + buddyUidSet.size + ' mapped=' + buddyMap.size + ' pushed=' + (buddyLastPushAt > before));
    }
    finally {
        buddyFetching = false;
    }
    return assembleFriendList();
}
ob.on('get_friend_list', async () => {
    // OneBot v11 标准：data 直接是好友数组
    return fetchBuddyList();
});
// ---------- uid ↔ uin 解析（好友缓存优先；非好友转换 RPC 待样本核对）----------
const convertCache = new Map(); // 'uin:<uid>' -> uin ; 'uid:<uin>' -> uid
function buddyByUid(uid) { return buddyMap.get(String(uid || '')) || null; }
function buddyByUin(uin) {
    for (const b of buddyMap.values()) {
        if (String(b.uin) === String(uin))
            return b;
    }
    return null;
}
function uinForUid(uid) {
    uid = String(uid || '');
    if (!uid)
        return '';
    const b = buddyByUid(uid);
    if (b && b.uin != null)
        return String(b.uin);
    const mc = memberNickCache.get('uid:' + uid);
    if (mc && mc.user_id != null && mc.user_id !== '')
        return String(mc.user_id);
    return convertCache.get('uin:' + uid) || '';
}
function uidForUin(uin) {
    uin = String(uin || '');
    if (!uin)
        return '';
    const b = buddyByUin(uin);
    if (b && b.uid)
        return b.uid;
    const mc = memberNickCache.get('uin:' + uin);
    if (mc && mc.uid)
        return mc.uid;
    return convertCache.get('uid:' + uin) || '';
}
// 按 uid / uin 在本地缓存里查昵称：群成员 -> 资料 -> 好友 -> 自身
function nickForAt(uid, uin) {
    uid = String(uid || '');
    uin = String(uin || '');
    const isSelf = !!(ob && ((uid && ob.selfUid && uid === String(ob.selfUid)) ||
        (uin && ob.selfId && String(ob.selfId) === uin)));
    if (uid) {
        const mc = memberNickCache.get('uid:' + uid);
        if (mc && (mc.nickname || mc.card))
            return mc.nickname || mc.card;
        const p = profileMap.get(uid);
        if (p && p.coreInfo && p.coreInfo.nick)
            return p.coreInfo.nick;
        const b = buddyMap.get(uid);
        if (b && b.coreInfo && b.coreInfo.nick)
            return b.coreInfo.nick;
    }
    if (uin) {
        const mc = memberNickCache.get('uin:' + uin);
        if (mc && (mc.nickname || mc.card))
            return mc.nickname || mc.card;
        for (const bb of buddyMap.values()) {
            if (String(bb.uin) === uin && bb.coreInfo && bb.coreInfo.nick)
                return bb.coreInfo.nick;
        }
    }
    if (isSelf) {
        if (ob.nickname)
            return ob.nickname;
        const sp = ob.selfUid ? profileMap.get(String(ob.selfUid)) : null;
        if (sp && sp.coreInfo && sp.coreInfo.nick)
            return sp.coreInfo.nick;
    }
    return '';
}
// 构造 at 段：uin=atUid，uid=atNtUid；昵称优先取 content 去掉前导 @，为空再查本地缓存兜底
function buildAtSeg(te) {
    const atUin = String(te.atUid || '');
    const atUid = String(te.atNtUid || '');
    const isAll = Number(te.atType) === 1 || atUin === '0' || (/全体/.test(String(te.content || '')) && !atUid);
    let name = String(te.content || te.atTxt || '').replace(/^@/, '').trim();
    if (!name || /^\d+$|^u_/.test(name))
        name = nickForAt(atUid, atUin) || String(te.atTxt || '');
    const segData = { qq: isAll ? 'all' : atUin, name: isAll ? '全体成员' : (name || atUid), uid: atUid };
    if (isAll)
        segData.role = 'all';
    return {
        seg: { type: 'at', data: segData },
        text: '@' + (segData.name || atUin || atUid) + ' ',
    };
}
ob.on('resolve_contact', async (p) => {
    const q = String((p && (p.user_id || p.uin || p.uid || p.peerUid || p.target_id)) || '');
    let uid = '';
    let uin = '';
    let nickname = '';
    let source = '';
    if (/^u_/.test(q)) {
        uid = q;
        uin = uinForUid(uid);
    }
    else if (q) {
        uin = q;
        uid = uidForUin(uin);
    }
    const b = uid ? buddyByUid(uid) : null;
    if (b) {
        nickname = (b.coreInfo || {}).nick || b.nick || '';
        source = 'buddy';
    }
    else if (uid || uin) {
        source = 'unknown';
    }
    return { ok: true, query: q, uid, uin, nickname, source, cached_buddies: buddyMap.size };
});
// ---------- 群入群/邀请请求（onGroupSingleScreenNotifies）被动审批 ----------
// 事件名与审批方法名依据 NTQQ 原生 RPC 与 OneBot v11 标准推导；字段级结构需首个真实邀请样本核对。
// 审批 RPC：nodeIKernelGroupService/operateSysNotify(operateType, sysNotify)
// GroupRequestOperateTypes: accept=1, reject=2（枚举值待样本核对）。
const groupNotifyMap = new Map(); // flag -> 归一化请求记录（含原始 raw）
// 请求事件广播去重：同一 flag 在 TTL 内只广播一次（注入层可能毫秒内重复推送同一请求）
const broadcastedReq = new Map(); // flag -> ts
function shouldBroadcastReq(flag, ttl = 30000) {
    const now = Date.now();
    for (const [k, t] of broadcastedReq)
        if (now - t > ttl)
            broadcastedReq.delete(k);
    if (broadcastedReq.has(flag))
        return false;
    broadcastedReq.set(flag, now);
    return true;
}
function pickField(o, ...ks) { for (const k of ks) {
    if (o && o[k] != null && o[k] !== '')
        return o[k];
} return ''; }
function normalizeGroupNotify(n) {
    const groupId = pickField(n, 'groupUin', 'groupCode', 'groupId');
    const uid = pickField(n, 'memberUid', 'applicantUid', 'inviterUid', 'userUid', 'targetUid');
    const uin = pickField(n, 'memberUin', 'applicantUin', 'inviterUin', 'userUin', 'targetUin');
    const nick = pickField(n, 'memberNick', 'applicantNick', 'inviterNick', 'memberName', 'nickname');
    const seq = pickField(n, 'seq', 'notifySeq', 'requestId', 'msgSeq');
    const flag = String(seq || groupId + ':' + uid || Date.now());
    const typeRaw = String(pickField(n, 'notifyType', 'type', 'subType'));
    const subType = /invite|inv|0/i.test(typeRaw) ? 'invite' : 'add';
    return {
        flag, sub_type: subType,
        group_id: Number(groupId) || groupId, group_code: n.groupCode || '',
        user_id: Number(uin) || uin, user_uid: uid, nickname: nick,
        raw: n,
    };
}
function mergeGroupNotify(payload) {
    const list = Array.isArray(payload) ? payload
        : payload && (payload.notifyList || payload.sysNotifyList || payload.list || payload.notifies);
    const arr = Array.isArray(list) ? list : [payload];
    for (const n of arr) {
        if (!n || typeof n !== 'object')
            continue;
        const rec = normalizeGroupNotify(n);
        if (!rec.user_uid && !rec.group_id)
            continue;
        groupNotifyMap.set(rec.flag, rec);
        if (!shouldBroadcastReq('g:' + rec.flag))
            continue;
        const ev = {
            post_type: 'request', time: Math.floor(Date.now() / 1000), self_id: ob.selfId || 0,
            request_type: 'group', sub_type: rec.sub_type,
            group_id: rec.group_id, user_id: rec.user_id || rec.user_uid,
            flag: rec.flag, nickname: rec.nickname,
        };
        try {
            ob.broadcast(ev);
        }
        catch { /* ignore */ }
        w('msgs.log', 'GROUP_NOTIFY ' + JSON.stringify(rec).slice(0, 1200));
    }
}
ob.on('group_notify_list', async () => ({
    ok: true,
    requests: Array.from(groupNotifyMap.values()).map((r) => ({ ...r, raw: undefined })),
    cached: groupNotifyMap.size,
}));
// ---------- 好友加好友请求（onBuddyReqChange）----------
const buddyReqMap = new Map(); // flag(friendUid) -> 归一化记录
function mergeBuddyReq(payload) {
    const reqs = payload && payload.data && payload.data.buddyReqs || payload && payload.buddyReqs || [];
    const arr = Array.isArray(reqs) ? Object.values(reqs) : [payload];
    for (const r of arr) {
        if (!r || typeof r !== 'object')
            continue;
        const uid = r.friendUid || '';
        if (!uid)
            continue;
        const pending = r.isDecide !== true && r.isAgreed !== true;
        const reqTime = Number(r.reqTime) || 0;
        // flag 编码 friendUid|reqTime，审批时即使本地缓存被淘汰也能从 flag 还原 reqTime；旧纯 uid flag 仍兼容
        const flag = reqTime ? uid + '|' + reqTime : uid;
        const rec = {
            flag,
            uid,
            user_id: Number(uinForUid(uid)) || uinForUid(uid) || uid,
            nickname: r.friendNick || '',
            comment: r.extWords || '',
            source_group: String(r.groupCode || ''),
            req_time: reqTime,
            pending,
            raw: r,
        };
        buddyReqMap.set(uid, rec);
        if (pending && shouldBroadcastReq('f:' + uid)) {
            const ev = {
                post_type: 'request', time: Math.floor(Date.now() / 1000), self_id: ob.selfId || 0,
                request_type: 'friend', sub_type: 'add',
                user_id: rec.user_id, uid, nickname: rec.nickname, comment: rec.comment, flag: rec.flag,
            };
            try {
                ob.broadcast(ev);
            }
            catch { /* ignore */ }
            w('msgs.log', 'FRIEND_REQ ' + JSON.stringify(rec).slice(0, 1000));
        }
    }
}
ob.on('friend_notify_list', async () => ({
    ok: true,
    requests: Array.from(buddyReqMap.values()).map((x) => ({ ...x, raw: undefined })),
    cached: buddyReqMap.size,
}));
ob.on('set_group_add_request', async (p) => {
    const flag = String((p && p.flag) || '');
    const rec = groupNotifyMap.get(flag);
    if (!rec)
        return { ok: false, error: 'request not cached', known_flags: Array.from(groupNotifyMap.keys()) };
    const approve = p.approve !== false;
    const operateType = approve ? 1 : 2;
    const cmdName = (p && p.cmdName) || 'nodeIKernelGroupService/operateSysNotify';
    const payload = (p && p.payload) || [operateType, rec.raw];
    const r = await rpcCmd(cmdName, payload, { peerId: (p && p.peerId) || mainPeer() || 2 });
    const ok = !!(r && r.meta && r.meta.promiseStatue === 'full');
    w('action.log', 'set_group_add_request flag=' + flag + ' approve=' + approve + ' ok=' + ok + ' <- ' + JSON.stringify(r).slice(0, 1200));
    if (ok)
        groupNotifyMap.delete(flag);
    return { ok, flag, approve, operateType, group_id: rec.group_id, user_id: rec.user_id, response: r };
});
// ---------- 好友域写动作（P0；方法名/载荷来自路线图附录 A.3，未做真机写验证）----------
async function nativeSvcWriteRpc(label, svc, method, args) {
    const r = await rpcCmd('nodeIKernel' + svc + 'Service/' + method, args, { peerId: mainPeer() || 2 });
    const ok = kernelCallOk(r);
    w('action.log', label + ' args=' + safeJson(args, 500) + ' ok=' + ok + ' <- ' + safeJson(r, 1200));
    if (!ok)
        throw new Error(method + ' failed: ' + safeJson(r && r.payload, 400));
    return { ok: true };
}
function parseFriendFlag(flag) {
    const f = String(flag || '');
    const i = f.indexOf('|');
    if (i >= 0)
        return { uid: f.slice(0, i), reqTime: Number(f.slice(i + 1)) || 0 };
    return { uid: f, reqTime: 0 };
}
ob.on('set_friend_add_request', async (p) => {
    let uid = '';
    let reqTime = 0;
    if (p && p.flag) {
        const f = parseFriendFlag(p.flag);
        uid = f.uid;
        reqTime = f.reqTime;
    }
    const directUid = p && (p.friend_uid || p.uid);
    if (!uid && directUid)
        uid = String(directUid);
    if (!reqTime && p && p.req_time != null)
        reqTime = Number(p.req_time) || 0;
    const rec = uid ? buddyReqMap.get(uid) : undefined;
    if (!reqTime && rec)
        reqTime = Number(rec.req_time) || Number(rec.raw && rec.raw.reqTime) || 0;
    if (!uid)
        throw new Error('missing flag/friend_uid');
    if (!reqTime)
        throw new Error('missing reqTime: request not cached and flag has no timestamp; pass req_time explicitly');
    // OB11 用 approve；兼容 accept 命名。remark 需走单独的好友备注写接口（P1），本动作不猜测审批字段。
    const accept = p && p.approve !== undefined ? !!p.approve : !(p && p.accept === false);
    await nativeSvcWriteRpc('set_friend_add_request uid=' + uid + ' accept=' + accept, 'Buddy', 'approvalFriendRequest', [{ friendUid: uid, reqTime, accept }]);
    buddyReqMap.delete(uid);
    return { flag: (p && p.flag) || uid, approve: accept, friend_uid: uid };
});
ob.on('delete_friend', async (p) => {
    const target = p && (p.user_id ?? p.friend_uid ?? p.uid);
    if (target == null || String(target) === '')
        throw new Error('missing user_id/friend_uid');
    const q = String(target);
    const uid = /^u_/.test(q) ? q : uidForUin(q);
    if (!uid)
        throw new Error('cannot resolve friend uid for ' + q + ' (not in friend cache; pass friend_uid directly)');
    const tempBlock = !!(p && (p.block ?? p.temp_block));
    // 默认双向删除；调用方显式 both_del=false 时仅解除好友关系（以内核实际语义为准，待真机验证）。
    const tempBothDel = p && p.both_del === false ? false : !(p && p.temp_both_del === false);
    await nativeSvcWriteRpc('delete_friend uid=' + uid, 'Buddy', 'delBuddy', [{ friendUid: uid, tempBlock, tempBothDel }]);
    return { user_id: q, friend_uid: uid };
});
ob.on('send_like', async (p) => {
    const target = p && (p.user_id ?? p.uid);
    if (target == null || String(target) === '')
        throw new Error('missing user_id');
    const q = String(target);
    const uid = /^u_/.test(q) ? q : uidForUin(q);
    if (!uid)
        throw new Error('cannot resolve uid for ' + q + ' (not in friend/profile cache; pass uid directly)');
    let times = Number((p && (p.times ?? p.count ?? p.like_count)) || 1);
    if (!Number.isInteger(times) || times <= 0)
        throw new Error('bad times: ' + times);
    if (times > 50)
        throw new Error('times too large (max 50 per call)');
    // sourceId=71 与 doLikeTollCount 字段为静态接口线索，未真机验证；内核拒绝时错误会进 action.log。
    await nativeSvcWriteRpc('send_like uid=' + uid + ' times=' + times, 'ProfileLike', 'setBuddyProfileLike', [{ friendUid: uid, sourceId: 71, doLikeCount: times, doLikeTollCount: 0 }]);
    return { user_id: q, times };
});
ob.on('send_private_msg', async (p) => {
    let uid = String((p && (p.peerUid || '')) || '');
    const uinIn = String((p && (p.user_id || p.target_id || p.uin)) || '');
    if (!uid && uinIn)
        uid = uidForUin(uinIn);
    if (!uid)
        return { ok: false, error: '缺少 peerUid 或 user_id(uin)；好友可直接传 user_id，非好友需提供 peerUid' };
    if (isNodeMessage(p && p.message)) {
        // OneBot v11：message 里带 node 段时等价于发送合并转发
        return await ob.actions.get('send_private_forward_msg')(Object.assign({}, p, { messages: nodeSegsOf(p.message), message: undefined }));
    }
    const uin = uinForUid(uid) || uinIn;
    const obj = {
        msgId: '0',
        peer: { chatType: 1, peerUid: uid, guildId: '' },
        msgElements: buildOutboundElements(p.message),
        msgAttributeInfos: [],
    };
    const r = await rpcCmd('nodeIKernelMsgService/sendMsg', [obj], { peerId: (p && p.peerId) || mainPeer() || 2 });
    const ok = !!(r && r.meta && r.meta.promiseStatue === 'full');
    w('action.log', 'send_private_msg uid=' + uid + ' uin=' + uin + ' ok=' + ok + ' <- ' + JSON.stringify(r).slice(0, 1200));
    // sendMsg 内核回包当前只带 result/errMsg，不返回新消息 ID；先显式留空，等出站消息回声匹配后再补真实 message_id。
    return { ok, message_id: null, user_id: uin || uid, uid, response: r };
});
ob.on('whoami', async () => ({ peers: peerMap(), main: mainPeer(), ready: !!ob.ready }));
// P1 窗口调试：枚举主进程 BrowserWindow，支持手动 hide/show/skipTaskbar 验证隐藏可行性
ob.on('win_windows', async (p) => {
    try {
        const wins = BrowserWindow.getAllWindows();
        const classify = (u) => {
            if (!u)
                return 'unknown';
            if (/newLogin/i.test(u))
                return 'login';
            if (/hiddenWindow|chatPoolWin|screenshot|#\/blank/i.test(u))
                return 'aux';
            if (/renderer\/(index|main)/.test(u))
                return 'main';
            return 'other';
        };
        const op = String((p && p.op) || '');
        const wantId = p && p.wc_id != null ? Number(p.wc_id) : null;
        const out = wins.map((win) => {
            let wc = null, url = '', title = '', id = -1;
            try {
                wc = win.webContents;
                id = wc.id;
                url = String(wc.getURL() || '');
                title = String(wc.getTitle() || '');
            }
            catch { /* ignore */ }
            const state = { id, kind: classify(url), url: url.slice(0, 140), title: title.slice(0, 80) };
            try {
                state.visible = win.isVisible();
            }
            catch {
                state.visible = null;
            }
            try {
                state.minimized = win.isMinimized();
            }
            catch { /* ignore */ }
            try {
                state.skipTaskbar = typeof win.isSkipTaskbar === 'function' ? win.isSkipTaskbar() : null;
            }
            catch { /* ignore */ }
            try {
                const b = win.getBounds();
                state.bounds = { x: b.x, y: b.y, width: b.width, height: b.height };
            }
            catch { /* ignore */ }
            if (op && (wantId == null || id === wantId)) {
                try {
                    if (op === 'hide') {
                        win.hide();
                        state.after = 'hide';
                    }
                    else if (op === 'show') {
                        win.show();
                        state.after = 'show';
                    }
                    else if (op === 'skip') {
                        win.setSkipTaskbar(true);
                        state.after = 'skipTaskbar';
                    }
                    else if (op === 'restoreTaskbar') {
                        win.setSkipTaskbar(false);
                        state.after = 'taskbar-restored';
                    }
                }
                catch (e) {
                    state.err = String((e && e.message) || e);
                }
            }
            return state;
        });
        return { ok: true, count: out.length, windows: out };
    }
    catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
    }
});
ob.on('send_group_msg', async (p) => {
    const gid = String(p.group_id || p.groupId || p.group_uin || '');
    if (isNodeMessage(p && p.message)) {
        // OneBot v11：message 里带 node 段时等价于发送合并转发
        return await ob.actions.get('send_group_forward_msg')(Object.assign({}, p, { messages: nodeSegsOf(p.message), message: undefined }));
    }
    const code = codeForGroup(gid);
    const peer = p.peerId || mainPeer() || 2;
    const obj = {
        msgId: '0',
        peer: { chatType: 2, peerUid: code, guildId: '' },
        msgElements: buildOutboundElements(p.message),
        msgAttributeInfos: [],
    };
    const r = await rpcCmd('nodeIKernelMsgService/sendMsg', [obj], { peerId: peer });
    const ok = !!(r && r.meta && r.meta.promiseStatue === 'full');
    w('action.log', 'send_group_msg gid=' + gid + ' peer=' + peer + ' ok=' + ok + ' <- ' + JSON.stringify(r).slice(0, 2000));
    // sendMsg 内核回包当前只带 result/errMsg，不返回新消息 ID；先显式留空，等出站消息回声匹配后再补真实 message_id。
    return { ok, message_id: null, group_id: gid, peer, response: r };
});
// OneBot v11 通用发送（aiocqhttp 的 bot.send_msg 走这个）→ 按 message_type 分发
ob.on('send_msg', async (p) => {
    const type = String((p && p.message_type) || '');
    const hasGroup = !!(p && p.group_id != null && String(p.group_id) !== '');
    const hasUser = !!(p && (p.user_id != null || p.peerUid != null) && String(p.user_id ?? p.peerUid) !== '');
    const isGroup = type === 'group' || (type !== 'private' && (hasGroup || (!hasUser && !type)));
    const target = ob.actions.get(isGroup ? 'send_group_msg' : 'send_private_msg');
    if (!target)
        return { ok: false, error: 'send handler missing' };
    w('action.log', 'send_msg type=' + (isGroup ? 'group' : 'private') + ' -> ' + (isGroup ? 'send_group_msg' : 'send_private_msg'));
    return await target(Object.assign({}, p || {}));
});
// ---------- 合并转发出站（合并聊天记录）----------
// 载荷来自 QQ 9.9.38 电脑端「多选 → 合并转发」的真实渲染层请求（forward-probe.log / req.log 抓到）：
//   RPC nodeIKernelMsgService/multiForwardMsgWithComment
//   payload[0] = { msgInfos: [{ msgId, senderShowName }], srcContact, dstContact, commentElements: [], msgAttributeInfos: {} }
//   成功回包 payload = { result: 0, errMsg: "success" }，消息由内核直接投递到 dstContact（外层表现为 [聊天记录] 卡片）。
// 约束：该接口只能引用「真实存在的消息 msgId」；自定义内容节点（name/uin/content）内核没有对应入口。
function isNodeMessage(message) {
    return Array.isArray(message) && message.some((s) => s && s.type === 'node');
}
function nodeSegsOf(message) {
    return Array.isArray(message) ? message.filter((s) => s && s.type === 'node') : [];
}
function fwdContactDto(chatType, peerUid, guildId) {
    return { chatType: Number(chatType) === 1 ? 1 : 2, peerUid: String(peerUid), guildId: String(guildId || '') };
}
function fwdNodeData(n) {
    if (n && typeof n === 'object' && n.data && typeof n.data === 'object')
        return n.data;
    return n && typeof n === 'object' ? n : {};
}
function fwdNodeIdOf(n) {
    if (n == null)
        return '';
    if (typeof n === 'string' || typeof n === 'number')
        return String(n).trim();
    const d = fwdNodeData(n);
    const raw = d.id != null ? d.id : d.message_id != null ? d.message_id : d.msgId != null ? d.msgId : '';
    return raw == null ? '' : String(raw).trim();
}
function fwdNodeLooksCustomContent(n) {
    const d = fwdNodeData(n);
    return d.content !== undefined || d.uin !== undefined || d.user_id !== undefined || d.name !== undefined || d.nickname !== undefined;
}
function fwdMessageIdsOf(p) {
    const raw = p && (p.message_ids !== undefined ? p.message_ids : (p.msg_ids !== undefined ? p.msg_ids : p.ids));
    if (raw == null)
        return [];
    if (Array.isArray(raw))
        return raw.map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
    if (typeof raw === 'object')
        return toArray(raw).map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
    return String(raw).split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean);
}
function fwdMessagesOf(p) {
    const m = p && p.messages !== undefined ? p.messages : p && p.message !== undefined ? p.message : null;
    let arr = [];
    if (Array.isArray(m))
        arr = m;
    else if (m && typeof m === 'object')
        arr = [m];
    else if (typeof m === 'string' && m.trim()) {
        // send_*_forward_msg 允许把 messages 作为 JSON 数组字符串传入
        try {
            const j = JSON.parse(m);
            if (Array.isArray(j))
                arr = j;
        }
        catch { /* ignore */ }
    }
    if (!arr.length) {
        const ids = fwdMessageIdsOf(p);
        if (ids.length)
            arr = ids.map((id) => ({ type: 'node', data: { id } }));
    }
    return arr;
}
function fwdSenderNameOf(msgId, given) {
    const g = given == null ? '' : String(given).trim();
    if (g)
        return g;
    try {
        const rec = msgCache.get(String(msgId));
        if (rec)
            return String(rec.sender_nickname || '');
    }
    catch { /* ignore */ }
    return '';
}
function fwdSrcContactOf(p) {
    if (!p)
        return null;
    const sg = p.src_group_id != null && String(p.src_group_id) !== '' ? String(p.src_group_id) : (p.source_group_id != null && String(p.source_group_id) !== '' ? String(p.source_group_id) : '');
    if (sg)
        return fwdContactDto(2, codeForGroup(sg));
    const su = p.src_user_id != null && String(p.src_user_id) !== '' ? String(p.src_user_id) : (p.source_user_id != null && String(p.source_user_id) !== '' ? String(p.source_user_id) : '');
    if (su) {
        const uid = /^u_/.test(su) ? su : (uidForUin(su) || su);
        return fwdContactDto(1, uid);
    }
    if (p.src_peer_uid != null && String(p.src_peer_uid) !== '')
        return fwdContactDto(Number(p.src_chat_type) === 1 ? 1 : 2, p.src_peer_uid);
    return null;
}
// 按 msgId 找来源会话：先看显式来源参数，其次看本地消息缓存里这条消息属于哪个会话，最后退回目标会话
function fwdResolveSrcContact(msgInfos, dst) {
    for (const it of msgInfos) {
        try {
            const rec = msgCache.get(String(it.msgId));
            if (rec) {
                const peer = peerFromMsgRec(rec);
                if (peer && peer.peerUid)
                    return fwdContactDto(peer.chatType, peer.peerUid);
            }
        }
        catch { /* ignore */ }
    }
    return dst;
}
function fwdBuildMsgInfos(nodes) {
    const infos = [];
    const missing = [];
    const custom = [];
    nodes.forEach((n, i) => {
        const id = fwdNodeIdOf(n);
        if (!id) {
            if (fwdNodeLooksCustomContent(n))
                custom.push(i);
            else
                missing.push(i);
            return;
        }
        const d = fwdNodeData(n);
        const nm = d.name != null ? d.name : d.nickname != null ? d.nickname : d.senderName;
        infos.push({ msgId: id, senderShowName: fwdSenderNameOf(id, nm) });
    });
    return { infos, missing, custom };
}
// 核心发送：multiForwardMsgWithComment（与电脑端合并转发走同一条 kernel 路径）
// ---------- 自定义内容节点的合并转发（name / uin / content）----------
// 9.9.38-55723 实测得出的可行链路（内核 buildMultiForwardMsg 只认 sendType=1、sendStatus=2 且 sender 可解析的记录；
// addLocalRecordMsg 造的本地记录 senderUid 为空，会报 "get sender nickname failed!"）：
//   1) addSendMsg 在「中转会话」创建一条发送中记录（msgId 显式指定，senderUid=本机）
//   2) sendMsg 带同一 msgId 提交 → 记录转为已发送（sendStatus=2，senderUid / 昵称已解析）
//   3) multiForwardMsgWithComment 以这些记录为源构建合并转发并投递到目标会话
//   4) recallMsg 撤回中转会话里的中间记录 —— 卡片内容是已上传服务器的快照，撤回不影响读回
// 中转会话：节点配置 forwardRelay（QQ号或 uid）的私聊优先；未配置则退回目标会话本身（会短暂可见，随后撤回）。
// 限制：昵称 / QQ号由内核按发送者资料解析，自定义 name / uin 不会生效，展示为当前登录账号。
function fwdGenMsgId(used) {
    for (;;) {
        const id = '78' + String(Date.now()) + String(Math.floor(Math.random() * 9000) + 1000); // 2+13+4 = 19 位
        if (!used.has(id)) {
            used.add(id);
            return id;
        }
    }
}
function fwdRelayHintOf(p) {
    if (!p)
        return null;
    const v = p.relay_user_id != null ? p.relay_user_id : p.relay_uin != null ? p.relay_uin : p.relay;
    if (v == null || String(v).trim() === '')
        return null;
    return fwdRelayPeerOf(String(v).trim());
}
function fwdRelayPeerOf(target) {
    const peer = privatePeerOf(target);
    if (!peer || !/^u_/.test(String(peer.peerUid || '')))
        return null;
    return { chatType: 1, peerUid: String(peer.peerUid), guildId: '' };
}
function fwdRelayPeerFromConfig() {
    let relay = '';
    try {
        const cfg = typeof ob.getNodeConfig === 'function' ? ob.getNodeConfig() : {};
        relay = String((cfg && cfg.forwardRelay) || '').trim();
    }
    catch { /* ignore */ }
    if (!relay)
        return null;
    return fwdRelayPeerOf(relay);
}
function fwdNormalizeOutElements(els) {
    return (els || []).map((el0) => {
        const el = Object.assign({}, el0);
        el.elementId = el.elementId != null && String(el.elementId) !== '' ? String(el.elementId) : '0';
        el.elementGroupId = Number(el.elementGroupId) || 0;
        el.extBufForUI = el.extBufForUI || Buffer.alloc(0);
        if (el.elementType === 1 && el.textElement) {
            const te = el.textElement;
            el.textElement = {
                content: String(te.content != null ? te.content : ''),
                atType: Number(te.atType) || 0,
                atUid: te.atUid != null ? String(te.atUid) : '0',
                atTinyId: te.atTinyId != null ? String(te.atTinyId) : '0',
                atNtUid: te.atNtUid != null ? String(te.atNtUid) : '',
                subElementType: Number(te.subElementType) || 0,
                atChannelId: te.atChannelId != null ? String(te.atChannelId) : '0',
                linkInfo: te.linkInfo !== undefined ? te.linkInfo : null,
                atRoleId: te.atRoleId != null ? String(te.atRoleId) : '0',
                atRoleColor: Number(te.atRoleColor) || 0,
                atRoleName: te.atRoleName != null ? String(te.atRoleName) : '',
                needNotify: Number(te.needNotify) || 0,
            };
        }
        return el;
    });
}
async function fwdCustomRecordReady(peer, msgId, peerId) {
    for (let i = 0; i < 30; i++) {
        await sleep(150);
        const rq = await rpcCmd('nodeIKernelMsgService/getMsgsByMsgId', [{ peer, msgIds: [msgId] }], { peerId });
        const ml = rq && rq.payload && rq.payload.msgList;
        const rec = ml && (ml[0] || ml['0']);
        if (rec) {
            const st = Number(rec.sendStatus) || 0;
            if (st === 2 || st === 0)
                return st;
        }
    }
    return -1;
}
async function fwdSendCustomNodes(opts) {
    const dst = opts.dst;
    const peerId = opts.peerId || mainPeer() || 2;
    const relay = opts.relayHint || fwdRelayPeerFromConfig() || dst;
    const relayIsDst = relay.chatType === dst.chatType && String(relay.peerUid) === String(dst.peerUid);
    const custom = opts.nodes.map((n) => {
        const d = fwdNodeData(n);
        const name = d.name != null ? d.name : (d.nickname != null ? d.nickname : '');
        const content = d.content !== undefined ? d.content : (d.message !== undefined ? d.message : null);
        return { name: name == null ? '' : String(name), content };
    });
    for (let i = 0; i < custom.length; i++) {
        if (custom[i].content === null || custom[i].content === undefined) {
            throw new Error('messages[' + i + '] 自定义节点缺少 content 字段（可为文本或 OneBot 消息段数组）');
        }
    }
    return await enqueueSend(async () => {
        const used = new Set();
        const created = [];
        const sentIds = [];
        try {
            for (let i = 0; i < custom.length; i++) {
                const els = fwdNormalizeOutElements(buildOutboundElements(custom[i].content));
                const msgId = fwdGenMsgId(used);
                const addDto = { msgId, peer: relay, msgElements: els, msgAttributeInfos: [] };
                const ra = await rpcCmd('nodeIKernelMsgService/addSendMsg', [addDto], { peerId });
                if (!kernelCallOk(ra))
                    throw new Error('addSendMsg failed node=' + i + ': ' + safeJson(ra && ra.payload, 300));
                created.push(msgId);
                const sendDto = { msgId, peer: relay, msgElements: els, msgAttributeInfos: [] };
                const rs = await rpcCmd('nodeIKernelMsgService/sendMsg', [sendDto], { peerId });
                if (!kernelCallOk(rs))
                    throw new Error('sendMsg failed node=' + i + ': ' + safeJson(rs && rs.payload, 300));
                const st = await fwdCustomRecordReady(relay, msgId, peerId);
                w('action.log', 'fwdCustom node=' + i + ' relay=' + JSON.stringify(relay) + ' msgId=' + msgId + ' status=' + st);
                if (st !== 2)
                    throw new Error('中转记录未进入已发送状态（sendStatus=' + st + '）node=' + i + ' msgId=' + msgId);
                sentIds.push(msgId);
            }
            const infos = opts.nodes.map((n, i) => ({ msgId: created[i], senderShowName: custom[i].name }));
            const dto = { msgInfos: infos, srcContact: relay, dstContact: dst, commentElements: [], msgAttributeInfos: {} };
            const rm = await rpcCmd('nodeIKernelMsgService/multiForwardMsgWithComment', [dto, null], { peerId });
            const ok = kernelCallOk(rm);
            w('action.log', opts.label + ' (custom) ok=' + ok + ' count=' + infos.length + ' relay=' + JSON.stringify(relay) + ' dst=' + JSON.stringify(dst) + ' <- ' + safeJson(rm && (rm.payload || rm), 800));
            if (!ok)
                throw new Error((opts.label || 'multiForwardMsgWithComment') + ' failed: ' + safeJson(rm && (rm.payload || rm), 500));
            return {
                ok: true, message_id: null, count: infos.length,
                src_contact: relay, dst_contact: dst,
                custom_nodes: true, relay_contact: relay, relay_is_target: relayIsDst,
                sender_show_name_applied: false,
                response: rm,
            };
        }
        finally {
            // 清理中转会话里的中间记录：已发出的走撤回（对方侧不再显示原消息），未发出的走删除
            try {
                if (sentIds.length) {
                    const rr = await rpcCmd('nodeIKernelMsgService/recallMsg', [{ peer: relay, msgIds: sentIds }], { peerId });
                    w('action.log', 'fwdCustom recall relay=' + JSON.stringify(relay) + ' ids=' + sentIds.join(',') + ' ok=' + kernelCallOk(rr));
                }
            }
            catch (e) {
                w('action.log', 'fwdCustom recall failed: ' + (e && e.message));
            }
            try {
                const unsent = created.filter((id) => sentIds.indexOf(id) < 0);
                if (unsent.length)
                    await rpcCmd('nodeIKernelMsgService/deleteMsg', [{ peer: relay, msgIds: unsent }], { peerId });
            }
            catch { /* ignore */ }
            // 中间记录的原文会留在本地入站缓存里（撤回只更新内核记录，缓存按 msgId 去重不再刷新）：手动剔除，避免历史接口回显中转内容
            for (const id of created) {
                try {
                    msgCache.delete(String(id));
                }
                catch { /* ignore */ }
            }
        }
    });
}
async function fwdSendCore(opts) {
    const dst = fwdContactDto(opts.dstChatType, opts.dstPeerUid);
    if (!opts.dstPeerUid)
        throw new Error('缺少转发目标：group_id / user_id');
    if (!opts.nodes.length)
        throw new Error('messages 不能为空：需要至少一个 node（自定义 {"type":"node","data":{"name":"昵称","uin":"QQ号","content":"内容"}}，或引用 {"type":"node","data":{"id":"<消息ID>"}}），或改传 message_ids');
    const built = fwdBuildMsgInfos(opts.nodes);
    if (built.custom.length) {
        if (built.infos.length || built.missing.length) {
            throw new Error('同一合并转发里暂不支持混用「已有消息 ID」与「自定义内容节点」：请拆成两条发送');
        }
        return await fwdSendCustomNodes({ label: opts.label, dst, nodes: opts.nodes, relayHint: opts.relayHint, peerId: opts.peerId });
    }
    if (built.missing.length) {
        throw new Error('messages[' + built.missing.join(',') + '] 缺少消息内容：每个 node 需带 data.id（真实 message_id）或 data.content（自定义内容）');
    }
    const src = opts.srcHint || fwdResolveSrcContact(built.infos, dst);
    const dto = {
        msgInfos: built.infos,
        srcContact: src,
        dstContact: dst,
        commentElements: [],
        msgAttributeInfos: {},
    };
    const r = await enqueueSend(() => rpcCmd('nodeIKernelMsgService/multiForwardMsgWithComment', [dto, null], { peerId: opts.peerId || mainPeer() || 2 }));
    const ok = kernelCallOk(r);
    w('action.log', opts.label + ' ok=' + ok + ' src=' + JSON.stringify(src) + ' dst=' + JSON.stringify(dst) + ' infos=' + JSON.stringify(built.infos) + ' <- ' + safeJson(r, 1200));
    if (!ok)
        throw new Error((opts.label || 'multiForwardMsgWithComment') + ' failed: ' + safeJson(r && (r.payload || r), 500));
    return { ok: true, message_id: null, count: built.infos.length, src_contact: src, dst_contact: dst, response: r };
}
ob.on('send_group_forward_msg', async (p) => {
    const gid = String((p && (p.group_id != null ? p.group_id : p.groupId != null ? p.groupId : p.group_uin != null ? p.group_uin : '')) || '').trim();
    if (!gid)
        throw new Error('missing group_id');
    return await fwdSendCore({
        label: 'send_group_forward_msg',
        dstChatType: 2,
        dstPeerUid: String(codeForGroup(gid)),
        nodes: fwdMessagesOf(p),
        srcHint: fwdSrcContactOf(p),
        relayHint: fwdRelayHintOf(p),
        peerId: p && p.peerId,
    });
});
ob.on('send_private_forward_msg', async (p) => {
    const peer = privatePeerOf((p && (p.peerUid || p.peer_uid || p.user_id || p.target_id || p.uin)) || '');
    if (!peer.peerUid)
        throw new Error('missing user_id / peerUid');
    return await fwdSendCore({
        label: 'send_private_forward_msg',
        dstChatType: 1,
        dstPeerUid: String(peer.peerUid),
        nodes: fwdMessagesOf(p),
        srcHint: fwdSrcContactOf(p),
        relayHint: fwdRelayHintOf(p),
        peerId: p && p.peerId,
    });
});
ob.on('send_forward_msg', async (p) => {
    const type = String((p && p.message_type) || '');
    const hasGroup = !!(p && p.group_id != null && String(p.group_id) !== '');
    const hasUser = !!(p && ((p.user_id != null && String(p.user_id) !== '') || (p.peerUid != null && String(p.peerUid) !== '')));
    const isGroup = type === 'group' || (type !== 'private' && (hasGroup || (!hasUser && !type)));
    const target = ob.actions.get(isGroup ? 'send_group_forward_msg' : 'send_private_forward_msg');
    if (!target)
        throw new Error('forward handler missing');
    w('action.log', 'send_forward_msg type=' + (isGroup ? 'group' : 'private') + ' -> ' + (isGroup ? 'send_group_forward_msg' : 'send_private_forward_msg'));
    return await target(Object.assign({}, p || {}));
});
ob.on('forward_group_single_msg', async (p) => {
    const gid = String((p && (p.group_id != null ? p.group_id : p.groupId != null ? p.groupId : '')) || '').trim();
    if (!gid)
        throw new Error('missing group_id');
    const mid = String((p && (p.message_id != null ? p.message_id : p.id != null ? p.id : '')) || '').trim();
    if (!mid)
        throw new Error('missing message_id');
    return await fwdSendCore({
        label: 'forward_group_single_msg',
        dstChatType: 2,
        dstPeerUid: String(codeForGroup(gid)),
        nodes: [{ type: 'node', data: { id: mid } }],
        srcHint: fwdSrcContactOf(p),
        relayHint: fwdRelayHintOf(p),
        peerId: p && p.peerId,
    });
});
ob.on('forward_friend_single_msg', async (p) => {
    const peer = privatePeerOf((p && (p.peerUid || p.peer_uid || p.user_id || p.target_id || p.uin)) || '');
    if (!peer.peerUid)
        throw new Error('missing user_id / peerUid');
    const mid = String((p && (p.message_id != null ? p.message_id : p.id != null ? p.id : '')) || '').trim();
    if (!mid)
        throw new Error('missing message_id');
    return await fwdSendCore({
        label: 'forward_friend_single_msg',
        dstChatType: 1,
        dstPeerUid: String(peer.peerUid),
        nodes: [{ type: 'node', data: { id: mid } }],
        srcHint: fwdSrcContactOf(p),
        relayHint: fwdRelayHintOf(p),
        peerId: p && p.peerId,
    });
});
// ---------- 戳一戳（nudge / poke）----------
function grayTipParam(tp, key) {
    if (!tp)
        return '';
    try {
        if (typeof tp.get === 'function') {
            const v = tp.get(key);
            return v == null ? '' : String(v);
        }
        const v = tp[key];
        if (v && typeof v === 'object')
            return String(v.value != null ? v.value : v.text != null ? v.text : '');
        return v == null ? '' : String(v);
    }
    catch {
        return '';
    }
}
// 解析新版戳一戳 jsonGrayTipElement.jsonStr：items 数组（qq / nor / img）
function parsePokeJsonStr(jsonStr) {
    if (!jsonStr)
        return null;
    let obj;
    try {
        obj = JSON.parse(jsonStr);
    }
    catch {
        return null;
    }
    const arr = Array.isArray(obj) ? obj : obj && Array.isArray(obj.items) ? obj.items : null;
    if (!arr)
        return null;
    const qq = arr.filter((i) => i && i.type === 'qq');
    const nor = arr.filter((i) => i && i.type === 'nor');
    const img = arr.find((i) => i && i.type === 'img');
    return {
        senderUid: qq[0] ? qq[0].uid || '' : '',
        senderUin: qq[0] ? qq[0].uin || '' : '',
        receiverUid: qq[1] ? qq[1].uid || '' : '',
        receiverUin: qq[1] ? qq[1].uin || '' : '',
        action: nor[0] ? nor[0].txt || '' : '',
        suffix: nor[1] ? nor[1].txt || '' : '',
        actionImgUrl: img ? img.src || '' : '',
    };
}
function pokeGrayTipFromElements(els) {
    for (const e of els || []) {
        if (!e)
            continue;
        // 新版：jsonGrayTipElement（戳一戳/拍一拍，busiType=12）
        const jg = e.jsonGrayTipElement;
        if (jg) {
            const xp = jg.xmlToJsonParam || {};
            // 真机载荷：jsonGrayTipElement.busiId = "1061" 表示戳一戳（老版本 busiType=12）
            const busi = String(xp.busiType != null ? xp.busiType : jg.busiId != null ? jg.busiId : jg.busiType != null ? jg.busiType : '');
            const p = parsePokeJsonStr(jg.jsonStr);
            const looksPoke = !!(p && /nudge/i.test(String(p.actionImgUrl || '')));
            if (busi === '1061' || Number(busi) === 12 || looksPoke) {
                if (p)
                    return { ...p, raw: jg };
            }
            else {
                try {
                    w('graytip.log', 'jsonGrayTip busi=' + busi + ' ' + JSON.stringify(deep(jg, 0, new WeakSet(), 3)).slice(0, 1500));
                }
                catch { /* ignore */ }
            }
            continue;
        }
        // 旧版：grayTipElement（GeneralGrayTip，templParam Map）
        const gt = e.grayTipElement;
        if (gt) {
            // 真机结构：jsonGrayTipElement 嵌套在 grayTipElement 内（subElementType=17）
            const jg2 = gt.jsonGrayTipElement;
            if (jg2) {
                const busi2 = String(gt.subElementType === 17 ? '1061' : jg2.busiId != null ? jg2.busiId : '');
                const p2 = parsePokeJsonStr(jg2.jsonStr);
                if (p2 && (busi2 === '1061' || /nudge/i.test(String(p2.actionImgUrl || '')))) {
                    return { ...p2, raw: jg2 };
                }
                try {
                    w('graytip.log', 'jsonGrayTip(nested) busi=' + busi2 + ' ' + JSON.stringify(deep(jg2, 0, new WeakSet(), 3)).slice(0, 1200));
                }
                catch { /* ignore */ }
                continue;
            }
            const biz = Number(gt.bizType != null ? gt.bizType : gt.grayTipType != null ? gt.grayTipType : gt.type != null ? gt.type : -1);
            if (biz === 12) {
                const tp = gt.templParam || gt.params || gt.templateParams || gt.paramMap || {};
                return {
                    senderUid: '', receiverUid: '',
                    senderUin: grayTipParam(tp, 'uin_str1'),
                    receiverUin: grayTipParam(tp, 'uin_str2'),
                    action: grayTipParam(tp, 'action_str'),
                    suffix: grayTipParam(tp, 'suffix_str'),
                    actionImgUrl: grayTipParam(tp, 'action_img_url'),
                    raw: gt,
                };
            }
            try {
                w('graytip.log', 'grayTip biz=' + biz + ' ' + JSON.stringify(deep(gt, 0, new WeakSet(), 3)).slice(0, 1500));
            }
            catch { /* ignore */ }
            continue;
        }
        // 旧版 XML 系统提示（入群等），仅记录供字段核对
        const xe = e.xmlElement;
        if (xe) {
            try {
                w('graytip.log', 'xmlElement templId=' + (xe.templId || '') + ' ' + JSON.stringify(deep(xe, 0, new WeakSet(), 3)).slice(0, 1200));
            }
            catch { /* ignore */ }
            continue;
        }
    }
    return null;
}
async function broadcastPoke(m, isGroup, poke) {
    const senderUid = poke.senderUid || m.senderUid || '';
    const receiverUid = poke.receiverUid || '';
    let senderUin = poke.senderUin || uinForUid(senderUid) || '';
    // 被戳者 uin 解析不到时保留 uid 占位，绝不盲目兜底成 selfId——否则插件会把“戳别人”误判成“戳机器人”；
    // 唯一例外：receiverUid 经 selfUid 比对确实是机器人自己，此时用 selfId 数字化。
    let receiverUin = poke.receiverUin || uinForUid(receiverUid) || '';
    if (!receiverUin && receiverUid && ob && ob.selfUid && String(receiverUid) === String(ob.selfUid)) {
        receiverUin = String(ob.selfId || '');
    }
    if (isGroup) {
        if (senderUid && !/^\d+$/.test(String(senderUin))) {
            senderUin = await ensureGroupUin(m.peerUid, senderUid, 2500) || senderUin;
        }
        if (receiverUid && !/^\d+$/.test(String(receiverUin))) {
            receiverUin = await ensureGroupUin(m.peerUid, receiverUid, 2500) || receiverUin;
        }
    }
    if (senderUid && /^\d+$/.test(String(senderUin)))
        rememberUidUin(senderUid, senderUin);
    if (receiverUid && /^\d+$/.test(String(receiverUin)))
        rememberUidUin(receiverUid, receiverUin);
    const ev = {
        post_type: 'notice',
        notice_type: 'notify',
        sub_type: 'poke',
        time: Number(m.msgTime) || Math.floor(Date.now() / 1000),
        self_id: ob.selfId || 0,
        user_id: Number(senderUin) || senderUid,
        target_id: Number(receiverUin) || receiverUid || receiverUin,
        raw_info: {
            action: poke.action, suffix: poke.suffix, action_img_url: poke.actionImgUrl,
            sender_uid: senderUid, receiver_uid: receiverUid,
        },
    };
    if (isGroup)
        ev.group_id = uinForGroupPeer(m.peerUid);
    try {
        ob.broadcast(ev);
    }
    catch { /* ignore */ }
    w('msgs.log', 'POKE ' + JSON.stringify(ev).slice(0, 1000));
}
async function sendPoke(p) {
    const isGroup = !!(p && (p.group_id || p.groupId));
    let chatType;
    let peerUid = '';
    let chatUin;
    let targetUid = '';
    let targetUin = '';
    if (isGroup) {
        const gid = String(p.group_id || p.groupId || '');
        if (!gid)
            throw new Error('missing group_id');
        // 群号输入错误或群列表尚未同步时，QQ 包装层只会抛出模糊的
        // “Cannot convert undefined or null to object”。先在桥侧给出可定位错误。
        if (!groupMap.size)
            await fetchGroupList().catch(() => []);
        const group = Array.from(groupMap.values()).find((g) => String(g.groupUin) === gid || String(g.groupCode) === gid);
        if (!group) {
            throw new Error('当前账号群列表中不存在群 ' + gid + '；请确认 group_id，或先调用 get_group_list 同步群列表');
        }
        const groupUin = String(group.groupUin || gid);
        const code = String(group.groupCode || group.groupUin || gid);
        const target = String((p.user_id || p.target_id || p.uid || p.member_uid) || '');
        if (!target)
            throw new Error('missing user_id');
        if (/^\d+$/.test(target)) {
            targetUin = target;
            targetUid = uidForUin(target) || '';
        }
        else {
            // 只有调用方传 u_ uid 时才需要拉成员表/预热；数字 QQ 可直接作为 targetUin。
            const members = await fetchGroupMembers(code);
            const mm = members.find((x) => String(x.user_id) === target || String(x.uid) === target);
            if (mm && mm.uid)
                targetUid = String(mm.uid);
            else if (/^u_/.test(target))
                targetUid = target;
            else
                targetUid = (await ensureGroupUid(code, target, 3000)) || uidForUin(target) || '';
            targetUin = String((mm && mm.user_id) || uinForUid(targetUid) || '');
        }
        if (!/^\d+$/.test(targetUin)) {
            throw new Error('cannot resolve target user_id to numeric QQ: ' + target);
        }
        chatType = 2;
        peerUid = code;
        chatUin = Number(groupUin) || Number(code);
    }
    else {
        const target = String((p.user_id || p.target_id || p.uid) || '');
        if (!target)
            throw new Error('missing user_id');
        targetUid = /^u_/.test(target) ? target : uidForUin(target) || '';
        targetUin = /^\d+$/.test(target) ? target : (uinForUid(targetUid) || '');
        if (!/^\d+$/.test(targetUin)) {
            throw new Error('cannot resolve target user_id to numeric QQ: ' + target);
        }
        if (!targetUid) {
            throw new Error('私聊戳一戳需要 QQ NT 内部 uid；请先收到该用户消息、同步好友列表，或传入 u_ 开头的 uid');
        }
        chatType = 1;
        peerUid = targetUid;
        chatUin = Number(targetUin);
    }
    const targetUinNum = Number(targetUin);
    // 9.9.38 渲染层 PokeInteractService 实际提交的是单个扁平 DTO：
    // { chatType, peerUid, targetUin, chatUin, guildId }。
    // 不能按 C++ 底层签名直接传 (contact,targetUin,chatUin)，否则 IPC 包装层取不到 chatUin。
    const req = {
        chatType,
        peerUid,
        targetUin: targetUinNum,
        chatUin,
        guildId: '',
    };
    const r = await rpcCmd('nodeIKernelMsgService/sendNudge', [req], { peerId: (p && p.peerId) || mainPeer() || 2 });
    const ok = kernelCallOk(r);
    w('action.log', 'sendNudge req=' + JSON.stringify(req) + ' uid=' + targetUid + ' ok=' + ok + ' <- ' + safeJson(r, 1500));
    if (!ok) {
        throw new Error('sendNudge failed: ' + safeJson(r && (r.payload || r), 500));
    }
    return {
        ok: true,
        group_id: isGroup ? String(p.group_id) : undefined,
        user_id: targetUinNum,
        target_id: targetUinNum,
        uid: targetUid,
        response: r,
    };
}
ob.on('poke', sendPoke);
ob.on('send_poke', sendPoke);
ob.on('friend_poke', sendPoke);
ob.on('group_poke', sendPoke);
// 按 QQ 真实命令形态派发：cmdName + payload 数组
function rpcCmd(cmdName, payload, opts = {}) {
    return new Promise((resolve) => {
        let peerId = opts.peerId;
        let ch;
        if (peerId) {
            ch = 'RM_IPCFROM_RENDERER' + peerId;
        }
        else {
            // 优先按窗口 URL 打分选主窗口（/main/message 最佳）；注入晚于 QQ 注册时 handlers 为空，只能看观测到的通道
            const mp = mainPeer();
            if (mp) {
                peerId = mp;
                ch = 'RM_IPCFROM_RENDERER' + mp;
            }
            else {
                const cs = Array.from(handlers.keys()).filter((k) => /^RM_IPCFROM_RENDERER\d+$/.test(k));
                const pick = cs.sort((a, b) => Number(b.replace(/[^0-9]/g, '')) - Number(a.replace(/[^0-9]/g, '')))[0] || 'RM_IPCFROM_RENDERER1';
                ch = pick;
                peerId = Number(ch.replace(/[^0-9]/g, ''));
            }
        }
        let handlerCh = ch;
        let handlerList = handlers.get(ch) || [];
        if (!handlerList.length) {
            const fb = Array.from(handlers.entries()).find(([, v]) => Array.isArray(v) && v.length);
            if (fb) {
                handlerCh = fb[0];
                handlerList = fb[1];
                peerId = Number(handlerCh.replace(/[^0-9]/g, ''));
            }
        }
        // 注入发生在 QQ 注册 ipcMain.on 之后时，handlers 抓不到；但 ipcMain 上仍有 QQ 的原生 listener，
        // 直接 emit 同一个通道即可把请求交给它（不影响回包捕获：回包仍走 RM_IPCFROM_MAIN* 的 sender 观察）
        let useEmit = false;
        if (!handlerList.length) {
            try {
                useEmit = (ipcMain.listeners(handlerCh) || []).length > 0;
            }
            catch {
                useEmit = false;
            }
            if (!useEmit)
                return resolve({ error: 'no handler for ' + ch });
        }
        const cb = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
        const rpcTimeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 8000;
        const timer = setTimeout(() => { pending.delete(cb); resolve({ timeout: true, callbackId: cb }); }, rpcTimeoutMs);
        pending.set(cb, (d) => { clearTimeout(timer); resolve(d); });
        const req = { type: 'request', callbackId: cb, eventName: opts.eventName || 'ntApi', peerId };
        const cmd = { cmdName, cmdType: opts.cmdType || 'invoke', payload: payload || [] };
        const fakeEvent = {
            sender: { send: (c, d) => watchSend(c, d), isDestroyed: () => false, id: 1 },
            senderFrame: null, processId: 1, frameId: 1, reply: () => { }, returnValue: undefined, ports: [], type: 'ipc',
        };
        w('action.log', 'RPC >> ' + cmdName + ' ' + JSON.stringify(payload || []).slice(0, 1200));
        // 统一用自建假事件：sender.send 直接进 watchSend，避免旧窗口销毁后 G.__qqEvents 里的事件失效导致回包丢失
        const ev = fakeEvent;
        try {
            if (useEmit)
                ipcMain.emit(handlerCh, ev, req, cmd);
            else
                handlerList.forEach((fn) => fn(ev, req, cmd));
        }
        catch (e) {
            pending.delete(cb);
            clearTimeout(timer);
            resolve({ error: 'handler threw: ' + e.message });
        }
    });
}
ob.rpcCmd = rpcCmd;
function peerMap() {
    const out = [];
    try {
        for (const [ch, ev] of G.__qqEvents.entries()) {
            let url = '';
            try {
                url = ev && ev.sender && ev.sender.getURL ? ev.sender.getURL() : '';
            }
            catch { /* ignore */ }
            out.push({ ch, peer: Number(ch.replace(/[^0-9]/g, '')), url });
        }
    }
    catch { /* ignore */ }
    return out;
}
function mainPeer() {
    const list = peerMap();
    const score = (url) => {
        if (!url)
            return -1;
        if (/\/main\/message|\/main\//.test(url))
            return 3;
        if (/\/blank/.test(url))
            return 0;
        if (/renderer\/index/.test(url))
            return 2;
        return 1;
    };
    let best = null;
    let bestScore = -2;
    for (const x of list) {
        const s = score(x.url);
        if (s > bestScore) {
            bestScore = s;
            best = x;
        }
    }
    return best ? best.peer : null;
}
ob.peerMap = peerMap;
ob.mainPeer = mainPeer;
// ---------- 发送封装：chatType 2=群 1=私聊 ----------
function sendText(chatType, peerUid, text, peer) {
    const obj = {
        msgId: '0',
        peer: { chatType: Number(chatType) || 2, peerUid: String(peerUid), guildId: '' },
        msgElements: [{ elementType: 1, elementId: '', textElement: { content: String(text), atType: 0, atUid: '', atTxt: '', linkSilk: '' } }],
        msgAttributeInfos: [],
    };
    return enqueueSend(() => rpcCmd('nodeIKernelMsgService/sendMsg', [obj], { peerId: peer || mainPeer() || 2 }));
}
ob.sendText = sendText;
function helpText() {
    return [
        `${BOT_NAME} 可用指令：`,
        'help 或 /help —— 显示本帮助',
        'ping 或 /ping —— 存活检测，回 pong',
        '',
        'HTTP/WS 接口：127.0.0.1:8899',
        'send_group_msg(group_id, message) 发群消息',
        'whoami 供调试',
        '当前仅支持文本消息，接收事件为 post_type=message',
    ].join('\n');
}
ob.helpText = helpText;
const seenMsg = new Set();
// napi 回来的"数组"常是 {0:{},1:{}} 或 Map，统一转成真数组
function toArray(v) {
    if (!v)
        return [];
    if (Array.isArray(v))
        return v;
    if (typeof v.size === 'number' && typeof v.get === 'function') {
        const a = [];
        v.forEach((x) => a.push(x));
        return a;
    }
    try {
        const a = [];
        for (const k of Object.keys(v)) {
            if (k === 'length' || k === '__proto' || k === 'constructor')
                continue;
            const x = v[k];
            if (x != null && typeof x === 'object')
                a.push(x);
        }
        return a;
    }
    catch {
        return [];
    }
}
// 只读探针：合并转发 / 长消息元素完整落盘，供反推出站卡片结构（只记录，不改发送行为）
function probeForwardElements(m, els) {
    try {
        for (const e of els) {
            if (!e || typeof e !== 'object')
                continue;
            const fwdEl = e.multiForwardMsgElement || e.forwardMsgElement || e.structLongMsgElement || e.structMsgElement;
            if (Number(e.elementType) !== 16 && !fwdEl)
                continue;
            const snap = {
                msgId: m.msgId, msgType: m.msgType, subMsgType: m.subMsgType,
                chatType: m.chatType, peerUid: m.peerUid, senderUid: m.senderUid,
                msgTime: m.msgTime, elementType: e.elementType,
                element: deep(e, 0, new WeakSet(), 6),
            };
            w('forward-probe.log', JSON.stringify(snap));
        }
    }
    catch { /* ignore */ }
}
const seqCache = new Map(); // peerUid -> 已见过的最大 msgSeq，用于识别"打开会话时的批量回填"
async function handleMsgList(payload) {
    try {
        try {
            const _l = toArray(payload && payload.msgList);
            w('msgdbg.log', 'in len=' + _l.length + ' msgListType=' + (payload && typeof payload.msgList) + ' keys=' + Object.keys(payload || {}).join('/'));
        }
        catch { /* ignore */ }
        // 真实载荷里 msgList 是对象（{"0":{...},"1":{...}}），不是数组；老代码按数组遍历直接抛异常
        const list = toArray(payload && payload.msgList);
        for (const m of list) {
            if (!m || !m.msgId)
                continue;
            if (seenMsg.has(m.msgId))
                continue;
            const mt = Number(m.msgTime) || 0;
            const nowS = Date.now() / 1000;
            // 打开会话时内核会回填历史：这类消息只入缓存，不广播、不下发指令与插件
            // 判定一：时间早于 120 秒；判定二：msgSeq 不增反降（同批回填几十条 seq 连号且小于已见最大值）
            const curSeq = Number(m.msgSeq || 0);
            const lastSeq = seqCache.get(m.peerUid) || 0;
            const isBackfill = curSeq > 0 && lastSeq > 0 && curSeq <= lastSeq;
            if (curSeq > lastSeq)
                seqCache.set(m.peerUid, curSeq);
            const isHistory = isBackfill || !!(mt && nowS - mt > 120);
            if (mt && nowS - mt > 86400 * 7)
                continue;
            seenMsg.add(m.msgId);
            if (seenMsg.size > 800)
                seenMsg.clear();
            const isGroup = Number(m.chatType) === 2;
            const els = toArray(m.elements).filter(Boolean);
            probeForwardElements(m, els);
            try {
                if (!G.__mdump)
                    G.__mdump = 0;
                if (G.__mdump < 3) {
                    G.__mdump++;
                    w('msgdbg.log', 'MSGDUMP els=' + els.length + ' mt=' + mt + ' isHist=' + isHistory + ' ' + JSON.stringify(deep(m, 0, new WeakSet(), 4)).slice(0, 3000));
                }
            }
            catch { /* ignore */ }
            if (!els.length)
                continue;
            // 戳一戳：grayTip bizType=12，转成 poke notice，不作为普通消息广播
            const poke = pokeGrayTipFromElements(els);
            if (poke) {
                await broadcastPoke(m, isGroup, poke);
                continue;
            }
            const segs = [];
            let text = '';
            for (const e of els) {
                if (e.textElement) {
                    const te = e.textElement;
                    let c = te.content || '';
                    if (Number(te.atType) > 0 && (te.atUid || te.atNtUid || Number(te.atType) === 1)) {
                        const at = buildAtSeg(te);
                        segs.push(at.seg);
                        text += at.text;
                        // @ 已由 at 段表示：该文本元素的内容就是 "@昵称"，不再重复推成普通文本段，
                        // 避免下游指令匹配时文本以 "@昵称" 开头而无法识别指令名。
                        c = '';
                    }
                    if (c) {
                        segs.push({ type: 'text', data: { text: c } });
                        text += c;
                    }
                }
                else if (e.faceElement) {
                    const id = e.faceElement.faceIndex != null ? e.faceElement.faceIndex : e.faceElement.faceId || 0;
                    segs.push({ type: 'face', data: { id: Number(id) || 0 } });
                    text += '[表情]';
                }
                else if (e.picElement) {
                    segs.push(picSegment(e.picElement, m));
                    text += '[图片]';
                }
                else if (e.pttElement) {
                    segs.push(recordSegment(e.pttElement));
                    text += '[语音]';
                }
                else if (e.videoElement) {
                    segs.push(videoSegment(e.videoElement));
                    text += '[视频]';
                }
                else if (e.replyElement) {
                    const re = e.replyElement;
                    const rid = re.sourceMsgIdInRecords || re.replyMsgId || re.replayMsgId || re.replyMsgSeq || re.replayMsgSeq || '';
                    segs.unshift({ type: 'reply', data: { id: String(rid), uid: re.senderUidStr || re.senderUid || '' } });
                }
                else if (e.arkElement) {
                    try {
                        w('ark-probe.log', 'ARK elementType=' + e.elementType + ' ' + JSON.stringify(e).slice(0, 4000));
                    }
                    catch { /* ignore */ }
                    segs.push({ type: 'json', data: { data: '' } });
                    text += '[卡片]';
                }
                else if (e.multiForwardMsgElement || e.forwardMsgElement || e.structLongMsgElement) {
                    const fwd = e.multiForwardMsgElement || e.forwardMsgElement || e.structLongMsgElement;
                    rememberForwardOfMessage(m, fwd);
                    const resId = String(fwd.resId || fwd.msgResid || fwd.resid || fwd.fileUuid || '');
                    segs.push({ type: 'forward', data: { id: resId, res_id: resId, name: fwd.fileName || '', element_type: Number(e.elementType) } });
                    text += '[合并转发]';
                }
                else if (e.marketFaceElement) {
                    const mf = e.marketFaceElement;
                    segs.push({ type: 'image', data: { file: mf.emojiId || mf.fileUuid || 'marketface', name: mf.faceName || mf.emojiName || '' } });
                    text += '[表情]';
                }
            }
            if (!segs.length)
                continue;
            const t = text.trim();
            if (!isHistory && isDuplicate(m.peerUid, m.senderUid, text))
                continue;
            let senderUin = uinForUid(m.senderUid) || senderUinFromMsg(m) || '';
            if (m.senderUid && /^\d+$/.test(String(senderUin))) {
                rememberUidUin(m.senderUid, senderUin, {
                    nickname: m.sendMemberName || m.sendNickName || '',
                    card: m.sendRemarkName || '',
                });
            }
            const ev = {
                post_type: 'message',
                time: Number(m.msgTime) || Math.floor(Date.now() / 1000),
                self_id: ob.selfId || 0,
                sub_type: 'normal',
                message_type: isGroup ? 'group' : 'private',
                message_id: String(m.msgId),
                message_seq: String(m.msgSeq || ''),
                raw_message: text,
                message: segs,
                sender: {
                    user_id: senderUin || m.senderUid || '',
                    uid: m.senderUid || '',
                    nickname: m.sendMemberName || m.sendNickName || '',
                    card: m.sendRemarkName || '',
                },
            };
            if (isGroup) {
                const code = String(m.peerUid || '');
                // 新加入群尚未进 groupMap：先补一条最小记录保证 group_id 可解析，再后台单次激活会话订阅后续推送；
                // 真实群号/群名等群列表推送到达后由 mergeGroupList 回填覆盖。
                if (code && !hasGroupRecord({ groupCode: code, groupUin: code })) {
                    groupMap.set(code, { groupCode: code, groupUin: code, peerUid: code });
                    queueGroupActivation({ groupCode: code, groupUin: code });
                    w('action.log', 'lazy group record added code=' + code);
                }
                ev.group_id = uinForGroupPeer(m.peerUid);
                // OB11 群消息同样带顶层 user_id；冷缓存未解析时先放占位，广播前会再尝试成员表解析覆盖
                ev.user_id = ev.sender.user_id;
            }
            else {
                ev.user_id = senderUin || m.senderUid || '';
                ev.uid = m.senderUid || '';
            }
            cacheMessage(ev, m);
            // 自己发出 / 自我会话回灌的消息：只入缓存，不广播下游、不触发本地指令，
            // 防止下游把自己的发言当入站消息反复回复，形成复读循环烧 Token。
            const isSelfMsg = !!((ob.selfUid && String(m.senderUid) === String(ob.selfUid)) ||
                (ob.selfId && String(senderUin) === String(ob.selfId)));
            if (isSelfMsg) {
                w('msgs.log', 'SELFSKIP ' + ev.message_type + ' ' + ev.message_id + ' sender=' + String(m.senderUid || senderUin));
                continue;
            }
            if (isHistory) {
                w('msgs.log', 'HISTCACHE ' + (isBackfill ? 'seq' : 'time') + ' ' + ev.message_type + ' ' + ev.message_id + ' seq=' + String(m.msgSeq || '') + ' t=' + ev.time);
                continue; // 历史回填：只进缓存，不广播、不下发指令与插件
            }
            // 实时群消息：成员缓存未命中时单飞拉取并有限等待，尽量保证广播出去的 user_id 是数字 QQ 号，
            // 避免下游插件 int(u_xxx) 崩溃；超时仍未解析则保留 uid 占位（raw_info.uid 不丢）。
            if (isGroup && m.senderUid && !/^\d+$/.test(String(ev.sender.user_id))) {
                const resolvedUin = await ensureGroupUin(m.peerUid, m.senderUid, 3000);
                if (resolvedUin) {
                    senderUin = resolvedUin;
                    ev.sender.user_id = Number(resolvedUin) || resolvedUin;
                    ev.user_id = ev.sender.user_id;
                    rememberUidUin(m.senderUid, resolvedUin, { nickname: ev.sender.nickname, card: ev.sender.card });
                }
            }
            try {
                ob.broadcast(ev);
            }
            catch { /* ignore */ }
            w('msgs.log', 'ONEBOT ' + JSON.stringify(ev).slice(0, 1200));
            // 本地指令 #NC：回复机器人名/版本、操作系统、内存、运行时间（群聊、私聊均响应；
            // 自己发的消息已在上方 isSelfMsg 分支跳过，不会走到这里）
            // 判定只看纯文本段：剔除 @昵称、[图片]/[语音] 等占位拼接，避免 "@机器人 #NC" 这类消息匹配失败。
            const plainText = segs.filter((s) => s && s.type === 'text').map((s) => (s.data && s.data.text) || '').join('');
            const cmdText = plainText.replace(/@\S+/g, '').replace(/\s+/g, '').toUpperCase();
            if (cmdText === '#NC') {
                w('msgcmd.log', '#NC hit plain="' + plainText + '" type=' + (isGroup ? 'group' : 'private') + ' peer=' + String(m.peerUid || m.senderUid));
                void systemStatusHandler().then((st) => {
                    const reply = String((st && st.text) || '状态获取失败');
                    if (isGroup) {
                        void sendText(2, m.peerUid, reply);
                    }
                    else {
                        void sendText(1, m.senderUid, reply);
                    }
                    w('msgs.log', '#NC reply -> ' + (isGroup ? 'group ' + m.peerUid : 'private ' + m.senderUid));
                }).catch((e) => { w('msgdbg.log', '#NC reply error: ' + (e && e.message)); });
            }
            // 其余本地指令（/help /ping /clear）不再由桥接回复，命令统一交由外部下游适配器处理
        }
    }
    catch (e) {
        w('msgdbg.log', 'handler error: ' + e.message);
    }
}
ob.handleMsgList = handleMsgList;
function sendChunked(chatType, peerUid, text, limit = 1200) {
    let rest = String(text);
    const parts = [];
    while (rest.length > limit) {
        let cut = rest.lastIndexOf('\n', limit);
        if (cut <= 0)
            cut = rest.lastIndexOf('。', limit);
        if (cut <= 0)
            cut = limit;
        parts.push(rest.slice(0, cut + 1));
        rest = rest.slice(cut + 1);
    }
    if (rest)
        parts.push(rest);
    return parts.reduce((p, part) => p.then(() => sendText(chatType, peerUid, part)), Promise.resolve());
}
ob.sendChunked = sendChunked;
// ---------- 3. 观测 QQ 内部模块加载 ----------
let major = null;
try {
    major = require('../major.node');
    const origLoad = major.load;
    major.load = function (key, mod) {
        const r = origLoad.call(major, key, mod);
        try {
            if (G.__probePatchEngine)
                G.__probePatchEngine(mod.exports, 'major:' + key);
        }
        catch { /* ignore */ }
        try {
            const e = mod.exports || {};
            const keys = typeof e === 'object' || typeof e === 'function' ? Object.keys(e).slice(0, 40) : [];
            w('modules.log', `<load key="${key}" type=${typeof e} keys=[${keys.join(',')}]>`);
        }
        catch (err) {
            w('modules.log', `load key=${key} err=${err.message}`);
        }
        return r;
    };
    ob.major = major;
}
catch (e) {
    w('boot.log', 'major load err ' + e.message);
}
// ---------- 4. 观测 ipcMain 通道 + 完整报文 ----------
try {
    const seen = new Map();
    G.__qqLastEvent = null;
    G.__qqEvents = new Map();
    const origEmit = ipcMain.emit.bind(ipcMain);
    ipcMain.emit = function (ch, ...args) {
        if (/RM_IPCFROM_RENDERER/.test(ch)) {
            G.__qqLastEvent = args[0];
            G.__qqEvents.set(ch, args[0]);
        }
        if (!seen.has(ch)) {
            seen.set(ch, 0);
            w('ipc.log', 'channel exposed: ' + ch);
        }
        seen.set(ch, seen.get(ch) + 1);
        if (seen.get(ch) <= 12) {
            try {
                w('probe.log', `CH ${ch} args=${args.length} ` + JSON.stringify(deep(args.slice(1))).slice(0, 4000));
            }
            catch { /* ignore */ }
        }
        try {
            const c2 = args[2];
            const nm = c2 && c2.cmdName || '';
            if (/sendMsg/i.test(nm)) {
                if (!G.__msgCount)
                    G.__msgCount = 0;
                if (G.__msgCount < 60) {
                    G.__msgCount++;
                    w('probe.log', `MSGCMD ${nm} ${JSON.stringify(deep(c2.payload)).slice(0, 5000)}`);
                }
            }
        }
        catch { /* ignore */ }
        return origEmit(ch, ...args);
    };
    app.on('browser-window-created', (e, win) => {
        try {
            const wc = win.webContents;
            const origSend2 = wc.send.bind(wc);
            let cnt = 0;
            wc.send = function (ch, ...args) {
                try {
                    if (cnt < 200 && /RM_IPCFROM_MAIN/.test(ch)) {
                        cnt++;
                        w('probe.log', `PUSH ${ch} -> ` + JSON.stringify(deep(args)).slice(0, 2500));
                    }
                }
                catch { /* ignore */ }
                return origSend2(ch, ...args);
            };
        }
        catch { /* ignore */ }
    });
    app.whenReady().then(() => {
        w('boot.log', 'app ready');
        setTimeout(() => {
            try {
                const wins = BrowserWindow.getAllWindows();
                w('boot.log', 'windows=' + wins.length + ' ' + wins.map((x) => x.webContents.getURL()).join(' | '));
                w('probe.log', 'global keys: ' + JSON.stringify(Object.getOwnPropertyNames(global).slice(0, 80)));
                fs.writeFileSync(path.join(STATE, 'ready.flag'), 'ready');
                const adoptIdentity = (li) => {
                    if (ob.selfId)
                        return;
                    ob.selfId = Number(li.uin) || 0;
                    ob.selfUid = li.uid;
                    ob.nickname = li.nick;
                    if (ob.refreshReverse)
                        ob.refreshReverse();
                    applyPersistedNodeConfig();
                    scheduleGroupWarmup();
                    w('boot.log', 'self=' + ob.selfId + ' nick=' + ob.nickname);
                };
                // 只有登录完成后的主界面窗口才算「已登录」；登录页 / 空白窗 / 隐藏池窗都不算
                const isLoggedInWin = (u) => {
                    if (!u)
                        return false;
                    if (/newLogin|hiddenWindow/i.test(u))
                        return false;
                    if (/#\/blank/i.test(u))
                        return false;
                    return /renderer\/(index|main)/.test(u);
                };
                let rpcMiss = 0;
                const resolveSelf = () => {
                    if (ob.selfId)
                        return;
                    rpcCmd('nodeIKernelLoginService/getLoginList', [], { peerId: mainPeer() || 2 }).then((r) => {
                        try {
                            const li = extractLoginIdentity(r && r.payload) || extractLoginIdentity(r);
                            if (li && li.uin) {
                                rpcMiss = 0;
                                adoptIdentity(li);
                                return;
                            }
                        }
                        catch { /* ignore */ }
                        rpcMiss++;
                        // RPC 连续拿不到时才用账号分区目录兜底，避免过早锁定错误账号
                        if (rpcMiss < 3 || ob.selfId)
                            return;
                        const pu = partitionUin();
                        if (pu && !ob.selfId) {
                            ob.selfId = Number(pu) || 0;
                            ob.selfUid = '';
                            ob.nickname = '';
                            applyPersistedNodeConfig();
                            scheduleGroupWarmup();
                            w('boot.log', 'self(partition)=' + ob.selfId);
                        }
                    }).catch(() => { rpcMiss++; });
                };
                const fillNickFromList = () => {
                    if (!ob.selfId || ob.nickname)
                        return;
                    rpcCmd('nodeIKernelLoginService/getLoginList', [], { peerId: mainPeer() || 2 }).then((r) => {
                        const mi = findLoginIdentity(r && r.payload, String(ob.selfId)) || findLoginIdentity(r, String(ob.selfId));
                        if (mi) {
                            if (mi.uid)
                                ob.selfUid = mi.uid;
                            if (mi.nick)
                                ob.nickname = mi.nick;
                            w('boot.log', 'nick(filled)=' + ob.nickname);
                        }
                    }).catch(() => { });
                };
                // 主窗显隐策略：仅作用于登录后的主聊天窗；登录窗 / 空白池 / 聊天池 / 截图窗一律不碰。
                // 开关 hideMainWindow 开 -> hide + 去任务栏；关 -> 仅恢复被桥自己隐藏过的窗。
                // headless 为启动态，优先级最高：无头拉起时主窗强制隐藏，不被节点配置的 hideMainWindow=false 冲回。
                // hiddenByBridge 记录桥策略主动 hide 的主窗；只有这些窗才允许被策略恢复，
                // 用户手动最小化/关闭（隐藏到托盘）的窗不在集合内，轮询不会重新弹出。
                const hiddenByBridge = new WeakSet();
                const applyMainWindowPolicy = () => {
                    try {
                        const headless = typeof ob.getHeadless === 'function' && ob.getHeadless();
                        const wantHide = headless || (typeof ob.getHideMainWindow === 'function' && ob.getHideMainWindow());
                        for (const win of BrowserWindow.getAllWindows()) {
                            let u = '';
                            try {
                                u = String(win.webContents.getURL() || '');
                            }
                            catch {
                                continue;
                            }
                            if (!isLoggedInWin(u))
                                continue;
                            try {
                                if (wantHide) {
                                    if (win.isVisible())
                                        win.hide();
                                    hiddenByBridge.add(win);
                                    if (typeof win.setSkipTaskbar === 'function')
                                        win.setSkipTaskbar(true);
                                }
                                else if (hiddenByBridge.has(win)) {
                                    hiddenByBridge.delete(win);
                                    if (win.isMinimized()) {
                                        if (typeof win.restore === 'function')
                                            win.restore();
                                    }
                                    else if (!win.isVisible()) {
                                        win.show();
                                    }
                                    if (typeof win.setSkipTaskbar === 'function')
                                        win.setSkipTaskbar(false);
                                }
                            }
                            catch (e) {
                                w('boot.log', 'window policy err: ' + (e && e.message));
                            }
                        }
                    }
                    catch { /* ignore */ }
                };
                // 后台池窗兜底：聊天池 / 空白池 / 隐藏池底窗一律不显示、不进任务栏；截图窗除外（保留以维持截图功能）。
                // 跟随主窗隐藏开关 hideMainWindow；headless 开时同样强制隐藏并去任务栏；关 -> 不主动恢复。
                const applyAuxPoolPolicy = () => {
                    try {
                        const headless = typeof ob.getHeadless === 'function' && ob.getHeadless();
                        const wantHide = headless || (typeof ob.getHideMainWindow === 'function' && ob.getHideMainWindow());
                        if (!wantHide)
                            return;
                        for (const win of BrowserWindow.getAllWindows()) {
                            let u = '';
                            try {
                                u = String(win.webContents.getURL() || '');
                            }
                            catch {
                                continue;
                            }
                            if (/screenshot\.html/i.test(u))
                                continue;
                            if (!/chatPoolWin|#\/blank|hiddenPoolBaseWin|hiddenWindow/i.test(u))
                                continue;
                            try {
                                if (win.isVisible())
                                    win.hide();
                                if (typeof win.setSkipTaskbar === 'function')
                                    win.setSkipTaskbar(true);
                            }
                            catch (e) {
                                w('boot.log', 'aux pool policy err: ' + (e && e.message));
                            }
                        }
                    }
                    catch { /* ignore */ }
                };
                // 无头模式登录窗策略：headless 开 -> 登录页（newLogin）隐藏并去任务栏，不抢前台；
                // 有头模式不主动恢复。扫码/快捷登录均由 WebUI 面板回传，不依赖该窗口。
                const applyLoginWindowPolicy = () => {
                    try {
                        const headless = typeof ob.getHeadless === 'function' && ob.getHeadless();
                        if (!headless)
                            return;
                        for (const win of BrowserWindow.getAllWindows()) {
                            let u = '';
                            try {
                                u = String(win.webContents.getURL() || '');
                            }
                            catch {
                                continue;
                            }
                            if (!/newLogin/i.test(u))
                                continue;
                            try {
                                if (win.isVisible())
                                    win.hide();
                                if (typeof win.setSkipTaskbar === 'function')
                                    win.setSkipTaskbar(true);
                            }
                            catch (e) {
                                w('boot.log', 'login window policy err: ' + (e && e.message));
                            }
                        }
                    }
                    catch { /* ignore */ }
                };
                // 托盘拦截开关联动：hideTray 开 -> 写 tray-block.flag（探针 DLL 拦注册）；关 -> 删标记放行。
                // headless 开时托盘同样强制拦截，不被节点配置 hideTray=false 冲回。
                const syncTrayFlag = () => {
                    try {
                        const headless = typeof ob.getHeadless === 'function' && ob.getHeadless();
                        const want = headless || (typeof ob.getHideTray === 'function' && ob.getHideTray());
                        if (want) {
                            if (!fs.existsSync(TRAY_FLAG))
                                fs.writeFileSync(TRAY_FLAG, '1');
                        }
                        else if (fs.existsSync(TRAY_FLAG)) {
                            fs.unlinkSync(TRAY_FLAG);
                        }
                    }
                    catch { /* ignore */ }
                };
                const probeLogin = () => {
                    try {
                        const ws = BrowserWindow.getAllWindows().map((x) => x.webContents.getURL());
                        const main = ws.find(isLoggedInWin);
                        if (main && !ob.ready) {
                            ob.ready = true;
                            w('boot.log', 'ONLINE url=' + main);
                        }
                        if (main)
                            applyMainWindowPolicy();
                        applyAuxPoolPolicy();
                        applyLoginWindowPolicy();
                        syncTrayFlag();
                        if (main && ob.ready && !ob.selfId)
                            resolveSelf();
                        if (main && ob.ready && ob.selfId && !ob.nickname)
                            fillNickFromList();
                        // 未在线且尚未尝试过自动续接：延迟一拍等登录服务就绪后跑一次本地态快捷登录
                        if (!main && !autoLoginTried && !autoLoginScheduled) {
                            autoLoginScheduled = true;
                            setTimeout(() => { tryAutoLogin(); }, 2500);
                        }
                        if (!main && ob.ready) {
                            ob.ready = false;
                            w('boot.log', 'OFFLINE');
                        }
                    }
                    catch { /* ignore */ }
                };
                const probeTimer = setInterval(probeLogin, 3000);
                probeLogin();
                ob.__probeTimer = probeTimer;
                // 供外部（DLL 卸载钩子或重注入前）主动清理：停定时器 + 关 HTTP/WS 服务
                G.__obUnload = () => {
                    try {
                        clearInterval(probeTimer);
                    }
                    catch { /* ignore */ }
                    try {
                        ob.close();
                    }
                    catch { /* ignore */ }
                    // 还原 webContents.send，避免重载后旧闭包继续拦截推送
                    try {
                        const wraps = G.__qqSendWraps;
                        if (wraps) {
                            for (const [wc, rec] of wraps) {
                                try {
                                    wc.send = rec.orig;
                                }
                                catch { /* ignore */ }
                            }
                            wraps.clear();
                        }
                    }
                    catch { /* ignore */ }
                };
            }
            catch { /* ignore */ }
        }, 8000);
    });
}
catch (e) {
    w('boot.log', 'electron hook err ' + e.message);
}
// ---------- 5. 引导真正的 QQ 主逻辑 ----------
try {
    major.load('internal_index', module);
    w('boot.log', 'internal_index loaded');
}
catch (e) {
    w('boot.log', 'internal_index ERR ' + e.message);
}
