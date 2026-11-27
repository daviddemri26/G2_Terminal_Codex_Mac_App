import assert from 'node:assert/strict';
import test from 'node:test';
import { projectOfficialChat } from './official-chat.mjs';

const user = (id, text, clientId) => ({ turnId: 'turn', item: { id, type: 'userMessage', clientId, content: [{ type: 'text', text }] } });
const agent = (text, extra = {}) => ({ turnId: 'turn', item: { id: 'agent', type: 'agentMessage', text, ...extra } });

test('official items project the latest public messages in reading order, with an exact client receipt', () => {
  const rows = [agent('An old-style answer'), user('user', 'The selected message', 'client'), user('prior', 'An earlier prompt')];
  const result = projectOfficialChat(rows, 2, 'client');
  assert.deepEqual(result.rows.map(row => row.text), ['The selected message', 'An old-style answer']);
  assert.deepEqual(result.receipt, { clientUserMessageId: 'client', turnId: 'turn', itemId: 'user' });
  assert.equal(projectOfficialChat(rows, 1, 'user').receipt, null);
});

test('tool results, attached files, internal envelopes, moderated messages, asynchronous question and deferred output are hidden', () => {
  const mixed = [agent('Secret', { moderation: { moderated: true } }), agent('Private', { delivery: 'internal' }),
    agent('Question', { questions: [{ id: 'question' }] }), { ...agent('Deferred'), outputDeferred: true },
    user('env', '<environment_context>hidden</environment_context>', 'client'),
    { turnId: 'turn', item: { type: 'commandExecution', id: 'cmd', text: 'private output' } },
    { turnId: 'turn', item: { type: 'userMessage', id: 'private', content: [{ type: 'image', url: 'private' }] } }];
  assert.deepEqual(projectOfficialChat(mixed, 10, 'client'), { rows: [], receipt: null });
});

test('contradictory or ambiguous receipts and oversized or malformed pages fail closed', () => {
  assert.throws(() => projectOfficialChat([user('one', 'same', 'client'), user('two', 'same', 'client')], 1, 'client'));
  assert.throws(() => projectOfficialChat([user('one', 'a'), user('one', 'b')], 1));
  assert.throws(() => projectOfficialChat([null], 1));
  assert.throws(() => projectOfficialChat(Array(513).fill(user('x', 'a')), 1));
});
