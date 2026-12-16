// Runs independently of the menu app. Only this process reads the existing
// bridge's local bearer. The remote end never sees that credential.
import { request } from 'node:http';
import { connect, createSecureContext } from 'node:tls';
import { X509Certificate, createPrivateKey, createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { channel, CLIENT_NAME, failure, MAX_BYTES, MAX_REQUESTS, MAX_STREAMS,
  PULSE, SERVER_NAME, UUID, WRITES } from './mac-protocol.mjs';

export function validatePairing({ version, host, port, key, cert, ca }) {
  const [a, b] = String(host).split('.').map(Number);
  if (version !== 1 || !isIPv4(host) || a !== 100 || b < 64 || b > 127
      || !Number.isInteger(port) || port < 1 || port > 65535) throw failure(400);
  const root = new X509Certificate(ca), client = new X509Certificate(cert);
  for (const item of [client, root]) {
    if (Date.now() < item.validFromDate || Date.now() >= item.validToDate) throw failure(400);
  }
  if (!root.ca || client.ca || client.subject !== 'CN=' + CLIENT_NAME
      || !client.verify(root.publicKey) || !client.checkPrivateKey(createPrivateKey(key))) throw failure(400);
  createSecureContext({ key, cert, ca });
}

function identityError(state) {
  return Object.assign(failure(503), { linkState: state });
}

// getInfo().account is intentionally empty on the legacy bridge. Limit the
// connector to one consistent creator in the same local index selected by
// bridge/catalog.mjs. This checks provenance, not the current login. The
// desktop bridge remains the authority for actual reads and mutations.
export function createIndexScope(directory, stateDir, ca) {
  const pairing = new X509Certificate(ca).fingerprint256.replaceAll(':', '');
  const path = join(stateDir, 'owner-' + pairing + '.json');
  return () => {
    try {
      const names = readdirSync(directory).filter(name => /^state_\d+\.sqlite$/.test(name));
      const version = name => BigInt(name.slice(6, -7));
      const latest = names.reduce((a, b) => version(a) > version(b) ? a : b);
      const index = join(directory, latest);
      const stat = lstatSync(index);
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o022) throw failure(503);
      const db = new DatabaseSync(index, { readOnly: true, timeout: 250 });
      const ids = new Set();
      let owner;
      try {
        db.exec('PRAGMA query_only=ON');
        const eligible = db.prepare("SELECT id, creator_account_id, creator_user_id FROM threads " +
          "WHERE archived=0 AND agent_path IS NULL AND originator='Codex Desktop' " +
          "AND thread_source IN ('user', 'agent_created_thread')");
        for (const row of eligible.iterate()) {
          const pair = [row.creator_account_id, row.creator_user_id];
          if (!pair.every(value => typeof value === 'string' && value.trim().length)) continue;
          const key = JSON.stringify(pair);
          if (owner && key !== owner) throw identityError('account-conflict');
          owner = key;
          if (UUID.test(row.id)) ids.add(row.id);
        }
      } finally { db.close(); }
      if (!owner || !ids.size) throw identityError('account-unavailable');
      // Only a digest is persisted. A new owner needs a separate pairing,
      // including after restart, re-import or a local bridge upgrade.
      const hash = createHash('sha256').update(pairing).update(owner).digest('hex');
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        writeFileSync(path, JSON.stringify({ hash }), { flag: 'wx', mode: 0o600 });
      }
      if (readPrivate(path).hash !== hash) throw identityError('account-changed');
      return ids;
    } catch (error) {
      throw error.linkState ? error : identityError('account-unavailable');
    }
  };
}

