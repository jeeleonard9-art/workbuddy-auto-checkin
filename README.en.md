# WorkBuddy Auto Check-in (workbuddy-auto-checkin)

[简体中文](README.md) | [English](README.en.md) | [日本語](README.ja.md)

> A WorkBuddy daily check-in and reward-claiming skill: one command to check in, claim rewards, and check your credits balance — plus a windowless background scheduler for Windows.

## What this project is for

`workbuddy-auto-checkin` is a **WorkBuddy desktop client** skill plus a lightweight background runner. It automates the daily credits tasks of your WorkBuddy account:

- **Daily check-in**: check in and receive 100 credits
- **Growth tasks**: scan all growth tasks and automatically claim every reward whose status is completed / claimable
- **Buddy cat travel ("派喵喵旅行")**: claim the reward when the trip has arrived; if the cat is idle at home and has not traveled today, send it out automatically so a reward is ready the next day
- **Credits balance**: query and report the current balance

It solves two practical problems:

1. **No more manual clicking every day**: trigger this skill from a WorkBuddy chat (or run the script directly) and it completes check-in, reward claims and balance lookup in one pass, returning a Markdown report.
2. **WorkBuddy's built-in automation only fires while the client is open**: this project also ships a Windows Task Scheduler setup. At the scheduled time, Windows silently starts a temporary WorkBuddy instance on a **hidden desktop**, runs the check-in, then terminates that temporary instance. No window popup, no mouse/focus stealing, no LLM tokens consumed. If WorkBuddy is already running, the runner simply reuses it and **never closes the client you are using**.

> This project only calls the check-in, task-claim, travel claim/depart and balance endpoints through the local IPC bridge of your logged-in WorkBuddy desktop client. It does not bypass any campaign rules, never modifies account profile data, and never reads, stores or transmits login credentials.

## How it works

| Scenario | Execution path |
|---|---|
| Chat trigger / manual run | `scripts/run-daily.js` → local `wbipc` named pipe (HMAC handshake) → check-in / claim / balance APIs → Markdown report on stdout |
| Windowless scheduled run on Windows | Task Scheduler task `WorkBuddy-DailyCheckin` → `conhost --headless` starts `runner/daily-checkin.ps1` → reuse an existing client, or launch a temporary instance on a hidden desktop → wait for IPC readiness → `scripts/auto-run.js` runs the check-in script → terminate the temporary process tree and clean up the temporary endpoint |

The skill is state-driven and idempotent: every step reads the current state first and skips anything already done, so re-running never double-claims or deducts credits.

## Features

- **No UI clicking**: uses the desktop client's built-in local IPC bridge; works while the client is minimized or in the background
- **Idempotent by design**: check-in, growth tasks and travel rewards each check state before claiming
- **Zero credential storage**: authentication is injected by the client over local IPC; the scripts never read or write tokens or passwords
- **Token-friendly**: a compact `SKILL.md` (~2 KB) and a single command; the script's stdout is already a readable Markdown report
- **Hidden background execution**: a dedicated invisible Windows desktop hosts the temporary client — no window flash, no focus stealing
- **Protects your session**: if a WorkBuddy process is already running, it is reused and never killed
- **Auditable**: every run is written to `logs/run-*.json` (30 most recent kept); reports and runner logs are persisted to disk

## Repository layout

```text
workbuddy-auto-checkin/
├─ SKILL.md                 # Compact skill instructions for AI assistants (single-command entry)
├─ README.md                # 简体中文 README
├─ README.en.md             # English README (this file)
├─ README.ja.md             # 日本語 README
├─ scripts/
│  ├─ run-daily.js          # Main check-in / claim / balance script (Markdown report)
│  ├─ auto-run.js           # Waits for IPC readiness, then invokes run-daily.js (used by the runner)
│  └─ wbipc.js              # Local IPC client (named pipe + HMAC handshake + JSON-RPC)
├─ test/                    # Mock IPC regression tests (no live client required)
├─ package.json             # npm test / npm run check
├─ runner/
│  ├─ daily-checkin.ps1     # Windowless background runner: hidden desktop launch, run, cleanup
│  ├─ daily-checkin.vbs     # Optional silent wscript launcher
│  ├─ install-task.ps1      # Registers the daily scheduled task
│  └─ uninstall-task.ps1    # Removes the scheduled task
├─ references/
│  └─ api.md                # API paths, fields, error codes and IPC protocol notes
└─ LICENSE
```

## Requirements

- **WorkBuddy desktop client**: installed and logged in (manual mode works on Windows / macOS; the hidden background runner in this repo currently supports Windows 10/11 only)
- **Node.js 18+**: WorkBuddy bundles Node at `%USERPROFILE%\.workbuddy\binaries\node\versions\...\node.exe` and the runner locates it automatically; for manual runs just use the `node` command
- **PowerShell 5.1+**: required only for the Windows background scheduler

## Installation

Place this repository into the WorkBuddy skills directory so that `SKILL.md` sits at the skill root:

