// 轻量 localStorage 缓存：进程 / 节点列表首屏兜底。
// 后端枚举进程要起 PowerShell（约 2 秒），刷新先用上次缓存渲染、后台静默覆盖；
// 缓存只缩短首屏等待，后台响应到达后立即校正。

const PREFIX = 'qqonebot.'

export function readCache<T>(key: string): T[] {
  try {
    const raw = localStorage.getItem(PREFIX + key)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export function writeCache<T>(key: string, value: T[]): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value))
  } catch {
    // 隐私模式 / 存储不可用时静默忽略，不影响主流程
  }
}
