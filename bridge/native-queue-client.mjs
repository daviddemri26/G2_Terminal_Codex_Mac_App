import { execFile, spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { compatibility } from './compatibility.mjs';
import { MAX_QUEUE_TEXT_LENGTH } from './prompt-queue.mjs';

const exec = promisify(execFile);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const validId = value => typeof value === 'string' && UUID.test(value);
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function failure(message, deliveryUncertain = false) {
  return Object.assign(new Error(message), { deliveryUncertain });
}

async function verifySignature(path, identifier) {
  const requirement = 'anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"' +
    ' and identifier "' + identifier + '"';
  await exec('/usr/bin/codesign', ['--verify', '--strict', '-R', '=' + requirement, path],
    { timeout: 12000, maxBuffer: 8192 });
}

async function bundledExecutable() {
  const matches = [];
  for (const dir of ['/Applications', join(homedir(), 'Applications')]) {
    for (const name of ['ChatGPT.app', 'Codex.app']) {
      const app = join(dir, name);
      const executable = join(app, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
      try {
        if (await realpath(executable) !== executable) continue;
        await Promise.all([verifySignature(app, 'com.openai.codex'), verifySignature(executable, 'codex')]);
        matches.push(executable);
      } catch {
        // A missing or unverified bundle cannot contribute an executable.
      }
    }
  }
  if (matches.length !== 1) throw failure('A uniquely identified signed Codex Mac App is required.');
  return matches[0];
}

// Match the bundled CLI's guard against using a second writer alongside its shared daemon.
function ensureNoDaemon(home) {
  return new Promise((resolveCheck, reject) => {
    const socket = connect(join(home, 'app-server-control', 'app-server-control.sock'));
    const refuse = () => {
      socket.destroy();
      reject(failure('Unable to select the Codex Mac App message queue.'));
    };
    socket.setTimeout(400, refuse);
    socket.once('connect', refuse);
    socket.once('error', err => {
      socket.destroy();
      if (['ENOENT', 'ECONNREFUSED'].includes(err.code)) resolveCheck();
      else refuse();
    });
  });
}

function privateChildEnv(codexHome) {
  const env = {
    CODEX_HOME: codexHome, HOME: homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    // Disable remote control for this temporary stdio-only client, even if the
    // desktop has enabled it. Do not inherit provider keys or remote endpoints.
    CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1',
  };
  for (const name of ['USER', 'LOGNAME', 'LANG', 'TMPDIR']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

function waitForClose(closed, timeoutMs) {
  let timer;
  return Promise.race([closed, new Promise(resolveWait => { timer = setTimeout(resolveWait, timeoutMs, false); })])
    .finally(() => clearTimeout(timer));
}

async function closeChild(child, closed) {
  child.stdin.end();
  if (await waitForClose(closed, 500)) return;
  child.kill('SIGTERM');
  if (await waitForClose(closed, 500)) return;
  child.kill('SIGKILL');
  await waitForClose(closed, 500);
}

function validIdentity(identity, threadId) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return false;
  if (Object.hasOwn(identity, 'relation')) {
    const relation = identity.relation;
    if (!validId(relation?.forkedFromId) || relation.forkedFromId === threadId ||
        !(relation.attachedToThreadId === null || relation.attachedToThreadId === relation.forkedFromId)) return false;
  }
  if (identity.shared === true) {
    // The caller verifies both shared headers and explicit consent. The public
    // client accepts only an independent chat or a simple, unattached user fork.
    return Object.keys(identity).every(key => key === 'shared' || key === 'relation') &&
      (!identity.relation || identity.relation.attachedToThreadId === null);
  }
  return typeof identity.accountScoped === 'boolean' && typeof identity.creatorUserId === 'string' &&
    Boolean(identity.creatorUserId.trim()) && typeof identity.creatorAccountId === 'string' && Boolean(identity.creatorAccountId.trim());
}

function eligibleThread(thread, id, fullMetadata, relation, verifyingFork) {
  // Indexed metadata may omit the fork or analytics source. The full thread
  // read must match both. A reported relationship can never contradict the header.
  const expectedFork = relation?.forkedFromId ?? null;
  const forkMatches = thread?.forkedFromId === expectedFork || (!fullMetadata && thread?.forkedFromId === null);
  const sources = verifyingFork ? ['user'] : ['user', 'agent_created_thread'];
  return thread?.id === id && thread.sessionId === id && thread.originator === 'Codex Desktop' &&
    thread.ephemeral === false && thread.parentThreadId === null && forkMatches &&
    (thread.attachedToThreadId ?? null) === (relation?.attachedToThreadId ?? null) &&
    (!verifyingFork || thread.source === 'vscode') &&
    ((!fullMetadata && thread.threadSource == null) || sources.includes(thread.threadSource));
}

function exchange(child, home, threadId, submission, timeoutMs, identity, readItems) {
  return new Promise((resolveReply, reject) => {
    let settled = false;
    let wroteMutation = false;
    let lastId = 0;
    let expectedId;
    let method;
    let inspectedId = threadId;
    const relation = identity?.relation;
    const entries = [];
    const cursors = new Set();
    let receivedBytes = 0;
    let pending = '';
    const deadline = performance.now() + timeoutMs;
    const finish = (error, receipt) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolveReply(receipt);
    };
    const fail = rpcCode => {
      const error = failure(wroteMutation
        ? 'Message delivery is unconfirmed. Check this chat in the Codex Mac App before sending again.'
        : 'The Codex Mac App message queue could not be verified for this chat.', wroteMutation);
      error.phase = expectedId === null ? 'admit' : method;
      if (Number.isSafeInteger(rpcCode)) error.rpcCode = rpcCode;
      finish(error);
    };
    const timer = setTimeout(fail, timeoutMs);
    const write = value => child.stdin.write(JSON.stringify(value) + '\n');
    const request = (name, params) => {
      expectedId = ++lastId;
      method = name;
      write({ id: expectedId, method, params });
    };
    const listThread = () => request('thread/list', { currentAccountOnly: true, includedThreadIds: [inspectedId],
      limit: 1, archived: false, modelProviders: [], sourceKinds: [],
      ...(inspectedId === threadId && relation?.attachedToThreadId ? { attachedToThreadId: relation.attachedToThreadId } : {}) });
    const validThread = (thread, fullMetadata) => eligibleThread(thread, inspectedId, fullMetadata,
      inspectedId === threadId ? relation : undefined, Boolean(relation));
    const listItems = cursor => request('thread/items/list', { threadId, limit: 32, sortDirection: 'desc',
      ...(cursor ? { cursor } : {}) });
    const submit = async () => {
      // No server response is expected while the caller rechecks target and account.
      expectedId = null;
      await submission.admit?.();
      if (settled || performance.now() >= deadline) return fail();
      const journal = submission.beforeWrite?.();
      if (typeof journal?.then === 'function') {
        Promise.resolve(journal).catch(() => {});
        return fail();
      }
      if (settled || performance.now() >= deadline) return fail();
      wroteMutation = true;
      request('thread/queue/add', {
        threadId, clientUserMessageId: submission.id, input: [{ type: 'text', text: submission.text, text_elements: [] }],
      });
    };
    const readReply = reply => {
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return fail();
      if (!Object.hasOwn(reply, 'id') && typeof reply.method === 'string') return;
      if (expectedId === null || reply.id !== expectedId || Object.hasOwn(reply, 'method')) return fail();
      if (Object.hasOwn(reply, 'error')) return fail(reply.error?.code);
      if (!reply.result) return fail();
      const result = reply.result;
      if (method === 'initialize') {
        if (result.codexHome !== home || result.platformFamily !== 'unix' ||
            result.platformOs !== 'macos' || typeof result.userAgent !== 'string' || !result.userAgent) return fail();
        write({ method: 'initialized' });
        request('account/read', { refreshToken: false });
      } else if (method === 'account/read') {
        // Current-account discovery is unrestricted under API-key authentication.
        if (result.account?.type !== 'chatgpt' || typeof result.userId !== 'string' || !result.userId.trim()) return fail();
        if (identity && !identity.shared) {
          if (result.userId !== identity.creatorUserId) return fail();
          request('accountSession/list', { refreshWorkspaceMetadata: false });
        } else listThread();
      } else if (method === 'accountSession/list') {
        if (!Array.isArray(result.sessions)) return fail();
        const active = result.sessions.filter(s => s?.isActive === true);
        if (active.length !== 1 || typeof result.activeSessionId !== 'string' || !result.activeSessionId ||
            active[0].sessionId !== result.activeSessionId || active[0].userId !== identity.creatorUserId ||
            active[0].selectedWorkspaceAccountId !== identity.creatorAccountId) return fail();
        listThread();
      } else if (method === 'thread/list') {
        if (!Array.isArray(result.data) || result.data.length !== 1 || !validThread(result.data[0], false)) return fail();
        // The indexed list can omit threadSource. Read persisted metadata without turns.
        request('thread/read', { threadId: inspectedId, includeTurns: false });
      } else if (method === 'thread/read') {
        if (!validThread(result.thread, true)) return fail();
        if (relation && inspectedId === threadId) {
          inspectedId = relation.forkedFromId;
          return listThread();
        }
        if (readItems) listItems(null);
        else request('thread/queue/list', { threadId, limit: 1 });
      } else if (method === 'thread/items/list') {
        if (!Array.isArray(result.data) || result.data.length > 32) return fail();
        for (const row of result.data) {
          if (typeof row?.turnId !== 'string' || !row.turnId || typeof row.item?.type !== 'string') return fail();
          if (['userMessage', 'agentMessage'].includes(row.item.type)) entries.push(row);
        }
        const cursor = result.nextCursor;
        if (cursor === null) return finish(null, entries);
        if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || cursors.has(cursor)) return fail();
        cursors.add(cursor);
        if (cursors.size >= 4) return finish(null, entries);
        listItems(cursor);
      } else if (method === 'thread/queue/list') {
        if (!Array.isArray(result.data) || result.data.length > 1 ||
            !(result.nextCursor === null || typeof result.nextCursor === 'string')) return fail();
        if (!submission) return finish(null);
        submit().catch(() => fail());
      } else {
        const item = result.queuedSubmission;
        if (!validId(item?.id) || item.clientUserMessageId !== submission.id ||
            !Array.isArray(item.input) || item.input.length !== 1 || item.input[0]?.type !== 'text' ||
            item.input[0].text !== submission.text || !Array.isArray(item.input[0].text_elements) ||
            item.input[0].text_elements.length) return fail();
        finish(null, { queuedSubmissionId: item.id, clientUserMessageId: item.clientUserMessageId });
      }
    };
    child.on('error', fail);
    child.once('close', () => fail());
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (settled) return;
      receivedBytes += Buffer.byteLength(chunk);
      if (receivedBytes > MAX_RESPONSE_BYTES) return fail();
      pending += chunk;
      try {
        let end;
        while (!settled && (end = pending.indexOf('\n')) !== -1) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          readReply(JSON.parse(line));
        }
      } catch { fail(); }
    });
    try {
      request('initialize', {
        clientInfo: { name: 'even_g2_bridge', title: 'Even Terminal for Codex Mac App', version: compatibility.bridgeVersion },
        capabilities: { experimentalApi: true },
      });
    } catch { fail(); }
  });
}

