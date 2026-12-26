import Section from '../components/Section'

const BOT_NAME = 'LuminaBot'
const BOT_VERSION = '0.0.2-beta'
const GROUP_NAME = '小云鲨交流群-罗小黑聚集地'
const GROUP_ID = '1092075510'
const GROUP_URL =
  'https://qun.qq.com/universal-share/share?ac=1&authKey=eXcNSXIsMR%2BRXc1KjBVvGLz5m7hyIMhJZUgcjfspqFDXhaE6oFGlIyBcocTfKslp&busi_data=eyJncm91cENvZGUiOiIxMDkyMDc1NTEwIiwidG9rZW4iOiJsQlRFdys0aGJxbjdzblE1ZEluUFgyV0dSVHQ3YjFnVnZDSTVsbmJrdzJ6bklReWVsU1FaL3c5R05LV2FaUFZDIiwidWluIjoiMTYyODk3OTkxMyJ9&data=ovZ5yCYhlp6qbdX0rHJDverUCCB7iPis6RbV5rVL3F9XAH72WjiFp10FFbE-aM3RwwoHPsjYJCVzSxpfWhKbvQ&svctype=4&tempid=h5_group_info'

const META = [
  { label: '版本', value: BOT_VERSION, mono: true },
  { label: '接口协议', value: 'OneBot v11', mono: false },
  { label: '运行平台', value: 'Windows', mono: false },
]

// 创建 GitHub 仓库后填入，例如 'https://github.com/<owner>/LuminaBot'
// 留空时反馈区只显示文字说明，不显示跳转按钮
const REPO_URL = ''

export default function About() {
  return (
    <div className="page-col">
      <Section title={BOT_NAME} desc={`OneBot v11 桥接 · ${BOT_VERSION}`}>
        <div className="about-body">
          <p className="about-desc">
            LuminaBot 是一款面向 Windows 的本地 QQ 桥接工具：将桥注入运行中的 QQ
            进程后，通过 HTTP 与 WebSocket 对外提供 OneBot v11
            接口，方便接入自定义机器人与自动化流程。当前为 beta 版本，仍在持续完善。
          </p>
          <div className="about-meta">
            {META.map((m) => (
              <div key={m.label} className="about-meta-row">
                <span className="meta-label">{m.label}</span>
                <span className={m.mono ? 'mono' : ''}>{m.value}</span>
              </div>
            ))}
          </div>
        </div>
      </Section>

      <Section title="问题反馈" desc="遇到 Bug 请到 GitHub Issues 提交">
        <div className="about-body">
          <p className="about-desc">
            使用中遇到 Bug、异常行为或有功能建议，请到 GitHub 仓库的 Issues 区反馈，并尽量使用
            Bug 反馈模板。
          </p>
          <p className="about-note">
            ⚠ 提交前请清理敏感凭证：QQ 号、uid、群号、token / Cookie / 密码、含用户名的绝对路径，
            以及聊天记录截图与日志中的个人信息。
          </p>
          <p className="about-desc">
            辅助定位：可在「运行日志」页点「打包下载」，附上脱敏后的日志；也可参考发行包内的
            「使用说明.txt」。
          </p>
          {REPO_URL && (
            <div className="about-actions">
              <mdui-button
                variant="outlined"
                href={`${REPO_URL}/issues/new?template=bug_report.md`}
                target="_blank"
                rel="noopener noreferrer"
              >
                打开 Issues
              </mdui-button>
            </div>
          )}
        </div>
      </Section>

      <Section title="交流群" desc="反馈问题、获取更新与交流使用">
        <div className="about-body">
          <div className="about-meta">
            <div className="about-meta-row">
              <span className="meta-label">群名</span>
              <span>{GROUP_NAME}</span>
            </div>
            <div className="about-meta-row">
              <span className="meta-label">群号</span>
              <span className="mono">{GROUP_ID}</span>
            </div>
          </div>
          <div className="about-actions">
            <mdui-button
              variant="filled"
              href={GROUP_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              加入交流群
            </mdui-button>
          </div>
        </div>
      </Section>
    </div>
  )
}
