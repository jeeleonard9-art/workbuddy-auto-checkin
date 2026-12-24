#!/usr/bin/env node
// Orchestrator used by the Windows scheduled task (runner/daily-checkin.ps1).
//
//   1) Wait until the WorkBuddy desktop IPC broker accepts a handshake
//      (only when WBIPC_WAIT_MS / --wait-ms > 0, i.e. we launched the client
//      or the existing client may still be starting).
//   2) Spawn run-daily.js, forward its report, exit with the same exit code.
//
// No business logic is duplicated here: the check-in itself is still done by
// run-daily.js so the skill's idempotency guarantees stay intact.
const path = require('path');
const { spawn } = require('child_process');
const { WbipcClient } = require('./wbipc');

function parseWaitMs(argv, env) {
  let wait = Number(env.WBIPC_WAIT_MS || 0);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--wait-ms') {
      wait = Number(argv[i + 1]);
      i++;
    } else if (a.startsWith('--wait-ms=')) {
      wait = Number(a.slice('--wait-ms='.length));
    }
  }
  return Number.isFinite(wait) && wait > 0 ? wait : 0;
}

function forwardedArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--wait-ms') { i++; continue; }
    if (a.startsWith('--wait-ms=')) continue;
    out.push(a);
  }
  return out;
}

const RUN_TIMEOUT_MS = Number(process.env.WB_RUN_TIMEOUT_MS || 180000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitReady(ms) {
  const start = Date.now();
  let lastErr = null;
  for (;;) {
    try {
      const c = await WbipcClient.connect({ attempts: 1 });
      c.close();
      return Date.now() - start;
    } catch (e) {
      lastErr = e;
    }
    if (Date.now() - start >= ms) {
      const err = new Error('wbipc broker not ready within ' + ms + 'ms: ' + (lastErr && lastErr.message));
      err.code = (lastErr && lastErr.code) || 'E_WAIT_TIMEOUT';
      throw err;
    }
    await sleep(1000);
  }
}

function runDaily(extraArgs) {
  return new Promise((resolve) => {
    const script = path.join(__dirname, 'run-daily.js');
    const child = spawn(process.execPath, [script, ...extraArgs], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    const err = [];
    let finished = false;
    const timeoutMs = Number.isFinite(RUN_TIMEOUT_MS) && RUN_TIMEOUT_MS > 0 ? RUN_TIMEOUT_MS : 180000;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch {}
      resolve({ code: 124, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8') + '\nrun-daily.js timed out after ' + timeoutMs + 'ms' });
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code: 1, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8') + '\nspawn error: ' + e.message });
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ code: code == null ? 1 : code, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8') });
    });
  });
}

async function main(argv, env) {
  const waitMs = parseWaitMs(argv, env || process.env);
  try {
    if (waitMs > 0) {
      const waited = await waitReady(waitMs);
      process.stderr.write('[auto-run] wbipc broker ready after ' + waited + 'ms\n');
    }
  } catch (e) {
    process.stderr.write(JSON.stringify({ ok: false, code: e.code || null, message: e.message, hint: '后台启动的 WorkBuddy 客户端在等待时间内未就绪' }) + '\n');
    process.exit(1);
  }
  const r = await runDaily(forwardedArgs(argv));
  if (r.out.length) process.stdout.write(r.out);
  if (r.err) process.stderr.write(r.err);
  process.exit(r.code);
}

module.exports = { parseWaitMs, forwardedArgs, waitReady, runDaily };

if (require.main === module) {
  main(process.argv.slice(2), process.env);
}
