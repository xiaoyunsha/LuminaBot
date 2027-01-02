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
const WRITE_RE = /^(set_|delete_|send_|forward_|poke|approve)/i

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

type QuickValue = string | boolean
type QuickValues = Record<string, QuickValue>
type QuickWidget = 'text' | 'number' | 'textarea' | 'boolean' | 'select'

interface QuickField {
  key: string
  label: string
  hint?: string
  placeholder?: string
  widget?: QuickWidget
  wide?: boolean
  virtual?: boolean
  required?: boolean | ((values: QuickValues) => boolean)
  options?: { value: string; label: string }[]
  visible?: (values: QuickValues) => boolean
}

const FIELD_LABELS: Record<string, string> = {
  group_id: '群聊',
  groupId: '群聊',
  user_id: 'QQ',
  target_id: '目标 QQ',
  operator_id: '操作者 QQ',
  message: '消息内容',
  auto_escape: '按纯文本发送',
  duration: '时长',
  count: '数量',
  times: '次数',
  approve: '是否同意',
  reason: '理由',
  remark: '备注',
  card: '群名片',
  title: '头衔',
  message_type: '消息类型',
  message_ids: '消息 ID 列表',
  message_id: '消息 ID',
  src_group_id: '来源群聊',
}

const FIELD_PLACEHOLDERS: Record<string, string> = {
  group_id: '请输入群号',
  groupId: '请输入群号',
  user_id: '请输入 QQ 号',
  target_id: '请输入目标 QQ 号',
  message: '请输入文本内容',
  reason: '可选填写附言或理由',
  remark: '请输入备注',
  card: '请输入群名片',
  title: '请输入头衔',
  message_ids: '每行一个消息 ID（message_id）',
  message_id: '请输入要转发的消息 ID',
  src_group_id: '可选：消息原本所在群号',
}

function fieldLabel(key: string): string {
  const base = FIELD_LABELS[key]
  return base ? `${base}（${key}）` : key
}

function isOptionalHint(hint: string): boolean {
  return /可选|省略|留空|可不|默认|optional/i.test(hint || '')
}

function widgetForField(key: string, hint: string): QuickWidget {
  const k = key.toLowerCase()
  const h = hint || ''
  if (/bool|true\/false|是否|开关/i.test(h) || /^(enable|approve|accept|dismiss|block|refuse_forever|temp_block|both_del|is_dismiss|reject_add_request|auto_escape)$/.test(k)) {
    return 'boolean'
  }
  if (k === 'message' || /文本|内容|多行|消息段/.test(h)) return 'textarea'
  if (/秒|次数|时长|duration|count|times|num|数量/.test(h + k)) return 'number'
  return 'text'
}

function pokeFields(kind: 'group' | 'friend' | 'auto'): QuickField[] {
  const groupField: QuickField = {
    key: 'group_id',
    label: fieldLabel('group_id'),
    hint: '群戳一戳需要填写群号',
    placeholder: FIELD_PLACEHOLDERS.group_id,
    required: true,
  }
  const userField: QuickField = {
    key: 'user_id',
    label: fieldLabel('user_id'),
    hint: '被戳成员的 QQ 号，也支持桥可识别的 uid',
    placeholder: FIELD_PLACEHOLDERS.user_id,
    required: true,
  }

  if (kind === 'group') return [groupField, userField]
  if (kind === 'friend') return [userField]

  return [
    {
      key: '__scene',
      label: '戳一戳场景',
      widget: 'select',
      virtual: true,
      options: [
        { value: 'group', label: '群戳一戳' },
        { value: 'private', label: '私聊戳一戳' },
      ],
    },
    {
      ...groupField,
      required: (values) => values.__scene !== 'private',
      visible: (values) => values.__scene !== 'private',
    },
    userField,
  ]
}

