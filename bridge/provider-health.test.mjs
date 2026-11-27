import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createDesktopProvider } from './provider.mjs';
import { DeliveryStore } from './delivery-store.mjs';
import { BRIDGE_VERSION } from './compatibility.mjs';
import { DEFAULT_TEXT_FORMATTING } from './text-formatting.mjs';

const TASK = '44444444-4444-4444-8444-444444444444';
const rows = [{ id: TASK, title: 'Synthetic task', cwd: '/synthetic', updated_at: 1 }];
const tick = () => new Promise(resolve => setImmediate(resolve));
const initialState = () => ({ requests: [], threadRuntimeStatus: { type: 'idle' }, turns: [{
  turnId: 'initial', status: 'completed', params: { input: [{ type: 'text', text: 'Earlier prompt' }] },
  items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Earlier answer' }],
}] });
class HealthClient extends EventEmitter {
  state = initialState();
  connected = false;
  calls = [];
  errors = {};
  async connect() {
    this.calls.push('connect');
    if (this.errors.connect) throw this.errors.connect;
    if (!this.connected) { this.connected = true; this.emit('connected'); }
    return this;
  }
  async follow(id) {
    this.calls.push('follow');
    if (this.errors.follow) throw this.errors.follow;
    this.emit('state', id, this.state); return { state: this.state };
  }
  async refresh(id) { return this.follow(id); }
  getState() { return this.state; }
  async startTurn(id, text, messageId) {
    this.calls.push('start');
    if (this.errors.start) throw this.errors.start;
    this.state = initialState();
    this.state.turns[0].status = 'inProgress'; this.state.turns[0].turnId = 'new';
    this.state.turns[0].params = { input: [{ type: 'text', text }], clientUserMessageId: messageId };
    this.state.threadRuntimeStatus = { type: 'active' };
    this.emit('state', id, this.state); return { turn: { id: 'new' } };
  }
  async steerTurn(id, text, clientUserMessageId) {
    this.calls.push('steer');
    if (this.errors.steer) throw this.errors.steer;
    this.state.turns[0].items.push({ type: 'steeringUserMessage', id: clientUserMessageId, clientUserMessageId,
      status: 'accepted', input: [{ type: 'text', text }] });
    this.emit('state', id, this.state); return { turnId: this.state.turns[0].turnId };
  }
  async respondAction(id, requestId) {
    this.calls.push('reply');
    if (this.errors.reply) throw this.errors.reply;
    this.state.requests = this.state.requests.filter(request => request.id !== requestId);
    this.emit('state', id, this.state); return { confirmed: true, acknowledged: true };
  }
  async interrupt() { this.calls.push('interrupt'); return { ok: true }; }
  unfollow() {}
  async close() {}
}
function setup(options = {}) {
  const client = new HealthClient();
  const provider = createDesktopProvider(() => {}, {
    client, store: new DeliveryStore(), catalog: async () => rows,
    readTextFormatting: () => ({ ...DEFAULT_TEXT_FORMATTING }),
    desktopVersion: async () => ({ CFBundleShortVersionString: '999.1.2', CFBundleVersion: '123456' }),
    ...options,
  });
  return { client, provider };
}
async function health(provider) {
  const info = await provider.getInfo();
  assert.equal(info.version, BRIDGE_VERSION);
  assert.equal(info.bridgeHealth.schema, 1);
  return Object.fromEntries(info.bridgeHealth.services.map(service => [service.id, service]));
}
async function finishProbes(provider) { await provider.getInfo(); await tick(); }

// No catalog data, task IDs, error messages, prompt text or file paths belong in /info.
test('status probes are asynchronous, throttle harmless reads and leave unused features unknown', async () => {
  let catalogReads = 0, versionReads = 0;
  const { provider, client } = setup({ catalog: async () => { catalogReads++; return rows; },
    desktopVersion: async () => { versionReads++; return { CFBundleVersion: 'future' }; } });
  try {
    const initial = await health(provider);
    assert.equal(Object.keys(initial).length, 9);
    assert.ok(Object.values(initial).every(service => service.state === 'unknown' && service.checkedAt === null));
    await tick();
    const current = await health(provider);
    assert.equal(current.catalog.state, 'healthy'); assert.equal(current.ipc.state, 'healthy');
    assert.ok(Object.values(current).filter(service => !['catalog', 'ipc'].includes(service.id)).every(service => service.state === 'unknown'));
    assert.deepEqual(client.calls, ['connect']);
    assert.equal(catalogReads, 1); assert.equal(versionReads, 1);
    for (const service of Object.values(current)) assert.deepEqual(Object.keys(service).sort(), ['checkedAt', 'id', 'state']);
  } finally { await provider.close(); }
});

