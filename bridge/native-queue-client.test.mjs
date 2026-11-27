import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { NativeQueueClient } from './native-queue-client.mjs';

const THREAD = 'aaaaaaaa-0000-7000-8000-000000000001';
const MESSAGE = 'aaaaaaaa-0000-4000-8000-000000000002';
const SUBMISSION = 'aaaaaaaa-0000-7000-8000-000000000003';
const HOME = '/synthetic/codex';
const TEXT = 'privé\n--help';
const IDENTITY = { creatorUserId: 'synthetic-owner', creatorAccountId: 'synthetic-workspace', accountScoped: false };
const SESSION = { isActive: true, userId: IDENTITY.creatorUserId, selectedWorkspaceAccountId: IDENTITY.creatorAccountId, sessionId: 'active' };
const CHAT = { id: THREAD, sessionId: THREAD, parentThreadId: null, forkedFromId: null, attachedToThreadId: null,
  originator: 'Codex Desktop', ephemeral: false, threadSource: 'user' };
const INITIALIZED = { codexHome: HOME, platformOs: 'macos', platformFamily: 'unix', userAgent: 'codex-test/0.1' };

function fixture(change = () => {}, timeoutMs = 300) {
  const child = new EventEmitter();
  const writes = [];
  const launches = [];
  child.stdout = new PassThrough();
  const reply = (id, result) => child.stdout.write(JSON.stringify({ id, result }) + '\n');
  child.stdin = new Writable({
    write(chunk, encoding, done) {
      const request = JSON.parse(chunk);
      writes.push(request);
      queueMicrotask(() => {
        if (change(request, reply, child) === false) return;
        if (request.method === 'initialize') reply(request.id, INITIALIZED);
        if (request.method === 'account/read') reply(request.id, { account: { type: 'chatgpt' }, userId: 'synthetic-owner' });
        if (request.method === 'accountSession/list') reply(request.id, { activeSessionId: 'active', sessions: [SESSION] });
        if (request.method === 'thread/list') reply(request.id, { data: [{ ...CHAT, threadSource: null }], nextCursor: null });
        if (request.method === 'thread/read') reply(request.id, { thread: CHAT });
        if (request.method === 'thread/queue/list') reply(request.id, { data: [], nextCursor: null });
        if (request.method === 'thread/queue/add') reply(request.id, { queuedSubmission: {
          id: SUBMISSION, input: request.params.input, clientUserMessageId: MESSAGE,
        } });
      });
      done();
    },
    final(done) { child.emit('close', 0, null); done(); },
  });
  const client = new NativeQueueClient({
    codexHome: HOME, timeoutMs,
    getExecutable: async () => '/signed/Codex.app/codex',
    ensureNoDaemon: async () => {},
    spawnChild: (...args) => { launches.push(args); return child; },
  });
  return { client, writes, launches, child };
}

test('only writes the exact native queue mutation after journaling and read-only handshake', async () => {
  let journaled = false;
  const f = fixture(request => {
    if (request.method === 'thread/queue/add') assert.equal(journaled, true);
  });
  const receipt = await f.client.enqueue(THREAD, TEXT, MESSAGE, { beforeWrite: () => { journaled = true; } });
  assert.deepEqual(receipt, { queuedSubmissionId: SUBMISSION, clientUserMessageId: MESSAGE });
  assert.deepEqual(f.writes.map(w => w.method), ['initialize', 'initialized', 'account/read', 'thread/list', 'thread/read', 'thread/queue/list', 'thread/queue/add']);
  assert.deepEqual(f.writes[0].params.capabilities, { experimentalApi: true });
  assert.deepEqual(f.writes[2].params, { refreshToken: false });
  assert.deepEqual(f.writes[3].params, { currentAccountOnly: true, includedThreadIds: [THREAD], limit: 1, archived: false,
    modelProviders: [], sourceKinds: [] });
  assert.deepEqual(f.writes[4].params, { threadId: THREAD, includeTurns: false });
  assert.deepEqual(f.writes.at(-1).params, {
    threadId: THREAD, clientUserMessageId: MESSAGE, input: [{ type: 'text', text: TEXT, text_elements: [] }],
  });
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.launches[0].slice(0, 2), ['/signed/Codex.app/codex', ['app-server', '--listen', 'stdio://']]);
  assert.equal(JSON.stringify(f.launches).includes('privé'), false);
  assert.equal(f.child.stdin.writableEnded, true);
});

