import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Catalog } from './catalog.mjs';
import { Events } from './events.mjs';

const POST = ['/api/prompt', '/api/interrupt', '/api/question-response', '/api/permission-response',
  '/api/providers/codex/terminal'];
const GET = ['/api/providers', '/api/info', '/api/sessions', '/api/messages', '/api/events', '/api/status'];
const extra = { expose: 'tailscale' };
const digest = value => createHash('sha256').update(value).digest();
const unknown = 'Delivery unconfirmed. Check the conversation before sending again.';

class Problem extends Error {
  constructor(statusCode, message = 'Invalid request') {
    super(message);
    this.statusCode = statusCode;
  }
}

function json(res, status, data) {
  if (res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function nonempty(value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Problem(400);
  return value;
}

function number(value, fallback) {
  if (value == null) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Problem(400);
  return Number(value);
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new Problem(415, 'Expected application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    if (size > 1024 * 1024) throw new Problem(413, 'Request too large');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new Problem(400); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Problem(400);
  return data;
}

function statusView(status, entry) {
  const view = {
    sessionId: entry.id, provider: 'codex', state: status.state, readOnly: !!(status.readOnly || entry.readOnly),
  };
  for (const key of ['detail', 'savedHistoryOnly', 'nativeQueueAvailable', 'nativeQueueDelivery']) {
    if (['string', 'boolean'].includes(typeof status[key])) view[key] = status[key];
  }
  return view;
}

function answerBody(data, kind, nativeId) {
  const field = kind === 'permission' ? 'decision' : 'answer';
  const result = { sessionId: nativeId, provider: 'codex', [field]: nonempty(data[field]) };
  if (data.actionToken !== undefined) result.actionToken = nonempty(data.actionToken);
  if (data.requestId !== undefined) {
    if (typeof data.requestId !== 'string' && !Number.isSafeInteger(data.requestId)) throw new Problem(400);
    result.requestId = data.requestId;
  }
  return result;
}

// A reservation is committed before handing a prompt to either adapter. If we
// crash before recording its acknowledgment, this exact submission stays blocked.
function deliveries(catalog, events) {
  const { db } = catalog;
  db.exec('CREATE TABLE IF NOT EXISTS receipts (' +
    'key TEXT PRIMARY KEY, fingerprint TEXT, delivery TEXT UNIQUE, session TEXT, expires INTEGER, flags TEXT) STRICT;' +
    'CREATE TABLE IF NOT EXISTS secrets (id INTEGER PRIMARY KEY, macKey BLOB NOT NULL) STRICT;' +
    'INSERT OR IGNORE INTO secrets VALUES (1, randomblob(32));');
  const { macKey } = db.prepare('SELECT macKey FROM secrets WHERE id=1').get();
  const sign = value => createHmac('sha256', macKey).update(JSON.stringify(value)).digest('hex');

  return async (source, entry, text, clientKey) => {
    const account = source.account;
    const fingerprint = sign([source.host, account, entry?.id, text]);
    const key = clientKey ? sign(['key', clientKey]) : fingerprint;
    db.prepare('DELETE FROM receipts WHERE expires < ?').run(Date.now());
    const prior = db.prepare('SELECT * FROM receipts WHERE key=?').get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Problem(409, 'Idempotency key already used');
      if (!prior.session) throw new Problem(409, unknown);
      if (!catalog.entries.has(prior.session)) throw new Problem(409, 'Session no longer available');
      return { sessionId: prior.session, ...JSON.parse(prior.flags) };
    }
    if (db.prepare('SELECT 1 FROM receipts WHERE fingerprint=? AND session IS NULL').get(fingerprint)) {
      throw new Problem(409, unknown);
    }
    const delivery = randomUUID();
    db.prepare('INSERT INTO receipts(key, fingerprint, delivery) VALUES (?, ?, ?)').run(key, fingerprint, delivery);
    if (!entry) events.beginCreate();
    let result, created;
    try {
      result = await source.adapter.prompt(entry?.nativeId ?? null, text, delivery);
      if (!catalog.online(source) || account !== source.account || !result || result.ok === false ||
          result.outcomeUnknown || typeof result.sessionId !== 'string' || !result.sessionId.trim() ||
          (entry && (entry.nativeId !== result.sessionId || !catalog.entries.has(entry.id)))) {
        throw new Problem(503, unknown);
      }
      if (!entry) created = catalog.created(source, result.sessionId);
    } catch (error) {
      const refused = error?.outcomeUnknown === false ||
        (error?.outcomeUnknown !== true && [400, 401, 403, 404, 405, 409, 410, 413, 415, 422, 423, 429]
          .includes(error?.statusCode));
      if (!refused || catalog.closed) throw new Problem(503, unknown);
      db.prepare('DELETE FROM receipts WHERE delivery=?').run(delivery);
      if (source.host === 'server' && entry && error.statusCode === 423 && error.outcomeUnknown === false) {
        throw new Problem(423, 'Close this chat in Codex, then retry on G2.');
      }
      throw error;
    } finally {
      if (!entry) events.endCreate(created);
    }
    const id = entry?.id ?? created.id;
    const flags = {};
    for (const field of ['queued', 'sent', 'draft', 'confirmed']) {
      if (typeof result[field] === 'boolean') flags[field] = result[field];
    }
    // Stock clients have no request key. Coalesce only very rapid identical
    // submissions after success. A later intentional repetition must still work.
    const expires = Date.now() + (clientKey ? 24 * 60 * 60 * 1000 : 5000);
    db.prepare('UPDATE receipts SET session=?, expires=?, flags=? WHERE delivery=?')
      .run(id, expires, JSON.stringify(flags), delivery);
    return { sessionId: id, ...flags };
  };
}

export function createGateway({ token, stateDir, server, mac }) {
  if (!server || typeof token !== 'string' || !token.trim()) throw new Error('Missing gateway configuration');
  const expected = digest(token);
  let events;
  const catalog = new Catalog(stateDir, server, mac, source => events?.changed(source));
  events = new Events(catalog);
  const prompt = deliveries(catalog, events);
  const busy = new Set();

  async function dispatch(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { throw new Problem(400); }
    const { pathname: path, searchParams: params } = url;
    const headers = req.headersDistinct;
    const auth = headers.authorization;
    const credential = auth ? (auth.length === 1 && /^Bearer (.+)$/i.exec(auth[0])?.[1])
      : (params.getAll('token').length === 1 && params.get('token'));
    if (!credential || !timingSafeEqual(expected, digest(credential))) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return json(res, 401, { error: { code: 'auth_failed', message: 'Unauthorized' } });
    }
    if (catalog.closed) throw new Problem(503, 'Gateway stopping');
    if (new Set(params.keys()).size !== params.size) throw new Problem(400);
    const history = /^\/api\/sessions\/([^/]+)\/history$/.exec(path);
    const method = POST.includes(path) ? 'POST' : GET.includes(path) || history ? 'GET' : undefined;
    if (!method) throw new Problem(404, 'Unknown route');
    if (req.method !== method) {
      res.setHeader('Allow', method);
      throw new Problem(405, 'Method not allowed');
    }
    if (path === '/api/providers/codex/terminal') throw new Problem(501, 'Terminal attachment unavailable');
    const write = method === 'POST';
    const data = write ? await body(req) : {};
    for (const name of [params.get('provider'), data.provider]) {
      if (name != null && name !== 'codex') throw new Problem(400, 'Unknown provider');
    }
    if (path === '/api/providers') return json(res, 200, { providers: [{ id: 'codex', displayName: 'Codex' }], extra });
    if (path === '/api/info') {
      const version = typeof server.version === 'string' && server.version ? server.version : '0.20.1';
      return json(res, 200, { account: {}, model: 'Codex', provider: 'codex', version, extra });
    }
    if (path === '/api/sessions') {
      const cwd = params.has('cwd') ? nonempty(params.get('cwd')) : undefined;
      const limit = Math.min(1000, number(params.get('limit'), 10));
      return json(res, 200, { sessions: await catalog.list(limit, cwd) });
    }

    const id = write ? data.sessionId : history?.[1] ?? params.get('sessionId');
    const create = path === '/api/prompt' && id == null;
    if (create && (params.has('sessionId') || 'threadId' in data || 'id' in data)) throw new Problem(400);
    if (!create) nonempty(id);
    const source = create ? catalog.sources[0] : catalog.entries.get(id)?.source;
    if (!source) throw new Problem(404, 'Unknown conversation');
    if (!catalog.online(source)) await catalog.warm(source);
    const entry = catalog.entries.get(id);
    if (!create && !entry) throw new Problem(404, 'Unknown conversation');
    const { adapter } = source;
    const nativeId = entry?.nativeId;
    const available = () => catalog.online(source) && (!entry || catalog.entries.has(id));
    const offline = source.host === 'mac' ? 'Mac offline' : 'Server offline';
    if (history) {
      const limit = Math.min(10, number(params.get('limit'), 10));
      if (limit === 0) return json(res, 200, { history: [] });
      let result;
      if (available()) {
        try { result = await adapter.history(nativeId, limit); }
        catch { /* The client expects a JSON history even when a read fails. */ }
      }
      if (!available() || !Array.isArray(result?.history)) {
        return json(res, 200, { history: [], error: available() ? 'History unavailable' : offline });
      }
      const messages = result.history.filter(item =>
        ['user', 'assistant'].includes(item?.role) && typeof item.text === 'string');
      return json(res, 200, { history: messages.slice(-limit).map(({ role, text }) => ({ role, text })) });
    }
    if (path === '/api/status' || path === '/api/messages') {
      const after = number(params.get('after'), 0);
      const status = available() ? await adapter.status(nativeId) : null;
      const view = available() && status ? statusView(status, entry) :
        { sessionId: id, provider: 'codex', state: 'idle', detail: offline, readOnly: true, offline: true };
      if (path === '/api/messages') view.messages = view.offline ? [] : events.messages(id, after);
      return json(res, 200, view);
    }
    if (!available()) throw new Problem(503, offline);
    if (path === '/api/events') {
      return events.connect(entry, res, number(req.headers['last-event-id']), params.get('needReplay') === 'true');
    }
    if (entry?.readOnly) throw new Problem(409, 'Read-only conversation');
    const lock = id ?? 'new';
    if (busy.has(lock)) throw new Problem(409, 'Another request is pending');
    busy.add(lock);
    try {
      if (path === '/api/prompt') {
        const key = req.headers['idempotency-key'];
        if (key != null && (!/^[\x21-\x7e]{1,256}$/.test(key) || headers['idempotency-key'].length > 1)) {
          throw new Problem(400);
        }
        const result = await prompt(source, entry, nonempty(data.text), key);
        return json(res, 202, { ok: true, ...result, provider: 'codex' });
      }
      if (path === '/api/interrupt') await adapter.interrupt(nativeId);
      else {
        const kind = path === '/api/permission-response' ? 'permission' : 'question';
        await adapter.answer(nativeId, kind, answerBody(data, kind, nativeId));
      }
      if (!available()) throw new Problem(503, unknown);
      return json(res, 200, { ok: true });
    } finally {
      busy.delete(lock);
    }
  }

  function handler(req, res) {
    dispatch(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return res.destroy();
      const code = error?.statusCode;
      const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : 502;
      const message = error instanceof Problem ? error.message : error?.outcomeUnknown ? unknown :
        status === 409 ? 'Conversation changed. Reopen it and check the current action.' : 'Request unavailable';
      if (!req.complete) res.setHeader('Connection', 'close');
      json(res, status, { error: message });
    });
  }

  function close() {
    events.close();
    catalog.close();
  }

  return { handler, close };
}
