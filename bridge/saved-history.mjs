import { constants } from 'node:fs';
import { glob, lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { constants as zstd, createZstdDecompress, zstdDecompress } from 'node:zlib';
import { findCatalogRollout, findSharedCatalogRollout } from './catalog.mjs';

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 4 * 1024 * 1024;
const MAX_COMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const decompressionOptions = { params: { [zstd.ZSTD_d_windowLogMax]: 25 } };
const decompress = promisify(zstdDecompress);
const EMPTY_THREAD = Symbol('empty saved thread');
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
const unavailable = () => new Error('Saved conversation history is unavailable.');
const decoder = new TextDecoder('utf-8', { fatal: true });
const privateRecordTypes = new Set(['response_item', 'turn_context', 'token_usage_record',
  'inter_agent_communication_metadata', 'world_state']);
const internalEnvelope = /<(?:environment_context|permissions instructions|INSTRUCTIONS|send_user_message_question_reply|subagent_notification|turn_aborted|app_context|system-reminder|tool_response)(?:[\s>])|^\s*# AGENTS\.md instructions for /i;

function checkDirectory(stat) {
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) throw unavailable();
}

async function openRollout(root, indexedPath, id) {
  if (typeof indexedPath !== 'string' || resolve(indexedPath) !== indexedPath) throw unavailable();
  const path = relative(root, indexedPath);
  const canonicalRoot = await realpath(root);
  // A system alias above the supplied root (e.g. /var) may differ. Everything
  // from the root through the dated rollout file must be a real owned entry.
  const parts = path.split('/');
  if (parts.length !== 5 || parts[0] !== 'sessions' || !/^\d{4}$/.test(parts[1]) ||
      !/^\d{2}$/.test(parts[2]) || !/^\d{2}$/.test(parts[3]) ||
      !new RegExp('^rollout-' + parts.slice(1, 4).join('-') + 'T\\d{2}-\\d{2}-\\d{2}-' + id + '\\.jsonl$').test(parts[4])) throw unavailable();
  let directory = canonicalRoot;
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part);
    checkDirectory(await lstat(directory));
  }
  const plain = join(directory, parts[4]);
  let file = plain, before;
  try { before = await lstat(plain); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    file = plain + '.zst';
    before = await lstat(file);
  }
  if (!before.isFile() || before.uid !== process.getuid() || before.nlink !== 1 || (before.mode & 0o022)) throw unavailable();
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || await realpath(file) !== file) throw unavailable();
    return { handle, stat, file, plain, compressed: file !== plain };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readBytes(handle, offset, length) {
  const buffer = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
    if (!bytesRead) throw unavailable();
    total += bytesRead;
  }
  return buffer;
}

function headerEnd(head) {
  const end = head.indexOf(10);
  if (end < 0 || end >= HEAD_BYTES) throw unavailable();
  return end;
}

function parseHeader(head, entry, requireScope) {
  const record = JSON.parse(decoder.decode(head.subarray(0, headerEnd(head))));
  const meta = record?.payload;
  if (record?.type !== 'session_meta' || !meta || meta.id !== entry.id || meta.session_id !== entry.id ||
      (requireScope && meta.account_scoped !== true) ||
      (meta.account_scoped !== undefined && typeof meta.account_scoped !== 'boolean') ||
      (meta.creator_account_id ?? null) !== entry.creator_account_id ||
      (meta.creator_user_id ?? null) !== entry.creator_user_id || meta.originator !== 'Codex Desktop' ||
      meta.thread_source !== entry.thread_source) throw unavailable();
  return meta;
}

function independentHeader(meta) {
  return meta.history_base == null && meta.attached_thread !== true && !Object.entries(meta).some(([key, value]) =>
    value != null && /(?:fork|parent_thread|parent_session|agent_path)/i.test(key));
}

function checkHeader(head, entry) {
  if (!independentHeader(parseHeader(head, entry, true))) throw unavailable();
}

function message(item, turnId) {
  if (!item || !['UserMessage', 'AgentMessage'].includes(item.type) || item.delivery != null ||
      (item.questions != null && (!Array.isArray(item.questions) || item.questions.length))) return null;
  const assistant = item.type === 'AgentMessage';
  if ((assistant && !['commentary', 'final_answer'].includes(item.phase)) ||
      typeof turnId !== 'string' || !turnId || turnId.length > 256 ||
      typeof item.id !== 'string' || !item.id || item.id.length > 256 ||
      !Array.isArray(item.content) || !item.content.length || !item.content.every(part =>
        part?.type === (assistant ? 'Text' : 'text') && typeof part.text === 'string')) return null;
  const text = item.content.map(part => part.text).join('\n');
  if (Buffer.byteLength(text) > 96 * 1024) throw unavailable();
  if (!text.trim() || internalEnvelope.test(text)) return null;
  return { role: assistant ? 'assistant' : 'user', text, turnId, itemId: item.id, phase: assistant ? item.phase : null };
}

