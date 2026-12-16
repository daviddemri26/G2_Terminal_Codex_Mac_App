import { DatabaseSync } from 'node:sqlite';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:tls';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateway } from './http.mjs';
import { createMacRelay } from './relay.mjs';
import { createIndexScope, startMacLink, validatePairing } from './mac-link.mjs';
import { channel } from './mac-protocol.mjs';

const root = mkdtempSync(join(tmpdir(), 'mac-test-'));
const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: 'ignore' });
const read = file => readFileSync(join(root, file), 'utf8');
const thread = randomUUID(), version = 'G2 Desktop Bridge 1.0.0';
let macCert, serverCert, anotherMac, wrongServer;
function leaf(name, cn, usage) {
  const ext = 'extendedKeyUsage=' + usage + '\nbasicConstraints=CA:FALSE\nsubjectAltName=DNS:' + cn + '\n';
  writeFileSync(join(root, 'ext.cnf'), ext);
  openssl('req', '-new', '-newkey', 'rsa:2048',
    '-nodes', '-keyout', name + '.key', '-subj', '/CN=' + cn, '-out', name + '.csr');
  openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-days', '1', '-extfile', 'ext.cnf', '-out', name + '.pem');
  return { key: read(name + '.key'), cert: read(name + '.pem'), ca: read('ca.pem') };
}
before(() => {
  writeFileSync(join(root, 'ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\n');
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'ca.key', '-subj', '/CN=fixture', '-config', 'ca.cnf', '-days', '1', '-out', 'ca.pem');
  serverCert = leaf('gateway', 'terminal-gateway', 'serverAuth');
  wrongServer = leaf('other', 'unknown', 'serverAuth');
  macCert = leaf('mac', 'terminal-mac', 'clientAuth');
  anotherMac = leaf('second', 'terminal-mac', 'clientAuth');
});
after(() => rmSync(root, { force: true, recursive: true }));

async function until(predicate, ms = 4000) {
  const limit = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= limit) throw new Error('Timed out waiting for link state');
    await delay(20);
  }
}

async function fixture(t, { allowWrites = false, server = serverCert, mac = macCert } = {}) {
  const stateDir = mkdtempSync(join(root, 'relay-'));
  const calls = [], writes = [], streams = [], token = randomUUID();
  const api = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    const url = new URL(req.url, 'http://127.0.0.1');
    assert.equal(url.searchParams.get('provider'), 'codex');
    calls.push(url.pathname);
    const reply = data => res.end(JSON.stringify(data));
    if (url.pathname === '/api/info') return reply({ provider: 'codex', version, bridgeHealth: { schema: 1 } });
    if (url.pathname === '/api/sessions') return reply({ sessions: [{ id: thread, title: 'Hello', cwd: '/private',
      timestamp: '2026-12-01T00:00:00.000Z', status: 'idle' }] });
    if (url.pathname === '/api/sessions/' + thread + '/history') return reply({ history: [{ role: 'assistant', text: 'OK', native: 'private' }] });
    if (url.pathname === '/api/status') return reply({ state: 'busy', sessionId: thread });
    if (url.pathname === '/api/events') {
      streams.push({ req, res });
      res.setHeader('content-type', 'text/event-stream');
      res.write(':ok\n\n');
      return;
    }
    if (req.method === 'POST') {
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      writes.push(body);
      if (body.text === 'disconnect') return res.destroy();
      if (body.text === 'reject') res.statusCode = 409;
      if (body.text === 'timeout') res.statusCode = 408;
      if (body.decision === 'unknown') {
        res.statusCode = 409;
        return reply({ error: 'private diagnostic', outcomeUnknown: true });
      }
      return reply({ ok: true, sessionId: thread });
    }
    res.writeHead(404);
    res.end();
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const { port } = api.address();
  const relay = createMacRelay({ ...server, stateDir });
  relay.listener.listen(0, '127.0.0.1');
  await once(relay.listener, 'listening');
  const gatewayPort = relay.listener.address().port;
  const allowed = new Set([thread]);
  const start = cert => startMacLink({ ...cert, host: '127.0.0.1', port: gatewayPort, bridgeVersion: version,
    allowWrites }, () => ({ token, port }), () => {}, () => allowed);
  const stop = start(mac);
  t.after(async () => {
    stop();
    await relay.close();
    api.closeAllConnections();
    api.close();
  });
  return { ...relay, start, stop, stateDir, calls, streams, writes, gatewayPort, allowed };
}

test('pairing requires a private Tailscale endpoint, matching client key and dedicated CA', () => {
  const pair = { ...macCert, version: 1, host: '100.99.42.8', port: 3457 };
  validatePairing(pair);
  for (const change of [{ version: 2 }, { host: '127.0.0.1' }, { host: 'example.com' },
    { host: '100.128.0.1' }, { port: 0 }, { key: serverCert.key }, serverCert]) {
    assert.throws(() => validatePairing({ ...pair, ...change }));
  }
});

