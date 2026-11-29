import StatusCards from '../components/StatusCards'
import SystemPanel from '../components/SystemPanel'
import { deriveStatus } from '../status'
import type { BridgeData } from '../App'

const STEPS = ['启动 QQ 并完成登录', '在「进程注入」页点「注入」', '桥就绪后本页自动刷新']

export default function Overview({ data }: { data: BridgeData }) {
  const d = deriveStatus(data)

  return (
    <div className="page-col">
      <StatusCards data={data} />
      <SystemPanel system={data.system} />

      {!d.online && (
        <div className="card steps-bar">
          <span className="text-mute" style={{ fontSize: 11 }}>首次接入按顺序三步</span>
          {STEPS.map((s, i) => (
            <span key={s} className="step-item">
              <span className="step-num">{i + 1}</span>
              {s}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
