# WorkBuddy 自动签到（workbuddy-auto-checkin）

[简体中文](README.md) | [English](README.en.md) | [日本語](README.ja.md)

> WorkBuddy 每日自动签到与奖励领取 Skill：一条命令完成签到、领奖、查余额，并支持 Windows 无窗口后台定时运行。

## 这个项目是做什么的

`workbuddy-auto-checkin` 是一个面向 **WorkBuddy 桌面客户端** 的技能（Skill）+ 轻量后台运行器，用于自动化处理 WorkBuddy 账户的每日积分任务：

- **每日签到**：签到并领取 100 积分
- **成长任务**：检查所有成长任务，自动领取状态为「已完成 / 可领取」的奖励
- **派喵喵旅行**：旅行已到达时领取奖励；若喵喵在家且当日未出行，自动代为派出，为次日制造可领奖励
- **积分余额**：查询并汇报当前积分余额

它解决两个实际问题：

1. **不想每天手动点签到、领奖励**：在 WorkBuddy 对话中触发本技能（或直接运行脚本），一次执行即可自动完成签到、领奖、查余额，并输出 Markdown 报告。
2. **WorkBuddy 内置自动化只有客户端打开时才执行**：本项目额外提供 Windows 计划任务方案。到点后由系统在**隐藏桌面**静默启动一个临时 WorkBuddy 实例，执行完成后立即结束该实例，全程**不弹窗、不抢鼠标/焦点、不调用大模型**。如果 WorkBuddy 已经在运行，则直接复用，且**不会关闭你正在使用的客户端**。

> 本项目只通过 WorkBuddy 桌面客户端已登录会话的本地 IPC 网关调用签到、任务领取、旅行领取/派出和余额查询接口；不绕过任何活动规则，不修改账户资料，不读取、不保存、不外传登录凭据。

## 工作方式

| 场景 | 执行链路 |
|---|---|
| 对话触发 / 手动执行 | `scripts/run-daily.js` → 本机 `wbipc` 命名管道（HMAC 握手）→ 签到 / 领奖 / 余额接口 → stdout 输出 Markdown 报告 |
| Windows 无窗口定时执行 | 任务计划程序 `WorkBuddy-DailyCheckin` → `conhost --headless` 启动 `runner/daily-checkin.ps1` → 已运行则复用；未运行则在隐藏桌面启动临时实例 → 等待 IPC 就绪 → `scripts/auto-run.js` 调用签到脚本 → 结束临时进程树并清理临时端点 |

技能只做状态判断和幂等调用：每一步都先读取当前状态，已领取/已签到的步骤自动跳过，因此重复运行不会重复领取或扣分。

## 功能特性

- **不模拟界面点击**：基于 WorkBuddy 桌面客户端内置的本机 IPC 桥接，最小化或后台运行时也能用
- **全程幂等**：签到、成长任务、旅行奖励各自先查状态再决定是否领取
- **零凭据存储**：鉴权由客户端 IPC 注入，脚本不读取、不写入任何 token 或密码
- **令牌友好**：`SKILL.md` 精简到约 2 KB，仅需一条命令；脚本 stdout 直接是可读 Markdown 报告
- **隐藏后台运行**：独立隐藏 Windows 桌面承载临时客户端，无窗口闪现、不抢焦点
- **保护用户会话**：检测到已有 WorkBuddy 进程时只复用，不结束用户客户端
- **可审计**：每次运行动作写入 `logs/run-*.json`（保留最近 30 次），报告与运行日志落盘

## 仓库结构

```text
workbuddy-auto-checkin/
├─ SKILL.md                 # 供 AI 助手加载的技能说明（精简、单命令入口）
├─ README.md                # 简体中文说明（本文件）
├─ README.en.md             # English README
├─ README.ja.md             # 日本語 README
├─ scripts/
│  ├─ run-daily.js          # 签到 / 领奖 / 查余额主脚本（Markdown 报告）
│  ├─ auto-run.js           # 等待 IPC 就绪并调用 run-daily.js（供后台运行器使用）
│  └─ wbipc.js              # 本机 IPC 客户端（命名管道 + HMAC 握手 + JSON-RPC）
├─ test/                    # mock IPC 回归测试（无需真实客户端）
├─ package.json             # npm test / npm run check
├─ runner/
│  ├─ daily-checkin.ps1     # 无窗口后台运行器：隐藏桌面启动、执行、清理
│  ├─ daily-checkin.vbs     # wscript 静默入口（可选用法）
│  ├─ install-task.ps1      # 注册每日计划任务
│  └─ uninstall-task.ps1    # 移除计划任务
├─ references/
│  └─ api.md                # 接口路径、字段、错误码与 IPC 协议说明
└─ LICENSE
```

## 环境要求

- **WorkBuddy 桌面客户端**：已安装并保持登录状态（Windows / macOS 均可用于手动模式；本仓库的隐藏后台运行器目前仅支持 Windows 10/11）
- **Node.js 18+**：WorkBuddy 自带 Node（`%USERPROFILE%\.workbuddy\binaries\node\versions\...\node.exe`），后台运行器会自动定位；手动执行时使用 `node` 命令即可
- **PowerShell 5.1+**：仅 Windows 后台定时模式需要

## 安装

把本仓库放到 WorkBuddy 的技能目录，使 `SKILL.md` 位于技能根目录：

