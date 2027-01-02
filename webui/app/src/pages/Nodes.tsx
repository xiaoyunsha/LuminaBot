import { useCallback, useEffect, useRef, useState } from 'react'
import Section from '../components/Section'
import {
  getNodes,
  saveNodeConfig,
  type NodeConfig,
  type NodeInfo,
} from '../api'
import { readCache, writeCache } from '../cache'

const EMPTY_CONFIG: NodeConfig = {
  reverseEnabled: true,
  reverseWsUrl: 'ws://127.0.0.1:6199/ws',
  token: '',
  heartbeatMs: 10000,
  forwardRelay: '',
}

function statusOf(n: NodeInfo) {
  if (n.online) return { label: '已接入', dot: 'dot dot-accent', cls: 'chip chip-accent' }
  if (n.reachable) return { label: '等待登录', dot: 'dot dot-warn', cls: 'chip chip-warn' }
  return { label: '未接入', dot: 'dot dot-mute', cls: 'chip chip-mute' }
}

function initialOf(n: NodeInfo): string {
  const s = n.nickname || n.uin || 'Q'
  return (s.match(/[A-Za-z0-9一-龥]/)?.[0] || 'Q').toUpperCase()
}

function FieldRow({
  label,
  hint,
  children,
}: {
  label: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <label className="field-label-block">
      <span className="field-label-head">
        <span className="field-label">{label}</span>
        {hint && <span className="field-hint">{hint}</span>}
      </span>
      {children}
    </label>
  )
}