test('a slow health check never delays getInfo or follows a catalog task', async () => {
  let finish;
  const { provider, client } = setup({ catalog: () => new Promise(resolve => { finish = resolve; }) });
  try {
    const info = await Promise.race([provider.getInfo(), new Promise((_, reject) => setTimeout(() => reject(new Error('getInfo blocked')), 300).unref())]);
    assert.equal(info.bridgeHealth.services.find(service => service.id === 'catalog').state, 'unknown');
    await tick();
    assert.deepEqual(client.calls, ['connect']);
    finish(rows); await tick();
    assert.equal((await health(provider)).catalog.state, 'healthy');
  } finally { finish?.(rows); await provider.close(); }
});

test('an arbitrary future Codex build allows watch, history, send and steering without a build override', async () => {
  const { provider, client } = setup();
  try {
    await finishProbes(provider);
    await provider.watch(TASK);
    assert.ok((await provider.getHistory(TASK)).some(message => message.text === 'Earlier answer'));
    await provider.prompt(TASK, 'New synthetic prompt');
    await provider.prompt(TASK, 'Add synthetic context');
    const current = await health(provider);
    for (const id of ['catalog', 'ipc', 'history', 'messages', 'steering']) assert.equal(current[id].state, 'healthy', id);
    assert.deepEqual(client.calls.filter(call => ['start', 'steer'].includes(call)), ['start', 'steer']);
  } finally { await provider.close(); }
});

test('functional failure and recovery update only observed services and sanitize private errors', async () => {
  const { provider, client } = setup();
  try {
    await finishProbes(provider);
    client.errors.start = new Error('PRIVATE_ERROR task=secret-identifier');
    await assert.rejects(provider.prompt(TASK, 'PRIVATE_PROMPT'), /PRIVATE_ERROR/);
    let current = await health(provider);
    assert.equal(current.messages.state, 'error'); assert.equal(current.history.state, 'healthy');
    assert.equal(current.questions.state, 'unknown');
    assert.doesNotMatch(JSON.stringify(await provider.getInfo()), /PRIVATE|secret-identifier|44444444|\/synthetic/);
    delete client.errors.start;
    await provider.prompt(TASK, 'Recovered');
    current = await health(provider); assert.equal(current.messages.state, 'healthy');
    assert.match(current.messages.checkedAt, /^\d{4}-\d\d-\d\dT/);
  } finally { await provider.close(); }
});

test('routine stale-turn refusal does not turn a working message service into a compatibility failure', async () => {
  const { provider, client } = setup();
  try {
    await finishProbes(provider);
    client.errors.start = Object.assign(new Error('Task changed'), { code: 'IPC_STALE_TURN' });
    await assert.rejects(provider.prompt(TASK, 'Synthetic'), /Task changed/);
    assert.equal((await health(provider)).messages.state, 'unknown');
    assert.equal(client.calls.filter(call => call === 'start').length, 1);
  } finally { await provider.close(); }
});

test('catalog failures recover on a later check without falsely verifying message operations', async () => {
  let time = 0, broken = true;
  const { provider } = setup({ now: () => time, catalog: async () => {
    if (broken) throw new Error('PRIVATE catalog failure'); return rows;
  } });
  try {
    await finishProbes(provider);
    assert.equal((await health(provider)).catalog.state, 'error');
    time += 15000; broken = false; await finishProbes(provider);
    const current = await health(provider);
    assert.equal(current.catalog.state, 'healthy'); assert.equal(current.messages.state, 'unknown');
  } finally { await provider.close(); }
});

test('catalog admission errors never expose executable paths or private identifiers', async () => {
  const { provider, client } = setup({ catalog: async () => {
    throw new Error('Command failed: python3 /private/synthetic-owner/catalog.py PRIVATE_TASK_ID');
  } });
  try {
    await assert.rejects(provider.watch(TASK), error => {
      assert.equal(error.code, 'CATALOG_UNAVAILABLE');
      assert.doesNotMatch(error.message, /python3|\/private|PRIVATE_TASK_ID|catalog\.py/);
      return true;
    });
    assert.deepEqual(client.calls, []);
  } finally { await provider.close(); }
});

