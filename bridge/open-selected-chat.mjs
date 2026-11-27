import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const threadId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Launch Services opens the selected chat so the existing Mac app can consume
// its queue, even after an older chat has left the app's in-memory chat list.
export async function openSelectedDesktopChat(id, execute = run) {
  if (typeof id !== 'string' || !threadId.test(id)) throw new Error('Select an existing Codex Mac App chat.');
  try {
    await execute('/usr/bin/open', ['-g', '-b', 'com.openai.codex', 'codex://threads/' + id],
      { timeout: 5000, maxBuffer: 4096 });
  } catch {
    throw new Error('Codex Mac App could not open the selected chat. Open the app and try again.');
  }
}
