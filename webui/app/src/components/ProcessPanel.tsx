import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import Section from './Section'
import { getProcesses, getNodes, launchQq, inject, reinject, bridge, type QqProcess, type NodeInfo, type LoginAccount, type LoginMethod } from '../api'
import { readCache, writeCache } from '../cache'

function RefreshIcon() {
  return (
    <svg {...({ slot: 'icon' } as Record<string, string>)} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" width="15" height="15">
      <path d="M20 11a8 8 0 0 0-13.6-5.2M4 13a8 8 0 0 0 13.6 5.2" />
      <path d="M4 5v5h5M20 19v-5h-5" />
    </svg>
  )
}

type LaunchMode = 'headed' | 'headless'

const MODES: { key: LaunchMode; title: string; desc: string }[] = [
  { key: 'headed', title: '有头', desc: '正常显示 QQ 主窗口，注入后可在桌面看到界面' },
  { key: 'headless', title: '无头（测试版）', desc: '拉起前前置注入，隐藏主窗口、任务栏与托盘，后台常驻' },
]

const LOGIN_METHODS: { key: LoginMethod; title: string; desc: string }[] = [
  { key: 'qr', title: '扫码登录', desc: '桥起来后自动生成二维码，手机 QQ 扫码确认' },
  { key: 'quick', title: '快捷登录', desc: '本机历史凭证自动续接；唯一账号自动登，多账号列出待选' },
  { key: 'password', title: '账号密码登录', desc: '桥起来后自动提交账号密码；需验证码或新设备验证时回退扫码' },
]

function phaseText(phase: string): string {
  switch (phase) {
    case 'waiting_qrcode': return '等待扫码'
    case 'scanned': return '已扫码，待手机确认'
    case 'choose_account': return '选择快捷账号'
    case 'quick_logging': return '快捷登录中'
    case 'password_logging': return '密码登录中'
    case 'succeed': return '登录成功'
    case 'failed': return '登录失败或二维码过期'
    default: return '登录未开始'
  }
}

function qrDataUrl(qr: any): string {
  const info = qr && qr.qrcodeInfo
  return (info && info.pngBase64QrcodeData) || ''
}

function describeLoginResult(action: string, data: any): string {
  const res = data && data.result
  const payload = res && res.payload
  const code = payload && payload.result
  const err = payload && payload.loginErrorInfo && payload.loginErrorInfo.errMsg
  if (action === 'refresh_qr') return '已请求刷新二维码'
  if (code === '0' || code === 0) return action === 'quick_login' ? '快捷登录请求已提交' : '密码登录请求已提交'
  if (code === '140022008') return '需要验证码（proofWater 链路未接入），请改用扫码或快捷登录'
  if (code === '140022010' || code === '140022011') return '新设备/异常设备需扫码验证，已转回扫码流程'
  return err ? `失败：${err}` : `返回码 ${code ?? '—'}`
}

