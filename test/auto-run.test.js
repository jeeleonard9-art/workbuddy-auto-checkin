'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseWaitMs, forwardedArgs } = require('../scripts/auto-run');
const { startMockBroker } = require('./mock-wbipc');

describe('auto-run argument parsing', () => {
  it('reads wait time from env or --wait-ms and forwards the rest', () => {
    assert.equal(parseWaitMs([], { WBIPC_WAIT_MS: '1500' }), 1500);
    assert.equal(parseWaitMs(['--wait-ms', '2000'], {}), 2000);
    assert.equal(parseWaitMs(['--wait-ms=2500'], { WBIPC_WAIT_MS: '1' }), 2500);
    assert.equal(parseWaitMs(['--wait-ms', 'nope'], {}), 0);
    assert.deepEqual(forwardedArgs(['--wait-ms', '2000', '--dry-run', '--json']), ['--dry-run', '--json']);
  });
});

describe('auto-run orchestrator', () => {
  it('waits for the broker, then runs the daily script', async () => {
    const broker = await startMockBroker();
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-logs-'));
    try {
      const res = await new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'auto-run.js'), '--dry-run', '--json'], {
          env: {
            ...process.env,
            WBIPC_ENDPOINT_FILE: broker.endpointFile,
            WBIPC_WAIT_MS: '3000',
            WB_LOG_DIR: logDir,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const out = [];
        const err = [];
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => err.push(d));
        child.on('close', (code) => resolve({
          code,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        }));
      });
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stderr, /wbipc broker ready/);
      const report = JSON.parse(res.stdout);
      assert.equal(report.mode, 'dry-run');
    } finally {
      await broker.close();
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });
});
