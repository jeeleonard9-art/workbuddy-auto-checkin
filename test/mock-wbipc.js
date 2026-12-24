'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { proof } = require('../scripts/wbipc');

function jsonBody(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function defaultRoutes() {
  return {
    'POST /billing/meter/get-user-resource-summary': () => ({
      status: 200,
      json: { code: 0, data: { TotalCredits: 1234 } },
    }),
    'POST /v2/billing/meter/checkin-activity-status': () => ({
      status: 200,
      json: {
        code: 0,
        data: {
          active: true,
          today_checked_in: false,
          streak_days: 2,
          daily_credit: 100,
          activity_name: 'daily',
          season: 1,
        },
      },
    }),
    'POST /v2/billing/meter/daily-checkin': () => ({
      status: 200,
      json: { code: 0, credit: 100, streak_days: 3, data: { credit: 100, streak_days: 3 } },
    }),
    'GET /v2/activity/growth/tasks': () => ({
      status: 200,
      json: {
        code: 0,
        data: {
          tasks: [
            { task_code: 'share', title: 'Share', accept_status: 'completed', reward_credit: 20 },
            { task_code: 'read', title: 'Read', accept_status: 'in_progress', reward_credit: 10, progress: { current: 1, target: 3 } },
          ],
        },
      },
    }),
    'POST /activity/growth/tasks/share/claim': () => ({
      status: 200,
      json: { code: 0, data: { reward_credit: 20 } },
    }),
    'GET /activity/growth/buddy/travel/status': () => ({
      status: 200,
      json: { code: 0, data: { state: 'idle', daily_limit_reached: false, reward_credit: 30 } },
    }),
    'GET /activity/growth/buddy/travel/config': () => ({
      status: 200,
      json: { code: 0, data: { locations: [{ id: 4, name: 'Park' }] } },
    }),
    'POST /activity/growth/buddy/travel/depart': () => ({
      status: 200,
      json: { code: 0, data: { arrive_at: Math.floor(Date.now() / 1000) + 7200 } },
    }),
    'POST /activity/growth/buddy/travel/claim': () => ({
      status: 200,
      json: { code: 0, data: { reward_credit: 30 } },
    }),
  };
}

async function startMockBroker(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbipc-mock-'));
  const socketPath = path.join(dir, 'wbipc.sock');
  const endpointFile = path.join(dir, 'endpoint.json');
  const ticket = options.ticket || crypto.randomBytes(24).toString('base64url');
  const endpoint = socketPath;
  const routes = { ...defaultRoutes(), ...(options.routes || {}) };
  const requests = [];
  const state = {
    travel: options.travelState || 'idle',
    checkedIn: !!options.checkedIn,
  };

  fs.writeFileSync(endpointFile, JSON.stringify({ endpoint, ticket }), { mode: 0o600 });

  const server = net.createServer((sock) => {
    let buf = '';
    let clientNonce = null;
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      for (;;) {
        const i = buf.indexOf('\n');
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === 'session_hello') {
          clientNonce = msg.client_nonce;
          const serverNonce = crypto.randomBytes(12).toString('base64url');
          sock._serverNonce = serverNonce;
          const serverProof = options.badServerProof
            ? 'invalid-proof'
            : proof(ticket, 'server', { protocol: 1, endpoint, clientNonce, serverNonce });
          sock.write(JSON.stringify({
            type: 'session_challenge',
            protocol: 1,
            server_nonce: serverNonce,
            server_proof: options.omitServerProof ? undefined : serverProof,
          }) + '\n');
        } else if (msg.type === 'session_prove') {
          const expected = proof(ticket, 'client', {
            protocol: 1,
            endpoint,
            clientNonce,
            serverNonce: sock._serverNonce,
          });
          if (msg.client_proof !== expected) {
            sock.write(JSON.stringify({ type: 'session_hello_error', code: 'E_TICKET_INVALID' }) + '\n');
            sock.end();
            return;
          }
          sock.write(JSON.stringify({
            type: 'session_hello_ack',
            protocol: 1,
            pipes: ['wb.request'],
          }) + '\n');
        } else if (msg.method === 'broker/GetPipe') {
          sock.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { channel: 'c:wb.request', methods: ['http.fetch'] },
          }) + '\n');
        } else if (msg.method === 'c:wb.request/http.fetch') {
          const params = msg.params || {};
          const key = String(params.method || 'GET').toUpperCase() + ' ' + params.path;
          let body = null;
          if (params.body_b64) {
            try { body = JSON.parse(Buffer.from(params.body_b64, 'base64').toString('utf8')); } catch { body = null; }
          }
          requests.push({ key, body, path: params.path, method: params.method });
          const handler = routes[key];
          let reply;
          if (!handler) {
            reply = { status: 404, json: { code: 404, msg: 'not found: ' + key } };
          } else {
            reply = handler({ body, state, requests });
          }
          if (typeof reply === 'function') reply = reply();
          sock.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              status: reply.status,
              headers: { 'content-type': 'application/json' },
              body_b64: jsonBody(reply.json !== undefined ? reply.json : { raw: reply.text || '' }),
            },
          }) + '\n');
        } else if (msg.id !== undefined) {
          sock.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: 'E_METHOD_UNKNOWN', message: 'unknown method' },
          }) + '\n');
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });

  return {
    dir,
    socketPath,
    endpointFile,
    ticket,
    requests,
    state,
    routes,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { startMockBroker, defaultRoutes };