test('preflight can check a selected thread while sending zero prompts', async () => {
  const f = fixture();
  await f.client.check(THREAD);
  assert.deepEqual(f.writes.map(w => w.method), ['initialize', 'initialized', 'account/read', 'thread/list', 'thread/read', 'thread/queue/list']);
});

test('invalid inputs and unverified helper fail before launch', async () => {
  const f = fixture();
  for (const args of [['bad', TEXT, MESSAGE], [THREAD, ' ', MESSAGE], [THREAD, TEXT, ''], [THREAD, 'x'.repeat(16001), MESSAGE]]) {
    await assert.rejects(f.client.enqueue(...args), error => error.deliveryUncertain === false);
  }
  const client = new NativeQueueClient({ getExecutable: async () => { throw new Error('private path'); }, ensureNoDaemon: async () => {},
    spawnChild: () => { assert.fail('unexpected launch'); } });
  await assert.rejects(client.enqueue(THREAD, TEXT, MESSAGE), error => error.deliveryUncertain === false && !error.message.includes('private path'));
  assert.equal(f.launches.length, 0);
});

test('wrong home, invalid list, missing queue, and failed journal are certain before send', async () => {
  for (const mode of ['home', 'list', 'unsupported', 'journal']) {
    const f = fixture((r, reply, child) => {
      if (mode === 'home' && r.method === 'initialize') { reply(r.id, { ...INITIALIZED, codexHome: '/elsewhere' }); return false; }
      if (mode === 'list' && r.method === 'thread/queue/list') { reply(r.id, { data: 'not a list' }); return false; }
      if (mode === 'unsupported' && r.method === 'thread/queue/list') {
        child.stdout.write(JSON.stringify({ id: r.id, error: { code: -32601, message: TEXT } }) + '\n'); return false;
      }
    });
    await assert.rejects(f.client.enqueue(THREAD, TEXT, MESSAGE, { beforeWrite() {
      if (mode === 'journal') throw new Error('storage failure');
    } }), e => e.deliveryUncertain === false && !e.message.includes(TEXT));
    assert.equal(f.writes.some(r => r.method === 'thread/queue/add'), false);
  }
});

test('incomplete or mismatched receipts and transport loss never write a second mutation', async () => {
  for (const mode of ['timeout', 'wrong-id', 'wrong-client', 'wrong-submission', 'wrong-input', 'rpc-error', 'malformed']) {
    const f = fixture((r, reply, child) => {
      if (r.method !== 'thread/queue/add') return;
      const item = { id: SUBMISSION, clientUserMessageId: MESSAGE, input: r.params.input };
      if (mode === 'wrong-client') item.clientUserMessageId = THREAD;
      if (mode === 'wrong-submission') item.id = '';
      if (mode === 'wrong-input') item.input = [];
      if (mode === 'rpc-error') child.stdout.write(JSON.stringify({ id: r.id, error: { code: -32603, message: TEXT } }) + '\n');
      else if (mode === 'malformed') child.stdout.write('invalid\n');
      else if (mode !== 'timeout') reply(mode === 'wrong-id' ? r.id + 1 : r.id, { queuedSubmission: item });
      return false;
    }, 30);
    await assert.rejects(f.client.enqueue(THREAD, TEXT, MESSAGE), e => e.deliveryUncertain === true && !e.message.includes(TEXT));
    assert.equal(f.writes.filter(r => r.method === 'thread/queue/add').length, 1);
    assert.equal(f.child.stdin.writableEnded, true);
  }
});

