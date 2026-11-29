# LuminaBot

Windows 平台 QQ NT **附加注入式** OneBot v11 桥接工具。

当前版本：`0.0.1-beta`（测试版，功能与稳定性仍在完善）

> ⚠️ 本项目仅供个人学习、研究与自用自动化。请遵守腾讯 QQ 用户协议及当地法律法规，因使用本项目产生的任何后果由使用者自行承担。

## 特性

- **附加注入**：QQ 正常启动并登录后再注入，不改动 QQ 安装目录内的任何文件
- **两种注入入口**：命令行 `start.bat` 一键注入，或在 WebUI「注入」页选择 QQ 进程后注入
- **OneBot v11**：HTTP 接口 + 正向 / 反向 WebSocket
- **WebUI 控制台**：Material You 风格，支持进程枚举、注入 / 卸载、日志查看、节点配置
- **多种登录方式**：扫码、本机凭证快捷登录、账号密码
- **有头 / 无头模式**：可隐藏 QQ 窗口，桥接收发不受影响
- **内置指令**：`#LB`（查看运行状态，`#QP` 为兼容别名）

- `源码/` 用于二次开发与自行编译，不包含编译产物与依赖目录
- `软件包/` 中的 `LuminaBot-0.0.1-beta/` 为免编译运行目录；Release 附件中的 zip 额外内置 `node.exe`，无需自行安装 Node

## 快速开始（直接使用）

1. 从 [Releases](../../releases) 下载 `LuminaBot-0.0.1-beta-win-x64.zip` 并解压（保持目录结构不变）
2. 启动 QQ 并完成登录，保持运行
3. 选择一种方式注入（两种方式等效，任选其一）：
   - **命令行**：双击 `start.bat`，按提示选择要注入的 QQ 账号
   - **WebUI**：双击 `webui.bat`，在「注入」页选择 QQ 进程后点击注入
4. 打开 WebUI 控制台（若已在第 3 步打开则跳过），浏览器访问 <http://127.0.0.1:8898>

> 注入需要与 QQ 相同的权限；若提示失败，请以管理员身份运行 `start.bat` 或 `webui.bat`。

## 从源码构建

环境要求：

| 依赖 | 说明 |
|---|---|
| Windows 10/11 x64 | 目标平台 |
| Node.js 18+ | 编译 TS 与运行 WebUI 后端 |
| MinGW-w64 gcc | 编译 C Hook DLL（脚本会自动探测，也可用 `MINGW_BIN` 指定） |
| .NET Framework csc | 编译 C# 启动器（系统自带） |

```bat
cd 源码

rem 1) 安装 TS 开发依赖并编译桥接层
npm install
npm run build

rem 2) 编译原生层（out\Injector.exe、out\BootInjector.exe、out\isolateprobe.dll、out\hookprobe.dll）
build.bat

rem 3) 编译 WebUI 前端
cd webui\app
npm install
npm run build
```

构建完成后，把 `out\`、`dist\`、`webui\server\server.js`、`webui\app\dist\`、`start.bat`、`webui.bat` 按 `软件包/LuminaBot-0.0.1-beta/` 的目录结构摆放即可运行。

## 端口与接口

| 服务 | 地址 |
|---|---|
| OneBot HTTP | `http://127.0.0.1:8899` |
| 反向 WebSocket | `ws://127.0.0.1:6199/ws` |
| WebUI 控制台 | `http://127.0.0.1:8898` |

运行时文件（端口登记、节点配置、日志）位于 `C:\tmp\qqonebot\`。

## 内置指令

| 指令 | 说明 |
|---|---|
| `#LB` | 回复当前运行状态（系统、内存、运行时间） |
| `#QP` | `#LB` 的兼容别名 |

## 已知限制

- 仅适配 Windows 版 QQ NT（9.9.x），其他版本的内核偏移可能不同
- 合并转发（真卡片）出站尚在完善中
- 群邀请链接为 QQ 临时票据，可能过期；过期后请直接用群号搜索加入
- 测试版本，接口与配置结构可能变动

## 问题反馈

遇到 Bug、异常行为或有功能建议，请到本仓库的 [Issues](../../issues) 提交，并优先使用 **Bug 反馈模板**（新建 Issue 时自动出现）。

> ⚠️ **提交前请务必清理敏感凭证。** Issue 内容是公开的，以下信息请全部删除或打码：
>
> - QQ 号、uid、昵称、头像
> - 群号、群名称、群成员信息
> - Cookie、token、密码、密钥、授权链接中的票据参数
> - 含用户名的绝对路径（如 `C:\Users\<用户名>\...`）
> - 聊天记录截图中的个人信息、手机号、地址等
> - 运行日志中的上述内容

便于定位问题的辅助材料：

- 运行日志：WebUI「运行日志」页 →「打包下载」，或直接打包 `C:\tmp\qqonebot\` 目录
- 使用说明：发行包内的 `使用说明.txt`
- 环境信息：Windows 版本、QQ 版本、LuminaBot 版本、有头 / 无头模式、注入方式

**日志与截图同样可能包含敏感信息，请先脱敏再上传。**

## 交流群

小云鲨交流群-罗小黑聚集地 · 群号 `1092075510`

点击链接加入群聊：【小云鲨交流群-罗小黑聚集地】：
<https://qun.qq.com/universal-share/share?ac=1&authKey=eXcNSXIsMR%2BRXc1KjBVvGLz5m7hyIMhJZUgcjfspqFDXhaE6oFGlIyBcocTfKslp&busi_data=eyJncm91cENvZGUiOiIxMDkyMDc1NTEwIiwidG9rZW4iOiJsQlRFdys0aGJxbjdzblE1ZEluUFgyV0dSVHQ3YjFnVnZDSTVsbmJrdzJ6bklReWVsU1FaL3c5R05LV2FaUFZDIiwidWluIjoiMTYyODk3OTkxMyJ9&data=ovZ5yCYhlp6qbdX0rHJDverUCCB7iPis6RbV5rVL3F9XAH72WjiFp10FFbE-aM3RwwoHPsjYJCVzSxpfWhKbvQ&svctype=4&tempid=h5_group_info>

## 许可证

[MIT](LICENSE)
