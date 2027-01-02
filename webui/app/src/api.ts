// 后端接口封装（本地 Node 控制服务，端口 8898）

export interface QqProcess {
  pid: number
  uin: string | null
  started: string
  cmd: string
}

async function json<T = any>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, options)
  return (await res.json()) as T
}

export function getProcesses(): Promise<{ processes: QqProcess[] }> {
  return json('/api/processes')
}

export interface SystemInfo {
  os: { platform: string; release: string; arch: string; version: string }
  uptime: { seconds: number; human: string }
  nodeMemory: { rssMB: number; heapUsedMB: number; heapTotalMB: number }
  systemMemory: { totalMB: number; freeMB: number; usedMB: number }
}

export function getSystem(): Promise<{ status: string; data: SystemInfo | null }> {
  return json('/api/system')
}

export type LoginMethod = 'qr' | 'quick' | 'password'

export interface LaunchOptions {
  loginMethod?: LoginMethod
  uin?: string
  password?: string
}

export function launchQq(
  mode: 'headed' | 'headless' = 'headed',
  opts: LaunchOptions = {},
): Promise<{ ok: boolean; mode?: string; error?: string }> {
  return json('/api/launch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, ...opts }),
  })
}

export function inject(pid: number): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  return json('/api/inject', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pid }),
  })
}

export function eject(pid: number): Promise<{ ok: boolean; pid: number }> {
  return json('/api/eject', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pid }),
  })
}

export function reinject(pid: number): Promise<{ ok: boolean; code: number; stdout: string; stderr: string }> {
  return json('/api/reinject', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pid }),
  })
}

export function killQq(pid: number): Promise<{ ok: boolean; pid: number; stdout?: string; stderr?: string; error?: string }> {
  return json('/api/kill-qq', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pid }),
  })
}

export interface LogFile {
  name: string
  dir: string
  mtime: number
  size: number
  path: string
}

export function getLogs(): Promise<{ logs: LogFile[] }> {
  return json('/api/logs')
}

export function readLog(path: string): Promise<{ name: string; lines: string[]; total: number; error?: string }> {
  return json('/api/logs?file=' + encodeURIComponent(path))
}

// pid 用于多实例端口路由；timeoutMs 仅慢 RPC 调试时透传
export function bridge(
  action: string,
  params: Record<string, unknown> = {},
  pid?: number,
  timeoutMs?: number,
): Promise<any> {
  return json('/api/bridge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action,
      params,
      ...(pid ? { pid } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    }),
  })
}

// ---------- 节点配置 ----------

export interface NodeConfig {
  reverseEnabled: boolean
  reverseWsUrl: string
  token: string
  heartbeatMs: number
  /** 自定义内容节点的合并转发中转账号（QQ 号或 uid），留空则退回目标会话自身中转 */
  forwardRelay?: string
}

export interface LoginAccount {
  uin: string
  uid: string
  nick: string
  faceUrl: string
  displayAccount: string
  isQuickLogin: boolean
  isAutoLogin: boolean
  loginType: number
}

export interface NodeInfo {
  pid: number
  uin: string
  nickname: string
  started: string
  port: number | null
  reachable: boolean
  online: boolean
  ready: boolean
  selfId: number
  clients: number
  headless?: boolean
  phase: string
  qr: any
  qrError: any
  loginAccounts: LoginAccount[]
  config: NodeConfig
}

export function getNodes(): Promise<{ nodes: NodeInfo[] }> {
  return json('/api/nodes')
}

export function getNodeConfig(uin: string): Promise<{ config: NodeConfig }> {
  return json('/api/nodes/' + encodeURIComponent(uin) + '/config')
}

export function saveNodeConfig(
  uin: string,
  cfg: Partial<NodeConfig>,
): Promise<{
  ok: boolean
  config: NodeConfig
  appliedPid?: number
  applyResult?: any
  error?: string
}> {
  return json('/api/nodes/' + encodeURIComponent(uin) + '/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cfg),
  })
}

// ---------- 实时事件 ----------

export type BridgeEventHandler = (ev: any) => void

const eventHandlers = new Set<BridgeEventHandler>()
let bridgeWs: WebSocket | null = null
let wsReconnectTimer: number | null = null

function dispatchBridgeEvent(ev: any) {
  for (const h of eventHandlers) h(ev)
}

export function subscribeBridgeEvent(handler: BridgeEventHandler): () => void {
  eventHandlers.add(handler)
  return () => {
    eventHandlers.delete(handler)
  }
}

function openBridgeWs() {
  if (typeof window === 'undefined') return
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
  const sock = new WebSocket(`${proto}://${window.location.host}/api/ws`)
  bridgeWs = sock
  sock.onmessage = (e) => {
    try {
      dispatchBridgeEvent(JSON.parse(String(e.data)))
    } catch {
      /* ignore */
    }
  }
  sock.onclose = () => {
    if (bridgeWs === sock) bridgeWs = null
    scheduleWsReconnect()
  }
  sock.onerror = () => {
    sock.close()
  }
}

function scheduleWsReconnect() {
  if (wsReconnectTimer != null) return
  wsReconnectTimer = window.setTimeout(() => {
    wsReconnectTimer = null
    openBridgeWs()
  }, 3000)
}

// 断线自动重连
export function ensureBridgeWs() {
  if (bridgeWs || typeof window === 'undefined') return
  openBridgeWs()
}
