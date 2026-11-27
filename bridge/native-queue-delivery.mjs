import { createHash, randomUUID } from 'node:crypto';

const transport = 'native-queue';
const repeatWindowMs = 60000;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const conflict = message => Object.assign(new Error(message), { statusCode: 409 });
const fingerprint = (clientId, text) => createHash('sha256').update(clientId).update('\0').update(text).digest('hex');
const validItemId = id => typeof id === 'string' && id.length > 0 && id.length <= 256;

// Store a pending submission in the ordinary maintenance journal. A restart
// can observe and confirm it, but never issues a second queue/add. The native
// queue ID identifies admission. Only a recorded user item proves delivery.
export function createNativeQueueDelivery({ store, persist, enqueue, readReceipt, now = Date.now, onReceipt }) {
  const pending = id => {
    const row = store?.prompt(id);
    return row?.transport === transport ? row : null;
  };
  const lastReceipt = id => store?.data.nativeQueueReceipts?.[id];
  function recentFingerprints(id) {
    const last = lastReceipt(id);
    if (!last) return [];
    return [...(last.recent ?? []), { clientUserMessageId: last.clientUserMessageId,
      receivedAt: last.receivedAt, fingerprint: last.fingerprint }]
      .filter(entry => now() - entry.receivedAt < repeatWindowMs);
  }
  function checkRepeat(id, text) {
    if (recentFingerprints(id).some(entry => fingerprint(entry.clientUserMessageId, text) === entry.fingerprint)) {
      throw conflict('The Mac already received this message. Wait a minute before repeating the same text.');
    }
  }
  function confirm(id, clientId, receipt) {
    const row = pending(id);
    if (!row || row.clientUserMessageId !== clientId || receipt?.clientUserMessageId !== clientId ||
        !validItemId(receipt.turnId) || !validItemId(receipt.itemId)) return false;
    persist(() => {
      store.data.nativeQueueReceipts ??= {};
      store.data.nativeQueueReceipts[id] = { ...row, recent: recentFingerprints(id),
        turnId: receipt.turnId, itemId: receipt.itemId, receivedAt: now(), phase: 'received' };
      store.clearPrompt(id); // one atomic save for both the receipt and removal of the guard
    });
    onReceipt?.(id);
    return true;
  }
  async function reconcile(id) {
    const row = pending(id);
    if (!row) return false;
    let receipt;
    try { receipt = await readReceipt(id, row.clientUserMessageId); }
    catch { return false; } // inaccessible, inconclusive and old formats are all unconfirmed
    return confirm(id, row.clientUserMessageId, receipt);
  }
  async function submit(id, text, guard, admit, identity) {
    guard();
    checkRepeat(id, text);
    const clientId = randomUUID();
    let reserved = false;
    const beforeWrite = () => {
      guard();
      checkRepeat(id, text);
      if (reserved) throw conflict('This submission is already in progress.');
      persist(() => {
        // Reserve the standard prompt guard and the transport together. A crash
        // between two saves must not orphan a delivery under an unknown protocol.
        if (store.prompt(id)) throw conflict('A previous message still needs confirmation.');
        store.data.prompts[id] = { transport, clientUserMessageId: clientId, phase: 'sending', createdAt: now(), fingerprint: fingerprint(clientId, text) };
        store.save();
      });
      reserved = true;
    };
    let result;
    try {
      result = await enqueue(id, text, clientId, { beforeWrite, admit, identity });
      if (!reserved || !uuid.test(result?.queuedSubmissionId ?? '') || result.clientUserMessageId !== clientId) {
        throw Object.assign(new Error('The native queue receipt could not be verified.'), { deliveryUncertain: true });
      }
    } catch (error) {
      if (lastReceipt(id)?.clientUserMessageId === clientId) {
        return { sessionId: id, provider: 'codex', queued: true, sent: true };
      }
      if (reserved && pending(id)?.clientUserMessageId === clientId) {
        // An unclassified error after permission to write is also ambiguous.
        const uncertain = error.deliveryUncertain !== false;
        persist(() => uncertain ? store.markPrompt(id, { phase: 'unknown' }) : store.clearPrompt(id));
        if (uncertain) throw Object.assign(new Error('Delivery is unconfirmed. Check the conversation on the Mac.'), { outcomeUnknown: true, statusCode: 503 });
      }
      throw error;
    }
    if (pending(id)?.clientUserMessageId === clientId) {
      persist(() => store.markPrompt(id, { phase: 'queued', queuedSubmissionId: result.queuedSubmissionId }));
    } else if (lastReceipt(id)?.clientUserMessageId === clientId) {
      persist(() => { lastReceipt(id).queuedSubmissionId = result.queuedSubmissionId; store.save(); });
    }
    return { sessionId: id, provider: 'codex', queued: true, sent: lastReceipt(id)?.clientUserMessageId === clientId };
  }
  function status(id) {
    const row = pending(id);
    if (row) return row.phase === 'queued' ? 'queued' : 'uncertain';
    return lastReceipt(id) ? 'received' : undefined;
  }
  return { pending, status, submit, reconcile, confirm, checkRepeat };
}
