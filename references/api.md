# WorkBuddy 积分接口与 IPC 协议参考

仅在需要修改或排查 `scripts/run-daily.js`、`scripts/wbipc.js` 时读取本文件。

## 1. 传输层：本机 IPC 桥接

桌面客户端在启动时生成桥接凭证，脚本每次运行重新读取，无需持久化 token。

- 凭证文件：`~/.workbuddy/wbipc/endpoint.json`（可用 `WORKBUDDY_CONFIG_DIR` 覆盖配置根目录，或用 `WBIPC_ENDPOINT_FILE` 直接指定该文件）
  - `endpoint`：命名管道名（Windows）或 unix socket 路径
  - `ticket`：HMAC 密钥，客户端重启后轮换
- 握手：换行分隔的 JSON 帧
  1. 客户端发 `session_hello`（`protocol_min/max=1`、`client_nonce`、`ticket_id`）
  2. 服务端回 `session_challenge`（`server_nonce`，以及 `server_proof`）
  3. 客户端校验 `server_proof`（若服务端提供），再发 `session_prove`（HMAC-SHA256 over 长度前缀转录：role、protocol、endpoint、client_nonce、server_nonce）
  4. 服务端回 `session_hello_ack`（含 `pipes` 列表）
- 调用：JSON-RPC 2.0
  - `broker/GetPipe {pipe:"wb.request"}` → `{channel}`
  - `<channel>/http.fetch`，`mode="call"`，参数 `{method, path, query?, headers?, body_b64?}`
  - 返回 `{status, headers, body_b64}`，body 需 base64 解码
- 客户端会注入鉴权头。代理只放行 `content-type` / `accept`，自定义头（如 `X-Product-Code`）会被丢弃，因此 `msg-center` 类接口无法通过 IPC 调用。

## 2. 业务接口

| 用途 | 方法与路径 | 关键返回字段 |
|---|---|---|
| 签到状态 | `POST /v2/billing/meter/checkin-activity-status` | `data.active`、`data.today_checked_in`、`data.streak_days`、`data.daily_credit`、`data.activity_name`、`data.season` |
| 签到领取 | `POST /v2/billing/meter/daily-checkin` | `code=0` 成功；`credit`、`streak_days`、`streak_bonus_credit`、`is_streak_day` |
| 成长任务列表 | `GET /v2/activity/growth/tasks` | `data.tasks[]`：`task_code`、`title`、`accept_status`、`reward_credit`、`reward_energy`、`progress{current,target}` |
| 成长任务领取 | `POST /activity/growth/tasks/{task_code}/claim` | `code=0` 成功；`data.reward_credit` |
| 旅行状态 | `GET /activity/growth/buddy/travel/status` | `data.state`（`idle` / `traveling` / `arrived`）、`daily_limit_reached`、`reward_credit`、`arrive_at` |
| 旅行领取 | `POST /activity/growth/buddy/travel/claim` | `code=0` 成功；`data.reward_credit` |
| 旅行目的地 | `GET /activity/growth/buddy/travel/config` | `data.locations[]`：`id`、`name` |
| 旅行派出 | `POST /activity/growth/buddy/travel/depart` | body `{location_id}`；`data.arrive_at` |
| 积分余额 | `POST /billing/meter/get-user-resource-summary` | `data.TotalCredits`、`data.Packages[]` |

说明：

- 路径前缀不统一：签到与余额走 `/v2/billing/...`，任务走 `/v2/activity/...`，任务领取与旅行走 `/activity/...`（无 `v2`）。改动前先用 `--dry-run` 验证。
- 签到错误码：`1001` / `10001` 已签到、`1002` 不符合条件、`1003` 活动结束。
- 成长任务 `accept_status` 取值包含 `completed` / `claimable`（可领）、`claimed`（已领）、`not_accepted`（未接受，需先满足前置条件如关注满 24 小时）、`in_progress`。
- 旅行奖励在到达后才可领取，行程约 2 小时；当日出行有次数上限（`daily_limit_reached`）。领取成功后应重新读取状态，若变为 `idle` 且未达上限，再派出下一趟。
- 状态读取必须同时满足 HTTP 2xx 且业务 `code` 为 0（若返回了 `code`）；失败时不得把空 `data` 当成“未签到”或 `idle` 去执行写操作。
- GET 请求不得携带 body。
- 余额含模型消耗，实时变动；核账时应以「领取到账」而非余额差额为准。

## 3. 已知限制

- 依赖客户端保持登录：`E_NOT_CONNECTED` / `E_NO_PIPE` 表示未登录或通道不可用。
- 客户端升级后若握手协议或路径变更，先运行 `node scripts/wbipc.js` 自检连通性。
- HTTP 代理为通用转发，但仅限客户端白名单内的路径；新增接口若返回 403/404，先用 dry-run 探测再改写脚本。
- 本地可用 `npm test` 跑 mock IPC 回归；不依赖真实 WorkBuddy 客户端。
