import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeliveryStore } from './delivery-store.mjs';
import { createDesktopProvider } from './provider.mjs';

const chat = '11111111-1111-4111-8111-111111111111';
const queuedId = '22222222-2222-4222-8222-222222222222';
const saved = [{ role: 'user', text: 'Saved question' }];
const waitFor = async predicate => {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('The native receipt was not observed');
};

async function fixture(t, options = {}) {
  const directory = options.directory ?? await mkdtemp(join(tmpdir(), 'g2-native-test-'));
  if (!options.directory) t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new DeliveryStore({ directory }), client = new EventEmitter();
  const events = [], calls = [], opens = [];
  Object.assign(client, { connected: false, socketPath: '/synthetic/user/ipc.sock',
    failure: Object.assign(new Error('synthetic'), { code: 'ECONNREFUSED', syscall: 'connect', address: '/synthetic/user/ipc.sock' }),
    getState: () => null, close: async () => {}, unfollow: () => {} });
  client.follow = client.refresh = async () => { throw client.failure; };
  const settings = { enabled: true, rows: saved, receipt: null, failAfter: false };
  let reads = 0;
  const provider = createDesktopProvider((_id, event) => events.push(event), {
    client, store, desktopVersion: async () => null,
    catalog: async () => [{ id: chat, cwd: '/synthetic', updated_at: 1 }],
    readSavedHistory: async () => { reads++; return settings.rows; },
    verifySavedThreadIdentity: async () => null,
    verifySharedThreadIdentity: async () => null,
    classifyCatalogChat: async () => null,
    isNativeQueueEnabled: async () => settings.enabled,
    readNativeQueueReceipt: async () => settings.receipt,
    openSelectedDesktopChat: async id => { opens.push(id); },
    nativeQueueClient: { async enqueue(id, text, clientId, { admit, beforeWrite }) {
      await admit();
      beforeWrite();
      const disk = JSON.parse(await readFile(join(directory, 'delivery.json'), 'utf8'));
      assert.equal(disk.prompts[id].clientUserMessageId, clientId);
      assert.equal(disk.prompts[id].phase, 'sending');
      assert.equal(JSON.stringify(disk).includes(text), false);
      calls.push({ id, clientId });
      if (settings.failAfter) throw Object.assign(new Error('synthetic timeout'), { deliveryUncertain: true });
      return { clientUserMessageId: clientId, queuedSubmissionId: queuedId };
    } },
    ...options.providerOptions,
  });
  t.after(() => provider.close());
  return { provider, directory, store, client, settings, events, calls, opens, reads: () => reads };
}

test('direct phone prompt binds a fresh saved chat, journals before adding once, and distinguishes queue from receipt', async t => {
  const { provider, store, events, calls, settings, opens, reads } = await fixture(t, { providerOptions: { refreshIntervalMs: 30 } });
  assert.deepEqual(await provider.prompt(chat, 'Private dictation'), { sessionId: chat, provider: 'codex', queued: true, sent: false });
  const { clientId } = calls[0];
  assert.ok(reads() >= 1);
  assert.deepEqual(opens, [chat]);
  assert.equal(store.prompt(chat).queuedSubmissionId, queuedId);
  assert.equal(provider.getStatus(chat).nativeQueueDelivery, 'queued');
  assert.equal(provider.getSubscribedSessions()[0].submissionPending, true);
  assert.deepEqual(await provider.sync(chat), { savedHistoryOnly: true, nativeQueueAvailable: true, nativeQueueDelivery: 'queued' });
  assert.equal(events.filter(event => event.bridgeNativeQueueReceipt).length, 1);
  await assert.rejects(provider.prompt(chat, 'Private dictation'), { statusCode: 409 });
  settings.receipt = { clientUserMessageId: queuedId, turnId: 'turn', itemId: 'user' };
  await assert.rejects(provider.prompt(chat, 'Another dictation'), { statusCode: 409 });
  assert.equal(store.prompt(chat).clientUserMessageId, clientId);
  settings.receipt = { clientUserMessageId: clientId, turnId: 'turn', itemId: 'user' };
  await waitFor(() => !store.prompt(chat));
  assert.equal(provider.getStatus(chat).nativeQueueDelivery, 'received');
  assert.equal(store.data.nativeQueueReceipts[chat].queuedSubmissionId, queuedId);
  assert.equal(store.data.nativeQueueReceipts[chat].itemId, 'user');
  assert.equal(events.filter(event => event.bridgeNativeQueueReceipt).length, 2);
  await assert.rejects(provider.prompt(chat, 'Private dictation'), { statusCode: 409 });
  assert.deepEqual(opens, [chat]);
  assert.equal(calls.length, 1);
  await provider.prompt(chat, 'Different dictation');
  assert.equal(calls.length, 2);
  assert.deepEqual(await provider.getActions(chat), []);
  await assert.rejects(provider.interrupt(chat), { statusCode: 503 });
  await assert.rejects(provider.respondQuestion(chat, 'answer'), { statusCode: 503 });
});

