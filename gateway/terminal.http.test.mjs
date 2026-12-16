import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateway } from './http.mjs';

const token = 'synthetic-terminal-token';
const row = (id, title, n = 1) => ({ id, title,
  timestamp: new Date(Date.UTC(2026, 1, n)).toISOString(), cwd: '/synthetic-private' });

class Adapter extends EventEmitter {
  online = true;
  account = 'synthetic-account';
  calls = [];
  active = 0;
  constructor(rows) { super(); this.rows = rows; }
  async list() { return this.rows; }
  async status(id) { return { state: 'idle', extra: 'ignore', sessionId: id }; }
  async history(id, limit) {
    this.calls.push(['history', id, limit]);
    return { history: [
      { role: 'user', text: 'Synthetic transcript', hidden: true },
      { role: 'tool', text: 'Hidden output' },
      { role: 'assistant', text: 'Test reply' },
    ] };
  }
  async subscribe(id) {
    this.active++;
    this.observe?.(id);
    return () => { this.active--; };
  }
  async prompt(id, text, deliveryId) {
    this.calls.push(['prompt', id, text, deliveryId]);
    const sessionId = id ?? 'new-server';
    if (!id) {
      this.rows.push(row(sessionId, 'New synthetic', 5));
      this.emit('event', sessionId, { type: 'user_prompt', text });
    }
    return { ok: true, sessionId };
  }
  async interrupt(id) { this.calls.push(['interrupt', id]); }
  async answer(id, kind, body) { this.calls.push(['answer', id, kind, body]); }
  setOnline(online) { this.online = online; this.emit('catalog'); }
}