test('disconnect and a newly observed bundle version discard stale feature confirmations', async () => {
  let time = 0, build = 'future-a';
  const { provider, client } = setup({ now: () => time, desktopVersion: async () => ({ CFBundleVersion: build }) });
  try {
    await finishProbes(provider); await provider.prompt(TASK, 'First synthetic prompt');
    assert.equal((await health(provider)).messages.state, 'healthy');
    client.connected = false; client.emit('disconnected');
    let current = await health(provider);
    assert.equal(current.ipc.state, 'error'); assert.equal(current.messages.state, 'unknown');
    assert.equal(current.messages.checkedAt, null); assert.equal(current.history.state, 'unknown');
    time += 15000; await finishProbes(provider);
    assert.equal((await health(provider)).ipc.state, 'healthy');
    client.state = initialState(); await provider.prompt(TASK, 'Second synthetic prompt');
    assert.equal((await health(provider)).messages.state, 'healthy');
    time += 15000; build = 'future-b'; await finishProbes(provider);
    current = await health(provider);
    assert.equal(current.ipc.state, 'unknown'); assert.equal(current.messages.state, 'unknown');
    assert.equal(current.messages.checkedAt, null);
  } finally { await provider.close(); }
});

test('question and approval health comes from native replies, never displaying their controls', async () => {
  const { provider, client } = setup();
  try {
    await finishProbes(provider);
    client.state.turns[0].status = 'inProgress'; client.state.threadRuntimeStatus = { type: 'active' };
    client.state.requests = [{ id: 'question-1', method: 'item/tool/requestUserInput', params: {
      turnId: 'initial', questions: [{ id: 'color', question: 'Choose a color', options: [{ label: 'Blue', description: 'Blue' }] }],
    } }];
    let [action] = await provider.getActions(TASK);
    assert.equal((await health(provider)).questions.state, 'unknown');
    client.errors.reply = new Error('Reply protocol failed');
    await assert.rejects(provider.respondQuestion(TASK, 'Blue', { requestId: action.id, actionToken: action.presentation.token }), /protocol failed/);
    assert.equal((await health(provider)).questions.state, 'error');
    delete client.errors.reply;
    [action] = await provider.getActions(TASK);
    await provider.respondQuestion(TASK, 'Blue', { requestId: action.id, actionToken: action.presentation.token });
    assert.equal((await health(provider)).questions.state, 'healthy');
    client.state.requests = [{ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: {
      turnId: 'initial', command: 'true', availableDecisions: ['accept', 'decline'],
    } }];
    [action] = await provider.getActions(TASK);
    assert.equal((await health(provider)).approvals.state, 'unknown');
    const option = action.presentation.event.options.find(option => option.text === 'Allow once');
    await provider.respondPermission(TASK, option.key);
    assert.equal((await health(provider)).approvals.state, 'healthy');
  } finally { await provider.close(); }
});


test('status polling does not refresh the last actual IPC exchange time on a cached connection', async () => {
  let time = 0;
  const { provider, client } = setup({ now: () => time });
  try {
    await finishProbes(provider);
    const checkedAt = (await health(provider)).ipc.checkedAt;
    time += 15000; await finishProbes(provider);
    assert.equal((await health(provider)).ipc.checkedAt, checkedAt);
    assert.equal(client.calls.filter(call => call === 'connect').length, 1);
    client.emit('health', { id: 'ipc', state: 'healthy' });
    assert.notEqual((await health(provider)).ipc.checkedAt, checkedAt);
  } finally { await provider.close(); }
});

test('dictation diagnostics count HTTP submissions and reveal only timestamp and text presence', async t => {
  const { provider } = setup({ now: () => 1234567, isNativeQueueConfigured: async () => true });
  t.after(() => provider.close());
  const stats = async () => (await provider.getInfo()).bridgeHealth;
  assert.deepEqual((await stats()).dictationInput, { requests: 0, lastAt: null, hasText: null });
  provider.recordDictationRequest(false);
  assert.deepEqual((await stats()).dictationInput, { requests: 1, lastAt: 1234567, hasText: false });
  provider.recordDictationRequest(true);
  assert.equal((await stats()).nativeQueueEnabled, true);
  assert.deepEqual((await stats()).dictationInput, { requests: 2, lastAt: 1234567, hasText: true });
});