test('a synchronous journal may return the new durable record', async () => {
  const f = fixture();
  const result = await f.client.enqueue(THREAD, TEXT, MESSAGE, {
    beforeWrite: () => ({ phase: 'sending' }),
  });
  assert.equal(result.queuedSubmissionId, SUBMISSION);
});

test('a preflight rejection exposes only the phase and numeric protocol code', async () => {
  const f = fixture((request, _, child) => {
    if (request.method !== 'thread/queue/list') return;
    child.stdout.write(JSON.stringify({ id: request.id, error: { code: -32600, message: TEXT } }) + '\n');
    return false;
  });
  await assert.rejects(f.client.check(THREAD), e => e.phase === 'thread/queue/list' && e.rpcCode === -32600 &&
    e.deliveryUncertain === false && !e.message.includes(TEXT));
});

test('final admission runs after queue verification and before the synchronous journal', async () => {
  const order = [];
  const f = fixture(request => { order.push(request.method); });
  await f.client.enqueue(THREAD, TEXT, MESSAGE, {
    async admit() { await Promise.resolve(); order.push('admit'); },
    beforeWrite() { order.push('journal'); },
  });
  assert.deepEqual(order, ['initialize', 'initialized', 'account/read', 'thread/list', 'thread/read', 'thread/queue/list', 'admit', 'journal', 'thread/queue/add']);
});

test('rejected or late admission never writes, even after timeout and cleanup', async () => {
  for (const mode of ['reject', 'timeout']) {
    let release;
    const deferred = new Promise(done => { release = done; });
    let journaled = false;
    const f = fixture(undefined, 30);
    await assert.rejects(f.client.enqueue(THREAD, TEXT, MESSAGE, {
      async admit() { if (mode === 'reject') throw new Error(TEXT); await deferred; },
      beforeWrite() { journaled = true; },
    }), e => e.deliveryUncertain === false && !e.message.includes(TEXT));
    release();
    await new Promise(done => setImmediate(done));
    assert.equal(journaled, false);
    assert.equal(f.writes.some(r => r.method === 'thread/queue/add'), false);
  }
});

test('account switch, missing ChatGPT login or different thread blocks admission before queue access', async () => {
  for (const mode of ['switched', 'api-key', 'no-user', 'wrong-thread', 'extra-thread']) {
    const f = fixture((request, reply) => {
      if (mode === 'api-key' && request.method === 'account/read') {
        reply(request.id, { account: { type: 'apiKey' }, userId: 'synthetic-owner' });
        return false;
      }
      if (mode === 'no-user' && request.method === 'account/read') {
        reply(request.id, { account: { type: 'chatgpt' }, userId: null });
        return false;
      }
      if (request.method === 'thread/list') {
        const data = mode === 'wrong-thread' ? [{ id: MESSAGE }] : mode === 'extra-thread' ? [{ id: THREAD }, { id: MESSAGE }] : [];
        reply(request.id, { data, nextCursor: null });
        return false;
      }
    });
    let admitted = false;
    await assert.rejects(f.client.enqueue(THREAD, TEXT, MESSAGE, { admit() { admitted = true; } }), e => !e.deliveryUncertain);
    assert.equal(f.writes.some(r => r.method === 'thread/queue/list' || r.method === 'thread/queue/add'), false);
    assert.equal(admitted, false);
  }
});

