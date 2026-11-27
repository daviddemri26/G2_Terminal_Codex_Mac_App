import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const grant = Buffer.from('{"schema":1,"scope":"all-eligible-chats"}\n');
const sharedGrant = Buffer.from('{"schema":1,"scope":"all-eligible-chats-including-shared"}\n');
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;

function privateDirectory(stat) {
  return stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

// The opt-in is one condition. The caller also checks eligibility of the exact
// selected conversation against the local account before every submission.
async function checkGrant(directory, sharedOnly) {
  if (typeof directory !== 'string' ||
      basename(directory) !== 'state' || resolve(directory) !== directory) return false;
  const path = join(directory, 'native-queue-opt-in.json');
  try {
    if (await realpath(directory) !== directory || !privateDirectory(await lstat(dirname(directory))) ||
        !privateDirectory(await lstat(directory))) return false;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
          (stat.mode & 0o077) || ![grant.length, sharedGrant.length].includes(stat.size)) return false;
      const data = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      const current = await lstat(path);
      return bytesRead === data.length && (data.equals(sharedGrant) || (!sharedOnly && data.equals(grant))) &&
        current.ino === stat.ino && current.dev === stat.dev && current.ctimeMs === stat.ctimeMs;
    } finally { await handle.close(); }
  } catch { return false; }
}

export async function isNativeQueueEnabled(id, directory = process.env.EVEN_CODEX_BRIDGE_STATE_DIR) {
  return typeof id === 'string' && uuid.test(id) && checkGrant(directory, false);
}

export async function isSharedNativeQueueEnabled(id, directory = process.env.EVEN_CODEX_BRIDGE_STATE_DIR) {
  return typeof id === 'string' && uuid.test(id) && checkGrant(directory, true);
}

export function isNativeQueueConfigured(directory = process.env.EVEN_CODEX_BRIDGE_STATE_DIR) {
  return checkGrant(directory, false);
}