test('rejects the wrong server name and never discloses local metadata', async t => {
  const f = await fixture(t, { server: wrongServer });
  await delay(200);
  assert.equal(f.mac.online, false);
  assert.equal(f.calls.length, 0);
});

test('mTLS, minimal metadata, read-only default and pinned single Mac', async t => {
  const f = await fixture(t);
  await until(() => f.mac.online);
  const [row] = await f.mac.list();
  assert.equal(row.readOnly, true);
  assert.equal(row.id, thread);
  assert.equal(row.cwd, undefined);
  assert.deepEqual(await f.mac.history(thread, 5), { history: [{ role: 'assistant', text: 'OK' }] });
  assert.deepEqual(await f.mac.status(thread), { state: 'busy', readOnly: true });
  await assert.rejects(f.mac.prompt(thread, 'no', randomUUID()), { statusCode: 403 });
  await assert.rejects(f.mac.interrupt(thread), { statusCode: 403 });
  await assert.rejects(f.mac.answer(thread, 'question', {}), { statusCode: 403 });
  await assert.rejects(f.mac.status(randomUUID()), { statusCode: 404 });
  assert.deepEqual(f.writes, []);
  f.stop();
  await until(() => !f.mac.online);
  const stop = f.start(anotherMac);
  t.after(stop);
  await delay(200);
  assert.equal(f.mac.online, false);
});

test('opt-in writes target only a local catalog UUID and ambiguous delivery is never retried', async t => {
  const f = await fixture(t, { allowWrites: true });
  await until(() => f.mac.online);
  await assert.rejects(f.mac.prompt(randomUUID(), 'no', randomUUID()), { statusCode: 404 });
  await assert.rejects(f.mac.prompt(thread, 'no', 'bad'), { statusCode: 400 });
  assert.equal((await f.mac.prompt(thread, 'ok', randomUUID())).sessionId, thread);
  await f.mac.answer(thread, 'question', { provider: 'other', sessionId: 'ignored', answer: 'yes', requestId: 'a', actionToken: 'b' });
  assert.deepEqual(f.writes[1], { provider: 'codex', sessionId: thread, answer: 'yes', requestId: 'a', actionToken: 'b' });
  await f.mac.interrupt(thread);
  await assert.rejects(f.mac.prompt(thread, 'reject', randomUUID()), { statusCode: 409, outcomeUnknown: false });
  await assert.rejects(f.mac.prompt(thread, 'disconnect', randomUUID()), { outcomeUnknown: true });
  await assert.rejects(f.mac.prompt(thread, 'timeout', randomUUID()), { statusCode: 504, outcomeUnknown: true });
  await assert.rejects(f.mac.answer(thread, 'permission', { decision: 'unknown' }),
    { statusCode: 504, outcomeUnknown: true });
  assert.equal(f.writes.length, 7);
});

test('shared SSE subscription, ephemeral events and fresh replay after phone reconnect', async t => {
  const f = await fixture(t);
  await until(() => f.mac.online);
  const first = await f.mac.subscribe(thread), second = await f.mac.subscribe(thread);
  await until(() => f.streams.length > 0);
  first(); first();
  assert.equal(f.streams.length, 1);
  const result = once(f.mac, 'event');
  const res = f.streams[0].res;
  res.write('id: 12\ndata: {"sessionId":"' + thread + '","type":"result","text":"b');
  res.write('onjour"}\n\n');
  assert.deepEqual(await result, [thread, { type: 'result', text: 'bonjour' }]);
  const transient = once(f.mac, 'event');
  res.write('data: {"type":"status","state":"idle"}\n\n');
  assert.equal((await transient)[1].gatewayEphemeral, true);
  second();
  await until(() => res.destroyed);
  const end = await f.mac.subscribe(thread);
  await until(() => f.streams.length === 2);
  assert.match(f.streams[1].req.url, /needReplay=true/);
  assert.equal(f.streams[1].req.headers['last-event-id'], undefined);
  end();
});

test('shutdown, autonomous reconnect and stable account after a gateway restart', async t => {
  const f = await fixture(t);
  await until(() => f.mac.online);
  await f.close();
  assert.equal(f.mac.online, false);
  await assert.rejects(f.mac.history(thread, 2), { statusCode: 503 });
  const next = createMacRelay({ ...serverCert, stateDir: f.stateDir });
  t.after(() => next.close());
  assert.equal(next.mac.account, f.mac.account);
  next.listener.listen(f.gatewayPort, '127.0.0.1');
  await until(() => next.mac.online);
  assert.equal((await next.mac.list())[0].id, thread);
});

test('heartbeat every five seconds, traffic without replies goes offline within fifteen', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const sent = [];
  const socket = Object.assign(new EventEmitter(), { setNoDelay() {}, setEncoding() {}, writableLength: 0,
    write: text => sent.push(JSON.parse(text)), destroy() { this.destroyed = true; this.emit('close'); } });
  channel(socket, () => {}, () => {});
  t.mock.timers.tick(5000);
  assert.deepEqual(sent, [{ ping: 1 }]);
  socket.emit('data', '{"pong":1}\n');
  t.mock.timers.tick(10000);
  socket.emit('data', '{"ping":1}\n');
  assert.ok(!socket.destroyed);
  t.mock.timers.tick(4000);
  assert.equal(socket.destroyed, true);
});

