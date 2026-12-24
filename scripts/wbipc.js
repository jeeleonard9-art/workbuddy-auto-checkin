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

const MAX_FRAME_BYTES = 1_048_576;
const HANDSHAKE_TIMEOUT_MS = 5000;
const CONNECT_TIMEOUT_MS = 5000;
const RPC_TIMEOUT_MS = 60000;
const CONNECT_ATTEMPTS = 3;

function endpointPath() {
  if (process.env.WBIPC_ENDPOINT_FILE) return process.env.WBIPC_ENDPOINT_FILE;
  const configDir = process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), '.workbuddy');
  return path.join(configDir, 'wbipc', 'endpoint.json');
}

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function readEndpoint() {
  const p = endpointPath();
  if (!fs.existsSync(p)) {
    throw fail('E_NO_ENDPOINT', 'IPC endpoint file not found: ' + p + ' (is the WorkBuddy desktop client running?)');
  }
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    throw fail(e.code || 'E_BAD_ENDPOINT', 'Unable to read IPC endpoint file: ' + p);
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    throw fail('E_BAD_ENDPOINT', 'IPC endpoint file is not valid JSON: ' + p);
  }
  if (!j || typeof j !== 'object' || typeof j.endpoint !== 'string' || !j.endpoint || typeof j.ticket !== 'string' || !j.ticket) {
    throw fail('E_BAD_ENDPOINT', 'IPC endpoint file is missing endpoint/ticket fields');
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

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function isTransientConnectError(err) {
  const code = err && err.code;
  return code === 'ENOENT'
    || code === 'ECONNREFUSED'
    || code === 'ECONNRESET'
    || code === 'EPIPE'
    || code === 'E_HANDSHAKE_TIMEOUT'
    || code === 'E_CONNECT_TIMEOUT'
    || code === 'E_NO_ENDPOINT';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class WbipcClient {
  constructor(sock, pending) {
    this.sock = sock;
    this.pending = pending;
    this.nextId = 1;
    this.closed = false;
  }

  static async connect(opts) {
    const attempts = (opts && opts.attempts) || CONNECT_ATTEMPTS;
    let lastErr = null;
    for (let i = 0; i < attempts; i++) {
      try {
        return await WbipcClient.connectOnce();
      } catch (e) {
        lastErr = e;
        if (!isTransientConnectError(e) || i === attempts - 1) throw e;
        await sleep(200 * (i + 1));
      }
    }
    throw lastErr;
  }

  static async connectOnce() {
    const { endpoint, ticket } = readEndpoint();
    const sock = net.connect({ path: endpoint });
    const pending = new Map();
    let buf = Buffer.alloc(0);
    let closed = false;

    const send = (obj) => {
      if (closed || sock.destroyed) throw fail('E_IPC_CLOSED', 'IPC socket is closed');
      sock.write(Buffer.from(JSON.stringify(obj) + '\n', 'utf8'));
    };

    const rejectAll = (err) => {
      for (const { reject } of pending.values()) reject(err);
      pending.clear();
    };

    const shutdown = (err) => {
      if (closed) return;
      closed = true;
      rejectAll(err || fail('E_IPC_CLOSED', 'IPC connection closed'));
      try { sock.destroy(); } catch {}
    };

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_FRAME_BYTES) {
        shutdown(fail('E_FRAME_TOO_LARGE', 'IPC frame exceeded ' + MAX_FRAME_BYTES + ' bytes'));
        return;
      }
      for (;;) {
        const i = buf.indexOf(10);
        if (i < 0) break;
        let line = buf.subarray(0, i).toString('utf8');
        buf = buf.subarray(i + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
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

    sock.on('error', (e) => {
      shutdown(Object.assign(e instanceof Error ? e : new Error(String(e)), { code: (e && e.code) || 'E_IPC_ERROR' }));
    });
    sock.on('close', () => {
      shutdown(fail('E_IPC_CLOSED', 'IPC connection closed'));
    });

    const clientNonce = crypto.randomBytes(16).toString('base64url');
    const ticketId = crypto.createHash('sha256').update(ticket, 'utf8').digest('hex').slice(0, 16);

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        sock.destroy();
        reject(fail('E_CONNECT_TIMEOUT', 'IPC connect timeout'));
      }, CONNECT_TIMEOUT_MS);
      timer.unref();
      sock.once('connect', () => { clearTimeout(timer); resolve(); });
      sock.once('error', (e) => { clearTimeout(timer); reject(e); });
    });

    const helloAck = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(fail('E_HANDSHAKE_TIMEOUT', 'IPC handshake timeout')), HANDSHAKE_TIMEOUT_MS);
      timer.unref();
      const onFrame = (m) => {
        if (m.type === 'session_challenge') {
          if (typeof m.server_nonce !== 'string' || !m.server_nonce) {
            clearTimeout(timer);
            sock.removeListener('frame', onFrame);
            reject(fail('E_BAD_HANDSHAKE', 'IPC handshake challenge missing server_nonce'));
            return;
          }
          const transcriptArgs = { protocol: 1, endpoint, clientNonce, serverNonce: m.server_nonce };
          if (m.server_proof) {
            const expected = proof(ticket, 'server', transcriptArgs);
            if (!safeEqual(expected, m.server_proof)) {
              clearTimeout(timer);
              sock.removeListener('frame', onFrame);
              reject(fail('E_BAD_SERVER_PROOF', 'IPC handshake server proof mismatch'));
              return;
            }
          }
          try {
            send({ type: 'session_prove', client_proof: proof(ticket, 'client', transcriptArgs) });
          } catch (e) {
            clearTimeout(timer);
            sock.removeListener('frame', onFrame);
            reject(e);
          }
        } else if (m.type === 'session_hello_ack') {
          clearTimeout(timer);
          sock.removeListener('frame', onFrame);
          resolve(m);
        } else if (m.type === 'session_hello_error') {
          clearTimeout(timer);
          sock.removeListener('frame', onFrame);
          reject(fail(m.code || 'E_HANDSHAKE_REJECTED', 'IPC handshake rejected: ' + (m.code || 'unknown')));
        }
      };
      sock.on('frame', onFrame);
      sock.once('close', () => {
        clearTimeout(timer);
        sock.removeListener('frame', onFrame);
        reject(fail('E_IPC_CLOSED', 'IPC connection closed during handshake'));
      });
    });

    send({
      type: 'session_hello',
      protocol_min: 1,
      protocol_max: 1,
      client_nonce: clientNonce,
      ticket_id: ticketId,
      client: { kind: 'script', id: 'workbuddy-auto-checkin', version: '2' },
    });

    let ack;
    try {
      ack = await helloAck;
    } catch (e) {
      shutdown(e);
      throw e;
    }

    const c = new WbipcClient(sock, pending);
    c.helloAck = ack;
    c._shutdown = shutdown;
    const pipe = await c.rpc('broker/GetPipe', { pipe: 'wb.request' });
    if (!pipe || typeof pipe.channel !== 'string' || !pipe.channel) {
      c.close();
      throw fail('E_NO_PIPE', 'IPC broker did not return a wb.request channel (client may be logged out)');
    }
    c.channel = pipe.channel;
    return c;
  }

  rpc(method, params, mode) {
    const id = this.nextId++;
    const frame = { jsonrpc: '2.0', id, method, params: params ?? {} };
    if (mode) frame.mode = mode;
    return new Promise((resolve, reject) => {
      if (this.closed || this.sock.destroyed) {
        reject(fail('E_IPC_CLOSED', 'IPC socket is closed'));
        return;
      }
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(fail('E_RPC_TIMEOUT', 'IPC rpc timeout: ' + method));
        }
      }, RPC_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this.sock.write(Buffer.from(JSON.stringify(frame) + '\n', 'utf8'));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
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
    if (!res || typeof res !== 'object') {
      throw fail('E_BAD_RESPONSE', 'IPC http.fetch returned an empty result');
    }
    const text = Buffer.from(res.body_b64 || '', 'base64').toString('utf8');
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, json, text, headers: res.headers };
  }

  close() {
    this.closed = true;
    if (this._shutdown) this._shutdown(fail('E_IPC_CLOSED', 'IPC client closed'));
    else {
      try { this.sock.destroy(); } catch {}
    }
  }
}

module.exports = {
  WbipcClient,
  readEndpoint,
  endpointPath,
  transcript,
  proof,
  isTransientConnectError,
};

// Self-test: `node wbipc.js`
if (require.main === module) {
  (async () => {
    const c = await WbipcClient.connect();
    const r = await c.http({ method: 'POST', path: '/v2/billing/meter/checkin-activity-status', body: {} });
    console.log('http', r.status, (r.text || '').slice(0, 800));
    c.close();
  })().catch((e) => { console.error('ERR', e.code || '', e.message); process.exit(1); });
}