test('uncertain mutation survives restart and only an exact user item can release it', async t => {
  const a = await fixture(t);
  a.settings.failAfter = true;
  await assert.rejects(a.provider.prompt(chat, 'Private voice sample'), { outcomeUnknown: true });
  assert.equal(a.store.prompt(chat).phase, 'unknown');
  assert.equal(a.calls.length, 1);
  await a.provider.close();
  const b = await fixture(t, { directory: a.directory, providerOptions: { refreshIntervalMs: 30 } });
  await assert.rejects(b.provider.prompt(chat, 'Private voice sample'), { statusCode: 409 });
  b.settings.receipt = { clientUserMessageId: a.calls[0].clientId, turnId: 'event-turn', itemId: 'user-item' };
  await waitFor(() => !b.store.prompt(chat));
  assert.equal(b.calls.length, 0);
  assert.equal(b.store.data.nativeQueueReceipts[chat].turnId, 'event-turn');
  assert.equal((await readFile(join(a.directory, 'delivery.json'), 'utf8')).includes('Private voice sample'), false);
});

test('denies disabled, ambiguous socket, foreign, pending and stale inputs before opening or writing', async t => {
  const { provider, client, store, calls, opens, settings } = await fixture(t);
  settings.enabled = false;
  await assert.rejects(provider.prompt(chat, 'No opt-in'));
  settings.enabled = true;
  const offline = client.failure;
  client.failure = Object.assign(new Error('permission denied'), { code: 'EACCES', syscall: 'connect', address: client.socketPath });
  await assert.rejects(provider.prompt(chat, 'No permission'));
  client.failure = offline;
  await assert.rejects(provider.prompt(queuedId, 'Other account'), { statusCode: 404 });
  settings.rows = [];
  await assert.rejects(provider.prompt(chat, 'No history'));
  settings.rows = saved;
  store.beginPrompt(chat, queuedId);
  await assert.rejects(provider.prompt(chat, 'Previous message'), { statusCode: 409 });
  store.clearPrompt(chat);
  store.beginAction(chat, queuedId, 'fingerprint');
  await assert.rejects(provider.prompt(chat, 'Previous action'), { statusCode: 409 });
  assert.equal(calls.length, 0);
  assert.equal(opens.length, 0);
});

test('concurrent posts are serialized and changing opt-in while opening aborts the write', async t => {
  const opened = Promise.withResolvers(), proceed = Promise.withResolvers();
  const f = await fixture(t, { providerOptions: { openSelectedDesktopChat: async () => { opened.resolve(); await proceed.promise; } } });
  const first = f.provider.prompt(chat, 'First dictation');
  await opened.promise;
  await assert.rejects(f.provider.prompt(chat, 'Simultaneous dictation'), { statusCode: 409 });
  f.settings.enabled = false;
  proceed.resolve();
  await assert.rejects(first, { statusCode: 409 });
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.prompt(chat), null);
});

