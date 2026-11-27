import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { DeliveryStore } from './delivery-store.mjs';
import { createDesktopProvider } from './provider.mjs';

const task = '11111111-1111-4111-8111-111111111111';
const detail = 'Saved history only. Live controls are unavailable.';
const saved = [{ role: 'assistant', text: 'Saved answer' }];
const live = { requests: [], threadRuntimeStatus: { type: 'idle' }, turns: [{
  turnId: 'turn', status: 'completed', params: { input: [{ type: 'text', text: 'Question' }] },
  items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Current answer' }],
}] };

function fixture(t, options = {}) {
  const client = new EventEmitter();
  client.connected = false;
  client.socketPath = '/synthetic/ipc/ipc.sock';
  client.failure = Object.assign(new Error('Private socket path'), {
    code: 'ECONNREFUSED', syscall: 'connect', address: client.socketPath,
  });
  client.refresh = client.follow = async () => {
    if (client.failure) throw client.failure;
    return { state: live };
  };
  client.getState = () => client.connected ? live : null;
  client.close = async () => {};
  client.unfollow = () => {};
  const calls = [], events = [], store = new DeliveryStore();
  const provider = createDesktopProvider((_id, item) => events.push(item), {
    client, store, catalog: async () => [{ id: task, title: 'Example', cwd: '/synthetic', updated_at: 1 }],
    readSavedHistory: async (id, limit) => { calls.push({ id, limit }); return saved; },
    desktopVersion: async () => null,
    ...options,
  });
  t.after(() => provider.close());
  return { provider, client, calls, store, events };
}

test('saved history supports reopening, polling and history while the actual socket is unavailable', async t => {
  const { provider, client, calls } = fixture(t);
  assert.deepEqual(await provider.watch(task), { savedHistoryOnly: true });
  assert.deepEqual(await provider.sync(task), { savedHistoryOnly: true });
  assert.deepEqual(await provider.getActions(task), []);
  assert.deepEqual(await provider.getHistory(task, 4), saved);
  assert.equal(provider.getStatus(task).detail, detail);
  assert.equal(provider.getStatus(task).savedHistoryOnly, true);
  assert.deepEqual(calls.at(-1), { id: task, limit: 4 });
  client.emit('reconnecting');
  client.emit('disconnected');
  assert.equal(provider.getStatus(task).detail, detail);
  assert.notEqual((await provider.getInfo()).bridgeHealth.services.find(row => row.id === 'ipc').state, 'healthy');
  client.connected = true;
  client.failure = null;
  const history = await provider.getHistory(task);
  assert.match(history.at(-1).text, /Current answer/);
  assert.notEqual(provider.getStatus(task).savedHistoryOnly, true);
});

test('saved history never authorizes prompt, interrupt or answers or records a delivery', async t => {
  const { provider, calls, store } = fixture(t);
  await provider.getHistory(task);
  const previous = structuredClone(store.data), reads = calls.length;
  for (const submit of [() => provider.prompt(task, 'Synthetic text'), () => provider.interrupt(task),
    () => provider.respondQuestion(task, 'Test'), () => provider.respondPermission(task, 'yes')]) {
    await assert.rejects(submit, e => e.statusCode === 503 && e.message === detail);
  }
  assert.equal(calls.length, reads);
  assert.deepEqual(store.data, previous);
  assert.equal(provider.getSubscribedSessions()[0].submissionPending, false);
  store.beginPrompt(task, 'previously-submitted');
  const pending = structuredClone(store.data);
  await provider.sync(task);
  await assert.rejects(() => provider.prompt(task, 'Synthetic retry'), { message: detail });
  assert.deepEqual(store.data, pending);
  assert.equal(provider.getSubscribedSessions()[0].submissionPending, true);
});

test('catalog, unrelated filesystem, connected and protocol failures cannot authorize saved history', async t => {
  const { provider, client, calls } = fixture(t);
  await assert.rejects(provider.getHistory('22222222-2222-4222-8222-222222222222'));
  await assert.rejects(provider.getHistory('invalid'));
  for (const failure of [
    { code: 'IPC_SNAPSHOT_TIMEOUT' }, { code: 'EACCES', syscall: 'lstat', path: client.socketPath },
    { code: 'ENOENT', syscall: 'open', path: '/synthetic/other' },
    { code: 'ECONNREFUSED', syscall: 'connect', address: '/synthetic/other' },
  ]) {
    client.failure = Object.assign(new Error('Synthetic protocol failure'), failure);
    await assert.rejects(provider.getHistory(task));
  }
  client.connected = true;
  client.failure = Object.assign(new Error('Refused'), { code: 'ECONNREFUSED', syscall: 'connect', address: client.socketPath });
  await assert.rejects(provider.getHistory(task));
  assert.equal(calls.length, 0);
  client.connected = false;
  client.failure = Object.assign(new Error('Missing socket'), { code: 'ENOENT', syscall: 'lstat', path: client.socketPath });
  assert.deepEqual(await provider.getHistory(task), saved);
  client.failure = Object.assign(new Error('Permission denied'), { code: 'EACCES', syscall: 'lstat', path: client.socketPath });
  await assert.rejects(provider.watch(task), /Permission denied/);
  assert.notEqual(provider.getStatus(task).savedHistoryOnly, true);
});

test('an unreadable saved transcript reports a bounded error and cannot present a successful offline view', async t => {
  let fail = false;
  const { provider } = fixture(t, { readSavedHistory: async () => {
    if (fail) throw new Error('Sensitive local transcript path');
    return saved;
  } });
  assert.deepEqual(await provider.watch(task), { savedHistoryOnly: true });
  fail = true;
  await assert.rejects(provider.watch(task), { message: 'Saved history could not be read. Live controls are unavailable.' });
  assert.notEqual(provider.getStatus(task).savedHistoryOnly, true);
});

test('a recovered live snapshot takes priority over a concurrent saved read', async t => {
  const started = Promise.withResolvers(), reading = Promise.withResolvers();
  const { client, provider } = fixture(t, { readSavedHistory: () => {
    started.resolve();
    return reading.promise;
  } });
  const history = provider.getHistory(task);
  await started.promise;
  client.failure = null; client.connected = true;
  client.emit('state', task, live);
  reading.resolve(saved);
  assert.match((await history).at(-1).text, /Current answer/);
  assert.notEqual(provider.getStatus(task).savedHistoryOnly, true);
});