function LoginCard({
  node,
  onBusy,
  onReload,
}: {
  node: NodeInfo
  onBusy: (busy: boolean) => void
  onReload: () => void
}) {
  const [accountUin, setAccountUin] = useState(node.uin || '')
  const [password, setPassword] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const qrUrl = qrDataUrl(node.qr)

  // 有头模式直接在 QQ 窗口内登录，面板不展示扫码 / 快捷账号 / 密码表单等登录方式区
  if (node.headless === false) return null

  const run = async (action: string, params: Record<string, unknown>) => {
    onBusy(true); setBusy(true); setNotice('')
    try {
      const r = await bridge(action, params, node.pid)
      setNotice(describeLoginResult(action, r && r.data))
      onReload()
    } catch (e) {
      setNotice('调用失败：' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBusy(false); onBusy(false)
    }
  }

  const submitPassword = () => {
    if (!accountUin.trim() || !password) {
      setNotice('请填写账号和密码')
      return
    }
    run('password_login', { uin: accountUin.trim(), password })
  }

  return (
    <div className="inset-panel" style={{ marginTop: 10, padding: '14px 16px' }}>
      <div className="row-name-line" style={{ marginBottom: 10 }}>
        <span className="metric-label">登录方式</span>
        <span className="chip chip-warn">{phaseText(node.phase)}</span>
      </div>

      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <div style={{ flex: '0 0 auto', textAlign: 'center' }}>
          {qrUrl ? (
            <img src={qrUrl} alt="登录二维码" style={{ width: 148, height: 148, borderRadius: 12, background: '#fff' }} />
          ) : (
            <div className="empty" style={{ width: 148, height: 148 }}>
              <span className="empty-hint">等待出码</span>
            </div>
          )}
          <div style={{ marginTop: 8, display: 'flex', gap: 8, justifyContent: 'center' }}>
            <mdui-button variant="outlined" disabled={busy} onClick={() => run('refresh_qr', {})}>
              刷新二维码
            </mdui-button>
          </div>
        </div>

        <div style={{ flex: '1 1 220px', minWidth: 220 }}>
          {node.loginAccounts.length > 0 && (
            <>
              <div className="metric-label" style={{ marginBottom: 6 }}>快捷登录（本机凭证）</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
                {node.loginAccounts.map((acc: LoginAccount) => (
                  <div key={acc.uin} className="row-item" style={{ padding: '8px 10px' }}>
                    <span className="avatar-md">{(acc.nick || acc.uin).match(/[A-Za-z0-9]/)?.[0]?.toUpperCase() || 'Q'}</span>
                    <div className="row-main">
                      <div className="row-name-line">
                        <span className="truncate" style={{ fontSize: 12.5, color: 'var(--ink)' }}>{acc.nick || acc.uin}</span>
                        <span className="row-sub">{acc.displayAccount || acc.uin}</span>
                      </div>
                    </div>
                    <mdui-button variant="outlined" disabled={busy} onClick={() => run('quick_login', { uin: acc.uin })}>
                      登录
                    </mdui-button>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="metric-label" style={{ marginBottom: 6 }}>账号密码登录</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              className="field mono"
              style={{ flex: '1 1 120px', minWidth: 120 }}
              placeholder="QQ 号"
              value={accountUin}
              onChange={(e) => setAccountUin(e.target.value)}
              inputMode="numeric"
            />
            <input
              className="field mono"
              style={{ flex: '1 1 120px', minWidth: 120 }}
              type="password"
              placeholder="密码"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') submitPassword() }}
            />
            <mdui-button variant="filled" disabled={busy} onClick={submitPassword}>
              {busy ? '提交中' : '登录'}
            </mdui-button>
          </div>

          {notice && (
            <div className="row-sub" style={{ marginTop: 10, color: 'var(--dim)' }}>{notice}</div>
          )}
        </div>
      </div>
    </div>
  )
}

export default function ProcessPanel({
  onBusyChange,
}: {
  onBusyChange?: (busy: boolean) => void
}) {
  const [procs, setProcs] = useState<QqProcess[]>(() => readCache<QqProcess>('processes.v1'))
  const [nodes, setNodes] = useState<NodeInfo[]>(() => readCache<NodeInfo>('nodes.v1'))
  const [loading, setLoading] = useState(() => readCache<QqProcess>('processes.v1').length === 0)
  const [refreshing, setRefreshing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState<number | null>(null)
  const [result, setResult] = useState('')
  const [mode, setMode] = useState<LaunchMode>('headless')
  const [loginMethod, setLoginMethod] = useState<LoginMethod>('qr')
  const [pwdUin, setPwdUin] = useState('')
  const [pwd, setPwd] = useState('')
  const [dialogOpen, setDialogOpen] = useState(false)
  const dialogRef = useRef<any>(null)

  const reportBusy = (v: boolean) => {
    setBusy(v)
    onBusyChange?.(v)
  }

  const load = useCallback(async () => {
    try {
      const [pr, nd] = await Promise.all([getProcesses(), getNodes()])
      const pl = Array.isArray(pr?.processes) ? pr.processes : []
      // 只保留仍在进程列表里的节点，剔除上次在线、进程已退出的孤儿缓存
      const alivePids = new Set(pl.map((p) => p.pid))
      const nl = (Array.isArray(nd?.nodes) ? nd.nodes : []).filter((n) => alivePids.has(n.pid))
      setProcs(pl)
      setNodes(nl)
      writeCache('processes.v1', pl)
      writeCache('nodes.v1', nl)
    } catch {
      // 枚举接口慢或暂时不可用时沿用现有展示，不把未接入进程误标成已接入
    } finally {
      setLoading(false)
    }
  }, [])

  const refresh = async () => {
    setRefreshing(true)
    try {
      await load()
    } finally {
      setRefreshing(false)
    }
  }

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    const onClosed = () => setDialogOpen(false)
    el.addEventListener('closed', onClosed)
    return () => el.removeEventListener('closed', onClosed)
  }, [])

  const onLaunch = async (m: LaunchMode) => {
    reportBusy(true)
    const opts = m === 'headless'
      ? {
          loginMethod,
          ...(loginMethod === 'password' ? { uin: pwdUin.trim(), password: pwd } : {}),
        }
      : {}
    await launchQq(m, opts)
    setTimeout(load, 1600)
    reportBusy(false)
  }

  const run = async (pid: number, fn: (pid: number) => Promise<any>) => {
    reportBusy(true)
    setTarget(pid)
    setResult('')
    const r = await fn(pid)
    setResult((r?.stdout || '').trim() + (r?.stderr ? '\n' + r.stderr.trim() : ''))
    reportBusy(false)
    setTarget(null)
    load()
  }

  return (
    <Section
      title="进程注入"
      desc="注入后已登录账号自动接入 OneBot；单进程只加载一个 DLL，改脚本需重载该实例。"
      progress={refreshing}
      actions={
        <>
          <mdui-button variant="outlined" onClick={refresh} disabled={busy || refreshing} aria-label="刷新进程列表">
            <RefreshIcon />
            刷新
          </mdui-button>
          <mdui-button variant="filled" onClick={() => { setMode('headless'); setLoginMethod('qr'); setPwdUin(''); setPwd(''); setDialogOpen(true); }} disabled={busy}>
            启动 QQ
          </mdui-button>
        </>
      }
    >
      {loading ? (
        <div className="loading">
          <mdui-circular-progress />
          枚举进程中…
        </div>
      ) : procs.length === 0 ? (
        <div className="empty">
          <span className="empty-title">未检测到运行中的 QQ 主进程</span>
          <span className="empty-hint">点「启动 QQ」，登录完成后再注入</span>
        </div>
      ) : (
        <div>
          <div className="list-head">
            <span style={{ width: 24 }} />
            <span className="flex-1">账号</span>
            <span className="row-col" style={{ width: 72 }}>PID</span>
            <span className="row-col" style={{ width: 56 }}>运行</span>
            <span className="row-col" style={{ width: 130 }}>操作</span>
          </div>
          <ul className="row-list">
            {procs.map((p) => {
              const node = nodes.find((n) => n.pid === p.pid)
              const uin = node?.uin || p.uin || ''
              // 是否接入只认桥节点状态，不用全局账号/在线状态回退，避免旧状态残留误标
              const live = !!node?.online
              const reachable = !!node?.reachable
              const name = node?.nickname || (uin ? `QQ ${uin}` : '未匹配账号')
              const badge = live
                ? { text: '已接入', cls: 'chip chip-accent' }
                : reachable
                  ? { text: '等待登录', cls: 'chip chip-warn' }
                  : uin
                    ? { text: '可注入', cls: 'chip chip-mute' }
                    : { text: '未知账号', cls: 'chip chip-mute' }
              return (
                <Fragment key={p.pid}>
                  <li className="row-item">
                    <span className={`avatar-md ${live ? 'online' : ''}`}>
                      {(name.match(/[A-Za-z0-9]/)?.[0] || 'Q').toUpperCase()}
                    </span>

                    <div className="row-main">
                      <div className="row-name-line">
                        <span className="truncate" style={{ fontSize: 12.5, color: 'var(--ink)' }}>{name}</span>
                        <span className={badge.cls}>{badge.text}</span>
                      </div>
                      <div className="row-sub">
                        PID {p.pid} · QQ {uin || '—'} · {p.started ? new Date(p.started).toLocaleTimeString() : '—'}
                      </div>
                    </div>

                    <span className="row-col" style={{ width: 72 }}>{p.pid}</span>
                    <span className="row-col" style={{ width: 56 }}>
                      {live ? '在线' : uin ? '待注入' : '—'}
                    </span>

                    <div className="row-actions" style={{ width: 130 }}>
                      <mdui-button
                        variant="filled"
                        onClick={() => run(p.pid, inject)}
                        disabled={busy && target !== p.pid}
                        title={p.cmd}
                      >
                        {busy && target === p.pid ? '注入中' : '注入'}
                      </mdui-button>
                      <mdui-button
                        variant="outlined"
                        onClick={() => run(p.pid, reinject)}
                        disabled={busy && target !== p.pid}
                        title="先卸载旧 DLL 再重新注入，更新桥脚本无需重启 QQ"
                      >
                        {busy && target === p.pid ? '重载中' : '重载'}
                      </mdui-button>
                    </div>
                  </li>
                  {reachable && !live && node && node.headless !== false && (
                    <LoginCard node={node} onBusy={reportBusy} onReload={load} />
                  )}
                </Fragment>
              )
            })}
          </ul>
        </div>
      )}

      {result && (
        <div className="inset-panel" style={{ borderTop: '1px solid var(--line)', padding: '12px 16px' }}>
          <div className="metric-label" style={{ marginBottom: 6 }}>注入输出</div>
          <pre className="mono" style={{ maxHeight: 224, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 11, lineHeight: 1.7, color: 'var(--dim)' }}>
            {result}
          </pre>
        </div>
      )}

      <mdui-dialog
        ref={dialogRef}
        open={dialogOpen}
        headline="启动 QQ"
        description="选择启动方式；无头模式在拉起前完成注入，并隐藏主窗口、任务栏与托盘"
        closeOnEsc
        closeOnOverlayClick
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '2px 0' }}>
          {MODES.map((m) => {
            const active = mode === m.key
            return (
              <button
                key={m.key}
                onClick={() => setMode(m.key)}
                style={{
                  border: `1px solid ${active ? 'var(--primary, #6750a4)' : 'var(--line, rgba(127,127,127,.3))'}`,
                  background: active ? 'var(--primary-container, rgba(103,80,164,.12))' : 'transparent',
                  borderRadius: 14,
                  padding: '12px 14px',
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                <div style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--ink)', marginBottom: 3 }}>{m.title}</div>
                <div style={{ fontSize: 11.5, color: 'var(--dim)', lineHeight: 1.6 }}>{m.desc}</div>
              </button>
            )
          })}

          {mode === 'headless' && (
            <>
              <div className="metric-label" style={{ marginTop: 4 }}>登录方式</div>
              {LOGIN_METHODS.map((lm) => {
                const active = loginMethod === lm.key
                return (
                  <button
                    key={lm.key}
                    onClick={() => setLoginMethod(lm.key)}
                    style={{
                      border: `1px solid ${active ? 'var(--primary, #6750a4)' : 'var(--line, rgba(127,127,127,.3))'}`,
                      background: active ? 'var(--primary-container, rgba(103,80,164,.12))' : 'transparent',
                      borderRadius: 14,
                      padding: '12px 14px',
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--ink)', marginBottom: 3 }}>{lm.title}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--dim)', lineHeight: 1.6 }}>{lm.desc}</div>
                  </button>
                )
              })}
              {loginMethod === 'password' && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    className="field mono"
                    style={{ flex: '1 1 120px', minWidth: 120 }}
                    placeholder="QQ 号"
                    value={pwdUin}
                    onChange={(e) => setPwdUin(e.target.value)}
                    inputMode="numeric"
                  />
                  <input
                    className="field mono"
                    style={{ flex: '1 1 120px', minWidth: 120 }}
                    type="password"
                    placeholder="密码"
                    value={pwd}
                    onChange={(e) => setPwd(e.target.value)}
                  />
                </div>
              )}
            </>
          )}
        </div>
        <div slot="action" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <mdui-button variant="text" onClick={() => setDialogOpen(false)}>取消</mdui-button>
          <mdui-button
            variant="filled"
            disabled={busy || (mode === 'headless' && loginMethod === 'password' && (!pwdUin.trim() || !pwd))}
            onClick={() => { setDialogOpen(false); onLaunch(mode) }}
          >启动</mdui-button>
        </div>
      </mdui-dialog>
    </Section>
  )
}
