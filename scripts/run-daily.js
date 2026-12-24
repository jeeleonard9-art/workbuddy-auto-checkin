#!/usr/bin/env node
// WorkBuddy daily credits routine (idempotent).
//
//   1) Daily check-in          POST /v2/billing/meter/checkin-activity-status  (read)
//                              POST /v2/billing/meter/daily-checkin            (claim)
//   2) Growth-task rewards     GET  /v2/activity/growth/tasks
//                              POST /activity/growth/tasks/{task_code}/claim    (claim if completed)
//   3) Buddy cat travel        GET  /activity/growth/buddy/travel/status
//                              POST /activity/growth/buddy/travel/claim         (if state=arrived)
//                              POST /activity/growth/buddy/travel/depart        (if idle, so tomorrow has a gift)
//   4) Credits balance         POST /billing/meter/get-user-resource-summary
//
// Every step reads current state first and skips anything already done, so the
// script is safe to run repeatedly. Default output is a compact Markdown report
// meant to be shown to the user verbatim; raw audit JSON goes to logs/.
//
//   node run-daily.js            full run (claim + depart)
//   node run-daily.js --dry-run  status only, no claim, no depart
//   node run-daily.js --json     print raw JSON report instead of Markdown
//   node run-daily.js --no-depart  claim only, never send the cat travelling
//   node run-daily.js --help     show usage
const { WbipcClient } = require('./wbipc');
const fs = require('fs');
const path = require('path');

const KNOWN_FLAGS = new Set(['--dry-run', '--json', '--no-depart', '--help', '-h']);
const ALREADY_CHECKED_IN = new Set([1001, 10001]);
const CHECKIN_STATUS = {
  1001: 'already_checked_in',
  10001: 'already_checked_in',
  1002: 'not_eligible',
  1003: 'event_ended',
};

function parseArgs(argv) {
  const unknown = argv.filter((a) => !KNOWN_FLAGS.has(a));
  return {
    dry: argv.includes('--dry-run'),
    json: argv.includes('--json'),
    noDepart: argv.includes('--no-depart'),
    help: argv.includes('--help') || argv.includes('-h'),
    unknown,
  };
}

function usage() {
  return [
    'Usage: node run-daily.js [--dry-run] [--no-depart] [--json] [--help]',
    '',
    '  (no flags)    check in, claim rewards, depart if idle, query balance',
    '  --dry-run     read-only status and balance; no claims or departure',
    '  --no-depart   claim only; never send the cat travelling',
    '  --json        print the raw JSON report',
    '  --help        show this help',
  ].join('\n');
}

function emptyReport(mode) {
  return {
    runAt: new Date().toISOString(),
    mode,
    checkin: { status: 'unknown', credit: 0 },
    tasks: { checked: 0, claimable: [], claimed: [], skipped: [], failed: [] },
    travel: { status: 'unknown', credit: 0 },
    balance: { before: null, after: null },
    totalCredit: 0,
    failures: [],
  };
}

function failOn(report, scope, e, extra) {
  const item = { scope, code: e && e.code, message: e && e.message, ...(extra || {}) };
  report.failures.push(item);
  return item;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientHttpError(err) {
  const code = err && err.code;
  return code === 'E_RPC_TIMEOUT'
    || code === 'E_IPC_CLOSED'
    || code === 'ECONNRESET'
    || code === 'EPIPE'
    || code === 'E_UPSTREAM'
    || code === 'E_BUSY';
}

function isTruthyFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function httpOk(res) {
  return res && Number(res.status) >= 200 && Number(res.status) < 300;
}

function apiError(res, label) {
  const status = res && res.status;
  const j = res && res.json;
  const msg = (j && (j.msg || j.message)) || (res && res.text && String(res.text).slice(0, 180)) || (label + ' failed');
  const err = new Error(label + ': ' + msg + (status ? ' (HTTP ' + status + ')' : ''));
  err.code = (j && j.code !== undefined) ? j.code : (status || 'E_BAD_RESPONSE');
  return err;
}

function requireRead(res, label) {
  if (!httpOk(res) || !res.json || typeof res.json !== 'object') throw apiError(res, label);
  if (res.json.code !== undefined && res.json.code !== 0) throw apiError(res, label);
  return res.json.data && typeof res.json.data === 'object' ? res.json.data : {};
}

function requireClaimJson(res, label) {
  if (!res || !res.json || typeof res.json !== 'object') throw apiError(res, label);
  if (!httpOk(res) && res.json.code === undefined) throw apiError(res, label);
  return res.json;
}

async function withRetry(fn, retries) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!isTransientHttpError(e) || i === retries) throw e;
      await sleep(300 * (i + 1));
    }
  }
  throw last;
}

