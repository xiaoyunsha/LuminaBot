import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Section from '../components/Section'
import { bridge, getNodes, type NodeInfo } from '../api'

// ---------- 类型 ----------

interface HelpAction {
  action: string
  desc?: string
  params?: Record<string, string>
}

interface HelpPayload {
  version?: string | number
  self_id?: number
  nickname?: string
  online?: boolean
  actions?: HelpAction[]
  notes?: string[]
}

type CategoryKey = 'all' | 'msg' | 'group' | 'friend' | 'query' | 'system'

const CATEGORIES: { key: CategoryKey; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'msg', label: '消息' },
  { key: 'group', label: '群管' },
  { key: 'friend', label: '好友' },
  { key: 'query', label: '查询' },
  { key: 'system', label: '系统' },
]

const PID_KEY = 'qqonebot.debug.pid'

// 高危写操作，执行前要求二次确认
const DANGER_RE = /(kick|ban|leave|destroy|delete_friend|delete_msg|del_buddy|approval_friend|set_friend_add_request)/i
const WRITE_RE = /^(set_|delete_|send_|poke|approve)/i

// ---------- 工具 ----------

function readPid(): number {
  try {
    return Number(localStorage.getItem(PID_KEY) || 0) || 0
  } catch {
    return 0
  }
}

function savePid(pid: number) {
  try {
    localStorage.setItem(PID_KEY, String(pid || 0))
  } catch {
    /* 隐私模式忽略 */
  }
}

function nodeLabel(n: NodeInfo): string {
  const name = n.nickname || (n.uin ? `QQ ${n.uin}` : '未认领账号')
  const port = n.port ? `:${n.port}` : ''
  return `${name} · PID ${n.pid}${port}`
}

function isCandidate(n: NodeInfo): boolean {
  return !!n.pid && !!(n.reachable || n.online || n.port)
}

function categoryOf(name: string): Exclude<CategoryKey, 'all'> {
  // 查询接口优先匹配，避免成员列表被写操作规则误分类
  if (/^(get_|fetch_|query_)|(_list|list)$|resolve|whoami|status|version/i.test(name)) return 'query'
  if (/msg|message|poke|read|recall|forward|send/i.test(name)) return 'msg'
  if (/group|kick|ban|shut|card|leave|destroy|member/i.test(name)) return 'group'
  if (/friend|buddy|like|user_add/i.test(name)) return 'friend'
  return 'system'
}

function defaultParamValue(key: string, hint: string): unknown {
  const k = key.toLowerCase()
  const h = hint || ''
  if (/bool|true\/false|是否|开关/i.test(h) || /^(enable|approve|accept|dismiss|block|refuse_forever|temp_block|both_del|is_dismiss|reject_add_request)$/.test(k)) {
    return false
  }
  if (/数组|列表|\[\]|多个/.test(h) || /(ids|user_ids|message)$/.test(k)) {
    if (k === 'user_ids') return []
    return ''
  }
  if (/秒|次数|时长|duration|count|times|ms$|num/i.test(h + k)) return 0
  return ''
}

function buildTemplate(a: HelpAction | undefined): string {
  if (!a || !a.params) return '{}'
  const obj: Record<string, unknown> = {}
  for (const [k, hint] of Object.entries(a.params)) {
    obj[k] = defaultParamValue(k, hint)
  }
  return JSON.stringify(obj, null, 2)
}

function responseKind(r: any): { cls: string; text: string } {
  if (!r) return { cls: 'chip chip-mute', text: '无回包' }
  if (r.status === 'offline') return { cls: 'chip chip-danger', text: '桥离线 / 超时' }
  const retcode = typeof r.retcode === 'number' ? r.retcode : undefined
  if (retcode === 0 || r.status === 'ok') return { cls: 'chip chip-accent', text: retcode != null ? `retcode ${retcode}` : '成功' }
  if (retcode != null) return { cls: 'chip chip-danger', text: `retcode ${retcode}` }
  return { cls: 'chip chip-warn', text: r.status || '未知' }
}

// ---------- 组件 ----------

