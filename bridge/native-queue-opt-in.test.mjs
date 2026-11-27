import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../operations/native_queue.py', import.meta.url));
const target = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'g2-opt-in-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const support = join(root, 'support'), directory = join(support, 'state');
  await mkdir(support, { mode: 0o700 });
  const run = (action, ...options) => execFileSync('python3', [
    tool, action, '--support', support, ...options
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { root, support, directory, path: join(directory, 'native-queue-opt-in.json'), run };
}

test('explicit local opt-in covers selected UUIDs and can be revoked', async t => {
  const { directory, path, run } = await fixture(t);
  const { isNativeQueueEnabled } = await import('./native-queue-opt-in.mjs');
  assert.equal(await isNativeQueueEnabled(target, directory), false);
  assert.throws(() => run('enable'));
  assert.throws(() => run('enable', '--thread', target));
  run('enable', '--all-chats');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await isNativeQueueEnabled(target, directory), true);
  assert.equal(await isNativeQueueEnabled(other, directory), true);
  assert.equal(await isNativeQueueEnabled('../other', directory), false);
  assert.equal(await isNativeQueueEnabled(null, directory), false);
  run('enable', '--all-chats');
  assert.throws(() => run('disable'));
  run('disable', '--all-chats');
  assert.equal(await isNativeQueueEnabled(target, directory), false);
});

test('insecure or malformed grants fail closed and the tool preserves them', async t => {
  const { root, support, directory, path, run } = await fixture(t);
  const { isNativeQueueEnabled } = await import('./native-queue-opt-in.mjs');
  run('enable', '--all-chats');
  const valid = await readFile(path);
  for (const content of ['{}', 'x'.repeat(2048), JSON.stringify({ schema: 1, scope: 'all-eligible-chats', extra: true }),
    JSON.stringify({ schema: 1, threadId: target })]) {
    await writeFile(path, content);
    assert.equal(await isNativeQueueEnabled(target, directory), false);
    assert.throws(() => run('enable', '--all-chats'));
    assert.equal(await readFile(path, 'utf8'), content);
  }
  await writeFile(path, valid);
  for (const [entry, unsafe, safe] of [[path, 0o644, 0o600], [directory, 0o750, 0o700], [support, 0o750, 0o700]]) {
    await chmod(entry, unsafe);
    assert.equal(await isNativeQueueEnabled(target, directory), false);
    assert.throws(() => run('enable', '--all-chats'));
    await chmod(entry, safe);
  }
  const alias = join(root, 'other.json');
  await link(path, alias);
  assert.equal(await isNativeQueueEnabled(target, directory), false);
  assert.throws(() => run('disable', '--all-chats'));
  await rm(path); await symlink(alias, path);
  assert.equal(await isNativeQueueEnabled(target, directory), false);
  assert.throws(() => run('enable', '--all-chats'));
  await rm(path); await rename(alias, path);
  for (const entry of [directory, support]) {
    const moved = entry + '-moved';
    await rename(entry, moved); await symlink(moved, entry);
    assert.equal(await isNativeQueueEnabled(target, directory), false);
    assert.throws(() => run('disable', '--all-chats'));
    await rm(entry); await rename(moved, entry);
  }
  assert.equal(await isNativeQueueEnabled(target, directory), true);
});

test('shared local chats require a distinct grant that can be narrowed or revoked', async t => {
  const { directory, run } = await fixture(t);
  const { isNativeQueueEnabled, isSharedNativeQueueEnabled } = await import('./native-queue-opt-in.mjs');
  run('enable', '--all-chats');
  assert.equal(await isSharedNativeQueueEnabled(target, directory), false);
  run('enable', '--all-chats', '--include-shared');
  assert.equal(await isNativeQueueEnabled(target, directory), true);
  assert.equal(await isSharedNativeQueueEnabled(target, directory), true);
  run('enable', '--all-chats');
  assert.equal(await isSharedNativeQueueEnabled(target, directory), false);
  run('enable', '--all-chats', '--include-shared');
  run('disable', '--all-chats');
  assert.equal(await isNativeQueueEnabled(target, directory), false);
  assert.equal(await isSharedNativeQueueEnabled(target, directory), false);
});