test('exact active workspace and creator on this same child are required for identified legacy history and enqueue', async () => {
  for (const mode of ['account', 'user', 'inactive', 'ambiguous', 'session-id', 'fork', 'ephemeral', 'originator']) {
    const f = fixture((r, reply) => {
      if (r.method === 'accountSession/list') {
        const session = { ...SESSION };
        if (mode === 'account') session.selectedWorkspaceAccountId = 'other';
        if (mode === 'user') session.userId = 'other';
        if (mode === 'inactive') session.isActive = false;
        reply(r.id, { activeSessionId: mode === 'session-id' ? 'other' : 'active',
          sessions: mode === 'ambiguous' ? [session, session] : [session] });
        return false;
      }
      if (r.method === 'thread/list') {
        const chat = { ...CHAT }; if (mode === 'fork') chat.forkedFromId = MESSAGE;
        if (mode === 'ephemeral') chat.ephemeral = true;
        if (mode === 'originator') chat.originator = 'other';
        reply(r.id, { data: [chat], nextCursor: null }); return false;
      }
    });
    await assert.rejects(f.client.enqueue(THREAD, TEXT, MESSAGE, { identity: IDENTITY }), e => !e.deliveryUncertain);
    assert.equal(f.writes.some(x => x.method === 'thread/queue/add'), false);
    assert.equal(f.writes.some(x => x.method === 'thread/items/list'), false);
  }
  const f = fixture();
  await f.client.enqueue(THREAD, TEXT, MESSAGE, { identity: IDENTITY });
  assert.ok(f.writes.find(x => x.method === 'accountSession/list'));
});

test('reader verifies identity before paging, keeps only chat items, and bounds the history scan', async () => {
  const f = fixture((r, reply) => {
    if (r.method === 'thread/items/list') {
      const index = Number(r.params.cursor || 0);
      assert.equal(r.params.sortDirection, 'desc'); assert.equal(r.params.limit, 32);
      reply(r.id, { data: [
        { turnId: THREAD, item: { type: 'agentMessage', id: 'public-' + index, text: 'ok' }, completedAtMs: 123 },
        { turnId: THREAD, item: { type: 'reasoning', id: 'private' } },
      ], nextCursor: String(index + 1) });
      return false;
    }
  });
  const rows = await f.client.readOfficialChat(THREAD, IDENTITY);
  assert.deepEqual(rows.map(row => row.item.id), ['public-0', 'public-1', 'public-2', 'public-3']);
  assert.deepEqual(f.writes.map(w => w.method), ['initialize', 'initialized', 'account/read', 'accountSession/list', 'thread/list', 'thread/read',
    ...Array(4).fill('thread/items/list')]);
});

test('shared classification needs valid account and thread, omits creator-pair assertions and forbids malformed identity', async () => {
  const f = fixture((r, reply) => {
    if (r.method === 'thread/items/list') { reply(r.id, { data: [], nextCursor: null }); return false; }
  });
  assert.deepEqual(await f.client.readOfficialChat(THREAD, { shared: true }), []);
  assert.equal(f.writes.some(r => r.method === 'accountSession/list'), false);
  for (const invalid of [null, {}, { shared: true, ...IDENTITY }, { ...IDENTITY, creatorUserId: '' }]) {
    await assert.rejects(f.client.readOfficialChat(THREAD, invalid), e => !e.deliveryUncertain);
  }
});

const PARENT = 'aaaaaaaa-0000-4000-8000-000000000004';
const forkIdentity = attached => ({ ...IDENTITY, relation: { forkedFromId: PARENT, attachedToThreadId: attached ? PARENT : null } });
function forkFixture(attached, change = () => {}) {
  const relation = forkIdentity(attached).relation;
  return fixture((r, reply) => {
    if (!['thread/list', 'thread/read'].includes(r.method)) return;
    const id = r.params.threadId ?? r.params.includedThreadIds[0];
    const meta = { ...CHAT, id, sessionId: id, source: 'vscode' };
    if (id === THREAD) Object.assign(meta, relation);
    if (r.method === 'thread/list') meta.forkedFromId = null; // Omitted by indexed projection.
    change(meta, r, id);
    reply(r.id, r.method === 'thread/read' ? { thread: meta } : { data: [meta], nextCursor: null });
    return false;
  });
}

