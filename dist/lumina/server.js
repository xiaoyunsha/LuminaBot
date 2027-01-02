"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OneBotServer = void 0;
// NebulaCore 原生 OneBot 11 服务端（HTTP + 正向/反向 WebSocket），运行时零第三方依赖。
// 编译成 CommonJS JS 供 QQ 内置 Node 加载。
const http = require("http");
const net = require("net");
const crypto = require("crypto");
const fs = require("fs");
const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const LOG_DIR = '/tmp/qqonebot';
const LOG = LOG_DIR + '/ws.log';
const MAX_LOG_BYTES = 2 * 1024 * 1024;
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
exports.OneBotServer = OneBotServer;