test('ownership is verified again after native preflight and before reserving a delivery', async t => {
  let checked = false;
  const f = await fixture(t, { providerOptions: { nativeQueueClient: { async enqueue(_id, _text, _clientId, { admit, beforeWrite }) {
    f.settings.rows = [];
    checked = true;
    await admit();
    beforeWrite();
    assert.fail('The native mutation must not be reached');
  } } } });
  await assert.rejects(f.provider.prompt(chat, 'A changed account'), /could not be verified/);
  assert.equal(checked, true);
  assert.equal(f.store.prompt(chat), null);
});

const legacyIdentity = { creatorUserId: 'synthetic-user', creatorAccountId: 'synthetic-account', accountScoped: false };
test('official reads and queueing use matching creator proof even when the local history projection cannot decode this chat', async t => {
  let active = legacyIdentity, writeIdentity, committed, clientId;
  const nativeQueueClient = {
    async readOfficialChat(id, identity) {
      assert.equal(id, chat);
      assert.deepEqual(identity, legacyIdentity);
      return [{ turnId: 'turn', item: { id: 'official-user', type: 'userMessage', clientId,
        content: [{ type: 'text', text: 'Official display message' }] } }];
    },
    async enqueue(id, _text, clientUserMessageId, { identity, admit, beforeWrite }) {
      assert.equal(id, chat);
      writeIdentity = identity;
      await admit();
      beforeWrite();
      clientId = clientUserMessageId; committed = true;
      return { queuedSubmissionId: queuedId, clientUserMessageId };
    },
  };
  const f = await fixture(t, { providerOptions: { nativeQueueClient, readSavedHistory: async () => { throw new Error('legacy'); },
    classifyCatalogChat: async () => 'scoped', verifySavedThreadIdentity: async () => active, refreshIntervalMs: 30 } });
  assert.deepEqual((await f.provider.getHistory(chat)).map(row => row.text), ['Official display message']);
  active = null;
  await assert.rejects(f.provider.prompt(chat, 'Denied before opening'));
  assert.equal(f.opens.length, 0);
  active = legacyIdentity;
  await f.provider.prompt(chat, 'A private dictation');
  assert.equal(committed, true);
  assert.deepEqual(writeIdentity, legacyIdentity);
  await waitFor(() => !f.store.prompt(chat));
  assert.equal(f.store.data.nativeQueueReceipts[chat].itemId, 'official-user');
  assert.equal(JSON.stringify(f.store.data).includes('synthetic-account'), false);
});

test('an explicitly shared chat requires a separate consent for both reading and sending', async t => {
  let sharedConsent = false, kind = 'shared', reads = 0;
  const f = await fixture(t, { providerOptions: {
    nativeQueueClient: {
      async readOfficialChat(_id, identity) { reads++; assert.deepEqual(identity, { shared: true }); return []; },
      async enqueue(_id, _text, clientId, { identity, admit, beforeWrite }) {
        assert.deepEqual(identity, { shared: true }); await admit(); beforeWrite();
        return { clientUserMessageId: clientId, queuedSubmissionId: queuedId };
      },
    }, readSavedHistory: async () => { throw new Error(); }, classifyCatalogChat: async () => kind,
    isSharedNativeQueueEnabled: async () => sharedConsent, verifySharedThreadIdentity: async () => ({ shared: true }),
  } });
  await assert.rejects(f.provider.getHistory(chat));
  assert.equal(reads, 0);
  sharedConsent = true;
  assert.deepEqual(await f.provider.getHistory(chat), []); // an eligible empty chat can still accept a first message
  kind = null;
  await assert.rejects(f.provider.prompt(chat, 'Revoked source'));
  assert.equal(f.opens.length, 0);
  kind = 'shared';
  await f.provider.prompt(chat, 'First native message');
  assert.equal(f.opens.length, 1);
});

