// Minimal client for the WorkBuddy local IPC broker (wbipc).
// Protocol: newline-delimited JSON frames over a named pipe (Windows) or
// unix domain socket, HMAC-SHA256 handshake, then JSON-RPC 2.0 calls.
// The broker proxies authenticated HTTP requests to the WorkBuddy backend
// on behalf of the logged-in desktop session, so no token is stored here.
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function endpointPath() {
  if (process.env.WBIPC_ENDPOINT_FILE) return process.env.WBIPC_ENDPOINT_FILE;
  return path.join(os.homedir(), '.workbuddy', 'wbipc', 'endpoint.json');
}

function readEndpoint() {
  const p = endpointPath();
  if (!fs.existsSync(p)) {
    const e = new Error('IPC endpoint file not found: ' + p + ' (is the WorkBuddy desktop client running?)');
    e.code = 'E_NO_ENDPOINT';
    throw e;
  }
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!j.endpoint || !j.ticket) {
    const e = new Error('IPC endpoint file is missing endpoint/ticket fields');
    e.code = 'E_BAD_ENDPOINT';
    throw e;
  }
  return { endpoint: j.endpoint, ticket: j.ticket };
}

function transcript(role, protocol, endpoint, clientNonce, serverNonce) {
  const parts = [role === 'server' ? 'wbipc-s' : 'wbipc-c', String(protocol), endpoint, clientNonce, serverNonce];
  const bufs = [];
  for (const s of parts) {
    const b = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length, 0);
    bufs.push(len, b);
  }
  return Buffer.concat(bufs);
}

function proof(ticket, role, t) {
  return crypto.createHmac('sha256', Buffer.from(ticket, 'utf8'))
    .update(transcript(role, t.protocol, t.endpoint, t.clientNonce, t.serverNonce))
    .digest('base64url');
}

class WbipcClient {
  constructor(sock, pending) {
    this.sock = sock;
    this.pending = pending;
    this.nextId = 1;
  }

  static async connect() {
    const { endpoint, ticket } = readEndpoint();
    const sock = net.connect({ path: endpoint });
    const pending = new Map();
    let buf = Buffer.alloc(0);

    const send = (obj) => sock.write(Buffer.from(JSON.stringify(obj) + '\n', 'utf8'));

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const i = buf.indexOf(10);
        if (i < 0) break;
        const line = buf.subarray(0, i).toString('utf8');
        buf = buf.subarray(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(Object.assign(new Error(msg.error.message || 'rpc error'), { code: msg.error.code, data: msg.error.data }));
          else resolve(msg.result);
        } else if (msg.type) {
          sock.emit('frame', msg);
        }
      }
    });

    const clientNonce = crypto.randomBytes(16).toString('base64url');
    const ticketId = crypto.createHash('sha256').update(ticket, 'utf8').digest('hex').slice(0, 16);

    const helloAck = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error('IPC handshake timeout'), { code: 'E_HANDSHAKE_TIMEOUT' })), 5000);
      timer.unref();
      const onFrame = (m) => {
        if (m.type === 'session_challenge') {
          const clientProof = proof(ticket, 'client', { protocol: 1, endpoint, clientNonce, serverNonce: m.server_nonce });
          send({ type: 'session_prove', client_proof: clientProof });
        } else if (m.type === 'session_hello_ack') {
          clearTimeout(timer);
          sock.removeListener('frame', onFrame);
          resolve(m);
        } else if (m.type === 'session_hello_error') {
          clearTimeout(timer);
          sock.removeListener('frame', onFrame);
          reject(Object.assign(new Error('IPC handshake rejected: ' + m.code), { code: m.code }));
        }
      };
      sock.on('frame', onFrame);
    });

    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });

    send({
      type: 'session_hello',
      protocol_min: 1,
      protocol_max: 1,
      client_nonce: clientNonce,
      ticket_id: ticketId,
      client: { kind: 'script', id: 'workbuddy-auto-checkin', version: '2' },
    });

    const ack = await helloAck;
    const c = new WbipcClient(sock, pending);
    c.helloAck = ack;
    const pipe = await c.rpc('broker/GetPipe', { pipe: 'wb.request' });
    c.channel = pipe.channel;
    return c;
  }

  rpc(method, params, mode) {
    const id = this.nextId++;
    const frame = { jsonrpc: '2.0', id, method, params: params ?? {} };
    if (mode) frame.mode = mode;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(Object.assign(new Error('IPC rpc timeout: ' + method), { code: 'E_RPC_TIMEOUT' }));
        }
      }, 60000);
      timer.unref();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.sock.write(Buffer.from(JSON.stringify(frame) + '\n', 'utf8'));
    });
  }

  // opts: { method, path, query, headers, body (object|string|undefined) }
  async http(opts) {
    const method = (opts.method || 'GET').toUpperCase();
    const params = { method, path: opts.path };
    if (opts.query) params.query = opts.query;
    if (opts.headers) params.headers = opts.headers;
    if (opts.body !== undefined) {
      const raw = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      params.body_b64 = Buffer.from(raw, 'utf8').toString('base64');
      params.headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
    }
    const res = await this.rpc(`${this.channel}/http.fetch`, params, 'call');
    const text = Buffer.from(res.body_b64 || '', 'base64').toString('utf8');
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, json, text, headers: res.headers };
  }

  close() { try { this.sock.destroy(); } catch {} }
}

module.exports = { WbipcClient, readEndpoint };

// Self-test: `node wbipc.js`
if (require.main === module) {
  (async () => {
    const c = await WbipcClient.connect();
    const r = await c.http({ method: 'POST', path: '/v2/billing/meter/checkin-activity-status', body: {} });
    console.log('http', r.status, (r.text || '').slice(0, 800));
    c.close();
  })().catch((e) => { console.error('ERR', e.code || '', e.message); process.exit(1); });
}