test('Even HTTP → relay → Mac bridge isolates matching IDs and recovers a broken bridge stream', async t => {
  const f = await fixture(t, { allowWrites: true });
  await until(() => f.mac.online);
  const token = randomUUID();
  const server = Object.assign(new EventEmitter(), { online: true, account: 'server',
    list: async () => [{ id: thread, title: 'Server', timestamp: '2026-12-01T00:01:00.000Z' }],
    prompt: () => assert.fail('Must not fall back to a server session') });
  const gateway = createGateway({ token, server, mac: f.mac, stateDir: f.stateDir });
  const http = createServer(gateway.handler);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => {
    gateway.close();
    http.closeAllConnections();
    http.close();
  });
  const api = (path, body) => fetch('http://127.0.0.1:' + http.address().port + '/api/' + path, {
    signal: AbortSignal.timeout(18000), headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
  });
  const rows = async () => (await (await api('sessions')).json()).sessions;
  const [linux, mac] = await rows();
  assert.match(linux.title, /^●/);
  assert.match(mac.title, /^■/);
  assert.notEqual(mac.id, thread);
  assert.notEqual(mac.id, linux.id);
  const prompt = { sessionId: mac.id, text: 'Synthetic' };
  assert.equal((await api('prompt', prompt)).status, 202);
  assert.equal(f.writes[0].sessionId, thread);
  const subscription = await api('events?sessionId=' + mac.id);
  assert.equal(subscription.status, 200);
  await until(() => f.streams.length === 1);
  f.streams[0].res.destroy();
  await until(() => !f.mac.online);
  const [stillLinux, sleeping] = await rows();
  assert.equal(stillLinux.offline, false);
  assert.equal(sleeping.id, mac.id);
  assert.equal(sleeping.title, '■\\ Hello');
  assert.ok((await api('prompt', { ...prompt, text: 'Declined' })).status >= 400);
  await until(() => f.mac.online && f.streams.length === 2, 8500);
  const restored = (await rows())[1];
  assert.equal(restored.id, mac.id);
  assert.equal(restored.title, mac.title);
  assert.equal(f.writes.length, 1);
  await subscription.body.cancel();
});

test('a withdrawn thread rejects pending reads and retains uncertain writes', async t => {
  const f = await fixture(t);
  await until(() => f.mac.online);
  f.stop();
  await until(() => !f.mac.online);
  const socket = connect({ host: '127.0.0.1', port: f.gatewayPort, servername: 'terminal-gateway', ...macCert });
  t.after(() => socket.destroy());
  await once(socket, 'secureConnect');
  const send = value => socket.write(JSON.stringify(value) + '\n');
  send({ catalog: [{ id: thread, title: 'Local', timestamp: '2026-12-01T00:00:00.000Z', readOnly: false }] });
  await until(() => f.mac.online);
  const read = assert.rejects(f.mac.history(thread, 1), { statusCode: 404 });
  const write = assert.rejects(f.mac.prompt(thread, 'Synthetic', randomUUID()), { outcomeUnknown: true });
  send({ catalog: [] });
  await Promise.all([read, write]);
});

test('scope admits one indexed owner, omits unknown and unrelated rows, pins across restarts', t => {
  const state = mkdtempSync(join(root, 'scope-'));
  const db = new DatabaseSync(join(state, 'state_10.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,creator_account_id,creator_user_id,archived,agent_path,originator,thread_source)');
  const add = db.prepare("INSERT INTO threads VALUES (?,?,?,?,NULL,?,'user')");
  add.run(randomUUID(), null, null, 0, 'Codex Desktop');
  add.run(randomUUID(), 'unrelated', 'different', 0, 'Codex CLI');
  add.run(randomUUID(), 'archived', 'different', 1, 'Codex Desktop');
  const scope = createIndexScope(state, state, macCert.ca);
  assert.throws(scope, { linkState: 'account-unavailable' });
  add.run(thread, 'one', 'user', 0, 'Codex Desktop');
  assert.deepEqual([...scope()], [thread]);
  add.run(randomUUID(), 'two', 'user', 0, 'Codex Desktop');
  assert.throws(scope, { linkState: 'account-conflict' });
  db.prepare('DELETE FROM threads WHERE id=?').run(thread);
  assert.throws(createIndexScope(state, state, macCert.ca), { linkState: 'account-changed' });
});

test('owner withdrawal is checked again before forwarding any write', async t => {
  const f = await fixture(t, { allowWrites: true });
  await until(() => f.mac.online);
  f.allowed.clear();
  await assert.rejects(f.mac.prompt(thread, 'declined', randomUUID()), { statusCode: 409, outcomeUnknown: false });
  await until(() => !f.mac.online);
  assert.equal(f.mac.online, false);
  assert.deepEqual(f.writes, []);
});
