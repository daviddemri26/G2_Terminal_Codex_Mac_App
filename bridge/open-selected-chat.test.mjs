import test from 'node:test';
import assert from 'node:assert/strict';
import { openSelectedDesktopChat } from './open-selected-chat.mjs';

test('opens only the selected existing chat in Codex Mac App, with no prompt in the URL', async () => {
  const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  let calls = 0;
  await openSelectedDesktopChat(id, async (path, args) => {
    calls++;
    assert.equal(path, '/usr/bin/open');
    assert.deepEqual(args, ['-g', '-b', 'com.openai.codex', 'codex://threads/' + id]);
  });
  await assert.rejects(openSelectedDesktopChat('new?prompt=test', () => calls++));
  assert.equal(calls, 1);
  await assert.rejects(openSelectedDesktopChat(id, async () => { throw new Error('private data'); }),
    { message: 'Codex Mac App could not open the selected chat. Open the app and try again.' });
});
