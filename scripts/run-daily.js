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
const { WbipcClient } = require('./wbipc');
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
const JSON_OUT = argv.includes('--json');
const NO_DEPART = argv.includes('--no-depart');

const report = {
  runAt: new Date().toISOString(),
  mode: DRY ? 'dry-run' : 'live',
  checkin: { status: 'unknown', credit: 0 },
  tasks: { checked: 0, claimable: [], claimed: [], skipped: [], failed: [] },
  travel: { status: 'unknown', credit: 0 },
  balance: { before: null, after: null },
  totalCredit: 0,
  failures: [],
};

const fail = (scope, e, extra) => {
  const item = { scope, code: e && e.code, message: e && e.message, ...(extra || {}) };
  report.failures.push(item);
  return item;
};

async function main() {
  const c = await WbipcClient.connect();
  const call = (opts) => c.http(opts);

  // ---------- balance before ----------
  try {
    const r = await call({ method: 'POST', path: '/billing/meter/get-user-resource-summary', body: {} });
    report.balance.before = Number(r.json?.data?.TotalCredits ?? NaN);
  } catch (e) { fail('balance-before', e); }

  // ---------- 1. check-in ----------
  try {
    const st = await call({ method: 'POST', path: '/v2/billing/meter/checkin-activity-status', body: {} });
    const d = st.json?.data || {};
    report.checkin.activity = d.activity_name || null;
    report.checkin.season = d.season || null;
    report.checkin.streakDaysBefore = d.streak_days ?? null;
    report.checkin.dailyCredit = d.daily_credit ?? null;

    if (d.active === false) {
      report.checkin.status = 'inactive';
    } else if (d.today_checked_in) {
      report.checkin.status = 'already_checked_in';
      report.checkin.streakDays = d.streak_days ?? null;
    } else if (DRY) {
      report.checkin.status = 'not_checked_in';
      report.checkin.expectedCredit = Number(d.daily_credit ?? 0);
    } else {
      const ci = await call({ method: 'POST', path: '/v2/billing/meter/daily-checkin', body: {} });
      const j = ci.json || {};
      if (j.code === 0) {
        report.checkin.status = 'claimed';
        report.checkin.credit = Number(j.credit ?? j.data?.credit ?? d.daily_credit ?? 0);
        report.checkin.streakDays = Number(j.streak_days ?? j.data?.streak_days ?? 0) || null;
        report.checkin.bonusCredit = Number(j.streak_bonus_credit ?? j.data?.streak_bonus_credit ?? 0);
        report.checkin.isStreakDay = !!(j.is_streak_day ?? j.data?.is_streak_day);
      } else {
        const map = { 1001: 'already_checked_in', 1002: 'not_eligible', 1003: 'event_ended' };
        report.checkin.status = map[j.code] || 'failed';
        if (j.code === 1001) report.checkin.credit = 0;
        else fail('checkin', { code: j.code, message: j.msg || j.message || 'checkin failed' });
      }
    }
  } catch (e) {
    report.checkin.status = 'failed';
    fail('checkin', e);
  }

  // ---------- 2. growth tasks ----------
  try {
    const t = await call({ method: 'GET', path: '/v2/activity/growth/tasks' });
    const tasks = t.json?.data?.tasks || [];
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
      if (status === 'completed' || status === 'claimable') {
        report.tasks.claimable.push(item);
        if (DRY) continue;
        try {
          const cl = await call({ method: 'POST', path: `/activity/growth/tasks/${encodeURIComponent(code)}/claim`, body: {} });
          const j = cl.json || {};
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
    const st = await call({ method: 'GET', path: '/activity/growth/buddy/travel/status' });
    const d = st.json?.data || {};
    report.travel.stateBefore = d.state || null;
    report.travel.dailyLimitReached = !!d.daily_limit_reached;
    report.travel.rewardPreview = Number(d.reward_credit ?? 0);
    report.travel.arriveAt = d.arrive_at ?? null;

    if (d.state === 'arrived') {
      if (DRY) {
        report.travel.status = 'claimable';
      } else {
        const cl = await call({ method: 'POST', path: '/activity/growth/buddy/travel/claim', body: {} });
        const j = cl.json || {};
        if (j.code === 0) {
          report.travel.status = 'claimed';
          report.travel.credit = Number(j.data?.reward_credit ?? j.reward_credit ?? d.reward_credit ?? 0);
          report.totalCredit += report.travel.credit;
        } else {
          report.travel.status = 'claim_failed';
          fail('travel-claim', { code: j.code, message: j.msg || j.message || 'claim failed' });
        }
      }
    } else if (d.state === 'traveling') {
      report.travel.status = 'traveling';
    } else {
      report.travel.status = 'idle';
      if (DRY || NO_DEPART) {
        report.travel.departed = null;
      } else if (d.daily_limit_reached) {
        report.travel.status = 'idle_limit_reached';
      } else {
        try {
          const cfg = await call({ method: 'GET', path: '/activity/growth/buddy/travel/config' });
          const locs = cfg.json?.data?.locations || [];
          if (!locs.length) throw new Error('travel config returned no locations');
          const pick = locs[Math.floor(Math.random() * locs.length)];
          const dp = await call({ method: 'POST', path: '/activity/growth/buddy/travel/depart', body: { location_id: pick.id } });
          const j = dp.json || {};
          if (j.code === 0) {
            report.travel.departed = { locationId: pick.id, name: pick.name, arriveAt: j.data?.arrive_at ?? null };
            const after = await call({ method: 'GET', path: '/activity/growth/buddy/travel/status' });
            report.travel.stateAfter = after.json?.data?.state || null;
            report.travel.arriveAt = after.json?.data?.arrive_at ?? report.travel.departed.arriveAt;
            report.travel.rewardPreview = Number(after.json?.data?.reward_credit ?? report.travel.rewardPreview);
          } else {
            throw Object.assign(new Error(j.msg || j.message || 'depart failed'), { code: j.code });
          }
        } catch (e) { fail('travel-depart', e); }
      }
    }
  } catch (e) {
    report.travel.status = 'failed';
    fail('travel-status', e);
  }

  // ---------- 4. balance after ----------
  try {
    const r = await call({ method: 'POST', path: '/billing/meter/get-user-resource-summary', body: {} });
    report.balance.after = Number(r.json?.data?.TotalCredits ?? NaN);
  } catch (e) { fail('balance-after', e); }

  c.close();

  report.totalCredit += Number(report.checkin.credit || 0);
  report.checkin.credit = Number(report.checkin.credit || 0);

  // ---------- audit log ----------
  const logDir = path.join(__dirname, '..', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(logDir, `run-${stamp}.json`), JSON.stringify(report, null, 2));
  // keep the 30 most recent audit files
  try {
    const files = fs.readdirSync(logDir).filter((f) => /^run-.*\.json$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - 30))) fs.unlinkSync(path.join(logDir, f));
  } catch { /* best effort */ }

  console.log(JSON_OUT ? JSON.stringify(report, null, 2) : renderMarkdown(report));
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

  // check-in row
  const ciMap = {
    claimed: `已签到${r.checkin.streakDays ? `（连续 ${r.checkin.streakDays} 天）` : ''}`,
    already_checked_in: `今日已签到${r.checkin.streakDays ? `（连续 ${r.checkin.streakDays} 天）` : ''}，跳过`,
    not_checked_in: `未签到，可领 ${fmt(r.checkin.expectedCredit ?? r.checkin.dailyCredit)}（dry-run 未执行）`,
    inactive: '签到活动未开启',
    failed: '失败',
  };
  L.push(`| 每日签到 | ${ciMap[r.checkin.status] || r.checkin.status} | +${fmt(r.checkin.credit)} |`);

  // tasks row
  const t = r.tasks;
  const claimedList = t.claimed.filter((x) => !x.error);
  const taskDesc = t.checked === 0
    ? '接口未返回任务'
    : `检查 ${t.checked} 项，可领 ${t.claimable.length} 项，成功 ${claimedList.length} 项`;
  L.push(`| 成长任务 | ${taskDesc} | +${fmt(claimedList.reduce((s, x) => s + (x.claimedCredit || 0), 0))} |`);

  // travel row
  let tv;
  if (r.travel.status === 'claimed') tv = `已领取${r.travel.stateBefore === 'arrived' ? '' : ''}`;
  else if (r.travel.status === 'claimable') tv = `有奖励待领（dry-run 未执行）`;
  else if (r.travel.status === 'traveling') tv = `出行中，${hhmm(r.travel.arriveAt) || '稍后'}到达`;
  else if (r.travel.status === 'idle' && r.travel.departed) tv = `已代派出「${r.travel.departed.name}」，${hhmm(r.travel.arriveAt) || ''}到达`;
  else if (r.travel.status === 'idle_limit_reached') tv = '今日已出行，次数用尽';
  else if (r.travel.status === 'idle') tv = '喵喵在家，无待领奖励';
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

main().catch((e) => {
  const hint = e.code === 'E_NO_ENDPOINT'
    ? '未找到本机 IPC 桥接文件，请确认 WorkBuddy 桌面客户端已启动'
    : e.code === 'E_NOT_CONNECTED'
      ? '客户端未登录，请先登录 WorkBuddy 桌面客户端'
      : e.code === 'ENOENT'
        ? '命名管道不存在，客户端可能已退出或正在重启'
        : '';
  console.error(JSON.stringify({ ok: false, code: e.code || null, message: e.message, hint }, null, 2));
  process.exit(1);
});