async function* completedItems(rollout, entry) {
  const { handle, stat, compressed } = rollout;
  let size = stat.size, decoded;
  if (compressed) {
    if (size > MAX_COMPRESSED_BYTES) throw unavailable();
    checkHeader(await rolloutHeader(rollout), entry);
    decoded = await decompress(await readBytes(handle, 0, size), { ...decompressionOptions, maxOutputLength: MAX_DECOMPRESSED_BYTES });
    size = decoded.length;
  }
  const head = decoded ? decoded.subarray(0, HEAD_BYTES) : await readBytes(handle, 0, Math.min(size, HEAD_BYTES));
  const firstEnd = headerEnd(head);
  checkHeader(head, entry);
  if (size === firstEnd + 1) { yield EMPTY_THREAD; return; }
  const offset = Math.max(0, size - TAIL_BYTES);
  let tail = head;
  if (decoded) tail = decoded.subarray(offset);
  else if (size > head.length) tail = await readBytes(handle, offset, size - offset);
  if (tail.at(-1) !== 10) throw unavailable();
  // For a bounded tail the first fragment may begin in the middle of a private
  // record. Start at the next newline and require a matching thread on every item.
  let pos = offset === 0 ? firstEnd + 1 : tail.indexOf(10) + 1;
  let count = 0;
  while (pos < tail.length) {
    const end = tail.indexOf(10, pos);
    if (end < pos || ++count > 60000) throw unavailable();
    const record = JSON.parse(decoder.decode(tail.subarray(pos, end)));
    pos = end + 1;
    if (privateRecordTypes.has(record?.type)) continue;
    if (record?.type !== 'event_msg' && record?.type !== 'compacted') throw unavailable();
    const event = record.payload;
    if (record.type === 'event_msg' && typeof event?.type !== 'string') throw unavailable();
    if (record.type === 'compacted' || /rollback|rolled_back|rewind|revert/i.test(event?.type ?? '')) {
      // The preceding turns may have been removed. Only later items are safe
      // even if the start of the rolled-back section is outside our window.
      yield null;
      continue;
    }
    if (event?.type !== 'item_completed') continue;
    if (event.thread_id !== entry.id) throw unavailable();
    yield event;
  }
}

async function project(events, limit) {
  const rows = new Map();
  for await (const event of events) {
    if (event === EMPTY_THREAD) return [];
    if (!event) { rows.clear(); continue; }
    const row = message(event.item, event.turn_id);
    if (!row) continue;
    const key = JSON.stringify([row.turnId, row.itemId]);
    const prior = rows.get(key);
    if (prior && (prior.role !== row.role || prior.text !== row.text || prior.phase !== row.phase)) throw unavailable();
    rows.set(key, row);
  }
  if (!rows.size) throw unavailable();
  return [...rows.values()].slice(-limit);
}

async function withRolloutFile(root, path, fileId, select) {
  const rollout = await openRollout(root, path, fileId);
  const { handle, stat, file, compressed, plain } = rollout;
  try {
    const result = await select(rollout);
    const after = await handle.stat();
    const currentFile = await lstat(file);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || currentFile.dev !== stat.dev ||
        currentFile.ino !== stat.ino || currentFile.ctimeMs !== stat.ctimeMs) throw unavailable();
    if (compressed && await lstat(plain).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    })) throw unavailable();
    return result;
  } finally { await handle.close(); }
}

async function withVerifiedRollout(id, directory, select, officialView = false) {
  if (typeof id !== 'string' || !UUID.test(id)) throw unavailable();
  const root = resolve(directory);
  checkDirectory(await lstat(root));
  const lookup = officialView === 'shared' ? findSharedCatalogRollout : findCatalogRollout;
  const entry = await lookup(root, id, officialView);
  if (!entry) throw unavailable();
  const fileId = officialView ? entry.rollout_path?.slice(-42, -6) : id;
  if (!UUID.test(fileId)) throw unavailable();
  const filenameId = fileId === id ? id : id + '_' + fileId;
  const result = await withRolloutFile(root, entry.rollout_path, filenameId, rollout => select(rollout, entry, root, fileId));
  const current = await lookup(root, id, officialView);
  if (!current || Object.keys(entry).some(key => current[key] !== entry[key])) throw unavailable();
  return result;
}

async function readVerifiedItems(id, directory, select) {
  return withVerifiedRollout(id, directory, (rollout, entry) => select(completedItems(rollout, entry)));
}

async function rolloutHeader({ handle, stat, compressed }) {
  if (!compressed) return readBytes(handle, 0, Math.min(stat.size, HEAD_BYTES));
  // Decompress only enough input and output to verify the first metadata line,
  // including when a large archive is handled by the official paginated API.
  const stream = createZstdDecompress(decompressionOptions);
  stream.end(await readBytes(handle, 0, Math.min(stat.size, HEAD_BYTES * 2)));
  const parts = [];
  let size = 0;
  try {
    for await (const part of stream) {
      const end = part.indexOf(10);
      const length = end === -1 ? part.length : end + 1;
      size += length;
      if (size > HEAD_BYTES) throw unavailable();
      parts.push(part.subarray(0, length));
      if (end !== -1) return Buffer.concat(parts, size);
    }
    throw unavailable();
  } finally { stream.destroy(); }
}