function forwardFields(kind: 'group' | 'friend' | 'auto', single: boolean): QuickField[] {
  const groupField: QuickField = {
    key: 'group_id',
    label: fieldLabel('group_id'),
    hint: '合并转发到的目标群',
    placeholder: FIELD_PLACEHOLDERS.group_id,
  }
  const userField: QuickField = {
    key: 'user_id',
    label: fieldLabel('user_id'),
    hint: '合并转发到的目标好友 QQ',
    placeholder: FIELD_PLACEHOLDERS.user_id,
  }
  const idField: QuickField = single
    ? {
        key: 'message_id',
        label: fieldLabel('message_id'),
        hint: '要转发的单条消息 message_id',
        placeholder: FIELD_PLACEHOLDERS.message_id,
        wide: true,
      }
    : {
        key: 'message_ids',
        label: fieldLabel('message_ids'),
        hint: '要合并进聊天记录的消息 ID，每行一个（引用本机真实消息）；与下方自定义节点二选一',
        widget: 'textarea',
        placeholder: FIELD_PLACEHOLDERS.message_ids,
        wide: true,
        required: (values) => !String(values['messages'] || '').trim(),
      }
  // 自定义内容节点（手写合并聊天记录）：JSON 数组字符串，后端 fwdMessagesOf 会解析并走「中转记录」链路
  const customField: QuickField = {
    key: 'messages',
    label: '自定义内容节点 JSON（可选，与消息 ID 二选一）',
    hint: '可选：手写聊天记录节点 JSON 数组，与消息 ID 二选一；昵称/QQ 号仅占位，展示为当前登录账号',
    placeholder: '[{"type":"node","data":{"name":"昵称","uin":"123456","content":"文本或消息段数组"}}]',
    widget: 'textarea',
    wide: true,
  }
  const srcField: QuickField = {
    key: 'src_group_id',
    label: fieldLabel('src_group_id'),
    hint: '消息原本所在群号；跨群合并转发时填写，不填则按本地缓存推断，否则默认目标群',
    placeholder: FIELD_PLACEHOLDERS.src_group_id,
  }

  if (kind === 'group') {
    return single
      ? [{ ...groupField, required: true }, { ...idField, required: true }, srcField]
      : [{ ...groupField, required: true }, idField, customField, srcField]
  }
  if (kind === 'friend') {
    return single
      ? [{ ...userField, required: true }, { ...idField, required: true }, srcField]
      : [{ ...userField, required: true }, idField, customField, srcField]
  }
  return [
    {
      key: '__scene',
      label: '合并转发场景',
      widget: 'select',
      virtual: true,
      options: [
        { value: 'group', label: '发到群聊' },
        { value: 'private', label: '发到私聊' },
      ],
    },
    {
      ...groupField,
      required: (values) => values.__scene !== 'private',
      visible: (values) => values.__scene !== 'private',
    },
    {
      ...userField,
      required: (values) => values.__scene === 'private',
      visible: (values) => values.__scene === 'private',
    },
    idField,
    customField,
    { ...srcField, visible: (_values) => true },
  ]
}

function getQuickFields(action: HelpAction | null): QuickField[] | null {
  if (!action) return null
  const name = action.action.toLowerCase()

  if (name === 'group_poke') return pokeFields('group')
  if (name === 'friend_poke') return pokeFields('friend')
  if (name === 'poke' || name === 'send_poke') return pokeFields('auto')

  if (name === 'send_group_forward_msg') return forwardFields('group', false)
  if (name === 'send_private_forward_msg') return forwardFields('friend', false)
  if (name === 'send_forward_msg') return forwardFields('auto', false)
  if (name === 'forward_group_single_msg') return forwardFields('group', true)
  if (name === 'forward_friend_single_msg') return forwardFields('friend', true)

  if (name === 'send_group_msg') {
    return [
      {
        key: 'group_id',
        label: fieldLabel('group_id'),
        placeholder: FIELD_PLACEHOLDERS.group_id,
        required: true,
      },
      {
        key: 'message',
        label: fieldLabel('message'),
        widget: 'textarea',
        placeholder: FIELD_PLACEHOLDERS.message,
        required: true,
        wide: true,
      },
    ]
  }

  if (name === 'send_private_msg') {
    return [
      {
        key: 'user_id',
        label: fieldLabel('user_id'),
        placeholder: FIELD_PLACEHOLDERS.user_id,
        required: true,
      },
      {
        key: 'message',
        label: fieldLabel('message'),
        widget: 'textarea',
        placeholder: FIELD_PLACEHOLDERS.message,
        required: true,
        wide: true,
      },
    ]
  }

  const entries = Object.entries(action.params || {})
  if (entries.length > 6) return null
  // 数组、嵌套对象等结构仍使用 JSON 模式，避免表单表达不完整。
  if (entries.some(([key, hint]) => {
    const widget = widgetForField(key, hint)
    return widget !== 'textarea' && /数组|列表|\[\]|对象|json|array|object/i.test(hint || '')
  })) {
    return null
  }

  return entries.map(([key, hint]) => {
    const widget = widgetForField(key, hint)
    return {
      key,
      label: fieldLabel(key),
      hint,
      widget,
      wide: widget === 'textarea',
      required: widget !== 'boolean' && !isOptionalHint(hint),
      placeholder: FIELD_PLACEHOLDERS[key],
    }
  })
}

