'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WbipcClient, readEndpoint, proof } = require('../scripts/wbipc');
const { startMockBroker } = require('./mock-wbipc');

describe('wbipc endpoint parsing', () => {
  it('throws E_NO_ENDPOINT when the file is missing', () => {
    const prev = process.env.WBIPC_ENDPOINT_FILE;
    process.env.WBIPC_ENDPOINT_FILE = path.join(os.tmpdir(), 'wbipc-missing-' + Date.now() + '.json');
    try {
      assert.throws(() => readEndpoint(), (err) => err.code === 'E_NO_ENDPOINT');
    } finally {
      if (prev === undefined) delete process.env.WBIPC_ENDPOINT_FILE;
      else process.env.WBIPC_ENDPOINT_FILE = prev;
    }
  });

  it('throws E_BAD_ENDPOINT for malformed JSON and missing fields', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbipc-ep-'));
    const file = path.join(dir, 'endpoint.json');
    const prev = process.env.WBIPC_ENDPOINT_FILE;
    process.env.WBIPC_ENDPOINT_FILE = file;
    try {
      fs.writeFileSync(file, '{not json');
      assert.throws(() => readEndpoint(), (err) => err.code === 'E_BAD_ENDPOINT');
      fs.writeFileSync(file, JSON.stringify({ endpoint: 'x' }));
      assert.throws(() => readEndpoint(), (err) => err.code === 'E_BAD_ENDPOINT');
      fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ endpoint: 'pipe', ticket: 'ticket-value' }));
      assert.deepEqual(readEndpoint(), { endpoint: 'pipe', ticket: 'ticket-value' });
    } finally {
      if (prev === undefined) delete process.env.WBIPC_ENDPOINT_FILE;
      else process.env.WBIPC_ENDPOINT_FILE = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('wbipc handshake', () => {
  let broker;
  const prev = process.env.WBIPC_ENDPOINT_FILE;

  before(async () => {
    broker = await startMockBroker();
    process.env.WBIPC_ENDPOINT_FILE = broker.endpointFile;
  });

  after(async () => {
    if (prev === undefined) delete process.env.WBIPC_ENDPOINT_FILE;
    else process.env.WBIPC_ENDPOINT_FILE = prev;
    if (broker) await broker.close();
  });

  it('connects, verifies proofs, and proxies HTTP', async () => {
    const client = await WbipcClient.connect({ attempts: 1 });
    const res = await client.http({ method: 'POST', path: '/v2/billing/meter/checkin-activity-status', body: {} });
    client.close();
    assert.equal(res.status, 200);
    assert.equal(res.json.data.daily_credit, 100);
  });

  it('computes stable client/server proofs', () => {
    const t = { protocol: 1, endpoint: 'pipe', clientNonce: 'c', serverNonce: 's' };
    const a = proof('ticket', 'client', t);
    const b = proof('ticket', 'server', t);
    assert.notEqual(a, b);
    assert.equal(a, proof('ticket', 'client', t));
  });
});

describe('wbipc rejects a bad server proof', () => {
  it('fails the handshake when server_proof does not match', async () => {
    const broker = await startMockBroker({ badServerProof: true });
    const prev = process.env.WBIPC_ENDPOINT_FILE;
    process.env.WBIPC_ENDPOINT_FILE = broker.endpointFile;
    try {
      await assert.rejects(() => WbipcClient.connect({ attempts: 1 }), (err) => err.code === 'E_BAD_SERVER_PROOF');
    } finally {
      if (prev === undefined) delete process.env.WBIPC_ENDPOINT_FILE;
      else process.env.WBIPC_ENDPOINT_FILE = prev;
      await broker.close();
    }
  });
});