// Returns immutable origin metadata for internal comparison with the active
// first-party identity. A pre-enforcement record alone cannot authorize access.
async function verifyOfficialIdentity(id, directory, shared) {
  try {
    return await withVerifiedRollout(id, directory, async (rollout, entry, root, fileId) => {
      const meta = parseHeader(await rolloutHeader(rollout), entry, false);
      if (shared && meta.account_scoped === true) throw unavailable();
      const identity = shared ? { shared: true } : { creatorUserId: meta.creator_user_id, creatorAccountId: meta.creator_account_id,
        accountScoped: meta.account_scoped === true };
      if ((shared || fileId === id) && entry.attached_thread_parent_id === null && independentHeader(meta)) return identity;
      if (!desktopUser(meta, entry) || Object.entries(meta).some(([key, value]) => value != null &&
          /(?:fork|parent_thread|parent_session|agent_path)/i.test(key) && !['forked_from_id', 'forked_from_ordinal_exclusive'].includes(key))) throw unavailable();
      const parentId = meta.forked_from_id;
      const base = meta.history_base;
      if (!base || base.thread_id !== (parentId ?? id) ||
          ![base.end_ordinal_exclusive, base.end_byte_offset].every(value => Number.isSafeInteger(value) && value >= 0)) throw unavailable();
      if (!parentId) {
        if (fileId === id || meta.forked_from_ordinal_exclusive != null || meta.attached_thread === true ||
            entry.attached_thread_parent_id !== null) throw unavailable();
        const original = await originalRolloutPath(root, id);
        await withRolloutFile(root, original, id, async file => {
          const first = parseHeader(await rolloutHeader(file), entry, false);
          if (!desktopUser(first, entry) || !independentHeader(first) || (shared && first.account_scoped === true)) throw unavailable();
        });
        return identity;
      }
      const attached = entry.attached_thread_parent_id;
      if (fileId !== id || !UUID.test(parentId) || parentId === id || !(meta.attached_thread == null || typeof meta.attached_thread === 'boolean') ||
          attached !== (meta.attached_thread === true ? parentId : null) ||
          meta.forked_from_ordinal_exclusive !== base.end_ordinal_exclusive) throw unavailable();
      await withVerifiedRollout(parentId, root, async (file, parent, _root, parentFileId) => {
        if (parentFileId !== parentId || parent.attached_thread_parent_id !== null || parent.creator_user_id !== entry.creator_user_id ||
            parent.creator_account_id !== entry.creator_account_id) throw unavailable();
        const first = parseHeader(await rolloutHeader(file), parent, false);
        if (!desktopUser(first, parent) || !independentHeader(first) || (shared && first.account_scoped === true)) throw unavailable();
      }, shared ? 'shared' : true);
      return { ...identity, relation: { forkedFromId: parentId, attachedToThreadId: attached } };
    }, shared ? 'shared' : true);
  } catch { return null; }
}

export function verifySavedThreadIdentity(id, directory = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  return verifyOfficialIdentity(id, directory, false);
}

export function verifySharedThreadIdentity(id, directory = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  return verifyOfficialIdentity(id, directory, true);
}

function desktopUser(meta, entry) {
  return entry.thread_source === 'user' && entry.source === 'vscode' && meta.source === entry.source;
}

async function originalRolloutPath(root, id) {
  const matches = new Set();
  for await (const candidate of glob('sessions/????/??/??/rollout-*-' + id + '.jsonl{,.zst}', { cwd: root, followSymlinks: false })) {
    matches.add(join(root, candidate.replace(/\.zst$/, '')));
    if (matches.size > 1) throw unavailable();
  }
  if (matches.size !== 1) throw unavailable();
  return matches.values().next().value;
}

// These display rows do not establish delivery or authorize a retry.
export async function readSavedHistory(id, limit = 10, directory = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  try {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) throw unavailable();
    return await readVerifiedItems(id, directory, events => project(events, limit));
  } catch { throw unavailable(); }
}

// An exact external client ID on the completed native user item acknowledges a
// previous submission. Reading the transcript never submits or retries work.
export async function readNativeQueueReceipt(id, clientUserMessageId, directory = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  if (typeof clientUserMessageId !== 'string' || !clientUserMessageId || clientUserMessageId.length > 256) return null;
  try {
    return await readVerifiedItems(id, directory, async events => {
      let receipt = null, conflicting = false;
      for await (const event of events) {
        if (event === EMPTY_THREAD) continue;
        if (!event) { receipt = null; conflicting = false; continue; }
        const { item, turn_id: turnId } = event;
        if (item?.type !== 'UserMessage' || item.client_id !== clientUserMessageId) continue;
        if (typeof item.id !== 'string' || !item.id || item.id.length > 256 ||
            typeof turnId !== 'string' || !turnId || turnId.length > 256 ||
            (receipt && (receipt.turnId !== turnId || receipt.itemId !== item.id))) conflicting = true;
        receipt = { clientUserMessageId, turnId, itemId: item.id };
      }
      return conflicting ? null : receipt;
    });
  } catch { return null; }
}