```powershell
# Option 1: git clone
git clone https://github.com/jeeleonard9-art/workbuddy-auto-checkin.git "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin"

# Option 2: download the repo ZIP and extract it to
# %USERPROFILE%\.workbuddy\skills\workbuddy-auto-checkin\
```

Verify it works (read-only probe, claims nothing):

```powershell
node "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin\scripts\run-daily.js" --dry-run
```

## Usage

### 1. Trigger from chat / run manually

Ask WorkBuddy in chat to "run workbuddy-auto-checkin check-in" to load the skill; internally the skill only runs one command:

```bash
node "<skill-dir>/scripts/run-daily.js"
```

`<skill-dir>` is the skill directory containing `SKILL.md`; use an absolute path on Windows.

| Option | Effect |
|---|---|
| (none) | Full run: check in → claim growth tasks → claim travel reward (if arrived) → send the cat traveling (if idle at home) → query balance |
| `--dry-run` | Read-only: query status and balance only, no claims, no departure |
| `--no-depart` | Claim only; never send the cat traveling |
| `--json` | Print the raw JSON report (for debugging) |
| `--help` | Show usage without connecting to the client |

On success, stdout is a Markdown report (check-in / growth tasks / Buddy cat travel / total, credits balance, failures) that can be presented directly to the user.

### 2. Windowless scheduled run on Windows

Run in PowerShell (no administrator rights required):

```powershell
cd "$env:USERPROFILE\.workbuddy\skills\workbuddy-auto-checkin\runner"

# Register the task: daily at 11:59 by default (24-hour HH:mm)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-task.ps1

# Custom time, e.g. 08:30
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-task.ps1 -Time "08:30"

# Remove the task
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-task.ps1
```

The task is named `WorkBuddy-DailyCheckin` and behaves as follows:

- **Client already running**: reuses the running WorkBuddy client for the check-in and **never closes the client you are using**; if IPC is not ready yet, it waits up to 30 seconds
- **Client not running**: launches a temporary `WorkBuddy-app.exe` on a dedicated hidden desktop, waits for local IPC readiness (default max 180 s), runs the check-in, then terminates the temporary process tree, closes the hidden desktop and removes the temporary `wbipc/endpoint.json`
- **No popups, no focus stealing**: the hidden desktop has no visible window, so it never takes over the mouse or keyboard focus
- **No LLM quota consumed**: the background path runs the Node.js script directly and creates no AI session
- **Task settings**: overlapping runs ignored, catch-up after login if the scheduled time was missed, allowed on battery, 10-minute execution limit
- **Reports and logs**:
  - Report: `logs/reports/daily-YYYY-MM-DD.md`
  - Runner log: `runner/runner.log`
  - Audit JSON: `logs/run-*.json` (30 most recent kept)

> The scheduled task runs only in your logged-in user session; it does not run while the PC is off or logged out, and catches up on the next login.

### 3. Idempotency and safety boundaries

- Check-in: skipped when already checked in today; claim API codes `1001` / `10001` are also treated as already checked in
- Growth tasks: claimed only when status is `completed` / `claimable`
- Travel: claimed only when arrived; after a successful claim the script re-reads status and departs if the cat is idle and today's limit is unused; skipped while traveling
- Failed status reads are not treated as "not checked in" or "idle", so the script will not claim or depart on incomplete data
- Only calls check-in, task-claim, travel claim/depart and balance APIs; no profile edits, no payments, no messages
- Never reads, writes or transmits credentials; authentication is injected locally by the client's IPC bridge

## Troubleshooting

| Symptom / code | Meaning and fix |
|---|---|
| `E_NO_ENDPOINT` / `E_BAD_ENDPOINT` | `%USERPROFILE%\.workbuddy\wbipc\endpoint.json` missing or unreadable; start and log in to the WorkBuddy desktop client first |
| `ENOENT` / `E_HANDSHAKE_TIMEOUT` / `E_CONNECT_TIMEOUT` | IPC named pipe missing or handshake timed out; the client may have exited or be restarting — reopen the client and retry once |
| `E_NOT_CONNECTED` / `E_NO_PIPE` | The client is not logged in or the IPC channel is unavailable; log in to WorkBuddy first |
| Check-in returns `1002` | The campaign is not active (not started / already ended); report it as-is |
| `travel-depart` failed | Travel is a bonus optimization and does not affect check-in or growth-task rewards; just list the failure |
| Scheduled task did not run | Check `runner/runner.log` and the last run result of `WorkBuddy-DailyCheckin` in Task Scheduler; the task only runs while your user is logged in |

## Disclaimer

- This is a personal automation project and is not affiliated with Tencent / WorkBuddy.
- Use it only with your own WorkBuddy account, and comply with WorkBuddy's terms of service and campaign rules. If a client update changes the APIs, the scripts may need updates.

## Development and tests

No third-party packages are required; Node.js 18+ is enough:

```bash
npm run check
npm test
```

The tests start a local mock IPC broker and cover handshake, dry-run, depart-after-claim, and "do not write when status reads fail".

## License

[MIT](LICENSE)