// No proxy, DNS, redirects or remote choice of route. Do not accept an
// unreviewed listener or a different provider as a replacement for the bridge.
function localAPI({ port = 3456, token }, bridgeVersion) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || typeof token !== 'string') throw failure(400);
  async function open(path, { signal, body } = {}) {
    const headers = { authorization: 'Bearer ' + token };
    if (body) headers['content-type'] = 'application/json';
    const response = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port, agent: false, method: body ? 'POST' : 'GET', headers, signal,
        path: '/api/' + path + (path.includes('?') ? '&' : '?') + 'provider=codex',
      }, resolve);
      req.on('error', reject);
      req.setTimeout(30000, () => req.destroy());
      req.end(body ? JSON.stringify(body) : undefined);
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      const refusal = response.statusCode >= 400 && response.statusCode < 500;
      // An action can fail with HTTP 409 *after* submission. Read the bounded
      // response below to retain its outcomeUnknown flag, never its detail.
      if (!body || !refusal) {
        response.destroy();
        throw failure(refusal ? response.statusCode : 502, Boolean(body));
      }
    }
    return response;
  }

  async function api(path, body, timeout = body ? 40000 : 18000) {
    const response = await open(path, { body, signal: AbortSignal.timeout(timeout) });
    let bytes = 0, text = '';
    response.setEncoding('utf8');
    for await (const chunk of response) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BYTES) throw failure(502, Boolean(body));
      text += chunk;
    }
    const result = JSON.parse(text);
    if (response.statusCode >= 400) {
      const unknown = response.statusCode === 408 || result?.outcomeUnknown === true;
      throw failure(unknown ? 504 : response.statusCode, unknown);
    }
    if (!result || result.error) throw failure(502, Boolean(body));
    return result;
  }

  async function catalog(allowWrites) {
    const info = await api('info', undefined, 3000);
    if (info.version !== bridgeVersion || info.provider !== 'codex' || info.bridgeHealth?.schema !== 1) throw failure(503);
    const { sessions } = await api('sessions', undefined, 4000);
    return sessions.map(({ id, title, timestamp, status, readOnly }) => {
      if (!UUID.test(id) || !Number.isFinite(Date.parse(timestamp))) throw failure(503);
      return { id, title: String(title ?? '').slice(0, 512), timestamp, status,
        readOnly: !allowWrites || readOnly === true };
    });
  }

  async function rpc({ op, id, args }, row) {
    if (!row) throw failure(404);
    if (op === 'history') {
      const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(10, args.limit)) : 10;
      const result = await api('sessions/' + id + '/history?limit=' + limit);
      return { history: result.history.map(({ role, text }) => ({ role, text })) };
    }
    if (op === 'status') {
      try {
        const status = await api('status?sessionId=' + id);
        return { state: status.state, detail: status.detail, savedHistoryOnly: status.savedHistoryOnly,
          nativeQueueAvailable: status.nativeQueueAvailable, nativeQueueDelivery: status.nativeQueueDelivery,
          readOnly: row.readOnly || (status.savedHistoryOnly === true && !status.nativeQueueAvailable) };
      } catch (error) {
        // Unwatched tasks have no live status object on the local provider yet.
        if (error.statusCode === 404) return { state: row.status ?? 'idle', readOnly: row.readOnly };
        throw error;
      }
    }
    if (!WRITES.has(op)) throw failure(400);
    if (row.readOnly) throw failure(403);
    const body = { provider: 'codex', sessionId: id };
    if (op === 'prompt') {
      if (!UUID.test(args.deliveryId) || typeof args.text !== 'string' || !args.text.trim()) throw failure(400);
      body.text = args.text;
    } else if (op === 'permission' || op === 'question') {
      body.requestId = args.requestId;
      body.actionToken = args.actionToken;
      if (op === 'permission') body.decision = args.decision;
      else body.answer = args.answer;
    }
    // The gateway reserves delivery IDs. No retries here, including ambiguous
    // failures. The local provider remains authoritative for native approvals.
    const path = op === 'question' || op === 'permission' ? op + '-response' : op;
    const result = await api(path, body);
    if (result.outcomeUnknown || (op === 'prompt' && result.sessionId !== id)) throw failure(502, true);
    if (result.ok === false) throw failure(409);
    return { ok: result.ok, sessionId: id, queued: result.queued, sent: result.sent,
      draft: result.draft, confirmed: result.confirmed, outcomeUnknown: result.outcomeUnknown };
  }

  async function stream(id, generation, signal, emit) {
    const response = await open('events?sessionId=' + id + '&needReplay=true', { signal });
    response.setEncoding('utf8');
    let tail = '';
    for await (const chunk of response) {
      const frames = (tail + chunk).split(/\r?\n\r?\n/);
      tail = frames.pop();
      if (tail.length > MAX_BYTES) throw failure(502);
      for (const frame of frames) {
        if (signal.aborted) return;
        const data = frame.match(/^data: ?(.+)$/m);
        if (!data) continue;
        const event = JSON.parse(data[1]);
        if (event.sessionId && event.sessionId !== id) throw failure(502);
        const cursor = frame.match(/^id: ?(\d+)$/m)?.[1];
        delete event.sessionId;
        delete event.provider;
        emit({ id, event, generation, cursor: cursor ? Number(cursor) : undefined });
      }
    }
  }
  return { catalog, rpc, stream };
}

