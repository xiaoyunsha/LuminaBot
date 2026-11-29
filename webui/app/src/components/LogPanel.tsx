import { useEffect, useMemo, useState } from 'react'
import Section from './Section'
import { getLogs, readLog, type LogFile } from '../api'

function lineTone(line: string): string {
  if (/\b(error|fail|failed|exception|denied|refused)\b/i.test(line) || /失败|错误|异常/.test(line)) {
    return 'text-danger'
  }
  if (/\[√\]|\bONLINE\b|\bok=\s*true|success/i.test(line)) return 'text-accent'
  if (/\bwarn(ing)?\b/i.test(line)) return 'text-warn'
  return 'text-dim'
}

export default function LogPanel() {
  const [logs, setLogs] = useState<LogFile[]>([])
  const [sel, setSel] = useState<string>('')
  const [content, setContent] = useState<string[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [tick, setTick] = useState(0)
  const [q, setQ] = useState('')

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const r = await getLogs()
      if (cancelled) return
      const list = Array.isArray(r?.logs) ? r.logs : []
      setLogs(list)
      setSel((cur) => cur || list[0]?.path || '')
    })()
    return () => {
      cancelled = true
    }
  }, [tick])

  useEffect(() => {
    if (!sel) return
    let cancelled = false
    ;(async () => {
      setLoading(true)
      const r = await readLog(sel)
      if (!cancelled) {
        setContent(Array.isArray(r?.lines) ? r.lines : [])
        setTotal(r?.total || r?.lines?.length || 0)
        setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [sel, tick])

  const rows = useMemo(() => {
    const base = Math.max(1, total - content.length)
    const kw = q.trim().toLowerCase()
    return content
      .map((ln, i) => ({ no: base + i, ln }))
      .filter((r) => !kw || r.ln.toLowerCase().includes(kw))
  }, [content, total, q])

  return (
    <Section
      title="运行日志"
      progress={loading}
      desc={
        sel
          ? `最近 400 行 · ${sel.split(/[\\/]/).pop()}${q ? ` · 匹配 ${rows.length} 行` : ''}`
          : '选择日志文件查看尾部内容'
      }
      actions={
        <>
          <input
            aria-label="过滤日志"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="过滤关键字"
            className="field"
            style={{ width: 128 }}
          />
          <select
            aria-label="日志文件"
            value={sel}
            onChange={(e) => setSel(e.target.value)}
            className="field mono"
            style={{ maxWidth: 180, background: 'var(--panel)' }}
          >
            {logs.map((l) => (
              <option key={l.path} value={l.path} style={{ background: 'var(--panel)' }}>
                {l.name} · {Math.max(1, Math.round(l.size / 1024))} KB
              </option>
            ))}
          </select>
          <mdui-button variant="outlined" onClick={() => setTick((t) => t + 1)} disabled={loading}>
            刷新
          </mdui-button>
          <mdui-button variant="outlined" onClick={() => { window.location.href = '/api/logs/archive' }}>
            打包下载
          </mdui-button>
        </>
      }
    >
      {loading ? (
        <div className="loading" style={{ height: 300 }}>
          <mdui-circular-progress />
          读取日志…
        </div>
      ) : rows.length === 0 ? (
        <div className="empty" style={{ height: 300 }}>
          <span className="empty-title">{q ? '没有匹配的行' : '该日志暂无内容'}</span>
          {q && <span className="empty-hint">换个关键字，或清空过滤框</span>}
        </div>
      ) : (
        <div className="inset-panel" style={{ height: 300, overflowY: 'auto', padding: '10px 12px' }}>
          <div className="mono" style={{ fontSize: 11, lineHeight: 1.7 }}>
            {rows.map((r) => (
              <div key={r.no} style={{ display: 'flex', gap: 12 }}>
                <span className="mono" style={{ width: 36, flexShrink: 0, textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--mute)', userSelect: 'none' }}>
                  {r.no}
                </span>
                <span className={`min-w-0 ${lineTone(r.ln)}`} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                  {r.ln || ' '}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Section>
  )
}