export default function Nodes() {
  const [nodes, setNodes] = useState<NodeInfo[]>(() => readCache<NodeInfo>('nodes.v1'))
  const [sel, setSel] = useState(() => readCache<NodeInfo>('nodes.v1')[0]?.uin || '')
  const [loading, setLoading] = useState(() => readCache<NodeInfo>('nodes.v1').length === 0)
  const [form, setForm] = useState<NodeConfig>(EMPTY_CONFIG)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const switchRef = useRef<HTMLElement>(null)

  const load = useCallback(async () => {
    try {
      const r = await getNodes()
      const list = Array.isArray(r?.nodes) ? r.nodes : []
      setNodes(list)
      writeCache('nodes.v1', list)
      setSel((cur) => {
        if (list.some((n) => n.uin === cur)) return cur
        return list.find((n) => n.uin)?.uin || list[0]?.uin || ''
      })
    } catch {
      // 保留旧列表，等待下轮轮询
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const t = setInterval(load, 10000)
    return () => clearInterval(t)
  }, [load])

  const node = nodes.find((n) => n.uin === sel)

  useEffect(() => {
    if (node) setForm({ ...node.config })
    // 轮询刷新不覆盖编辑中的表单
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node?.uin])

  // mdui-switch 的 checked 是 property，不能只靠 React 属性同步
  useEffect(() => {
    if (switchRef.current) {
      ;(switchRef.current as unknown as { checked: boolean }).checked = form.reverseEnabled
    }
  }, [form.reverseEnabled])

  const persist = async () => {
    if (!node?.uin || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    const r = await saveNodeConfig(node.uin, { ...form })
    setSaving(false)
    if (!r.ok) {
      setError(r.error || '保存失败')
      return
    }
    setNotice('已保存，并尝试热应用到当前桥；桥离线时将在下次注入时读取。')
    await load()
  }

  const canEdit = !!node?.uin
  const sec = Math.max(3, Math.min(600, Math.round(form.heartbeatMs / 1000)))

  return (
    <Section
      title="节点配置"
      desc={`${nodes.length} 个 QQ 实例 · 每个账号一份独立 OneBot 配置`}
    >
      <div className="split-cols two">
        {/* 左：节点列表 */}
        <div className="conv-list">
          {loading ? (
            <div className="loading">
              <mdui-circular-progress />
              枚举节点…
            </div>
          ) : nodes.length === 0 ? (
            <div className="empty">
              <span className="empty-title">暂无已注入的 QQ 实例</span>
              <span className="empty-hint">在「总览与注入」页面注入账号后自动出现在这里</span>
            </div>
          ) : (
            <ul className="row-list">
              {nodes.map((n) => {
                const active = n.uin === sel
                const st = statusOf(n)
                return (
                  <li key={n.pid}>
                    <button
                      type="button"
                      onClick={() => setSel(n.uin)}
                      aria-current={active ? 'true' : undefined}
                      className={`conv-row ${active ? 'active' : ''}`}
                    >
                      <span className={`avatar-md ${n.online ? 'online' : ''}`}>{initialOf(n)}</span>
                      <span className="flex-1">
                        <span className="conv-name">
                          {n.nickname || (n.uin ? `QQ ${n.uin}` : '未认领账号')}
                        </span>
                        <span className="row-sub" style={{ display: 'block' }}>
                          {n.uin ? `QQ ${n.uin}` : '—'} · PID {n.pid}
                          {n.port ? ` · :${n.port}` : ''}
                        </span>
                      </span>
                      <span className={st.dot} />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {/* 右：配置面板 */}
        <div className="config-pane">
          {!node ? (
            <div className="empty" style={{ height: 240 }}>
              <span className="empty-title">还没有选择节点</span>
              <span className="empty-hint">从左侧挑一个已注入的 QQ 实例</span>
            </div>
          ) : (
            <div className="page-col" style={{ gap: 20 }}>
              {/* 节点身份与实时状态 */}
              <div className="field-row" style={{ flexWrap: 'wrap', gap: 12 }}>
                <span className="avatar-lg">{initialOf(node)}</span>
                <div className="flex-1">
                  <div className="row-name-line">
                    <span className="truncate" style={{ fontSize: 14, fontWeight: 500, color: 'var(--ink)' }}>
                      {node.nickname || (node.uin ? `QQ ${node.uin}` : '未认领账号')}
                    </span>
                    <span className={statusOf(node).cls}>{statusOf(node).label}</span>
                  </div>
                  <div className="row-sub">{node.uin || '等待账号认领'}</div>
                </div>
                <div className="stat-strip">
                  <div>
                    <div className="metric-label">桥端口</div>
                    <div className="stat-strip-value">{node.port ? `127.0.0.1:${node.port}` : '—'}</div>
                  </div>
                  <div>
                    <div className="metric-label">正向 WS 客户端</div>
                    <div className="stat-strip-value">{node.clients}</div>
                  </div>
                  <div>
                    <div className="metric-label">进程 PID</div>
                    <div className="stat-strip-value">{node.pid}</div>
                  </div>
                </div>
              </div>

              {!canEdit && (
                <div className="warn-box">
                  该进程的账号尚未被桥认领，登录完成后这里会出现可编辑的配置项。
                </div>
              )}

              <div
                className="page-col"
                style={{ gap: 16, ...(canEdit ? {} : { pointerEvents: 'none', opacity: 0.4 }) }}
              >
                <FieldRow label="反向 WebSocket 推送" hint="桥主动连接机器人端">
                  <label className="field-row" style={{ fontSize: 12, color: 'var(--dim)' }}>
                    <mdui-switch
                      ref={switchRef}
                      onChange={() => {
                        const el = switchRef.current as unknown as { checked: boolean } | null
                        if (el) setForm({ ...form, reverseEnabled: el.checked })
                      }}
                    />
                    启用反向 WS（关闭后仅保留正向 HTTP / WS）
                  </label>
                </FieldRow>

                <FieldRow label="反向 WS 地址" hint="ws:// 或 wss://">
                  <input
                    className="field mono field-full"
                    value={form.reverseWsUrl}
                    disabled={!form.reverseEnabled}
                    placeholder="ws://127.0.0.1:6199/ws"
                    onChange={(e) => setForm({ ...form, reverseWsUrl: e.target.value })}
                  />
                </FieldRow>

                <div className="field-grid">
                  <FieldRow label="访问 Token" hint="留空则不校验">
                    <input
                      className="field mono field-full"
                      value={form.token}
                      placeholder="Bearer Token"
                      onChange={(e) => setForm({ ...form, token: e.target.value })}
                    />
                  </FieldRow>
                  <FieldRow label="心跳间隔" hint="秒，3 – 600">
                    <input
                      type="number"
                      min={3}
                      max={600}
                      className="field mono field-full"
                      value={sec}
                      onChange={(e) =>
                        setForm({ ...form, heartbeatMs: Math.max(3, Math.min(600, Number(e.target.value) || 3)) * 1000 })
                      }
                    />
                  </FieldRow>
                </div>

                <FieldRow label="合并转发中转账号" hint="QQ 号或 uid，可留空">
                  <input
                    className="field mono field-full"
                    value={form.forwardRelay || ''}
                    placeholder="如 1628979913：自定义内容节点先发到该私聊再撤回，避免污染目标会话"
                    onChange={(e) => setForm({ ...form, forwardRelay: e.target.value.trim() })}
                  />
                </FieldRow>

                <div className="field-row">
                  <mdui-button variant="filled" onClick={persist} disabled={saving || !canEdit} style={{ height: 32, padding: '0 16px' }}>
                    {saving ? '保存中…' : '保存配置'}
                  </mdui-button>
                  {notice && <span className="text-accent" style={{ fontSize: 11.5 }}>{notice}</span>}
                  {error && <span className="text-danger" style={{ fontSize: 11.5 }}>{error}</span>}
                </div>

                <p className="text-mute" style={{ fontSize: 10.5, lineHeight: 16 }}>
                  配置按 QQ 号保存在本地节点目录，注入启动时自动读取；反向 WS、Token 与心跳保存后热应用。
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </Section>
  )
}
