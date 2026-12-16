import { createServer } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { constants, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { channel, CLIENT_NAME, failure, MAX_REQUESTS, MAX_STREAMS, UUID, WRITES } from './mac-protocol.mjs';

// A dedicated CA identifies this pairing, even on cold starts with a sleeping
// Mac. Pin the first client as well. Rotating the CA starts a new pairing.
function trusted(peer, path) {
  if (peer.subject?.CN !== CLIENT_NAME || !peer.fingerprint256) return false;
  try {
    writeFileSync(path, peer.fingerprint256, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') return false;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return readFileSync(fd, 'ascii') === peer.fingerprint256; }
  finally { closeSync(fd); }
}

export function createMacRelay({ key, cert, ca, stateDir }) {
  const account = new X509Certificate(ca).fingerprint256.replaceAll(':', '').toLowerCase();
  const pin = join(stateDir, 'mac-' + account + '.pin');
  const mac = Object.assign(new EventEmitter(), { online: false, account });
  const pending = new Map(), subscriptions = new Map(), sockets = new Set();
  let link, sessions = new Map(), serial = 0, closing = false;

  function offline() {
    for (const { reject, write, timer } of pending.values()) {
      clearTimeout(timer);
      reject(failure(503, write));
    }
    pending.clear();
    sessions.clear();
    for (const entry of subscriptions.values()) entry.active = false;
    if (!mac.online) return;
    mac.online = false;
    mac.emit('catalog');
  }

  function watch(id, entry) {
    if (entry.active || !sessions.has(id)) return;
    // A new subscriber gets a fresh local replay. Events clears the old Mac
    // ring after the last subscriber leaves or the machine goes offline.
    entry.generation = ++serial;
    entry.active = link.send({ watch: id, generation: entry.generation });
  }

  function receive(packet) {
    if ('catalog' in packet) {
      if (packet.catalog === null) return offline();
      if (!Array.isArray(packet.catalog)) throw failure(400);
      const next = new Map();
      for (const row of packet.catalog) {
        const { id, title, timestamp, status, readOnly } = row;
        if (!UUID.test(id) || typeof title !== 'string' || !Number.isFinite(Date.parse(timestamp))) throw failure(400);
        next.set(id, { id, title, timestamp, status, readOnly: readOnly !== false });
      }
      for (const [key, job] of pending) {
        if (next.has(job.id)) continue;
        clearTimeout(job.timer);
        pending.delete(key);
        job.reject(failure(job.write ? 503 : 404, job.write));
      }
      sessions = next;
      mac.online = true;
      for (const [id, entry] of subscriptions) {
        if (!sessions.has(id)) entry.active = false;
        else watch(id, entry);
      }
      mac.emit('catalog');
      return;
    }
    if (packet.event) {
      const { id, event, cursor, generation } = packet;
      if (!mac.online || !subscriptions.get(id)?.active || !sessions.has(id)) return;
      if (generation !== subscriptions.get(id).generation) return;
      if (typeof event.type !== 'string') throw failure(400);
      if (!Number.isSafeInteger(cursor)) event.gatewayEphemeral = true;
      delete event.sessionId;
      delete event.provider;
      mac.emit('event', id, event);
      return;
    }
    const job = pending.get(packet.reply);
    if (!job) return; // A late result cannot resolve another request.
    clearTimeout(job.timer);
    pending.delete(packet.reply);
    if (packet.error) job.reject(failure(packet.error, packet.unknown === true));
    else job.resolve(packet.value);
  }

  const listener = createServer({ key, cert, ca, minVersion: 'TLSv1.3', handshakeTimeout: 10000,
    requestCert: true, rejectUnauthorized: true }, socket => {
    try {
      if (closing || !socket.authorized || !trusted(socket.getPeerCertificate(), pin)) return socket.destroy();
    } catch { return socket.destroy(); }
    link?.destroy();
    offline();
    const current = channel(socket, packet => {
      if (link === current) receive(packet);
    }, () => {
      if (link !== current) return;
      link = undefined;
      offline();
    });
    link = current;
    link.send({ ready: 1 });
  });
  listener.maxConnections = 8;
  listener.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  async function call(op, id, args = {}) {
    if (!mac.online) throw failure(503);
    const session = sessions.get(id);
    if (!session) throw failure(404);
    const write = WRITES.has(op);
    if (write && session.readOnly) throw failure(403);
    if (pending.size >= MAX_REQUESTS) throw failure(429);
    return new Promise((resolve, reject) => {
      const request = ++serial;
      const timer = setTimeout(() => {
        pending.delete(request);
        reject(failure(504, write));
      }, write ? 45000 : 22000);
      pending.set(request, { resolve, reject, write, timer, id });
      link.send({ request, op, id, args });
    });
  }

  Object.assign(mac, {
    async list() {
      if (!mac.online) throw failure(503);
      return Array.from(sessions.values(), row => ({ ...row }));
    },
    history: (id, limit) => call('history', id, { limit }),
    status: id => call('status', id),
    prompt: (id, text, deliveryId) => call('prompt', id, { text, deliveryId }),
    interrupt: id => call('interrupt', id),
    answer: (id, kind, body) => ['permission', 'question'].includes(kind)
      ? call(kind, id, body) : Promise.reject(failure(400)),
    async subscribe(id) {
      if (!mac.online) throw failure(503);
      if (!sessions.has(id)) throw failure(404);
      if (!subscriptions.has(id) && subscriptions.size >= MAX_STREAMS) throw failure(429);
      const entry = subscriptions.get(id) ?? { count: 0, active: false };
      subscriptions.set(id, entry);
      entry.count++;
      watch(id, entry);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        if (--entry.count) return;
        subscriptions.delete(id);
        if (entry.active) link?.send({ unwatch: id });
      };
    },
  });
  function close() {
    closing = true;
    for (const socket of sockets) socket.destroy();
    offline();
    return new Promise(resolve => listener.close(resolve));
  }
  return { mac, listener, close };
}
