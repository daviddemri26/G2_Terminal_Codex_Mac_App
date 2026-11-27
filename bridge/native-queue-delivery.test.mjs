import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeQueueDelivery } from './native-queue-delivery.mjs';
import { DeliveryStore } from './delivery-store.mjs';

const id = 'chat', submissionId = '11111111-1111-4111-8111-111111111111';
function fixture(enqueue) {
  const store = new DeliveryStore();
  let now = 100, receipt;
  const delivery = createNativeQueueDelivery({ store, persist: write => write(), now: () => now,
    enqueue, readReceipt: async () => receipt });
  return { store, delivery, setTime: time => { now = time; }, setReceipt: value => { receipt = value; } };
}
const accept = async (_id, _text, clientUserMessageId, { beforeWrite }) => {
  beforeWrite();
  return { clientUserMessageId, queuedSubmissionId: submissionId };
};

test('failed preflight creates no journal entry and losing an ambiguous receipt preserves the original client ID', async () => {
  const fail = fixture(async () => { throw Object.assign(new Error('preflight'), { deliveryUncertain: false }); });
  await assert.rejects(fail.delivery.submit(id, 'message', () => {}));
  assert.equal(fail.store.prompt(id), null);
  const f = fixture(async (...args) => ({ ...await accept(...args), clientUserMessageId: 'wrong' }));
  await assert.rejects(f.delivery.submit(id, 'message', () => {}), { outcomeUnknown: true });
  const row = f.store.prompt(id);
  assert.equal(row.phase, 'unknown');
  await assert.rejects(f.delivery.submit(id, 'message', () => {}));
  assert.deepEqual(f.store.prompt(id), row);
});

test('a verified native receipt observed during the enqueue takes precedence over the lost reply', async () => {
  const f = fixture(async (_id, _text, clientId, { beforeWrite }) => {
    beforeWrite();
    f.delivery.confirm(id, clientId, { clientUserMessageId: clientId, turnId: 'turn', itemId: 'item' });
    throw Object.assign(new Error('timeout'), { deliveryUncertain: true });
  });
  assert.equal((await f.delivery.submit(id, 'Dictation', () => {})).sent, true);
  assert.equal(f.store.prompt(id), null);
  assert.equal(f.store.data.nativeQueueReceipts[id].itemId, 'item');
});

test('retries of recent received dictations remain suppressed across intervening messages and age out', async () => {
  const f = fixture(accept);
  for (const text of ['First message', 'Second message']) {
    await f.delivery.submit(id, text, () => {});
    const clientId = f.store.prompt(id).clientUserMessageId;
    f.setReceipt({ clientUserMessageId: clientId, turnId: 'turn', itemId: text === 'First message' ? 'one' : 'two' });
    assert.equal(await f.delivery.reconcile(id), true);
  }
  assert.throws(() => f.delivery.checkRepeat(id, 'First message'), { statusCode: 409 });
  assert.throws(() => f.delivery.checkRepeat(id, 'Second message'), { statusCode: 409 });
  assert.equal(JSON.stringify(f.store.data).includes('message'), false);
  f.setTime(60101);
  assert.doesNotThrow(() => f.delivery.checkRepeat(id, 'First message'));
});