function valuesFromParams(fields: QuickField[], params: Record<string, unknown>): QuickValues {
  const values: QuickValues = {}
  for (const field of fields) {
    if (field.virtual) continue
    const value = params?.[field.key]
    if (field.widget === 'boolean') {
      values[field.key] = value === true || value === 'true'
    } else if (value == null) {
      values[field.key] = ''
    } else if (typeof value === 'object') {
      values[field.key] = JSON.stringify(value)
    } else {
      values[field.key] = String(value)
    }
  }
  if (fields.some((f) => f.key === '__scene')) {
    values.__scene = params.group_id || params.groupId ? 'group' : 'private'
  }
  return values
}

function initialQuickValues(action: HelpAction, fields: QuickField[], jsonText: string): QuickValues {
  let params: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(jsonText)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed
  } catch {
    params = {}
  }
  const values = valuesFromParams(fields, params)
  if (fields.some((f) => f.key === '__scene')) {
    values.__scene = /friend|private/.test(action.action.toLowerCase()) ? 'private' : 'group'
  }
  return values
}

function paramsFromForm(
  fields: QuickField[],
  values: QuickValues,
  validate: boolean,
): { params?: Record<string, unknown>; error?: string } {
  const params: Record<string, unknown> = {}

  for (const field of fields) {
    if (field.virtual) continue
    if (field.visible && !field.visible(values)) continue

    const required = typeof field.required === 'function' ? field.required(values) : !!field.required

    if (field.widget === 'boolean') {
      params[field.key] = values[field.key] === true
      continue
    }

    const raw = values[field.key]
    const text = raw == null ? '' : String(raw).trim()
    if (!text) {
      if (validate && required) return { error: `请填写${field.label}` }
      continue
    }

    if (field.widget === 'number') {
      const numberValue = Number(text)
      if (!Number.isFinite(numberValue)) return { error: `${field.label}必须是数字` }
      params[field.key] = numberValue
    } else {
      params[field.key] = text
    }
  }

  return { params }
}

function errorTextFrom(value: unknown): string {
  if (!value) return ''
  if (typeof value === 'string') return value.split('\n')[0].trim()
  if (typeof value === 'object') {
    const v = value as Record<string, any>
    return String(v.message || v.errMsg || v.error || v.stack || '').split('\n')[0].trim()
  }
  return String(value)
}

function kernelFailureDetail(data: any): string {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ''

  const response = data.response && typeof data.response === 'object' ? data.response : null
  const meta = data.meta || response?.meta
  const payload = data.payload || response?.payload

  if (data.timeout === true || response?.timeout === true) {
    return 'QQ 内核 RPC 超时：QQ 没有在限定时间内回包，通常是调用参数、peer 类型或当前 QQ 版本接口不匹配，不能视为执行成功。'
  }
  if (meta?.promiseStatue === 'fail') {
    return errorTextFrom(payload) || 'QQ 内核调用失败（promiseStatue=fail）。'
  }
  if (payload && typeof payload === 'object') {
    if (typeof payload.result === 'number' && payload.result !== 0) {
      return `QQ 内核返回 result=${payload.result}${payload.errMsg ? `，${payload.errMsg}` : ''}`
    }
    if (typeof payload.errCode === 'number' && payload.errCode !== 0) {
      return `QQ 内核返回 errCode=${payload.errCode}${payload.errMsg ? `，${payload.errMsg}` : ''}`
    }
    const message = errorTextFrom(payload.message || payload)
    if (message && /error|failed|cannot|undefined|异常|失败/i.test(message)) return message
  }
  if (data.ok === false) {
    return errorTextFrom(data.error || data.message || data.errMsg) || '桥返回 ok=false，但没有提供具体错误。'
  }
  if (data.status === 'failed') {
    return errorTextFrom(data.message || data.error) || '动作返回 failed。'
  }
  return ''
}

