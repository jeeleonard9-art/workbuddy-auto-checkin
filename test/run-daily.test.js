'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs, renderMarkdown } = require('../scripts/run-daily');
const { startMockBroker } = require('./mock-wbipc');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'run-daily.js');

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

describe('CLI parsing', () => {
  it('accepts known flags and rejects typos that would otherwise run live', () => {
    assert.deepEqual(parseArgs(['--dry-run', '--json']), {
      dry: true, json: true, noDepart: false, help: false, unknown: [],
    });
    assert.deepEqual(parseArgs(['--dryrun']).unknown, ['--dryrun']);
  });

  it('prints help without connecting', async () => {
    const res = await runCli(['--help'], { WBIPC_ENDPOINT_FILE: '/tmp/does-not-exist-wbipc.json' });
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Usage: node run-daily\.js/);
  });

  it('exits non-zero on unknown flags', async () => {
    const res = await runCli(['--dryrun'], { WBIPC_ENDPOINT_FILE: '/tmp/does-not-exist-wbipc.json' });
    assert.equal(res.code, 1);
    const payload = JSON.parse(res.stderr);
    assert.equal(payload.code, 'E_BAD_ARGS');
  });
});

describe('markdown report', () => {
  it('renders claimed travel plus a follow-up departure', () => {
    const md = renderMarkdown({
      runAt: '2026-12-24T03:59:00.000Z',
      mode: 'live',
      checkin: { status: 'claimed', credit: 100, streakDays: 3 },
      tasks: { checked: 1, claimable: [{}], claimed: [{ claimedCredit: 20 }], skipped: [], failed: [] },
      travel: {
        status: 'claimed',
        credit: 30,
        departed: { name: 'Park' },
        arriveAt: 1798080000,
        rewardPreview: 30,
      },
      balance: { before: 1000, after: 1150 },
      totalCredit: 150,
      failures: [],
    });
    assert.match(md, /已签到（连续 3 天）/);
    assert.match(md, /已领取，并已代派出「Park」/);
    assert.match(md, /\+\s*150|\+150/);
    assert.match(md, /失败项：无/);
  });
});

describe('daily routine against a mock broker', () => {
  async function withBroker(options, fn) {
    const broker = await startMockBroker(options);
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-logs-'));
    try {
      return await fn(broker, {
        WBIPC_ENDPOINT_FILE: broker.endpointFile,
        WB_LOG_DIR: logDir,
      });
    } finally {
      await broker.close();
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  }

  it('dry-run reads state and does not claim or depart', async () => {
    await withBroker({}, async (broker, env) => {
      const res = await runCli(['--dry-run', '--json'], env);
      assert.equal(res.code, 0, res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.mode, 'dry-run');
      assert.equal(report.checkin.status, 'not_checked_in');
      assert.equal(report.travel.status, 'idle');
      const writes = broker.requests.filter((r) => r.method === 'POST' && /daily-checkin|\/claim|\/depart/.test(r.path));
      assert.equal(writes.length, 0);
    });
  });

  it('claims check-in, growth rewards, and departs when idle', async () => {
    await withBroker({}, async (broker, env) => {
      const res = await runCli(['--json'], env);
      assert.equal(res.code, 0, res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.checkin.status, 'claimed');
      assert.equal(report.checkin.credit, 100);
      assert.equal(report.tasks.claimed.length, 1);
      assert.equal(report.travel.departed.name, 'Park');
      assert.equal(report.totalCredit, 120);
      assert.equal(broker.requests.some((r) => r.path === '/v2/billing/meter/daily-checkin'), true);
      assert.equal(broker.requests.some((r) => r.path === '/activity/growth/buddy/travel/depart'), true);
    });
  });

  it('claims an arrived trip and then departs for the next reward', async () => {
    let claimed = false;
    await withBroker({
      routes: {
        'GET /activity/growth/buddy/travel/status': () => ({
          status: 200,
          json: {
            code: 0,
            data: claimed
              ? { state: 'idle', daily_limit_reached: false, reward_credit: 30 }
              : { state: 'arrived', daily_limit_reached: false, reward_credit: 30 },
          },
        }),
        'POST /activity/growth/buddy/travel/claim': () => {
          claimed = true;
          return { status: 200, json: { code: 0, data: { reward_credit: 30 } } };
        },
      },
    }, async (broker, env) => {
      const res = await runCli(['--json'], env);
      assert.equal(res.code, 0, res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.travel.status, 'claimed');
      assert.equal(report.travel.credit, 30);
      assert.equal(report.travel.departed.name, 'Park');
      assert.equal(broker.requests.some((r) => r.path === '/activity/growth/buddy/travel/claim'), true);
      assert.equal(broker.requests.some((r) => r.path === '/activity/growth/buddy/travel/depart'), true);
    });
  });

  it('does not claim or depart when status reads fail', async () => {
    await withBroker({
      routes: {
        'POST /v2/billing/meter/checkin-activity-status': () => ({
          status: 500,
          json: { code: 500, msg: 'upstream error' },
        }),
        'GET /activity/growth/buddy/travel/status': () => ({
          status: 503,
          json: { msg: 'unavailable' },
        }),
      },
    }, async (broker, env) => {
      const res = await runCli(['--json'], env);
      assert.equal(res.code, 0, res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.checkin.status, 'failed');
      assert.equal(report.travel.status, 'failed');
      assert.equal(broker.requests.some((r) => r.path === '/v2/billing/meter/daily-checkin'), false);
      assert.equal(broker.requests.some((r) => r.path === '/activity/growth/buddy/travel/depart'), false);
      assert.equal(broker.requests.some((r) => r.path === '/activity/growth/buddy/travel/claim'), false);
    });
  });

  it('treats check-in code 10001 as already checked in', async () => {
    await withBroker({
      routes: {
        'POST /v2/billing/meter/daily-checkin': () => ({
          status: 200,
          json: { code: 10001, msg: 'already checked in' },
        }),
      },
    }, async (_broker, env) => {
      const res = await runCli(['--json'], env);
      assert.equal(res.code, 0, res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.checkin.status, 'already_checked_in');
      assert.equal(report.failures.some((f) => f.scope === 'checkin'), false);
    });
  });

  it('honors --no-depart', async () => {
    await withBroker({}, async (broker, env) => {
      const res = await runCli(['--json', '--no-depart'], env);
      assert.equal(res.code, 0, res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.travel.status, 'idle');
      assert.equal(report.travel.departed, null);
      assert.equal(broker.requests.some((r) => r.path === '/activity/growth/buddy/travel/depart'), false);
    });
  });
});
