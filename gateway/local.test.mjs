import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import test from 'node:test';
import { MAX_LOCAL_DRAFT_LENGTH, MAX_LOCAL_QUEUE_ENTRIES } from '../bridge/local-interaction.mjs';
import { Local } from './local.mjs';

const id = 'synthetic-thread';
const account = 'synthetic-account';
const refused = { statusCode: 409, outcomeUnknown: false };
const decline = (statusCode = 409) => Object.assign(new Error('Declined'), { statusCode, outcomeUnknown: false });
const message = (text, phase = 'final_answer') => ({ text, phase });
const busy = (turn = 'initial', ...messages) => ({ state: 'busy', turn, messages });
const idle = (turn = 'initial', ...messages) => ({ state: 'idle', turn, messages, result: 'completed' });

// Every request stays in memory. The adapter never opens the production socket.
async function fixture(t, initial = busy()) {
  const stateDir = mkdtempSync(join(tmpdir(), 'local-adapter-'));
  const events = [], calls = [];
  const f = {
    state: initial, identity: account, calls, events,
    get writes() { return calls.filter(call => ['prompt', 'steer', 'interrupt'].includes(call.op)); },
    get menu() {
      const question = events.findLast(event => event.type === 'user_question');
      assert.ok(question?.bridgeLocalInteraction);
      return question.questions[0];
    },
    reply(label) {
      assert.ok(f.menu.options.some(option => option.label === label), label + ' is offered');
      return { answer: JSON.stringify({ [f.menu.question]: label }) };
    },
    choose(label) { return f.local.answer(id, 'question', f.reply(label)); },
    async queue(text) {
      await f.local.prompt(id, text, randomUUID());
      await f.choose('Queue');
    },
    async boot() {
      f.local?.close();
      f.local = new Local({ stateDir, rpc });
      f.local.on('event', (thread, event) => {
        assert.equal(thread, id);
        events.push(event);
      });
      await f.local.probe();
    },
  };
  async function rpc(call) {
    calls.push(call);
    if (call.op === 'health') {
      if (f.failProbe) throw f.failProbe;
      return { account: f.identity, version: '1.2.3' };
    }
    if (call.account !== f.identity) throw decline(401);
    if (call.op === 'list') return [{ id, title: 'Synthetic', timestamp: '2026-01-01T00:00:00Z' }];
    if (call.op === 'history') return { history: [{ role: 'assistant', text: 'Public' }] };
    if (call.op === 'snapshot') return f.snapshot ? f.snapshot(call) : structuredClone(f.state);
    if (f.write) return f.write(call);
    if (call.op === 'interrupt') return { ok: true };
    if (call.op === 'steer') return { sessionId: id, turn: f.state.turn };
    if (call.op === 'prompt') {
      f.state = busy('turn-' + f.writes.length);
      return { sessionId: id, turn: f.state.turn };
    }
    throw new Error('Unexpected operation');
  }
  t.after(() => {
    if (!f.local.closed) f.local.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  await f.boot();
  return f;
}

test('server probe uses the authenticated context, survives an outage and forgets a signed-out account', async t => {
  const f = await fixture(t);
  assert.equal(f.local.account, account);
  assert.equal(f.local.version, '1.2.3');
  assert.equal((await f.local.list())[0].id, id);
  assert.equal((await f.local.history(id, 4)).history[0].text, 'Public');
  assert.deepEqual(f.calls.at(-1), { op: 'history', account, id, limit: 4 });
  f.failProbe = new Error('Transport unavailable');
  await f.local.probe();
  assert.equal(f.local.online, false);
  assert.equal(f.local.account, account);
  await assert.rejects(f.local.prompt(id, 'test', randomUUID()), { statusCode: 503 });
  f.failProbe = decline(401);
  await f.local.probe();
  assert.equal(f.local.account, null);
  f.failProbe = undefined;
  await f.local.probe();
  assert.equal(f.local.online, true);
  assert.deepEqual(f.writes, []);
});

test('an idle write retains its delivery ID and streams only unseen text with one final result', async t => {
  const f = await fixture(t, idle());
  const delivery = randomUUID();
  const result = await f.local.prompt(id, 'Test value', delivery);
  assert.equal(result.sessionId, id);
  assert.equal(f.writes[0].delivery, delivery);
  assert.equal(f.writes[0].account, account);
  assert.equal(f.writes[0].id, id);
  f.state = busy(result.turn, message('Checking', 'commentary'), message('Bon'));
  await f.local.tick();
  await f.local.tick();
  f.state = idle(result.turn, message('Checking', 'commentary'), message('Bonjour'));
  await f.local.tick();
  await f.local.tick();
  assert.deepEqual(f.events.filter(e => e.type === 'text_delta').map(e => e.text), ['Bon', 'jour']);
  assert.equal(f.events.filter(e => e.type === 'task_progress' && e.current === 'Checking').length, 1);
  assert.deepEqual(f.events.filter(e => e.type === 'result').map(e => [e.text, e.success]), [['Bonjour', true]]);
  assert.equal(f.events.at(-1).state, 'idle');
  assert.equal(f.writes.length, 1);
});

test('multiple observers, disconnects and reopens do not replay the text of the same busy turn', async t => {
  const f = await fixture(t, busy('external', message('Part')));
  const first = await f.local.subscribe(id);
  await settle();
  const second = await f.local.subscribe(id);
  await settle();
  first();
  f.state = busy('external', message('Part 2'));
  await f.local.tick();
  second();
  const reopened = await f.local.subscribe(id);
  await settle();
  f.state = idle('external', message('Part 2 complete'));
  await f.local.tick();
  reopened();
  assert.deepEqual(f.events.filter(e => e.type === 'text_delta').map(e => e.text), ['Part', ' 2', ' complete']);
  assert.equal(f.events.filter(e => e.type === 'result').length, 1);
  assert.deepEqual(f.writes, []);
});

test('an empty idle thread does not fabricate completed responses on every poll', async t => {
  const f = await fixture(t, { state: 'idle', messages: [] });
  const dispose = await f.local.subscribe(id);
  await settle();
  await f.local.tick();
  await f.local.tick();
  dispose();
  assert.deepEqual(f.events.filter(e => e.type === 'result' || e.type === 'text_delta'), []);
});

test('busy dictation preserves exact text and rejects stale controls, uncorrelated answers and duplicate taps', async t => {
  const f = await fixture(t);
  const draft = '  Traduire « the Mac »\nà l’identique.  ';
  await f.local.prompt(id, draft, randomUUID());
  const stale = f.reply('Steer');
  assert.match(f.menu.question, /Codex on the server/);
  assert.ok(f.menu.question.endsWith(draft));
  assert.equal((await f.local.status(id)).state, 'awaiting');
  await f.choose('Cancel');
  await f.local.prompt(id, draft, randomUUID());
  const current = f.reply('Steer');
  await assert.rejects(f.local.answer(id, 'permission', current), refused);
  await assert.rejects(f.local.answer(id, 'question', stale), refused);
  await assert.rejects(f.local.answer(id, 'question', { answer: 'Steer' }), refused);
  assert.deepEqual(f.writes, []);
  await f.local.answer(id, 'question', current);
  assert.equal(f.writes[0].op, 'steer');
  assert.equal(f.writes[0].turn, 'initial');
  assert.equal(f.writes[0].text, draft);
  await assert.rejects(f.local.answer(id, 'question', current), refused);
  assert.equal(f.writes.length, 1);
});

test('an old turn or changed permissions cannot authorize a follow-up', async t => {
  const f = await fixture(t);
  await f.local.prompt(id, 'First', randomUUID());
  f.state = busy('different');
  await assert.rejects(f.choose('Steer'), refused);
  await f.local.prompt(id, 'Second', randomUUID());
  f.state.readOnly = true;
  await assert.rejects(f.choose('Steer'), refused);
  await assert.rejects(f.local.prompt(id, 'Third', randomUUID()), { statusCode: 403 });
  assert.deepEqual(f.writes, []);
});

test('busy to idle requires a new Send prompt decision, preserving the exact draft', async t => {
  const f = await fixture(t);
  await f.local.interrupt(id);
  await f.choose('Add prompt');
  await f.local.prompt(id, 'Keep this text', randomUUID());
  const old = f.reply('Steer');
  f.state = idle();
  await f.local.answer(id, 'question', old);
  assert.equal(f.writes.length, 0);
  await assert.rejects(f.local.answer(id, 'question', old), refused);
  await f.choose('Send prompt');
  assert.deepEqual(f.writes.map(w => [w.op, w.text]), [['prompt', 'Keep this text']]);
});

test('interrupt is a menu, does not stop a finished turn, and pauses any queue on explicit stop', async t => {
  const f = await fixture(t);
  await f.local.interrupt(id);
  assert.match(f.menu.question, /server/);
  await f.choose('Keep working');
  await f.local.interrupt(id);
  f.state = idle();
  await assert.rejects(f.choose('Stop response'), refused);
  assert.deepEqual(f.writes, []);
  f.state = busy('replacement');
  await f.queue('Later');
  await f.local.interrupt(id);
  const stop = f.reply('Stop response');
  await f.local.answer(id, 'question', stop);
  assert.deepEqual(f.writes.map(w => [w.op, w.turn]), [['interrupt', 'replacement']]);
  assert.equal(f.local.entries(id)[0].phase, 'paused');
  await assert.rejects(f.local.answer(id, 'question', stop), refused);
  f.state = idle('replacement');
  await f.local.tick();
  assert.equal(f.writes.length, 1);
});

test('a queued draft survives restart, stays with its account, then drains once in FIFO order', async t => {
  const f = await fixture(t);
  await f.queue('First');
  await f.queue('Second');
  const ids = f.local.entries(id).map(entry => entry.id);
  f.identity = 'other';
  await f.boot();
  f.state = idle();
  await f.local.tick();
  assert.deepEqual(f.local.entries(id), []);
  assert.deepEqual(f.writes, []);
  f.identity = account;
  await f.local.probe();
  f.state = busy();
  await f.local.tick();
  assert.deepEqual(f.writes, []);
  f.state = idle();
  await f.local.tick();
  assert.equal(f.writes.length, 1);
  assert.equal(f.local.entries(id).length, 1);
  f.state = idle('turn-1', message('Done'));
  await f.local.tick();
  await f.local.tick();
  assert.deepEqual(f.writes.map(w => w.text), ['First', 'Second']);
  assert.deepEqual(f.writes.map(w => w.delivery), ids);
  assert.deepEqual(f.local.entries(id), []);
});

test('a refused queue write pauses, while an ambiguous write is never retried after restart', async t => {
  const f = await fixture(t);
  await f.queue('Check once');
  f.state = idle();
  f.write = () => { throw decline(409); };
  await f.local.tick();
  assert.equal(f.local.entries(id)[0].phase, 'paused');
  await f.boot();
  await f.local.tick();
  assert.equal(f.writes.length, 1);
  await f.local.interrupt(id);
  await f.choose('Resume queue');
  f.write = () => { throw new Error('Lost acknowledgment'); };
  await f.local.tick();
  assert.equal(f.local.entries(id)[0].phase, 'unknown');
  await f.boot();
  await f.local.tick();
  assert.equal(f.writes.length, 2);
  assert.equal(f.local.entries(id)[0].phase, 'unknown');
  await f.local.interrupt(id);
  assert.ok(f.menu.options.every(option => !['Resume queue', 'Clear queue'].includes(option.label)));
});

test('restart between queue submission and its receipt preserves the unknown item', async t => {
  const f = await fixture(t);
  await f.queue('Hold on');
  f.state = idle();
  const submitted = Promise.withResolvers(), reply = Promise.withResolvers();
  f.write = async () => { submitted.resolve(); return reply.promise; };
  const tick = f.local.tick();
  await submitted.promise;
  assert.equal(f.local.entries(id)[0].phase, 'sending');
  await f.boot();
  reply.resolve({ sessionId: id, turn: 'prior' });
  await tick;
  await f.local.tick();
  assert.equal(f.writes.length, 1);
  assert.equal(f.local.entries(id)[0].phase, 'unknown');
});

test('queue and draft limits reject overflow without changing an existing entry', async t => {
  const f = await fixture(t);
  await assert.rejects(f.local.prompt(id, 'a'.repeat(MAX_LOCAL_DRAFT_LENGTH + 1), randomUUID()), { statusCode: 413 });
  for (let n = 0; n < MAX_LOCAL_QUEUE_ENTRIES; n++) await f.queue('Draft ' + n);
  const before = f.local.entries(id);
  await f.local.prompt(id, 'Overflow', randomUUID());
  await assert.rejects(f.choose('Queue'), refused);
  assert.deepEqual(f.local.entries(id), before);
  assert.deepEqual(f.writes, []);
});

test('a delayed read begun before a new prompt cannot steal observation from the accepted turn', async t => {
  const f = await fixture(t, idle());
  const delayed = Promise.withResolvers();
  f.snapshot = () => delayed.promise;
  const olderRead = f.local.poll(id);
  delete f.snapshot;
  const { turn } = await f.local.prompt(id, 'New prompt', randomUUID());
  delayed.resolve(busy('previous', message('Old text')));
  await olderRead;
  f.state = idle(turn, message('Current text'));
  await f.local.tick();
  assert.deepEqual(f.events.filter(e => e.type === 'text_delta').map(e => e.text), ['Current text']);
  assert.equal(f.events.filter(e => e.type === 'result').length, 1);
});

test('a delayed idle snapshot cannot drain a queue made during a newer busy turn', async t => {
  const f = await fixture(t);
  const delayed = Promise.withResolvers();
  f.snapshot = () => delayed.promise;
  const olderRead = f.local.poll(id);
  delete f.snapshot;
  await f.queue('Wait for current response');
  delayed.resolve(idle('old'));
  await olderRead;
  assert.deepEqual(f.writes, []);
  assert.equal(f.local.entries(id)[0].phase, 'queued');
});

test('a restart rotates question identities without carrying over uncommitted drafts', async t => {
  const f = await fixture(t);
  await f.local.prompt(id, 'Draft', randomUUID());
  const before = f.reply('Queue');
  await f.boot();
  await assert.rejects(f.local.answer(id, 'question', before), refused);
  await f.local.prompt(id, 'Draft', randomUUID());
  assert.notEqual(f.reply('Queue').answer, before.answer);
  await assert.rejects(f.local.answer(id, 'question', before), refused);
  await f.choose('Cancel');
  assert.deepEqual(f.local.entries(id), []);
  assert.deepEqual(f.writes, []);
});

test('a mismatched queue acknowledgment is held for review and never retried', async t => {
  const f = await fixture(t);
  await f.queue('Review');
  f.write = () => ({ sessionId: 'wrong-thread', turn: 'wrong-turn' });
  f.state = idle();
  await f.local.tick();
  await f.boot();
  await f.local.tick();
  assert.equal(f.local.entries(id)[0].phase, 'unknown');
  assert.equal(f.writes.length, 1);
});

test('queue editing removes exactly the selected entry and stale option taps cannot clear the queue', async t => {
  const f = await fixture(t);
  await f.queue('Keep');
  await f.queue('Remove');
  await f.local.interrupt(id);
  await f.choose('View queue');
  const clear = f.reply('Clear queue');
  await f.choose('#2: Remove');
  await f.choose('Remove');
  await f.local.interrupt(id);
  await f.choose('View queue');
  await assert.rejects(f.local.answer(id, 'question', clear), refused);
  assert.deepEqual(f.local.entries(id).map(row => row.text), ['Keep']);
  await f.choose('Pause queue');
  assert.equal(f.local.entries(id)[0].phase, 'paused');
  assert.deepEqual(f.writes, []);
});

test('an in-flight steer cannot be duplicated by another tap or an overlapping poll', async t => {
  const f = await fixture(t);
  await f.local.prompt(id, 'Steer once', randomUUID());
  const reply = f.reply('Steer');
  const submitted = Promise.withResolvers(), acknowledge = Promise.withResolvers();
  f.write = async () => { submitted.resolve(); return acknowledge.promise; };
  const first = f.local.answer(id, 'question', reply);
  await submitted.promise;
  await assert.rejects(f.local.answer(id, 'question', reply), refused);
  await f.local.tick();
  acknowledge.resolve({ sessionId: id, turn: 'initial' });
  await first;
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].op, 'steer');
});