function serve(socket, readBridge, bridgeVersion, allowWrites, report, scope) {
  const streams = new Map();
  let local, poll, rows = new Map(), previous, refreshing = false, stopped = false, inflight = 0, lastRequest = 0;

  function stopStream(id) {
    streams.get(id)?.abort();
    streams.delete(id);
  }
  function update(catalog, reason = 'bridge-unavailable') {
    if (stopped) return;
    report(catalog ? 'online' : reason);
    const snapshot = JSON.stringify(catalog);
    if (previous === snapshot) return;
    previous = snapshot;
    rows = new Map((catalog ?? []).map(row => [row.id, row]));
    for (const id of streams.keys()) if (!rows.has(id)) stopStream(id);
    link.send({ catalog });
  }
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const next = localAPI(readBridge(), bridgeVersion);
      const catalog = await next.catalog(allowWrites);
      const eligible = scope();
      const scoped = catalog.filter(row => eligible.has(row.id));
      if (!scoped.length) throw identityError('account-unavailable');
      local = next;
      update(scoped);
    } catch (error) { update(null, error.linkState); }
    finally { refreshing = false; }
  }
  function recheck(id, beforeSubmission) {
    try {
      if (!scope().has(id)) throw identityError('account-unavailable');
    } catch (error) {
      // This individual request has not reached the local bridge. Resolve it
      // as declined before invalidating previously submitted requests.
      if (beforeSubmission !== undefined) link.send({ reply: beforeSubmission, error: 409 });
      update(null, error.linkState);
      return false;
    }
    return true;
  }
  function receive(packet) {
    if (packet.ready === 1 && !poll) {
      poll = setInterval(refresh, PULSE);
      void refresh();
      return;
    }
    if (!poll) throw failure(400);
    if (packet.unwatch) return stopStream(packet.unwatch);
    if (packet.watch) {
      const id = packet.watch;
      if (!rows.has(id) || streams.has(id) || !recheck(id)) return;
      if (streams.size >= MAX_STREAMS) throw failure(429);
      const controller = new AbortController();
      streams.set(id, controller);
      const ended = () => {
        if (!controller.signal.aborted) update(null);
      };
      local.stream(id, packet.generation, controller.signal, link.send).then(ended, ended);
      return;
    }
    const { request: reply, op, id } = packet;
    if (!Number.isSafeInteger(reply) || reply <= lastRequest) throw failure(400);
    lastRequest = reply;
    if (inflight >= MAX_REQUESTS) return link.send({ reply, error: 429 });
    if (!rows.has(id)) return link.send({ reply, error: 404 });
    if (!recheck(id, reply)) return;
    inflight++;
    local.rpc(packet, rows.get(id)).then(value => {
      if (!stopped && rows.has(id) && recheck(id)) link.send({ reply, value });
    }, error => {
      const unknown = WRITES.has(op) && (!error.statusCode || error.outcomeUnknown);
      link.send({ reply, error: error.statusCode ?? 502, unknown });
    }).finally(() => { inflight--; });
  }
  const link = channel(socket, receive, () => {
    stopped = true;
    clearInterval(poll);
    for (const id of streams.keys()) stopStream(id);
  });
}

export function startMacLink({ host, port, ca, cert, key, bridgeVersion, allowWrites = false },
  readBridge, report, scope) {
  let stopping = false, active, retry, failures = 0;
  function reconnect() {
    if (stopping) return;
    report('reconnecting');
    const delay = Math.min(30000, 1000 * 2 ** Math.min(failures++, 5));
    retry = setTimeout(dial, Math.round(delay * (0.75 + 0.25 * Math.random())));
  }
  function dial() {
    try {
      active = connect({ host, port, ca, cert, key, servername: SERVER_NAME,
        minVersion: 'TLSv1.3', rejectUnauthorized: true });
    } catch { return reconnect(); }
    const socket = active;
    const timeout = setTimeout(() => socket.destroy(), 10000);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => { clearTimeout(timeout); reconnect(); });
    socket.once('secureConnect', () => {
      clearTimeout(timeout);
      serve(socket, readBridge, bridgeVersion, allowWrites === true, state => {
        failures = 0;
        report(state);
      }, scope);
    });
  }
  dial();
  return () => {
    stopping = true;
    clearTimeout(retry);
    active?.destroy();
  };
}

function readPrivate(path, privateOnly = true) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.uid !== process.getuid() || metadata.mode & (privateOnly ? 0o077 : 0o022)) throw failure(403);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function main() {
  if (process.argv[2] === '--validate') return validatePairing(JSON.parse(readFileSync(0, 'utf8')));
  const path = resolve(process.argv[2]), settings = readPrivate(path);
  validatePairing(settings);
  const target = join(dirname(path), 'status.json');
  let state = 'reconnecting';
  function publish(next = state) {
    state = next;
    const temporary = target + '.' + process.pid;
    writeFileSync(temporary, JSON.stringify({ state, checkedAt: Date.now() }), { mode: 0o600 });
    renameSync(temporary, target);
  }
  const tick = setInterval(publish, PULSE);
  const scope = createIndexScope(join(homedir(), '.codex'), dirname(path), settings.ca);
  const stop = startMacLink(settings, () => readPrivate(settings.configPath, false), publish, scope);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    clearInterval(tick);
    stop();
    publish('stopped');
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(); }
  catch { console.error('The private server link could not start. Check the pairing and bridge settings.'); process.exitCode = 1; }
}
