---
name: workbuddy-auto-checkin
description: WorkBuddy 自动签到与每日奖励领取（workbuddy-auto-checkin）：签到领 100 积分、领取「派喵喵旅行」与「成长任务」中已达标未领取的奖励、查询积分余额。触发词：签到、领积分、领取旅行/成长任务奖励、查积分余额。Runs the WorkBuddy daily check-in through the local desktop IPC bridge without UI clicking.
agent_created: true
---

# WorkBuddy 每日签到与奖励领取

**只运行下面一条命令。不要读取脚本源码，不要重新探测接口，不要为核对而重复运行。**

```bash
node "<skill-dir>/scripts/run-daily.js"
```

`<skill-dir>` 为含 `SKILL.md` 的技能目录（Windows 用绝对路径）。

- 默认：签到 → 领成长任务 → 领旅行奖励（`arrived`）→ `idle` 时代为派出 → 查余额。内部逐步先读状态，全程幂等。
- 参数（按需）：`--dry-run` 只读查询状态与余额；`--no-depart` 只领取不派出；`--json` 原始 JSON（排查用）；`--help` 显示用法。未知参数会直接失败，避免把 `--dryrun` 这类笔误当成正式领取。

## 输出与汇报

- 直接把 stdout 的 Markdown 报告呈现给用户（含签到 / 成长任务 / 旅行 / 合计、余额、失败项），不要逐条改写或补充推测。
- 退出码非 0：读取 stderr 的 JSON（`code` / `message` / `hint`）并说明，不盲目重试（最多重试一次）：
  - `E_NO_ENDPOINT` / `E_BAD_ENDPOINT`：未找到或损坏 IPC 端点，提示启动或重开 WorkBuddy 桌面客户端
  - `ENOENT` / `E_HANDSHAKE_TIMEOUT` / `E_CONNECT_TIMEOUT`：提示重开客户端后重试一次
  - `E_NOT_CONNECTED` / `E_NO_PIPE`：提示先登录
  - 签到 `1002`：不符合活动条件，如实说明
  - `travel-depart` 失败：附带优化项，如实列出即可

## 后台定时（无窗口、无 LLM 消耗）

Windows 计划任务 `WorkBuddy-DailyCheckin`（每日 11:59）调用 `runner/daily-checkin.ps1`：客户端已运行则复用且不关闭；未运行则在隐藏桌面静默启动临时实例，等待 `wbipc` 就绪后执行同一脚本并结束该进程树。报告写入 `logs/reports/daily-YYYY-MM-DD.md`，运行日志 `runner/runner.log`。仅维护或排查时读 `references/api.md`。
