import { useCallback, useEffect, useState } from 'react'
import { bridge, getSystem, ensureBridgeWs, type SystemInfo } from './api'
import { deriveStatus } from './status'
import Overview from './pages/Overview'
import Nodes from './pages/Nodes'
import Debug from './pages/Debug'
import About from './pages/About'
import ProcessPanel from './components/ProcessPanel'
import LogPanel from './components/LogPanel'

export interface BridgeData {
  status: any
  login: any
  system: SystemInfo | null
}

type PageKey = 'overview' | 'inject' | 'logs' | 'debug' | 'nodes' | 'about'

const NAV: { key: PageKey; label: string; desc: string }[] = [
  { key: 'overview', label: '总览', desc: '系统状态、运行时间与内存' },
  { key: 'inject', label: '进程注入', desc: '枚举 QQ 进程并接入桥' },
  { key: 'logs', label: '运行日志', desc: '查看并打包运行日志' },
  { key: 'debug', label: '接口调试', desc: '按实例浏览并调用当前 OneBot 接口' },
  { key: 'about', label: '关于', desc: '版本信息与交流群' },
]

const NODE_NAV = { key: 'nodes' as PageKey, label: '节点配置', desc: '每个 QQ 号的独立 OneBot 配置' }

function NavIcon({ page }: { page: PageKey }) {
  const props = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  if (page === 'overview')
    return (
      <svg {...props}>
        <rect x="3" y="3" width="7.5" height="7.5" rx="1.6" />
        <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6" />
        <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6" />
        <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.6" />
      </svg>
    )
  if (page === 'inject')
    return (
      <svg {...props}>
        <circle cx="12" cy="12" r="7.5" />
        <circle cx="12" cy="12" r="3" />
        <path d="M12 1.8v3M12 19.2v3M1.8 12h3M19.2 12h3" />
      </svg>
    )
  if (page === 'logs')
    return (
      <svg {...props}>
        <path d="M6 3h9l4 4v14H6z" />
        <path d="M14 3v5h5" />
        <path d="M9.5 12h6M9.5 15.5h6" />
      </svg>
    )
  if (page === 'debug')
    return (
      <svg {...props}>
        <path d="M8 9l-3.5 3L8 15M16 9l3.5 3L16 15" />
        <path d="M13.5 6l-3 12" />
      </svg>
    )
  if (page === 'nodes')
    return (
      <svg {...props}>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
      </svg>
    )
  if (page === 'about')
    return (
      <svg {...props}>
        <circle cx="12" cy="12" r="7.5" />
        <path d="M12 11v5" />
        <circle cx="12" cy="8.2" r="0.6" fill="currentColor" />
      </svg>
    )
  return (
    <svg {...props}>
      <path d="M20 12a8 8 0 1 1-3.2-6.4" />
      <path d="M20 4v5h-5" />
      <path d="M8 11h8M8 14.5h5" />
    </svg>
  )
}

export default function App() {
  const [data, setData] = useState<BridgeData>({ status: null, login: null, system: null })
  const [page, setPage] = useState<PageKey>('overview')
  const [navOpen, setNavOpen] = useState(false)
  const [, setInjecting] = useState(false)

  const go = (key: PageKey) => {
    setPage(key)
    setNavOpen(false)
  }

  useEffect(() => {
    if (!navOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNavOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navOpen])

  const refresh = useCallback(async () => {
    const [st, lg, sy] = await Promise.all([
      bridge('get_status'),
      bridge('get_login_info'),
      getSystem(),
    ])
    setData({
      status: st,
      login: lg,
      system: sy?.data || null,
    })
  }, [])

  useEffect(() => {
    ensureBridgeWs()
    refresh()
    const t = setInterval(refresh, 3000)
    return () => clearInterval(t)
  }, [refresh])

  const derived = deriveStatus(data)
  const selfId = derived.accountId > 0 ? String(derived.accountId) : ''
  const current = NAV.find((n) => n.key === page) || NODE_NAV

  // 调试 / 节点入口依赖桥实例：仅在桥已接入（注入 QQ 之后）才出现
  const showNodes = derived.reachable

  const navItems = NAV.filter((n) => n.key !== 'debug' || showNodes)
  if (showNodes) navItems.push(NODE_NAV)

  return (
    <div className="app-shell">
      <div
        className={`nav-scrim ${navOpen ? 'open' : ''}`}
        onClick={() => setNavOpen(false)}
        aria-hidden="true"
      />
      <aside className={`sidebar ${navOpen ? 'nav-open' : ''}`}>
        <div className="brand">
          <span className="brand-logo">N</span>
          <span className="flex-1">
            <span className="brand-title">NebulaCore</span>
            <span className="brand-sub">0.0.2-beta · OneBot v11</span>
          </span>
        </div>

        <nav className="nav">
          {navItems.map((item) => {
            const active = page === item.key
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => go(item.key)}
                aria-current={active ? 'page' : undefined}
                className={`nav-item ${active ? 'active' : ''}`}
              >
                <span className="nav-icon">
                  <NavIcon page={item.key} />
                </span>
                <span className="truncate">{item.label}</span>
              </button>
            )
          })}
        </nav>

        <div className="sidebar-foot">
          <div className="foot-meta">
            <div className="foot-meta-row">
              <span>账号</span>
              <span className="foot-meta-value">{selfId || '—'}</span>
            </div>
            <div className="foot-meta-row">
              <span>昵称</span>
              <span className="foot-meta-value">{derived.nickname || '—'}</span>
            </div>
            <div className="foot-meta-row">
              <span>桥</span>
              <span className="foot-meta-value">127.0.0.1</span>
            </div>
          </div>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <div className="topbar-inner">
            <button className="nav-toggle" type="button" aria-label="打开导航菜单" onClick={() => setNavOpen(true)}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </button>
            <div className="crumb">
              <div className="crumb-line">
                <span className="crumb-label">控制台</span>
                <span className="crumb-label">/</span>
                <span className="crumb-current">{current?.label}</span>
              </div>
            </div>
            <div className="topbar-right">
              {selfId && (
                <span className="topbar-account">{selfId}</span>
              )}
            </div>
          </div>
        </header>

        <main className="main">
          <div className="rise">
            {page === 'overview' && <Overview data={data} />}
            {page === 'inject' && (
              <ProcessPanel onBusyChange={setInjecting} />
            )}
            {page === 'logs' && <LogPanel />}
            {page === 'debug' && <Debug />}
            {page === 'nodes' && <Nodes />}
            {page === 'about' && <About />}
          </div>
        </main>
      </div>
    </div>
  )
}
