import { deriveStatus } from '../status'
import type { BridgeData } from '../App'

interface Cell {
  label: string
  value: string
  extra?: string
  dot?: string
  mono?: boolean
}

export default function StatusCards({ data }: { data: BridgeData }) {
  const d = deriveStatus(data)

  const conn = d.online
    ? { value: '在线', extra: '账号已接入', dot: 'dot dot-accent dot-pulse' }
    : d.reachable
      ? { value: '等待登录', extra: '桥已起，待认领账号', dot: 'dot dot-warn' }
      : { value: '离线', extra: '等待注入', dot: 'dot dot-mute' }

  const cells: Cell[] = [
    { label: '桥连接', ...conn },
    {
      label: '账号',
      value: d.accountId > 0 ? d.nickname || String(d.accountId) : '—',
      extra: d.accountId > 0 ? String(d.accountId) : '未登录',
      mono: d.accountId > 0 && !d.nickname,
    },
  ]

  return (
    <section className="card metrics-grid metrics-duo">
      {cells.map((c) => (
        <div key={c.label} className="metric-cell">
          <div className="metric-row">
            {c.dot && <span className={c.dot} />}
            <span className="metric-label">{c.label}</span>
          </div>
          <div
            className={c.mono ? 'metric-value mono' : 'metric-value plain'}
            title={c.value}
          >
            {c.value}
          </div>
          {c.extra && <div className="metric-extra">{c.extra}</div>}
        </div>
      ))}
    </section>
  )
}
