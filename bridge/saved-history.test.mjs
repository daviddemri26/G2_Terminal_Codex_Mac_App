import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { readSavedHistory } from './saved-history.mjs';

const thread = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const denied = { message: 'Saved conversation history is unavailable.' };
const meta = (fields = {}) => ({ type: 'session_meta', payload: { id: thread, session_id: thread,
  originator: 'Codex Desktop', thread_source: 'user', account_scoped: true,
  creator_user_id: 'test-user', creator_account_id: 'test-account', ...fields } });
const user = (id, text) => ({ type: 'UserMessage', id, content: [{ type: 'text', text }] });
const assistant = (id, text, fields = {}) => ({ type: 'AgentMessage', id, phase: 'final_answer',
  content: [{ type: 'Text', text }], ...fields });
const event = (item, threadId = thread, turn = 'turn-1') => ({
  type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: turn, item }
});
const serialize = records => records.map(JSON.stringify).join('\n') + '\n';
async function fixture(t, records) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'g2-history-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'sessions/2026/11/26');
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'rollout-2026-11-26T08-00-00-' + thread + '.jsonl');
  await writeFile(path, serialize(records));
  const db = new DatabaseSync(join(root, 'state_5.sqlite'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,cwd TEXT,updated_at INTEGER,
    archived INTEGER DEFAULT 0,agent_path TEXT,originator TEXT DEFAULT 'Codex Desktop',
    thread_source TEXT DEFAULT 'user',recency_at INTEGER,rollout_path TEXT,creator_account_id TEXT,
    creator_user_id TEXT,attached_thread_parent_id TEXT,source TEXT DEFAULT 'vscode')`);
  db.prepare('INSERT INTO threads(id,rollout_path,updated_at,creator_account_id,creator_user_id) VALUES(?,?,?,?,?)')
    .run(thread, path, 1, 'test-account', 'test-user');
  return { root, path, directory, db, read: (limit = 10) => readSavedHistory(thread, limit, root) };
}

test('projects only completed public text for this chat in original order', async t => {
  const events = [meta(), event(user('u', 'Question')), event(assistant('a', 'Update', { phase: 'commentary' })),
    { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: 'hidden injection' }] } },
    event({ type: 'Reasoning', id: 'secret', content: [{ type: 'Text', text: 'private' }] }),
    event(user('system', '<environment_context>private</environment_context>')),
    event(user('internal', '<send_user_message_question_reply>private')),
    event(assistant('async', 'Private controls', { delivery: 'async', questions: [{}] })),
    event(assistant('a', 'Update', { phase: 'commentary' })), event(assistant('f', 'Answer'))];
  const { read, path } = await fixture(t, events);
  const before = await readFile(path);
  assert.deepEqual(await read(), [
    { role: 'user', text: 'Question', turnId: 'turn-1', itemId: 'u', phase: null },
    { role: 'assistant', text: 'Update', turnId: 'turn-1', itemId: 'a', phase: 'commentary' },
    { role: 'assistant', text: 'Answer', turnId: 'turn-1', itemId: 'f', phase: 'final_answer' }]);
  assert.equal((await read(1))[0].text, 'Answer');
  assert.deepEqual(await readFile(path), before);
});

test('rechecks eligibility for older chats and rejects archived, delegated or attached rows', async t => {
  const { read, db } = await fixture(t, [meta(), event(user('u', 'Question'))]);
  for (const [column, value] of [['archived', 1], ['agent_path', '/root/child'],
    ['thread_source', 'other'], ['originator', 'other'], ['attached_thread_parent_id', other]]) {
    const prior = db.prepare('SELECT ' + column + ' AS val FROM threads LIMIT 1').get().val;
    const update = db.prepare('UPDATE threads SET ' + column + '=?');
    update.run(value); await assert.rejects(read(), denied); update.run(prior);
  }
  const insert = db.prepare('INSERT INTO threads(id,updated_at) VALUES(?,?)');
  for (let i = 0; i < 100; i++) insert.run('filler-' + i, i + 2);
  assert.equal((await read())[0].text, 'Question');
});

test('refuses unscoped, unidentified, cross-account or cross-user archives', async t => {
  const { read, db, path } = await fixture(t, [meta(), event(user('u', 'Public'))]);
  const add = db.prepare('INSERT INTO threads(id,creator_account_id,creator_user_id,archived) VALUES(?,?,?,1)');
  for (const [account, creator] of [['other-account', 'test-user'], ['test-account', 'other-user']]) {
    add.run(other, account, creator); await assert.rejects(read(), denied);
    db.prepare('DELETE FROM threads WHERE id=?').run(other);
  }
  for (const fields of [{ account_scoped: false }, { creator_user_id: 'wrong' }, { session_id: other }]) {
    await writeFile(path, serialize([meta(fields), event(user('u', 'Private'))]));
    await assert.rejects(read(), denied);
  }
  await writeFile(path, serialize([meta({ creator_account_id: null }), event(user('u', 'Private'))]));
  db.prepare('UPDATE threads SET creator_account_id=NULL').run();
  await assert.rejects(read(), denied);
});

test('rejects mismatched identity, malformed or unfinished JSONL and unsupported content', async t => {
  const { path, read } = await fixture(t, []);
  for (const data of [
    serialize([meta({ id: other }), event(user('u', 'private'))]),
    serialize([meta({ creator_account_id: 'wrong' }), event(user('u', 'private'))]),
    serialize([meta({ forked_from_id: other }), event(user('u', 'private'))]),
    serialize([meta(), event(user('foreign', 'private'), other), event(user('u', 'local'))]),
    serialize([meta(), event(user('u', 'local')), meta({ id: other })]),
    serialize([meta(), { type: 'response_item', payload: { role: 'developer', content: [] } }]),
    serialize([meta(), event(user('u', 'local')), { type: 'future_snapshot_format' }]),
    serialize([meta(), event(user('u', 'local')), { type: 'event_msg', payload: {} }]),
    serialize([meta(), event(user('u', 'local'))]) + '{"type":',
    serialize([meta(), event(user('u', 'local'))]) + 'malformed\n'
  ]) {
    await writeFile(path, data); await assert.rejects(read(), denied);
  }
});

test('refuses path substitution, symlinked files and directories', async t => {
  const { root, directory, path, db, read } = await fixture(t, [meta(), event(user('u', 'private'))]);
  const moved = join(root, 'outside.jsonl');
  await rename(path, moved);
  const update = db.prepare('UPDATE threads SET rollout_path=?');
  update.run(moved); await assert.rejects(read(), denied); update.run(path);
  await symlink(moved, path); await assert.rejects(read(), denied);
  await rm(path); await rename(moved, path);
  const alternate = join(root, 'other'); await rename(directory, alternate);
  await symlink(alternate, directory); await assert.rejects(read(), denied);
});

test('drops history before a rollback and refuses conflicting duplicate content', async t => {
  const { path, read } = await fixture(t, [meta(), event(user('old', 'Removed')),
    { type: 'event_msg', payload: { type: 'thread_rolled_back', num_turns: 1 } },
    event(user('new', 'Visible'), thread, 'turn-2')]);
  assert.deepEqual((await read()).map(row => row.text), ['Visible']);
  await appendFile(path, serialize([event(user('new', 'Conflict'), thread, 'turn-2')]));
  await assert.rejects(read(), denied);
});

test('reads the header and bounded tail of a large log without processing the gap', async t => {
  const { path, read } = await fixture(t, [meta(), event(user('old', 'Earlier'))]);
  await truncate(path, 32 * 1024 * 1024);
  await appendFile(path, '\n' + serialize([event(assistant('tail', 'Latest'))]));
  assert.deepEqual((await read()).map(row => row.text), ['Latest']);
});

test('native queue receipts match the completed user item by its client ID in this thread', async t => {
  const { readNativeQueueReceipt } = await import('./saved-history.mjs');
  const clientId = 'stable-synthetic-client-id';
  const accepted = { ...user('u1', 'Dictation'), client_id: clientId };
  const { root, db, path } = await fixture(t, [meta(), event(accepted)]);
  const read = () => readNativeQueueReceipt(thread, clientId, root);
  assert.deepEqual(await read(), { clientUserMessageId: clientId, itemId: 'u1', turnId: 'turn-1' });
  assert.equal(await readNativeQueueReceipt(thread, 'another-id', root), null);
  db.prepare('UPDATE threads SET archived=1').run();
  assert.equal(await read(), null);
  db.prepare('UPDATE threads SET archived=0').run();
  await appendFile(path, serialize([event(accepted, thread, 'turn-2')]));
  assert.equal(await read(), null);
  for (const records of [
    [event(accepted, other)], [event(user(clientId, 'Dictation'))], [event(assistant('a', clientId, { client_id: clientId }))],
    [{ type: 'event_msg', payload: { type: 'user_message', message: 'Dictation', client_id: clientId } }],
    [{ type: 'event_msg', payload: { ...event(accepted).payload, type: 'item_started' } }],
    [event(accepted), { type: 'event_msg', payload: { type: 'thread_rolled_back', num_turns: 1 } }],
    [event(accepted), { type: 'future_storage_format' }], [event(accepted), meta({ session_id: other })]
  ]) {
    await writeFile(path, serialize([meta(), ...records]));
    assert.equal(await read(), null);
  }
});

test('reads a compressed sibling with the same checks and acknowledges a completed native item', async t => {
  const { verifySavedThreadIdentity, readNativeQueueReceipt } = await import('./saved-history.mjs');
  const { root, path, read } = await fixture(t, [meta(), event({ ...user('u', 'Hello'), client_id: 'external' })]);
  const archive = path + '.zst', bytes = await readFile(path);
  await writeFile(archive, zstdCompressSync(bytes)); await rm(path);
  assert.deepEqual(await verifySavedThreadIdentity(thread, root), {
    creatorUserId: 'test-user', creatorAccountId: 'test-account', accountScoped: true
  });
  assert.equal((await read())[0].text, 'Hello');
  assert.deepEqual(await readNativeQueueReceipt(thread, 'external', root), { clientUserMessageId: 'external', turnId: 'turn-1', itemId: 'u' });
  await writeFile(path, serialize([meta(), event(user('live', 'Plain takes precedence'))]));
  assert.equal((await read())[0].text, 'Plain takes precedence');
  await rm(path); await rename(archive, archive + '.other'); await symlink(archive + '.other', archive);
  await assert.rejects(read(), denied);
  assert.equal(await verifySavedThreadIdentity(thread, root), null);
});

test('verifies immutable pre-enforcement creator tags without projecting a shared archive', async t => {
  const { verifySavedThreadIdentity } = await import('./saved-history.mjs');
  const { root, path, read } = await fixture(t, [meta({ account_scoped: undefined }), event(user('u', 'Hello'))]);
  const archive = path + '.zst';
  await writeFile(archive, zstdCompressSync(await readFile(path))); await rm(path);
  assert.deepEqual(await verifySavedThreadIdentity(thread, root), {
    creatorUserId: 'test-user', creatorAccountId: 'test-account', accountScoped: false
  });
  await assert.rejects(read(), denied);
  for (const fields of [{ creator_user_id: null }, { creator_account_id: 'other' }, { session_id: other },
    { account_scoped: 'false' }, { forked_from_id: other }]) {
    await writeFile(archive, zstdCompressSync(serialize([meta(fields)])));
    assert.equal(await verifySavedThreadIdentity(thread, root), null);
  }
  await writeFile(archive, Buffer.from('not an archive'));
  assert.equal(await verifySavedThreadIdentity(thread, root), null);
});

test('an empty scoped archive containing only its header has an empty public history', async t => {
  const { read } = await fixture(t, [meta()]);
  assert.deepEqual(await read(), []);
});

test('checks the identity of a highly compressed archive without expanding its entire history', async t => {
  const { verifySavedThreadIdentity } = await import('./saved-history.mjs');
  const { root, path, read } = await fixture(t, [meta()]);
  const source = Buffer.alloc(32 * 1024 * 1024 + 1, 0x20);
  (await readFile(path)).copy(source);
  await writeFile(path + '.zst', zstdCompressSync(source)); await rm(path);
  assert.equal((await verifySavedThreadIdentity(thread, root)).accountScoped, true);
  await assert.rejects(read(), denied);
});

test('catalog classification distinguishes shared local chats from missing or ambiguous owners', async t => {
  const { classifyCatalogChat } = await import('./catalog.mjs');
  const { root, db } = await fixture(t, [meta(), event(user('u', 'Hello'))]);
  assert.equal(await classifyCatalogChat(thread, root), 'scoped');
  db.prepare('UPDATE threads SET creator_account_id=NULL').run();
  assert.equal(await classifyCatalogChat(thread, root), null);
  db.prepare('UPDATE threads SET creator_user_id=NULL').run();
  assert.equal(await classifyCatalogChat(thread, root), 'shared');
  db.prepare('UPDATE threads SET archived=1').run();
  assert.equal(await classifyCatalogChat(thread, root), null);
  assert.equal(await classifyCatalogChat(other, root), null);
});

test('the official view verifies user forks and attachments against their original parent', async t => {
  const { verifySavedThreadIdentity } = await import('./saved-history.mjs');
  const { classifyCatalogChat } = await import('./catalog.mjs');
  const { root, path, db, directory, read } = await fixture(t, []);
  const parent = join(directory, 'rollout-2026-11-26T08-01-00-' + other + '.jsonl');
  const creator = { creatorUserId: 'test-user', creatorAccountId: 'test-account', accountScoped: true };
  const original = meta({ id: other, session_id: other, source: 'vscode' });
  const fork = { source: 'vscode', forked_from_id: other, forked_from_ordinal_exclusive: 2,
    history_base: { thread_id: other, end_ordinal_exclusive: 2, end_byte_offset: 55 } };
  await writeFile(parent, serialize([original]));
  db.prepare('INSERT INTO threads(id,rollout_path,creator_user_id,creator_account_id) VALUES(?,?,?,?)')
    .run(other, parent, creator.creatorUserId, creator.creatorAccountId);
  for (const attached of [false, true]) {
    db.prepare('UPDATE threads SET attached_thread_parent_id=? WHERE id=?').run(attached ? other : null, thread);
    await writeFile(path, serialize([meta({ ...fork, attached_thread: attached }), event(user('item', 'Public'))]));
    assert.equal(await classifyCatalogChat(thread, root), 'scoped');
    assert.deepEqual(await verifySavedThreadIdentity(thread, root), { ...creator,
      relation: { forkedFromId: other, attachedToThreadId: attached ? other : null } });
    await assert.rejects(read(), denied);
  }
  for (const fields of [{ attached_thread: false }, { source: 'subagent' },
    { history_base: { ...fork.history_base, thread_id: thread } }, { parent_thread_id: other }]) {
    await writeFile(path, serialize([meta({ ...fork, attached_thread: true, ...fields })]));
    assert.equal(await verifySavedThreadIdentity(thread, root), null);
  }
  await writeFile(path, serialize([meta({ ...fork, attached_thread: true })]));
  for (const fields of [{ creator_user_id: 'wrong' }, { forked_from_id: thread }, { source: 'subagent' }]) {
    await writeFile(parent, serialize([meta({ ...original.payload, ...fields })]));
    assert.equal(await verifySavedThreadIdentity(thread, root), null);
  }
  await writeFile(parent, serialize([original]));
  db.prepare("UPDATE threads SET agent_path='/root/child' WHERE id=?").run(other);
  assert.equal(await verifySavedThreadIdentity(thread, root), null);
});

test('official revision identity requires a unique, owned original and keeps raw history closed', async t => {
  const { verifySavedThreadIdentity } = await import('./saved-history.mjs');
  const { root, path, directory, db, read } = await fixture(t, [meta({ source: 'vscode' })]);
  const revision = join(directory, 'rollout-2026-11-26T08-01-00-' + thread + '_' + other + '.jsonl');
  const fields = { source: 'vscode', history_base: { thread_id: thread, end_ordinal_exclusive: 1, end_byte_offset: 20 } };
  await writeFile(revision, serialize([meta(fields)]));
  db.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(revision, thread);
  assert.deepEqual(await verifySavedThreadIdentity(thread, root), {
    creatorUserId: 'test-user', creatorAccountId: 'test-account', accountScoped: true });
  await assert.rejects(read(), denied);
  const duplicate = join(directory, 'rollout-2026-11-26T08-02-00-' + thread + '.jsonl');
  await writeFile(duplicate, serialize([meta({ source: 'vscode' })]));
  assert.equal(await verifySavedThreadIdentity(thread, root), null);
  await rm(duplicate); await writeFile(path, serialize([meta({ source: 'vscode', creator_account_id: 'other' })]));
  assert.equal(await verifySavedThreadIdentity(thread, root), null);
  await rm(path);
  assert.equal(await verifySavedThreadIdentity(thread, root), null);
});

test('official origin evidence remains available after an account switch while raw projection stays closed', async t => {
  const { verifySavedThreadIdentity } = await import('./saved-history.mjs');
  const { root, db, read } = await fixture(t, [meta(), event(user('item', 'Private'))]);
  db.prepare('INSERT INTO threads(id,creator_user_id,creator_account_id) VALUES(?,?,?)').run(other, 'different-user', 'different-account');
  assert.deepEqual(await verifySavedThreadIdentity(thread, root), {
    creatorUserId: 'test-user', creatorAccountId: 'test-account', accountScoped: true });
  await assert.rejects(read(), denied);
});

test('shared user fork requires two unattributed desktop roots for an official relation', async t => {
  const { verifySharedThreadIdentity, verifySavedThreadIdentity } = await import('./saved-history.mjs');
  const { root, path, db, directory, read } = await fixture(t, []);
  const parent = join(directory, 'rollout-2026-11-26T08-01-00-' + other + '.jsonl');
  const shared = { source: 'vscode', creator_account_id: undefined, creator_user_id: undefined, account_scoped: undefined };
  const child = meta({ ...shared, forked_from_id: other, forked_from_ordinal_exclusive: 1,
    history_base: { thread_id: other, end_ordinal_exclusive: 1, end_byte_offset: 20 } });
  const original = { ...shared, id: other, session_id: other };
  await writeFile(path, serialize([child]));
  await writeFile(parent, serialize([meta(original)]));
  db.prepare('UPDATE threads SET creator_user_id=NULL, creator_account_id=NULL').run();
  db.prepare('INSERT INTO threads(id,rollout_path) VALUES(?,?)').run(other, parent);
  const check = () => verifySharedThreadIdentity(thread, root);
  assert.deepEqual(await check(), { shared: true, relation: { forkedFromId: other, attachedToThreadId: null } });
  assert.equal(await verifySavedThreadIdentity(thread, root), null);
  await assert.rejects(read(), denied);
  for (const fields of [{ account_scoped: true }, { creator_user_id: 'known-user' }, { forked_from_id: thread }]) {
    await writeFile(parent, serialize([meta({ ...original, ...fields })]));
    assert.equal(await check(), null);
  }
  await writeFile(parent, serialize([meta(original)]));
  db.prepare('UPDATE threads SET archived=1 WHERE id=?').run(other);
  assert.equal(await check(), null);
  await writeFile(path, serialize([meta(shared)]));
  assert.deepEqual(await check(), { shared: true });
});