export class NativeQueueClient {
  constructor({ codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'), getExecutable = bundledExecutable,
    ensureNoDaemon: checkDaemon = ensureNoDaemon, spawnChild = spawn, timeoutMs = 12000 } = {}) {
    this.home = resolve(codexHome);
    this.executable = getExecutable;
    this.checkDaemon = checkDaemon;
    this.spawn = spawnChild;
    this.timeout = timeoutMs;
  }

  async check(threadId, identity) {
    await this._run(threadId, null, identity, false);
  }

  async readOfficialChat(threadId, identity) {
    if (!validIdentity(identity, threadId)) throw failure('Current Codex Mac App chat ownership is required.');
    return this._run(threadId, null, identity, true);
  }

  async enqueue(threadId, text, clientUserMessageId, { identity, admit, beforeWrite } = {}) {
    if (!validId(clientUserMessageId) || typeof text !== 'string' || !text.trim() ||
        text.length > MAX_QUEUE_TEXT_LENGTH || (beforeWrite != null && typeof beforeWrite !== 'function') ||
        (admit != null && typeof admit !== 'function')) {
      throw failure('A valid message and delivery identity are required.');
    }
    return this._run(threadId, { text, id: clientUserMessageId, admit, beforeWrite }, identity, false);
  }

  async _run(threadId, submission, identity, readItems) {
    if (!validId(threadId)) throw failure('A valid Codex Mac App chat is required.');
    if (identity !== undefined && !validIdentity(identity, threadId)) throw failure('Current Codex Mac App chat ownership is required.');
    let child;
    try {
      const executable = await this.executable();
      await this.checkDaemon(this.home);
      child = this.spawn(executable, ['app-server', '--listen', 'stdio://'], {
        cwd: homedir(), env: privateChildEnv(this.home), stdio: ['pipe', 'pipe', 'ignore'], shell: false,
      });
    } catch {
      throw failure('The signed Codex Mac App queue service is unavailable.');
    }
    const closed = new Promise(done => child.once('close', () => done(true)));
    try { return await exchange(child, this.home, threadId, submission, this.timeout, identity, readItems); }
    finally { await closeChild(child, closed); }
  }
}
