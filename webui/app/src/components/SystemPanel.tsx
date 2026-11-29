import Section from './Section'
import type { SystemInfo } from '../api'

export default function SystemPanel({ system }: { system: SystemInfo | null }) {
  const sys = system
  const osLabel = sys
    ? sys.os.version
      ? `${sys.os.version} (${sys.os.arch})`
      : `${sys.os.platform} ${sys.os.release} (${sys.os.arch})`
    : '—'
  const uptime = sys?.uptime.human || '—'
  const nodeRss = sys ? `${sys.nodeMemory.rssMB} MB` : '—'
  const nodeHeap = sys ? `堆 ${sys.nodeMemory.heapUsedMB} MB` : ''
  const sysMem = sys ? `${sys.systemMemory.usedMB} / ${sys.systemMemory.totalMB} MB` : '—'
  const memPct =
    sys && sys.systemMemory.totalMB > 0
      ? Math.min(100, Math.round((sys.systemMemory.usedMB / sys.systemMemory.totalMB) * 100))
      : 0

  const cells = [
    { label: '操作系统', value: osLabel, extra: '', mono: false },
    { label: '运行时间', value: uptime, extra: '控制服务已运行', mono: true },
    { label: '服务内存', value: nodeRss, extra: nodeHeap, mono: true },
    { label: '系统内存', value: sysMem, extra: '本机已用 / 总量', mono: true },
  ]

  return (
    <Section title="系统信息" desc="本机环境与控制服务运行指标">
      <div className="metrics-grid">
        {cells.map((c) => (
          <div key={c.label} className="metric-cell">
            <div className="metric-row">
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
      </div>
      {sys && (
        <div className="mem-bar-wrap">
          <div className="mem-bar-meta">
            <span>系统内存占用</span>
            <span className="mono">{memPct}%</span>
          </div>
          <div className="mem-bar">
            <div className="mem-bar-fill" style={{ width: `${memPct}%` }} />
          </div>
        </div>
      )}
    </Section>
  )
}