test('verified user forks target the child only after confirming the exact parent as a top-level chat', async () => {
  for (const attached of [true, false]) {
    const f = forkFixture(attached);
    await f.client.enqueue(THREAD, TEXT, MESSAGE, { identity: forkIdentity(attached) });
    const lists = f.writes.filter(r => r.method === 'thread/list');
    assert.deepEqual(lists.map(r => r.params.includedThreadIds[0]).sort(), [THREAD, PARENT].sort());
    const selected = lists.find(r => r.params.includedThreadIds[0] === THREAD);
    assert.equal(selected.params.attachedToThreadId, attached ? PARENT : undefined);
    assert.equal(lists.every(r => r.params.currentAccountOnly === true), true);
    assert.equal(f.writes.filter(r => r.method === 'thread/read').length, 2);
    assert.equal(f.writes.at(-1).params.threadId, THREAD);
  }
});

test('fail closed for substituted relatives, uncertain attachment, nested parents or upstream subagents', async () => {
  for (const mode of ['wrong-list-fork', 'wrong-fork', 'missing-attached', 'subagent', 'parent-id', 'nested', 'parent-source', 'session']) {
    const f = forkFixture(true, (t, r, id) => {
      if (id === PARENT) {
        if (mode === 'parent-id') t.id = MESSAGE;
        if (mode === 'nested' && r.method === 'thread/read') t.forkedFromId = MESSAGE;
        if (mode === 'parent-source') t.source = { subAgent: {} };
      } else {
        if (mode === 'wrong-list-fork' && r.method === 'thread/list') t.forkedFromId = MESSAGE;
        if (mode === 'wrong-fork' && r.method === 'thread/read') t.forkedFromId = MESSAGE;
        if (mode === 'missing-attached') t.attachedToThreadId = null;
        if (mode === 'subagent') t.parentThreadId = PARENT;
        if (mode === 'session') t.sessionId = PARENT;
      }
    });
    await assert.rejects(f.client.enqueue(THREAD, TEXT, MESSAGE, { identity: forkIdentity(true) }), e => !e.deliveryUncertain);
    assert.equal(f.writes.some(r => r.method === 'thread/queue/add'), false);
  }
  for (const relation of [{ forkedFromId: THREAD, attachedToThreadId: null }, { forkedFromId: PARENT, attachedToThreadId: MESSAGE },
    { forkedFromId: PARENT }, { forkedFromId: 'invalid', attachedToThreadId: null }]) {
    const f = fixture();
    await assert.rejects(f.client.check(THREAD, { ...IDENTITY, relation }));
    assert.equal(f.launches.length, 0);
  }
});

test('independently verified shared user fork reads its own queue after rechecking both chats', async () => {
  const relation = { forkedFromId: PARENT, attachedToThreadId: null };
  const f = forkFixture(false);
  await f.client.check(THREAD, { shared: true, relation });
  assert.equal(f.writes.some(w => w.method === 'account/read'), true);
  assert.equal(f.writes.some(w => w.method === 'accountSession/list'), false);
  const lists = f.writes.filter(w => w.method === 'thread/list');
  assert.equal(lists.every(w => w.params.currentAccountOnly === true), true);
  assert.deepEqual(lists.map(w => w.params.includedThreadIds[0]), [THREAD, PARENT]);
  assert.deepEqual(f.writes.filter(w => w.method === 'thread/read').map(w => w.params.threadId), [THREAD, PARENT]);
  assert.deepEqual(f.writes.at(-1).params, { threadId: THREAD, limit: 1 });
  assert.equal(f.writes.some(w => w.method === 'thread/queue/add'), false);

  for (const identity of [
    { shared: true, relation: { ...relation, attachedToThreadId: PARENT } },
    { shared: true, relation, creatorAccountId: 'unexpected' },
    { shared: true, relation: { ...relation, forkedFromId: THREAD } },
  ]) {
    const g = fixture();
    await assert.rejects(g.client.check(THREAD, identity), e => !e.deliveryUncertain);
    assert.equal(g.launches.length, 0);
  }
});