function logDir() {
  return process.env.WB_LOG_DIR || path.join(__dirname, '..', 'logs');
}

function writeAudit(report) {
  const dir = logDir();
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(dir, `run-${stamp}.json`), JSON.stringify(report, null, 2));
  const files = fs.readdirSync(dir).filter((f) => /^run-.*\.json$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 30))) fs.unlinkSync(path.join(dir, f));
}

async function runDaily(options) {
  const DRY = !!options.dry;
  const NO_DEPART = !!options.noDepart;
  const report = emptyReport(DRY ? 'dry-run' : 'live');
  const fail = (scope, e, extra) => failOn(report, scope, e, extra);

  const c = await WbipcClient.connect();
  const call = (opts) => c.http(opts);
  const read = (opts, label) => withRetry(() => call(opts), 1).then((res) => requireRead(res, label));

  try {
    // ---------- balance before ----------
    try {
      const data = await read({ method: 'POST', path: '/billing/meter/get-user-resource-summary', body: {} }, 'balance-before');
      const n = Number(data.TotalCredits);
      if (!Number.isFinite(n)) throw Object.assign(new Error('balance-before: TotalCredits missing'), { code: 'E_BAD_RESPONSE' });
      report.balance.before = n;
    } catch (e) { fail('balance-before', e); }

    // ---------- 1. check-in ----------
    try {
      const d = await read({ method: 'POST', path: '/v2/billing/meter/checkin-activity-status', body: {} }, 'checkin-status');
      report.checkin.activity = d.activity_name || null;
      report.checkin.season = d.season || null;
      report.checkin.streakDaysBefore = d.streak_days ?? null;
      report.checkin.dailyCredit = d.daily_credit ?? null;

      if (d.active === false) {
        report.checkin.status = 'inactive';
      } else if (isTruthyFlag(d.today_checked_in)) {
        report.checkin.status = 'already_checked_in';
        report.checkin.streakDays = d.streak_days ?? null;
      } else if (DRY) {
        report.checkin.status = 'not_checked_in';
        report.checkin.expectedCredit = Number(d.daily_credit ?? 0);
      } else {
        const ci = await call({ method: 'POST', path: '/v2/billing/meter/daily-checkin', body: {} });
        const j = requireClaimJson(ci, 'checkin');
        if (j.code === 0) {
          report.checkin.status = 'claimed';
          report.checkin.credit = Number(j.credit ?? j.data?.credit ?? d.daily_credit ?? 0);
          report.checkin.streakDays = Number(j.streak_days ?? j.data?.streak_days ?? 0) || null;
          report.checkin.bonusCredit = Number(j.streak_bonus_credit ?? j.data?.streak_bonus_credit ?? 0);
          report.checkin.isStreakDay = !!(j.is_streak_day ?? j.data?.is_streak_day);
        } else {
          report.checkin.status = CHECKIN_STATUS[j.code] || 'failed';
          if (ALREADY_CHECKED_IN.has(j.code)) report.checkin.credit = 0;
          else fail('checkin', { code: j.code, message: j.msg || j.message || 'checkin failed' });
        }
      }
    } catch (e) {
      report.checkin.status = 'failed';
      fail('checkin', e);
    }

    // ---------- 2. growth tasks ----------
    try {
      const data = await read({ method: 'GET', path: '/v2/activity/growth/tasks' }, 'growth-tasks');
      const tasks = Array.isArray(data.tasks) ? data.tasks : [];
      report.tasks.checked = tasks.length;
      for (const task of tasks) {
        const code = task.task_code;
        const status = task.accept_status;
        const item = {
          code,
          title: task.title || code,
          status,
          rewardCredit: Number(task.reward_credit ?? 0),
          progress: task.progress ? `${task.progress.current}/${task.progress.target}` : null,
        };
        if (!code) {
          item.error = { code: 'E_BAD_TASK', msg: 'task_code missing' };
          report.tasks.failed.push(item);
          fail('task-claim', { code: 'E_BAD_TASK', message: 'growth task is missing task_code' });
          continue;
        }
        if (status === 'completed' || status === 'claimable') {
          report.tasks.claimable.push(item);
          if (DRY) continue;
          try {
            const cl = await call({ method: 'POST', path: `/activity/growth/tasks/${encodeURIComponent(code)}/claim`, body: {} });
            const j = requireClaimJson(cl, 'task-claim:' + code);
            if (j.code === 0) {
              item.claimedCredit = Number(j.data?.reward_credit ?? j.data?.credit ?? item.rewardCredit);
              report.tasks.claimed.push(item);
              report.totalCredit += item.claimedCredit;
            } else {
              item.error = { code: j.code, msg: j.msg || j.message };
              report.tasks.failed.push(item);
              fail('task-claim:' + code, { code: j.code, message: item.error.msg || 'claim failed' });
            }
          } catch (e) {
            item.error = { code: e.code, msg: e.message };
            report.tasks.failed.push(item);
            fail('task-claim:' + code, e);
          }
        } else if (status === 'claimed' || status === 'received') {
          report.tasks.skipped.push({ code, title: item.title, status, done: true });
        } else {
          report.tasks.skipped.push({ code, title: item.title, status, done: false });
        }
      }
    } catch (e) { fail('growth-tasks', e); }

    // ---------- 3. buddy travel ----------
    try {
      const d = await read({ method: 'GET', path: '/activity/growth/buddy/travel/status' }, 'travel-status');
      report.travel.stateBefore = d.state || null;
      report.travel.dailyLimitReached = !!d.daily_limit_reached;
      report.travel.rewardPreview = Number(d.reward_credit ?? 0);
      report.travel.arriveAt = d.arrive_at ?? null;

      let state = d.state || null;
      if (state === 'arrived') {
        if (DRY) {
          report.travel.status = 'claimable';
        } else {
          const cl = await call({ method: 'POST', path: '/activity/growth/buddy/travel/claim', body: {} });
          const j = requireClaimJson(cl, 'travel-claim');
          if (j.code === 0) {
            report.travel.status = 'claimed';
            report.travel.credit = Number(j.data?.reward_credit ?? j.reward_credit ?? d.reward_credit ?? 0);
            report.totalCredit += report.travel.credit;
            try {
              const afterClaim = await read({ method: 'GET', path: '/activity/growth/buddy/travel/status' }, 'travel-status-after-claim');
              state = afterClaim.state || 'idle';
              report.travel.dailyLimitReached = !!afterClaim.daily_limit_reached;
              report.travel.arriveAt = afterClaim.arrive_at ?? report.travel.arriveAt;
              report.travel.rewardPreview = Number(afterClaim.reward_credit ?? report.travel.rewardPreview);
            } catch (e) {
              fail('travel-status-after-claim', e);
              state = null;
            }
          } else {
            report.travel.status = 'claim_failed';
            fail('travel-claim', { code: j.code, message: j.msg || j.message || 'claim failed' });
            state = 'arrived';
          }
        }
      }

      if (state === 'traveling') {
        if (report.travel.status !== 'claimed') report.travel.status = 'traveling';
      } else if (state === 'idle') {
        if (report.travel.status !== 'claimed') report.travel.status = 'idle';
        if (DRY || NO_DEPART) {
          report.travel.departed = report.travel.departed ?? null;
        } else if (report.travel.dailyLimitReached) {
          if (report.travel.status !== 'claimed') report.travel.status = 'idle_limit_reached';
        } else {
          try {
            const cfg = await read({ method: 'GET', path: '/activity/growth/buddy/travel/config' }, 'travel-config');
            const locs = Array.isArray(cfg.locations) ? cfg.locations.filter((loc) => loc && loc.id !== undefined && loc.id !== null) : [];
            if (!locs.length) throw new Error('travel config returned no locations');
            const pick = locs[Math.floor(Math.random() * locs.length)];
            const dp = await call({ method: 'POST', path: '/activity/growth/buddy/travel/depart', body: { location_id: pick.id } });
            const j = requireClaimJson(dp, 'travel-depart');
            if (j.code === 0) {
              report.travel.departed = { locationId: pick.id, name: pick.name, arriveAt: j.data?.arrive_at ?? null };
              const after = await read({ method: 'GET', path: '/activity/growth/buddy/travel/status' }, 'travel-status-after-depart');
              report.travel.stateAfter = after.state || null;
              report.travel.arriveAt = after.arrive_at ?? report.travel.departed.arriveAt;
              report.travel.rewardPreview = Number(after.reward_credit ?? report.travel.rewardPreview);
            } else {
              throw Object.assign(new Error(j.msg || j.message || 'depart failed'), { code: j.code });
            }
          } catch (e) { fail('travel-depart', e); }
        }
      } else if (state && state !== 'arrived') {
        report.travel.status = 'unknown_state';
        fail('travel-status', { code: 'E_UNKNOWN_STATE', message: 'unrecognized travel state: ' + state });
      } else if (!state && report.travel.status === 'unknown') {
        report.travel.status = 'failed';
        fail('travel-status', { code: 'E_BAD_RESPONSE', message: 'travel status missing state' });
      }
    } catch (e) {
      report.travel.status = 'failed';
      fail('travel-status', e);
    }

    // ---------- 4. balance after ----------
    try {
      const data = await read({ method: 'POST', path: '/billing/meter/get-user-resource-summary', body: {} }, 'balance-after');
      const n = Number(data.TotalCredits);
      if (!Number.isFinite(n)) throw Object.assign(new Error('balance-after: TotalCredits missing'), { code: 'E_BAD_RESPONSE' });
      report.balance.after = n;
    } catch (e) { fail('balance-after', e); }
  } finally {
    c.close();
  }

  report.totalCredit += Number(report.checkin.credit || 0);
  report.checkin.credit = Number(report.checkin.credit || 0);

  try { writeAudit(report); } catch { /* report still goes to stdout */ }
  return report;
}

