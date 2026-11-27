// Read-only observer for one explicitly selected chat. Start before dictation.
// No text, private identifiers, pairing data or state paths are printed.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readNativeQueueReceipt } from '../../bridge/saved-history.mjs';

const id = process.env.G2_BRIDGE_TEST_TASK_ID;
if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(id ?? '')) {
  throw new Error('Select the designated chat with G2_BRIDGE_TEST_TASK_ID.');
}
const start = Date.now();
const deadline = start + 30 * 60 * 1000;
const journal = join(homedir(), 'Library/Application Support/EvenCodexBridge/state/delivery.json');
let last = 'Waiting for dictation';
console.log(last);
while (Date.now() < deadline) {
  let data;
  try { data = JSON.parse(await readFile(journal, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('The delivery journal could not be read.'); }
  const rows = [data?.nativeQueueReceipts?.[id], data?.prompts?.[id]];
  const row = rows.find(candidate => candidate?.transport === 'native-queue' && candidate.createdAt >= start);
  if (row) {
    const status = row.phase === 'queued' ? 'Native queue accepted the dictation' :
      row.phase === 'unknown' ? 'No definitive queue acknowledgment' : 'Checking native user message';
    if (status !== last) { console.log(status); last = status; }
    const proof = await readNativeQueueReceipt(id, row.clientUserMessageId).catch(() => null);
    if (proof && row.phase === 'received' && row.turnId === proof.turnId && row.itemId === proof.itemId) {
      console.log('Verified a new native user message in the selected chat.');
      process.exit(0);
    }
  }
  await delay(3000);
}
console.error('Observation period ended without a confirmed new user message.');
process.exitCode = 1;