```powershell
# 方式一：git clone
git clone https://github.com/jeeleonard9-art/workbuddy-auto-checkin.git "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin"

# 方式二：下载仓库 ZIP 后解压到
# %USERPROFILE%\.workbuddy\skills\workbuddy-auto-checkin\
```

确认可用（只读探测，不会领取任何奖励）：

```powershell
node "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin\scripts\run-daily.js" --dry-run
```

## 使用方法

### 1. 对话中触发技能 / 手动运行

在 WorkBuddy 对话里说「用 WorkBuddy 自动签到（workbuddy-auto-checkin）」即可加载本技能；技能内部只会执行一条命令：

```bash
node "<skill-dir>/scripts/run-daily.js"
```

`<skill-dir>` 为包含 `SKILL.md` 的技能目录，Windows 下请使用绝对路径。

| 参数 | 作用 |
|---|---|
| （无） | 完整执行：签到 → 领成长任务 → 领旅行奖励（已到达时）→ 在家时代为派出旅行 → 查余额 |
| `--dry-run` | 只读：仅查询状态与余额，不领取、不派出 |
| `--no-depart` | 只领取，不代为派出旅行 |
| `--json` | 输出原始 JSON 报告（排查问题时使用） |
| `--help` | 显示用法，不连接客户端 |

成功时 stdout 直接输出 Markdown 报告（签到 / 成长任务 / 派喵喵旅行 / 合计、积分余额、失败项），可直接作为汇报内容。

### 2. Windows 无窗口后台定时运行

在 PowerShell 中执行（普通用户权限即可）：

```powershell
cd "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin\runner"

# 注册任务：默认每天 11:59（24 小时制 HH:mm）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-task.ps1

# 自定义时间
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-task.ps1 -Time "08:30"

# 移除任务
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-task.ps1
```

任务名为 `WorkBuddy-DailyCheckin`，行为如下：

- **客户端已在运行**：直接复用当前 WorkBuddy 执行签到，**不会关闭你正在使用的客户端**；若 IPC 尚未就绪，最多再等 30 秒
- **客户端未运行**：在独立隐藏桌面启动临时 `WorkBuddy-app.exe`，等待本机 IPC 就绪（默认最多 180 秒），执行签到后结束该临时进程树、关闭隐藏桌面并清理临时 `wbipc/endpoint.json`
- **不弹窗、不抢焦点**：隐藏桌面没有可见窗口，不会抢占鼠标和输入焦点
- **不消耗大模型额度**：后台直接运行 Node.js 脚本，不创建 AI 会话
- **任务设置**：忽略重叠实例、开机/登录后若错过时间尽快补跑、使用电池时也允许运行、10 分钟执行上限
- **报告与日志**：
  - 报告：`logs/reports/daily-YYYY-MM-DD.md`
  - 运行器日志：`runner/runner.log`
  - 审计 JSON：`logs/run-*.json`（保留最近 30 次）

> 计划任务仅在当前用户登录会话中运行；电脑关机或已注销时不会执行，下次登录后会自动补跑。

### 3. 幂等与安全边界

- 签到：今日已签到则直接跳过；领取接口返回 `1001` / `10001` 也视为已签到
- 成长任务：仅状态为 `completed` / `claimable` 时领取
- 旅行：已到达才领取；领取成功后重新读取状态，若喵喵回到在家且当日未出行，再代为派出；出行中跳过
- 状态查询失败时不会把空结果当成“未签到”或“在家”，因此不会误领取或误派出
- 只调用签到、任务领取、旅行领取/派出、余额查询接口；不修改账户资料、不支付、不发送消息
- 不读取、不写入、不外传登录凭据；鉴权完全由客户端本地 IPC 注入

## 故障排查

| 现象 / 错误码 | 含义与处理 |
|---|---|
| `E_NO_ENDPOINT` / `E_BAD_ENDPOINT` | 未找到或无法解析 `%USERPROFILE%\.workbuddy\wbipc\endpoint.json`，请先启动并登录 WorkBuddy 桌面客户端 |
| `ENOENT` / `E_HANDSHAKE_TIMEOUT` / `E_CONNECT_TIMEOUT` | IPC 命名管道不存在或握手超时，客户端可能已退出或正在重启，重开客户端后重试一次 |
| `E_NOT_CONNECTED` / `E_NO_PIPE` | 客户端未登录或 IPC 通道不可用，请先登录 WorkBuddy |
| 签到返回 `1002` | 当前不符合活动条件（未开始 / 已结束），如实说明即可 |
| `travel-depart` 失败 | 旅行为附带优化项，不影响签到与成长任务奖励，如实列出即可 |
| 计划任务未执行 | 查看 `runner/runner.log` 与任务计划程序中 `WorkBuddy-DailyCheckin` 的「上次运行结果」；确认任务仅在当前用户登录时运行 |

## 免责声明

- 本项目为个人自动化工具，与腾讯 / WorkBuddy 官方无关。
- 仅用于操作你自己的 WorkBuddy 账户；请遵守 WorkBuddy 的用户协议与活动规则。因客户端版本更新导致接口变化时，脚本可能需要同步调整。

## 开发与测试

无需安装第三方依赖，Node.js 18+ 即可：

```bash
npm run check
npm test
```

测试会启动本机 mock IPC broker，覆盖握手、dry-run、领取后派出、状态读取失败时不写操作等路径。

## 许可证

[MIT](LICENSE)