test('a change of creator during official history retrieval suppresses the returned messages', async t => {
  let changed = false;
  const f = await fixture(t, { providerOptions: {
    nativeQueueClient: { async readOfficialChat() {
      changed = true;
      return [{ turnId: 'other-turn', item: { type: 'agentMessage', id: 'other-item', text: 'Private other content' } }];
    } }, readSavedHistory: async () => { throw new Error(); }, classifyCatalogChat: async () => 'scoped',
    verifySavedThreadIdentity: async () => changed ? { ...legacyIdentity, creatorAccountId: 'changed' } : legacyIdentity,
  } });
  await assert.rejects(f.provider.getHistory(chat));
  assert.equal(JSON.stringify(f.events).includes('Private other content'), false);
});

test('a verified scoped chat with a header and no messages may receive its first dictation', async t => {
  const f = await fixture(t, { providerOptions: { readSavedHistory: async () => [],
    verifySavedThreadIdentity: async () => ({ ...legacyIdentity, accountScoped: true }) } });
  assert.deepEqual(await f.provider.getHistory(chat), []);
  assert.equal((await f.provider.prompt(chat, 'First dictation in a scoped chat')).queued, true);
  assert.equal(f.calls.length, 1);
});

test('changed or newly missing fork and attachment identifiers suppress both history and submission', async t => {
  const relation = { forkedFromId: 'fork-parent', attachedToThreadId: null };
  for (const changed of [undefined, { ...relation, forkedFromId: 'different-fork' },
    { ...relation, attachedToThreadId: 'different-attachment' }]) {
    let current = relation, mutateOnRead = true;
    const resolveId = async () => ({ ...legacyIdentity, ...(current && { relation: { ...current } }) });
    const f = await fixture(t, { providerOptions: {
      nativeQueueClient: {
        async readOfficialChat() {
          if (mutateOnRead) current = changed;
          return [{ turnId: 'turn', item: { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Fork conversation' }] } }];
        },
        async enqueue(_id, _text, _clientId, { admit, beforeWrite }) {
          current = changed; await admit(); beforeWrite(); assert.fail('The changed target must never be written');
        },
      }, readSavedHistory: async () => { throw new Error(); }, classifyCatalogChat: async () => 'scoped',
      verifySavedThreadIdentity: resolveId,
    } });
    await assert.rejects(f.provider.getHistory(chat));
    assert.equal(JSON.stringify(f.events).includes('Fork conversation'), false);
    mutateOnRead = false; current = relation;
    assert.equal((await f.provider.getHistory(chat))[0].text, 'Fork conversation');
    await assert.rejects(f.provider.prompt(chat, 'Ancestry changed'), /could not be verified/);
    assert.equal(f.store.prompt(chat), null);
  }
});

test('shared fork consent also requires its verified local parent identity throughout final admission', async t => {
  let parent = 'first-parent', checked;
  const f = await fixture(t, { providerOptions: { readSavedHistory: async () => { throw new Error(); },
    classifyCatalogChat: async () => 'shared', isSharedNativeQueueEnabled: async () => true,
    verifySharedThreadIdentity: async () => parent ? { shared: true, relation: { forkedFromId: parent, attachedToThreadId: null } } : null,
    nativeQueueClient: {
      async readOfficialChat() { return []; },
      async enqueue(_id, _text, _clientId, { identity, admit, beforeWrite }) {
        checked = identity; parent = 'changed-parent'; await admit(); beforeWrite(); assert.fail('Changed shared fork');
      },
    } } });
  await assert.rejects(f.provider.prompt(chat, 'Changed parent'), /could not be verified/);
  assert.deepEqual(checked, { shared: true, relation: { forkedFromId: 'first-parent', attachedToThreadId: null } });
  assert.equal(f.store.prompt(chat), null);
  parent = null;
  await assert.rejects(f.provider.getHistory(chat));
});