function inspectActionOutcome(r: any): { cls: string; text: string; failed: boolean; detail: string } {
  if (!r) return { cls: 'chip chip-mute', text: '无回包', failed: false, detail: '' }
  if (r.status === 'offline') {
    return { cls: 'chip chip-danger', text: '桥离线 / 超时', failed: true, detail: r.error || 'WebUI 未能在超时时间内连接桥。' }
  }

  const retcode = typeof r.retcode === 'number' ? r.retcode : undefined
  const topFailed = r.status === 'failed' || (retcode != null && retcode !== 0)
  const dataDetail = kernelFailureDetail(r.data)

  if (topFailed) {
    const detail = errorTextFrom(r.message || r.error) || dataDetail || `桥返回失败（retcode ${retcode ?? 'unknown'}）。`
    return { cls: 'chip chip-danger', text: retcode != null ? `retcode ${retcode}` : '失败', failed: true, detail }
  }
  if (dataDetail) {
    return { cls: 'chip chip-danger', text: '内核未成功', failed: true, detail: dataDetail }
  }
  if (retcode === 0 || r.status === 'ok') {
    return { cls: 'chip chip-accent', text: retcode != null ? `retcode ${retcode}` : '成功', failed: false, detail: '' }
  }
  return { cls: 'chip chip-warn', text: r.status || '未知', failed: false, detail: '' }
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
  const [inputMode, setInputMode] = useState<'quick' | 'json'>('json')
  const [quickValues, setQuickValues] = useState<QuickValues>({})
  const [formError, setFormError] = useState('')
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

  const quickFields = useMemo(() => getQuickFields(active), [active])
  const visibleQuickFields = useMemo(
    () => (quickFields || []).filter((field) => !field.visible || field.visible(quickValues)),
    [quickFields, quickValues],
  )

  useEffect(() => {
    if (active) {
      const template = buildTemplate(active)
      const fields = getQuickFields(active)
      setJsonText(template)
      setJsonError('')
      setQuickValues(fields ? initialQuickValues(active, fields, template) : {})
      setFormError('')
      setInputMode(fields ? 'quick' : 'json')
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

  const execute = async (overrideParams?: Record<string, unknown>) => {
    if (!active || !pid || executing) return
    if (DANGER_RE.test(active.action) && !dangerAck) return
    let params: Record<string, unknown>
    if (overrideParams) {
      params = overrideParams
      setJsonError('')
    } else {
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

  const updateQuickValue = (key: string, value: QuickValue) => {
    setQuickValues((cur) => ({ ...cur, [key]: value }))
    setFormError('')
  }

  const switchInputMode = (next: 'quick' | 'json') => {
    if (next === inputMode || !quickFields) return

    if (next === 'quick') {
      try {
        const parsed = JSON.parse(jsonText || '{}')
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('参数必须是 JSON 对象')
        }
        setQuickValues(valuesFromParams(quickFields, parsed))
        setFormError('')
        setJsonError('')
        setInputMode('quick')
      } catch (e: any) {
        setJsonError('JSON 格式错误：' + (e?.message || e))
      }
      return
    }

    const { params } = paramsFromForm(quickFields, quickValues, false)
    setJsonText(JSON.stringify(params || {}, null, 2))
    setJsonError('')
    setInputMode('json')
  }

  const handleExecute = async () => {
    if (inputMode === 'quick' && quickFields) {
      const { params, error } = paramsFromForm(quickFields, quickValues, true)
      if (error || !params) {
        setFormError(error || '参数不完整')
        return
      }
      setFormError('')
      setJsonText(JSON.stringify(params, null, 2))
      await execute(params)
      return
    }

    await execute()
  }

  const outcome = inspectActionOutcome(resp)
  const paramEntries = active?.params ? Object.entries(active.params) : []

  return (
    <Section
      title="接口调试"
      desc="当前桥运行 NebulaCore 原生 OneBot 接口，以下为桥实际注册的全部动作。"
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
        <span className="chip chip-brand">NebulaCore 原生 OneBot</span>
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

                {quickFields && (
                  <div className="debug-mode-tabs" role="tablist" aria-label="参数填写方式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inputMode === 'quick'}
                      className={inputMode === 'quick' ? 'active' : ''}
                      onClick={() => switchInputMode('quick')}
                    >
                      快捷填写
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inputMode === 'json'}
                      className={inputMode === 'json' ? 'active' : ''}
                      onClick={() => switchInputMode('json')}
                    >
                      JSON 参数
                    </button>
                  </div>
                )}

                {inputMode === 'quick' && quickFields ? (
                  <form
                    className="debug-quick-form"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void handleExecute()
                    }}
                  >
                    {visibleQuickFields.length === 0 ? (
                      <div className="debug-quick-empty">该接口无需填写参数，可直接执行。</div>
                    ) : (
                      <div className="debug-quick-grid">
                        {visibleQuickFields.map((field) => {
                          const required = typeof field.required === 'function'
                            ? field.required(quickValues)
                            : !!field.required
                          const booleanValue = quickValues[field.key] === true
                          return (
                            <label
                              key={field.key}
                              className={[
                                'debug-quick-field',
                                field.widget === 'textarea' || field.wide ? 'is-wide' : '',
                                field.widget === 'boolean' ? 'is-boolean' : '',
                              ].filter(Boolean).join(' ')}
                            >
                              {field.widget === 'boolean' ? (
                                <>
                                  <input
                                    type="checkbox"
                                    checked={booleanValue}
                                    disabled={executing}
                                    onChange={(e) => updateQuickValue(field.key, e.target.checked)}
                                  />
                                  <span className="debug-quick-boolean-label">{field.label}</span>
                                </>
                              ) : (
                                <>
                                  <span className="debug-quick-label">
                                    <span>
                                      {field.label}
                                      {required && <em className="debug-required">*</em>}
                                    </span>
                                    {field.hint && <span className="debug-quick-hint">{field.hint}</span>}
                                  </span>
                                  {field.widget === 'select' ? (
                                    <select
                                      className="field debug-quick-control"
                                      value={String(quickValues[field.key] ?? '')}
                                      disabled={executing}
                                      onChange={(e) => updateQuickValue(field.key, e.target.value)}
                                    >
                                      {field.options?.map((option) => (
                                        <option key={option.value} value={option.value}>{option.label}</option>
                                      ))}
                                    </select>
                                  ) : field.widget === 'textarea' ? (
                                    <textarea
                                      className="field debug-quick-control debug-quick-textarea"
                                      value={String(quickValues[field.key] ?? '')}
                                      placeholder={field.placeholder}
                                      spellCheck={false}
                                      disabled={executing}
                                      onChange={(e) => updateQuickValue(field.key, e.target.value)}
                                    />
                                  ) : (
                                    <input
                                      className="field debug-quick-control"
                                      type={field.widget === 'number' ? 'number' : 'text'}
                                      value={String(quickValues[field.key] ?? '')}
                                      placeholder={field.placeholder}
                                      spellCheck={false}
                                      disabled={executing}
                                      onChange={(e) => updateQuickValue(field.key, e.target.value)}
                                    />
                                  )}
                                </>
                              )}
                            </label>
                          )
                        })}
                      </div>
                    )}
                    {formError && <div className="text-danger" style={{ fontSize: 11.5 }}>{formError}</div>}
                    <button type="submit" hidden tabIndex={-1} aria-hidden="true" />
                  </form>
                ) : (
                  <>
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
                  </>
                )}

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
                  <mdui-button variant="filled" onClick={() => void handleExecute()} disabled={!canExecute}>
                    {executing ? '执行中…' : '执行请求'}
                  </mdui-button>
                  {danger && !dangerAck && (
                    <span className="text-mute" style={{ fontSize: 11.5 }}>勾选确认后才能执行高危操作</span>
                  )}
                  {elapsedMs != null && (
                    <span className="chip chip-mute">耗时 {elapsedMs} ms</span>
                  )}
                  {resp && <span className={outcome.cls}>{outcome.text}</span>}
                </div>

                {outcome.failed && outcome.detail && (
                  <div className="warn-box debug-action-error">
                    <div className="debug-action-error-title">动作未被 QQ 内核确认成功</div>
                    <div className="debug-action-error-detail">{outcome.detail}</div>
                  </div>
                )}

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