export default function Debug() {
  const [nodes, setNodes] = useState<NodeInfo[]>([])
  const [loadingNodes, setLoadingNodes] = useState(true)
  const [pid, setPid] = useState<number>(() => readPid())

  const [help, setHelp] = useState<HelpPayload | null>(null)
  const [helpLoading, setHelpLoading] = useState(false)
  const [helpError, setHelpError] = useState('')

  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<CategoryKey>('all')
  const [activeName, setActiveName] = useState('')

  const [jsonText, setJsonText] = useState('{}')
  const [jsonError, setJsonError] = useState('')
  const [dangerAck, setDangerAck] = useState(false)
  const [executing, setExecuting] = useState(false)
  const [resp, setResp] = useState<any>(null)
  const [elapsedMs, setElapsedMs] = useState<number | null>(null)

  const reqSeq = useRef(0)
  const nodesRequesting = useRef(false)

  // 聚合探测可能慢于轮询间隔，用 ref 防止请求叠加
  const loadNodes = useCallback(async () => {
    if (nodesRequesting.current) return
    nodesRequesting.current = true
    try {
      const r = await getNodes()
      const list = Array.isArray(r?.nodes) ? r.nodes : []
      setNodes(list)
      setPid((cur) => {
        const candidates = list.filter(isCandidate)
        if (cur && candidates.some((n) => n.pid === cur)) return cur
        if (candidates.length === 1) return candidates[0].pid
        // 多实例时保留仍存在的旧选择，不自动切换
        if (cur && list.some((n) => n.pid === cur)) return cur
        return 0
      })
    } catch {
      // 保留旧列表
    } finally {
      nodesRequesting.current = false
      setLoadingNodes(false)
    }
  }, [])

  useEffect(() => {
    let timer: number | undefined
    const stop = () => {
      if (timer != null) window.clearInterval(timer)
      timer = undefined
    }
    const start = () => {
      stop()
      if (document.visibilityState !== 'visible') return
      void loadNodes()
      timer = window.setInterval(loadNodes, 5000)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') start()
      else stop()
    }
    start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [loadNodes])

  useEffect(() => {
    savePid(pid)
  }, [pid])

  const node = useMemo(() => nodes.find((n) => n.pid === pid) || null, [nodes, pid])
  const candidates = useMemo(() => nodes.filter(isCandidate), [nodes])

  // 不依赖节点轮询结果，避免在线状态刷新导致目录重复加载
  const loadHelp = useCallback(async (targetPid: number) => {
    const seq = ++reqSeq.current
    setHelpLoading(true)
    setHelpError('')
    try {
      const hr = await bridge('get_help', {}, targetPid, 20000)
      if (seq !== reqSeq.current) return
      if (hr?.status === 'offline') {
        setHelpError('桥无响应（离线或 RPC 超时），确认该实例已注入后重试。')
        return
      }
      const data: HelpPayload = hr?.data && typeof hr.data === 'object' ? hr.data : hr
      if (!data || !Array.isArray(data.actions)) {
        setHelpError('未取到动作目录（get_help 返回格式异常）。')
        setResp(hr)
        return
      }
      setHelp(data)
    } catch (e: any) {
      if (seq === reqSeq.current) setHelpError(e?.message || '拉取动作目录失败')
    } finally {
      if (seq === reqSeq.current) setHelpLoading(false)
    }
  }, [])

  // 仅切换 PID 时重置目录；手动刷新保留旧内容，避免闪空
  useEffect(() => {
    if (!pid) {
      setHelp(null)
      setHelpError('')
      setActiveName('')
      return
    }
    setHelp(null)
    setHelpError('')
    setActiveName('')
    setResp(null)
    setElapsedMs(null)
    loadHelp(pid)
  }, [pid, loadHelp])

  const catalogActions = useMemo<HelpAction[]>(() => help?.actions || [], [help])

  const actions = useMemo(() => {
    const q = query.trim().toLowerCase()
    return catalogActions.filter((a) => {
      if (category !== 'all' && categoryOf(a.action) !== category) return false
      if (!q) return true
      return a.action.toLowerCase().includes(q)
        || (a.desc || '').toLowerCase().includes(q)
    })
  }, [catalogActions, query, category])

  const active = useMemo(
    () => catalogActions.find((a) => a.action === activeName) || null,
    [catalogActions, activeName],
  )

  useEffect(() => {
    if (active) {
      setJsonText(buildTemplate(active))
      setJsonError('')
      setDangerAck(false)
      setResp(null)
      setElapsedMs(null)
    }
  }, [activeName]) // eslint-disable-line react-hooks/exhaustive-deps

  const selectAction = (name: string) => setActiveName(name)

  const danger = !!active && DANGER_RE.test(active.action)
  const write = !!active && WRITE_RE.test(active.action)
  const canExecute = !!active && !executing && (!danger || dangerAck)

  const formatJson = () => {
    try {
      setJsonText(JSON.stringify(JSON.parse(jsonText || '{}'), null, 2))
      setJsonError('')
    } catch (e: any) {
      setJsonError('JSON 格式错误：' + (e?.message || e))
    }
  }

  const execute = async () => {
    if (!active || !pid || executing) return
    let params: Record<string, unknown>
    try {
      params = JSON.parse(jsonText || '{}')
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('参数必须是 JSON 对象')
      }
      setJsonError('')
    } catch (e: any) {
      setJsonError('JSON 格式错误：' + (e?.message || e))
      return
    }
    setExecuting(true)
    setResp(null)
    setElapsedMs(null)
    const t0 = performance.now()
    try {
      const r = await bridge(active.action, params, pid, 30000)
      setElapsedMs(Math.round(performance.now() - t0))
      setResp(r)
    } catch (e: any) {
      setElapsedMs(Math.round(performance.now() - t0))
      setResp({ status: 'error', error: e?.message || String(e) })
    } finally {
      setExecuting(false)
    }
  }

  const kind = responseKind(resp)
  const paramEntries = active?.params ? Object.entries(active.params) : []

  return (
    <Section
      title="接口调试"
      desc="当前桥运行 LuminaBot 原生 OneBot 接口，以下为桥实际注册的全部动作。"
      actions={
        pid ? (
          <button type="button" className="field debug-refresh-btn" onClick={() => loadHelp(pid)} disabled={helpLoading}>
            {helpLoading ? '刷新中…' : '刷新目录'}
          </button>
        ) : undefined
      }
    >
      {/* 实例选择条 */}
      <div className="debug-instance-bar">
        {loadingNodes ? (
          <span className="chip chip-mute">枚举实例…</span>
        ) : candidates.length === 0 ? (
          <span className="chip chip-warn">没有已注入且在线的 QQ 实例</span>
        ) : candidates.length === 1 ? (
          <span className="chip chip-accent">{nodeLabel(candidates[0])}</span>
        ) : (
          <label className="debug-select-wrap">
            <span className="field-hint">选择实例</span>
            <select className="field debug-select" value={pid} onChange={(e) => setPid(Number(e.target.value))}>
              <option value={0}>请选择要调试的实例（{candidates.length}）</option>
              {candidates.map((n) => (
                <option key={n.pid} value={n.pid}>
                  {nodeLabel(n)}
                </option>
              ))}
            </select>
          </label>
        )}

        {node && (
          <span className={node.online ? 'chip chip-accent' : 'chip chip-warn'}>
            {node.online ? '在线' : node.reachable ? '等待登录' : '桥离线'}
          </span>
        )}
        <span className="chip chip-brand">LuminaBot 原生 OneBot</span>
        {help?.self_id ? <span className="chip chip-mute">self_id {help.self_id}</span> : null}
      </div>

      {!pid ? (
        <div className="empty" style={{ height: 260 }}>
          <span className="empty-title">{candidates.length ? '请选择一个 QQ 实例' : '暂无可调试的实例'}</span>
          <span className="empty-hint">
            {candidates.length
              ? '检测到多个已注入实例，选择后自动拉取接口目录'
              : '先在「进程注入」页注入 QQ，或确认桥端口文件存在后刷新'}
          </span>
        </div>
      ) : helpLoading && !help ? (
        <div className="loading" style={{ padding: 48 }}>
          <mdui-circular-progress />
          正在拉取接口目录…
        </div>
      ) : helpError ? (
        <div className="debug-error-pane">
          <div className="warn-box">{helpError}</div>
          <div className="field-row" style={{ marginTop: 12 }}>
            <mdui-button variant="filled" onClick={() => loadHelp(pid)}>重试</mdui-button>
          </div>
        </div>
      ) : (
        <div className="split-cols two debug-split">
          {/* 左：动作目录 */}
          <div className="conv-list debug-action-list">
            <div className="debug-filter">
              <input
                className="field"
                placeholder="搜索动作名 / 说明"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div className="debug-cats">
                {CATEGORIES.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    className={`debug-cat ${category === c.key ? 'active' : ''}`}
                    onClick={() => setCategory(c.key)}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>
            <ul className="row-list">
              {actions.length === 0 ? (
                <div className="empty" style={{ padding: 24 }}>
                  <span className="empty-hint">没有匹配的接口</span>
                </div>
              ) : (
                actions.map((a) => (
                  <li key={a.action}>
                    <button
                      type="button"
                      onClick={() => selectAction(a.action)}
                      aria-current={activeName === a.action ? 'true' : undefined}
                      className={`conv-row debug-action-row ${activeName === a.action ? 'active' : ''}`}
                    >
                      <span className="flex-1">
                        <span className="conv-name mono debug-action-name">{a.action}</span>
                        {a.desc && <span className="row-sub debug-action-desc">{a.desc}</span>}
                      </span>
                      <span className="debug-row-tags">
                        {DANGER_RE.test(a.action) && (
                          <span className="chip chip-danger debug-mini-tag">高危</span>
                        )}
                        {!DANGER_RE.test(a.action) && WRITE_RE.test(a.action) && (
                          <span className="chip chip-warn debug-mini-tag">写</span>
                        )}
                      </span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          </div>

          {/* 右：执行器 */}
          <div className="config-pane debug-exec-pane">
            {!active ? (
              <div className="empty" style={{ height: 260 }}>
                <span className="empty-title">选择左侧接口开始调试</span>
                <span className="empty-hint">参数以 JSON 填写，执行结果与耗时显示在这里</span>
              </div>
            ) : (
              <div className="page-col" style={{ gap: 14 }}>
                <div>
                  <div className="debug-exec-title mono">{active.action}</div>
                  {active.desc && <div className="row-sub" style={{ marginTop: 4 }}>{active.desc}</div>}
                </div>

                {paramEntries.length > 0 && (
                  <div className="debug-param-hints">
                    {paramEntries.map(([k, hint]) => (
                      <div key={k} className="debug-param-line">
                        <code>{k}</code>
                        <span>{hint || '—'}</span>
                      </div>
                    ))}
                  </div>
                )}

                <label className="field-label-block">
                  <span className="field-label-head">
                    <span className="field-label">请求参数 JSON</span>
                    <button type="button" className="debug-link-btn" onClick={formatJson}>格式化</button>
                  </span>
                  <textarea
                    className="field mono debug-json"
                    spellCheck={false}
                    value={jsonText}
                    onChange={(e) => setJsonText(e.target.value)}
                  />
                </label>
                {jsonError && <div className="text-danger" style={{ fontSize: 11.5 }}>{jsonError}</div>}

                {write && (
                  <div className={danger ? 'warn-box debug-danger-box' : 'debug-write-note'}>
                    {danger ? (
                      <label className="debug-confirm">
                        <input
                          type="checkbox"
                          checked={dangerAck}
                          onChange={(e) => setDangerAck(e.target.checked)}
                        />
                        <span>
                          这是真实写操作（{active.action}），可能影响群成员 / 好友关系且难以撤销。我确认在当前登录账号上执行。
                        </span>
                      </label>
                    ) : (
                      <span>写操作将真实发送到 QQ；请确认参数无误后执行。</span>
                    )}
                  </div>
                )}

                <div className="field-row">
                  <mdui-button variant="filled" onClick={execute} disabled={!canExecute}>
                    {executing ? '执行中…' : '执行请求'}
                  </mdui-button>
                  {danger && !dangerAck && (
                    <span className="text-mute" style={{ fontSize: 11.5 }}>勾选确认后才能执行高危操作</span>
                  )}
                  {elapsedMs != null && (
                    <span className="chip chip-mute">耗时 {elapsedMs} ms</span>
                  )}
                  {resp && <span className={kind.cls}>{kind.text}</span>}
                </div>

                {resp && (
                  <label className="field-label-block">
                    <span className="field-label-head">
                      <span className="field-label">响应</span>
                    </span>
                    <pre className="debug-response mono">{JSON.stringify(resp, null, 2)}</pre>
                  </label>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Section>
  )
}
