import type { BridgeData } from './App'

export type BridgePhase = 'offline' | 'injecting' | 'waiting' | 'online'

export interface DerivedStatus {
  /** 桥 8899 有响应（HTTP 已起），不等于账号已登录 */
  reachable: boolean
  /** 桥报告 ready（主渲染窗口已出现） */
  ready: boolean
  /** 登录账号 uin；0 表示还没拿到身份 */
  accountId: number
  nickname: string
  /** 只有 桥可达 + ready + 拿到账号 三者同时成立才算在线 */
  online: boolean
}

export function deriveStatus(data: BridgeData): DerivedStatus {
  const st = data.status?.data
  const lg = data.login?.data
  const reachable = data.status?.status === 'ok' || data.login?.status === 'ok'
  const ready = !!(st?.online ?? lg?.online ?? false)
  const accountId = Number(lg?.user_id || st?.self_id || 0)
  const nickname = String(lg?.nickname || st?.nickname || '')
  const online = reachable === true && ready === true && accountId > 0
  return { reachable, ready, accountId, nickname, online }
}

export function resolvePhase(derived: DerivedStatus, injecting: boolean): BridgePhase {
  if (injecting) return 'injecting'
  if (derived.online) return 'online'
  if (derived.reachable) return 'waiting'
  return 'offline'
}

export const PHASE_META: Record<BridgePhase, { label: string; dot: string; text: string }> = {
  online: { label: '已连接', dot: 'dot dot-accent dot-pulse', text: 'text-accent' },
  waiting: { label: '等待登录', dot: 'dot dot-warn', text: 'text-warn' },
  injecting: { label: '注入中', dot: 'dot dot-accent dot-pulse', text: 'text-accent' },
  offline: { label: '未连接', dot: 'dot dot-mute', text: 'text-dim' },
}