async function fixture(t, options = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'test-terminal-'));
  const server = options.server ?? new Adapter([row('same', 'Linux'), row('other', 'Recent', 3)]);
  const mac = options.noMac ? undefined : new Adapter([row('same', 'Mac', 2)]);
  let gateway, http, base;
  async function stop() {
    gateway.close();
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  }
  async function start() {
    gateway = createGateway({ token, stateDir, server, mac });
    http = createServer(gateway.handler);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    base = 'http://127.0.0.1:' + http.address().port + '/api/';
  }
  await start();
  t.after(async () => {
    await stop();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const raw = (path, opts = {}) => fetch(base + path, {
    signal: AbortSignal.timeout(4000), ...opts, headers: {
      Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...opts.headers,
    },
  });
  const call = async (path, data, code = 200, headers = {}) => {
    const response = await raw(path, { method: data === undefined ? 'GET' : 'POST',
      body: JSON.stringify(data), headers });
    const result = await response.json();
    assert.equal(response.status, code, path + ' ' + JSON.stringify(result));
    return result;
  };
  const sessions = async (params = '') => (await call('sessions' + params)).sessions;
  const open = async (id, replay = false, after) => {
    const controller = new AbortController();
    const response = await raw('events?sessionId=' + id + '&needReplay=' + replay, {
      headers: after == null ? {} : { 'Last-Event-ID': String(after) },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    async function next() {
      while (!buffer.includes('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += chunk.value;
      }
      const end = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (frame.startsWith(':')) return frame;
      return { cursor: frame.match(/^id: (\d+)/m)?.[1], ...JSON.parse(frame.match(/^data: (.+)$/m)[1]) };
    }
    assert.equal(await next(), ':ok');
    return { next, close: () => controller.abort() };
  };
  return { server, mac, raw, call, sessions, stateDir, open,
    async restart() { await stop(); await start(); } };
}

test('one authenticated provider, private responses, no raw terminal or unrecognized host', async t => {
  const { raw, call, server } = await fixture(t, { noMac: true });
  const fail = await raw('providers?token=' + token, { headers: { Authorization: 'Bearer invalid' } });
  assert.equal(fail.status, 401);
  assert.equal(fail.headers.get('cache-control'), 'no-store');
  assert.equal((await fail.json()).error.code, 'auth_failed');
  const bare = (await raw('info')).url.replace('info', '');
  assert.equal((await fetch(bare + 'events?sessionId=any')).status, 401);
  const query = await fetch(bare + 'providers?token=' + token);
  assert.deepEqual((await query.json()).providers, [{ id: 'codex', displayName: 'Codex' }]);
  assert.equal((await fetch(bare + 'providers?token=' + token + '&token=' + token)).status, 401);
  assert.equal((await call('info')).version, '0.20.1');
  await call('providers/codex/terminal', {}, 501);
  await call('sessions?provider=mac', undefined, 400);
  await call('sessions?limit=1&limit=2', undefined, 400);
  await call('sessions?limit=-1', undefined, 400);
  await call('sessions', {}, 405);
  await call('prompt', { text: 'A', provider: 'other' }, 400);
  await call('prompt', { sessionId: '', text: 'A' }, 400);
  await call('prompt', { sessionId: 'same', text: 'A' }, 404);
  await call('prompt', { text: '   ' }, 400);
  await call('prompt', null, 400);
  await call('prompt', { text: 'X'.repeat(1024 * 1024) }, 413);
  await call('prompt', {}, 415, { 'Content-Type': 'text/plain' });
  assert.deepEqual(server.calls, []);
});

test('merged catalog orders both origins by timestamp, deduplicates within account and limits after sorting', async t => {
  const { sessions, server, mac, call } = await fixture(t);
  server.rows.push(row('same', 'Revised\nLinux', 4));
  server.emit('catalog');
  const rows = await sessions();
  assert.deepEqual(rows.map(r => r.title), ['● Revised Linux', '● Recent', '■ Mac']);
  assert.equal(new Set(rows.map(r => r.id)).size, 3);
  assert.ok(rows.every(r => r.provider === 'codex' && !['same', 'other'].includes(r.id)));
  assert.equal((await sessions('?limit=2')).length, 2);
  assert.deepEqual(await sessions('?limit=0'), []);
  assert.deepEqual(await sessions('?cwd=missing'), []);
  mac.setOnline(false);
  const offline = (await sessions()).at(-1);
  assert.equal(offline.title, '■\\ Mac');
  assert.equal(offline.readOnly, true);
  assert.equal(offline.id, rows.at(-1).id);
  assert.equal(offline.cwd, '');
  await call('prompt', { sessionId: offline.id, text: 'example' }, 503);
  assert.deepEqual((await call('sessions/' + offline.id + '/history')).history, []);
  assert.equal((await call('status?sessionId=' + offline.id)).offline, true);
  assert.deepEqual(mac.calls, []);
  assert.deepEqual(server.calls, []);
  mac.setOnline(true);
  assert.deepEqual(await sessions(), rows);
});

test('a client separator cannot be confused with an offline marker or a read-only title', async t => {
  const {sessions, server, mac} = await fixture(t);
  for (const adapter of [server, mac]) {
    adapter.rows = adapter.rows.map(item => ({ ...item, cwd: undefined, readOnly: true }));
    adapter.emit('catalog');
  }
  const online = await sessions();
  assert.deepEqual(online.map(item => item.title), ['● Recent', '■ Mac', '● Linux']);
  assert.ok(online.every(item => item.readOnly && !item.offline && item.cwd === 'G2'));
  assert.deepEqual(await sessions('?cwd=G2'), online);
  server.setOnline(false);
  mac.setOnline(false);
  const offline = await sessions();
  assert.deepEqual(offline.map(item => item.title), ['●\\ Recent', '■\\ Mac', '●\\ Linux']);
  assert.ok(offline.every(item => item.offline && item.readOnly && !item.cwd));
  assert.deepEqual(offline.map(item => item.id), online.map(item => item.id));
  server.setOnline(true);
  mac.setOnline(true);
  assert.deepEqual(await sessions(), online);
});

test('private stable routing survives restart and rejects IDs after account switch or catalog removal', async t => {
  const { sessions, mac, call, restart, stateDir } = await fixture(t);
  const [, { id }] = await sessions();
  const history = await call('sessions/' + id + '/history?limit=42');
  assert.deepEqual(history.history, [
    { role: 'user', text: 'Synthetic transcript' }, { role: 'assistant', text: 'Test reply' },
  ]);
  assert.deepEqual(mac.calls, [['history', 'same', 10]]);
  await call('prompt', { sessionId: id, text: 'Private prompt fixture' }, 202);
  const file = readFileSync(join(stateDir, 'gateway.sqlite'));
  for (const secret of [token, mac.account, 'Private prompt fixture', 'Synthetic transcript', '/synthetic-private']) {
    assert.equal(file.includes(secret), false);
  }
  mac.setOnline(false);
  await restart();
  const offline = (await sessions())[1];
  assert.equal(offline.id, id);
  assert.equal(offline.title, '■\\ Mac');
  mac.account = 'another-account';
  mac.setOnline(true);
  const current = (await sessions())[1];
  assert.notEqual(current.id, id);
  await call('prompt', { sessionId: id, text: 'no' }, 404);
  mac.rows = [];
  mac.emit('catalog');
  assert.equal((await sessions()).length, 2);
  await call('status?sessionId=' + current.id, undefined, 404);
});

test('cold server visibility is independent of a stalled Mac and stale snapshots cannot cross accounts', async t => {
  const { sessions, mac } = await fixture(t);
  const slow = Promise.withResolvers();
  mac.setOnline(false);
  mac.list = () => slow.promise;
  mac.setOnline(true);
  const rows = await sessions();
  assert.deepEqual(rows.map(r => r.title), ['● Recent', '■\\ Mac', '● Linux']);
  mac.account = 'replacement';
  mac.list = async () => [row('same', 'Replacement', 5)];
  mac.emit('catalog');
  assert.equal((await sessions())[0].title, '■ Replacement');
  slow.resolve([row('same', 'Stale', 6)]);
  await delay(5);
  assert.equal((await sessions())[0].title, '■ Replacement');
});

test('create is server-only, ignores caller cwd, replays pre-ack events and cannot fall back to Mac', async t => {
  const { server, mac, call } = await fixture(t);
  const { sessionId } = await call('prompt', { text: 'New prompt', cwd: '/untrusted' }, 202);
  assert.notEqual(sessionId, 'new-server');
  assert.deepEqual(server.calls[0].slice(0, 3), ['prompt', null, 'New prompt']);
  assert.match(server.calls[0][3], /^[\da-f-]{36}$/);
  const { messages } = await call('messages?sessionId=' + sessionId);
  assert.deepEqual(messages, [
    { type: 'user_prompt', text: 'New prompt', sessionId, provider: 'codex', id: 1 },
  ]);
  server.setOnline(false);
  await call('prompt', { text: 'New prompt 2' }, 503);
  assert.deepEqual(mac.calls, []);
});

test('writes use the mapped owner, retain action correlation, respect read-only and reject unknown actions', async t => {
  const { server, mac, call, sessions } = await fixture(t);
  const [, { id: sessionId }] = await sessions();
  await call('question-response', { sessionId, answer: 'A', requestId: 7, actionToken: 'a', unsafe: true });
  await call('permission-response', { sessionId, decision: 'deny', requestId: 'key' });
  await call('interrupt', { sessionId });
  await call('question-response', { sessionId, answer: 'A', requestId: {} }, 400);
  assert.deepEqual(mac.calls, [
    ['answer', 'same', 'question', { sessionId: 'same', provider: 'codex', answer: 'A', requestId: 7, actionToken: 'a' }],
    ['answer', 'same', 'permission', { sessionId: 'same', provider: 'codex', decision: 'deny', requestId: 'key' }],
    ['interrupt', 'same'],
  ]);
  mac.rows[0].readOnly = true;
  mac.emit('catalog');
  assert.equal((await sessions())[1].readOnly, true);
  await call('prompt', { sessionId, text: 'blocked' }, 409);
  await call('interrupt', { sessionId }, 409);
  await call('question-response', { sessionId, answer: 'A' }, 409);
  assert.equal(mac.calls.length, 3);
  assert.deepEqual(server.calls, []);
});

test('a confirmed desktop lock on a server follow-up allows only a manual retry', async t => {
  const { server, mac, call } = await fixture(t);
  const { sessionId } = await call('prompt', { text: 'Start' }, 202);
  const message = { sessionId, text: 'Continue' };
  const key = { 'Idempotency-Key': 'follow-up' };
  const attempts = [];
  server.prompt = async id => {
    attempts.push(id);
    throw Object.assign(new Error('private broker details'), { statusCode: 423, outcomeUnknown: false });
  };
  assert.deepEqual(await call('prompt', message, 423, key), {
    error: 'Close this chat in Codex, then retry on G2.',
  });
  assert.deepEqual(attempts, ['new-server']);
  delete server.prompt;
  assert.equal((await call('prompt', message, 202, key)).sessionId, sessionId);
  assert.deepEqual(server.calls.map(([, id]) => id), [null, 'new-server']);
  assert.deepEqual(mac.calls, []);
});

test('desktop lock advice excludes Mac, creation and unconfirmed outcomes', async t => {
  const { server, mac, call, sessions } = await fixture(t);
  const [linux, desktop] = await sessions();
  const lock = outcomeUnknown => async () => {
    throw Object.assign(new Error('private broker details'), { statusCode: 423, outcomeUnknown });
  };
  server.prompt = mac.prompt = lock(false);
  const generic = { error: 'Request unavailable' };
  assert.deepEqual(await call('prompt', { text: 'Create' }, 423), generic);
  assert.deepEqual(await call('prompt', { sessionId: desktop.id, text: 'Mac' }, 423), generic);
  const message = { sessionId: linux.id, text: 'Follow-up' };
  server.prompt = lock(undefined);
  assert.deepEqual(await call('prompt', message, 423), generic);
  server.prompt = lock(true);
  const uncertain = { error: 'Delivery unconfirmed. Check the conversation before sending again.' };
  assert.deepEqual(await call('prompt', message, 503), uncertain);
  delete server.prompt;
  assert.deepEqual(await call('prompt', message, 409), uncertain);
  assert.deepEqual(server.calls, []);
});

test('delivery receipts block duplicate and ambiguous prompts across restarts', async t => {
  const { server, mac, call, sessions, restart } = await fixture(t);
  const [, { id: sessionId }] = await sessions();
  const message = { sessionId, text: 'Likely accepted' };
  const key = { 'Idempotency-Key': 'synthetic-key' };
  const first = await call('prompt', message, 202, key);
  await restart();
  assert.deepEqual(await call('prompt', message, 202, key), first);
  await call('prompt', { ...message, text: 'Conflict' }, 409, key);
  assert.equal(mac.calls.length, 1);
  mac.prompt = async () => {
    mac.calls.push('failed');
    throw Object.assign(new Error('private error'), { outcomeUnknown: true, statusCode: 409 });
  };
  const ambiguous = { sessionId, text: 'Lost ACK' };
  const result = await call('prompt', ambiguous, 503);
  assert.doesNotMatch(JSON.stringify(result), /private error/);
  await restart();
  await call('prompt', ambiguous, 409);
  assert.equal(mac.calls.length, 2);
  assert.deepEqual(server.calls, []);
});

test('concurrent sends do not race, explicit rejection releases the reservation', async t => {
  const { server, call, sessions } = await fixture(t);
  const [{ id: sessionId }] = await sessions();
  const started = Promise.withResolvers(), finished = Promise.withResolvers();
  server.prompt = () => { started.resolve(); return finished.promise; };
  const message = { sessionId, text: 'One' };
  const pending = call('prompt', message, 409);
  await started.promise;
  await call('prompt', message, 409);
  await call('interrupt', { sessionId }, 409);
  finished.reject(Object.assign(new Error('Rejected'), { statusCode: 409 }));
  await pending;
  delete server.prompt;
  await call('prompt', message, 202);
  await call('prompt', message, 202);
  assert.equal(server.calls.length, 1);
});

test('SSE replay reconciles before sending, isolates sources, supports cursors and retires controls', async t => {
  const { server, mac, sessions, call, open } = await fixture(t);
  const [, , { id }] = await sessions();
  server.emit('event', 'same', { type: 'status', state: 'busy', sessionId: 'private' });
  mac.emit('event', 'same', { type: 'result', text: 'wrong' });
  server.emit('event', 'same', { type: 'user_question', requestId: 7 });
  server.observe = nativeId => server.emit('event', nativeId,
    { type: 'question_answer', answers: {}, bridgeActionReset: true });
  const s = await open(id, true);
  assert.deepEqual(await s.next(), { cursor: '1', type: 'status', state: 'busy', sessionId: id, provider: 'codex' });
  assert.equal((await s.next()).cursor, '3');
  delete server.observe;
  const resumed = await open(id, false, 1);
  assert.equal((await resumed.next()).cursor, '3');
  server.emit('event', 'same', { type: 'notification', message: 'Private composer', gatewayEphemeral: true });
  assert.equal((await resumed.next()).cursor, undefined);
  server.emit('event', 'same', { type: 'result', text: 'Answer' });
  assert.equal((await resumed.next()).cursor, '4');
  const view = await call('messages?sessionId=' + id + '&after=1');
  assert.deepEqual(view.messages.map(m => m.id), [3, 4]);
  assert.ok(!JSON.stringify(view).includes('private'));
  assert.equal(server.active, 2);
  s.close();
  resumed.close();
  for (let i = 0; i < 25 && server.active; i++) await delay(10);
  assert.equal(server.active, 0);
});

test('Mac disconnect clears controls, keeps the stream and reconnects without cross-delivery', async t => {
  const { mac, server, sessions, call, open } = await fixture(t);
  const [, { id }] = await sessions();
  const s = await open(id);
  mac.emit('event', 'same', { type: 'user_question', requestId: 'Mac only' });
  assert.equal((await s.next()).type, 'user_question');
  mac.setOnline(false);
  assert.equal((await s.next()).bridgeActionReset, true);
  assert.match((await s.next()).message, /offline/);
  for (const state of ['think_end', 'text_end', 'idle']) assert.equal((await s.next()).state, state);
  server.emit('event', 'same', { type: 'result', text: 'wrong' });
  assert.deepEqual((await call('messages?sessionId=' + id)).messages, []);
  mac.setOnline(true);
  await sessions();
  mac.emit('event', 'same', { type: 'result', text: 'right' });
  assert.equal((await s.next()).text, 'right');
  s.close();
});

test('a server restart with an unacknowledged send keeps the reservation and never redelivers', async t => {
  const { server, call, sessions, restart } = await fixture(t, { noMac: true });
  const [{ id: sessionId }] = await sessions();
  const accepted = Promise.withResolvers(), ack = Promise.withResolvers();
  server.prompt = async () => {
    accepted.resolve();
    return ack.promise;
  };
  const body = { sessionId, text: 'Interrupted delivery' };
  const interrupted = call('prompt', body, 202).catch(error => error);
  await accepted.promise;
  await restart();
  delete server.prompt;
  ack.resolve({ sessionId: 'other' });
  assert.ok(await interrupted instanceof Error);
  await call('prompt', body, 409, { 'Idempotency-Key': 'different-key' });
  assert.equal(server.calls.length, 0);
});

test('a stale history read cannot outlive a change of account, untrusted errors stay private', async t => {
  const { mac, call, sessions } = await fixture(t);
  const [, { id }] = await sessions();
  const requested = Promise.withResolvers(), read = Promise.withResolvers();
  mac.history = async () => { requested.resolve(); return read.promise; };
  const pending = call('sessions/' + id + '/history');
  await requested.promise;
  mac.account = 'replacement';
  mac.emit('catalog');
  const replacement = (await sessions())[1];
  read.resolve({ history: [{ role: 'assistant', text: 'previous account' }] });
  assert.deepEqual((await pending).history, []);
  mac.status = () => { throw new Error('Secret fields'); };
  const result = await call('status?sessionId=' + replacement.id, undefined, 502);
  assert.doesNotMatch(JSON.stringify(result), /Secret fields/);
});

test('Mac drafts and queued instructions preserve their distinct receipts', async t => {
  const { mac, call, sessions } = await fixture(t);
  const [, { id: sessionId }] = await sessions();
  mac.prompt = async (id, text) => ({ sessionId: id, sent: false, [text]: true, extra: 'private' });
  for (const flag of ['draft', 'queued']) {
    const result = await call('prompt', { sessionId, text: flag }, 202);
    assert.deepEqual(result, { ok: true, sessionId, provider: 'codex', sent: false, [flag]: true });
  }
  await call('prompt?sessionId=' + sessionId, { text: 'A' }, 400);
  await call('prompt', { threadId: 'native', text: 'A' }, 400);
  mac.prompt = async () => ({ sessionId: 'different' });
  await call('prompt', { sessionId, text: 'Mismatch' }, 503);
  await call('prompt', { sessionId, text: 'Mismatch' }, 409);
});

test('the event limit preserves the active prompt and pending actions, and clears stale local menus', async t => {
  const { server, call, sessions } = await fixture(t);
  const [{ id }] = await sessions();
  const emit = item => server.emit('event', 'other', item);
  emit({ type: 'user_prompt', text: 'Long turn' });
  emit({ type: 'permission_request', requestId: 'pending' });
  emit({ type: 'user_question', bridgeLocalInteraction: true });
  emit({ type: 'question_answer', bridgeLocalReset: true, bridgeLocalInteraction: true });
  for (let i = 0; i < 620; i++) emit({ type: 'notification', message: 'tick' + i });
  const { messages } = await call('messages?sessionId=' + id);
  assert.equal(messages.length, 500);
  assert.equal(messages[0].type, 'user_prompt');
  assert.equal(messages[1].type, 'permission_request');
  assert.equal(messages.at(-1).message, 'tick619');
  assert.ok(!messages.some(item => item.type === 'user_question'));
  emit({ type: 'permission_result', requestId: 'pending' });
  assert.ok(!(await call('messages?sessionId=' + id)).messages.some(item => item.type === 'permission_request'));
});

test('a new Mac observation does not replay an older control before the source refreshes', async t => {
  const { mac, sessions, open } = await fixture(t);
  const [, { id }] = await sessions();
  const first = await open(id);
  mac.emit('event', 'same', { type: 'permission_request', requestId: 1 });
  assert.equal((await first.next()).requestId, 1);
  first.close();
  for (let i = 0; i < 25 && mac.active; i++) await delay(10);
  assert.equal(mac.active, 0);
  const next = await open(id, true);
  mac.emit('event', 'same', { type: 'status', state: 'idle' });
  assert.equal((await next.next()).state, 'idle');
  next.close();
});

test('large catalogs cap only after global sorting and a malformed snapshot cannot delete known rows', async t => {
  const { sessions, server } = await fixture(t);
  server.rows = Array.from({ length: 1001 }, (_, i) => row('archive-' + i, 'Archived ' + i, 1));
  server.emit('catalog');
  const listing = await sessions('?limit=2000');
  assert.equal(listing.length, 1000);
  assert.equal(listing[0].title, '■ Mac');
  assert.equal((await sessions()).length, 10);
  server.rows = [row('replacement', 'Replacement', 5), { id: 'broken' }];
  server.emit('catalog');
  const unavailable = await sessions('?limit=2000');
  assert.deepEqual(unavailable.map(item => item.id), listing.map(item => item.id));
  assert.equal(unavailable[1].offline, true);
});

test('a Mac stream remains independent while the server creates a thread with the same native ID', async t => {
  const { sessions, server, mac, open, call } = await fixture(t);
  server.rows = [row('other', 'Server', 3)];
  server.emit('catalog');
  const [, { id }] = await sessions();
  const stream = await open(id);
  const ack = Promise.withResolvers(), started = Promise.withResolvers();
  server.prompt = async () => {
    server.emit('event', 'same', { type: 'user_prompt', text: 'Server only' });
    started.resolve();
    return ack.promise;
  };
  const created = call('prompt', { text: 'Server only' }, 202);
  await started.promise;
  mac.emit('event', 'same', { type: 'notification', message: 'Mac only' });
  assert.equal((await stream.next()).message, 'Mac only');
  ack.resolve({ sessionId: 'same' });
  const { sessionId } = await created;
  assert.notEqual(sessionId, id);
  assert.equal((await call('messages?sessionId=' + sessionId)).messages[0].text, 'Server only');
  stream.close();
});