function fmt(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function hhmm(ts) {
  if (!ts) return null;
  const n = Number(ts);
  const d = Number.isFinite(n) && n > 1e9 ? new Date(n * 1000) : new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderMarkdown(r) {
  const L = [];
  const when = new Date(r.runAt);
  const p = (x) => String(x).padStart(2, '0');
  L.push(`## WorkBuddy 每日签到 · ${when.getFullYear()}-${p(when.getMonth() + 1)}-${p(when.getDate())} ${p(when.getHours())}:${p(when.getMinutes())}`);
  L.push('');
  L.push('| 项目 | 状态 | 本次到账 |');
  L.push('|---|---|---|');

  const ciMap = {
    claimed: `已签到${r.checkin.streakDays ? `（连续 ${r.checkin.streakDays} 天）` : ''}`,
    already_checked_in: `今日已签到${r.checkin.streakDays ? `（连续 ${r.checkin.streakDays} 天）` : ''}，跳过`,
    not_checked_in: `未签到，可领 ${fmt(r.checkin.expectedCredit ?? r.checkin.dailyCredit)}（dry-run 未执行）`,
    inactive: '签到活动未开启',
    not_eligible: '不符合签到条件',
    event_ended: '签到活动已结束',
    failed: '失败',
  };
  L.push(`| 每日签到 | ${ciMap[r.checkin.status] || r.checkin.status} | +${fmt(r.checkin.credit)} |`);

  const t = r.tasks;
  const claimedList = t.claimed.filter((x) => !x.error);
  const taskDesc = t.checked === 0
    ? '接口未返回任务'
    : `检查 ${t.checked} 项，可领 ${t.claimable.length} 项，成功 ${claimedList.length} 项`;
  L.push(`| 成长任务 | ${taskDesc} | +${fmt(claimedList.reduce((s, x) => s + (x.claimedCredit || 0), 0))} |`);

  let tv;
  if (r.travel.status === 'claimed' && r.travel.departed) {
    tv = `已领取，并已代派出「${r.travel.departed.name}」，${hhmm(r.travel.arriveAt) || ''}到达`;
  } else if (r.travel.status === 'claimed') tv = '已领取';
  else if (r.travel.status === 'claimable') tv = '有奖励待领（dry-run 未执行）';
  else if (r.travel.status === 'traveling') tv = `出行中，${hhmm(r.travel.arriveAt) || '稍后'}到达`;
  else if (r.travel.status === 'idle' && r.travel.departed) tv = `已代派出「${r.travel.departed.name}」，${hhmm(r.travel.arriveAt) || ''}到达`;
  else if (r.travel.status === 'idle_limit_reached') tv = '今日已出行，次数用尽';
  else if (r.travel.status === 'idle') tv = '喵喵在家，无待领奖励';
  else if (r.travel.status === 'unknown_state') tv = `未识别状态 ${r.travel.stateBefore || ''}`.trim();
  else tv = r.travel.status;
  L.push(`| 派喵喵旅行 | ${tv} | +${fmt(r.travel.credit)} |`);

  L.push(`| **合计** | | **+${fmt(r.totalCredit)}** |`);
  L.push('');
  L.push(`- 积分余额：${fmt(r.balance.before)} → **${fmt(r.balance.after)}**`);

  if (t.skipped.length) {
    const done = t.skipped.filter((x) => x.done);
    const pending = t.skipped.filter((x) => !x.done);
    if (done.length) L.push(`- 成长任务已领过：${done.map((x) => x.title).join('、')}`);
    if (pending.length) L.push(`- 成长任务进行中：${pending.map((x) => `${x.title}（${x.status}）`).join('、')}`);
  }
  if (r.travel.rewardPreview && r.travel.status !== 'claimed') {
    L.push(`- 旅行奖励预览：${fmt(r.travel.rewardPreview)} 积分，到达后下次运行领取`);
  }
  if (r.mode === 'dry-run') L.push('- 本次为只读探测（dry-run），未执行任何领取');

  if (r.failures.length) {
    L.push('');
    L.push('**失败项**');
    for (const f of r.failures) L.push(`- ${f.scope}：${f.message}${f.code ? `（code ${f.code}）` : ''}`);
  } else {
    L.push('');
    L.push('失败项：无');
  }
  return L.join('\n');
}

function hintFor(code) {
  if (code === 'E_NO_ENDPOINT') return '未找到本机 IPC 桥接文件，请确认 WorkBuddy 桌面客户端已启动';
  if (code === 'E_BAD_ENDPOINT') return 'IPC 桥接文件损坏或不完整，请重开 WorkBuddy 桌面客户端';
  if (code === 'E_NOT_CONNECTED') return '客户端未登录，请先登录 WorkBuddy 桌面客户端';
  if (code === 'ENOENT') return '命名管道不存在，客户端可能已退出或正在重启';
  if (code === 'E_HANDSHAKE_TIMEOUT' || code === 'E_CONNECT_TIMEOUT') return 'IPC 握手超时，请重开 WorkBuddy 桌面客户端后重试一次';
  if (code === 'E_BAD_SERVER_PROOF') return 'IPC 握手校验失败，请重开 WorkBuddy 桌面客户端';
  if (code === 'E_NO_PIPE') return '客户端未登录或 IPC 通道不可用，请先登录 WorkBuddy';
  return '';
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(usage());
    return;
  }
  if (opts.unknown.length) {
    const err = new Error('unknown argument: ' + opts.unknown.join(' '));
    err.code = 'E_BAD_ARGS';
    throw err;
  }
  const report = await runDaily(opts);
  console.log(opts.json ? JSON.stringify(report, null, 2) : renderMarkdown(report));
}

module.exports = {
  parseArgs,
  usage,
  runDaily,
  renderMarkdown,
  fmt,
  hhmm,
  hintFor,
};

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(JSON.stringify({ ok: false, code: e.code || null, message: e.message, hint: hintFor(e.code) }, null, 2));
    process.exit(1);
  });
}
