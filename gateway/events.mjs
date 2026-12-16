// Even Terminal assigns numeric cursors per conversation. Keep them in memory,
// including messages arriving between the prompt response and the first SSE GET.
const MAX_STREAMS = 32;
const MAX_CLIENTS = 16;
const MAX_REPLAY_BYTES = 1024 * 1024;
const controls = ['user_question', 'permission_request'];

function write(res, frame) {
  if (res.destroyed || res.writableEnded) return;
  if (res.writableLength > 2 * MAX_REPLAY_BYTES) return res.destroy();
  res.write(frame);
}

function send(res, entry) {
  write(res, (entry.id ? 'id: ' + entry.id + '\n' : '') + 'data: ' + entry.data + '\n\n');
}

function safeDispose(dispose) {
  Promise.resolve().then(() => dispose?.()).catch(() => {});
}

class Stream {
  clients = new Set();
  ring = [];
  bytes = 0;
  last = 0;

  constructor(entry) {
    this.id = entry.id;
    this.source = entry.source;
    this.nativeId = entry.nativeId;
  }

  publish(event) {
    if (!event || typeof event.type !== 'string') return;
    const { id, sessionId, threadId, provider, gatewayEphemeral, ...message } = event;
    message.sessionId = this.id;
    message.provider = 'codex';
    const data = JSON.stringify(message);
    const size = Buffer.byteLength(data);
    const entry = { data, size, message };
    if (!gatewayEphemeral) {
      entry.id = ++this.last;
      const { type, requestId, bridgeLocalInteraction: local } = message;
      if (!local && type === 'user_prompt') this.activePrompt = entry.id;
      if (!local && type === 'status' && message.state === 'idle') this.activePrompt = undefined;
      // Retire resolved controls before a client can reconnect and tap an old reply.
      const stale = item => {
        if (message.bridgeLocalReset && item.bridgeLocalInteraction) return true;
        if (message.bridgeActionReset && !item.bridgeLocalInteraction &&
            (controls.includes(item.type) || (item.type === 'status' && item.state === 'awaiting'))) return true;
        if ((type === 'question_answer' && item.type === 'user_question') ||
            (type === 'permission_result' && item.type === 'permission_request')) {
          return requestId == null || requestId === item.requestId;
        }
        if (['task_progress', 'running_stats', ...controls].includes(type) &&
            type === item.type && !!local === !!item.bridgeLocalInteraction) {
          return !controls.includes(type) || requestId === item.requestId;
        }
        return false;
      };
      if (message.bridgeLocalReset || message.bridgeActionReset ||
          ['question_answer', 'permission_result', 'task_progress', 'running_stats', ...controls].includes(type)) {
        this.ring = this.ring.filter(old => {
          if (!stale(old.message)) return true;
          this.bytes -= old.size;
          return false;
        });
      }
      this.ring.push(entry);
      this.bytes += size;
      while (this.ring.length > 500 || this.bytes > MAX_REPLAY_BYTES) {
        // Long turns can contain hundreds of updates. Prefer the originating
        // prompt and pending controls while keeping a hard memory ceiling.
        const retire = this.ring.findIndex(item =>
          item.id !== this.activePrompt && !controls.includes(item.message.type));
        this.bytes -= this.ring.splice(Math.max(retire, 0), 1)[0].size;
      }
    }
    for (const res of this.clients) send(res, entry);
  }

  unavailable() {
    if (this.offline) return;
    this.offline = true;
    this.activePrompt = undefined;
    this.ring = [];
    this.bytes = 0;
    for (const msg of [
      { type: 'question_answer', answers: {}, bridgeActionReset: true, bridgeLocalReset: true },
      { type: 'notification', message: this.source.host === 'mac' ? 'Mac offline' : 'Server offline' },
      ...['think_end', 'text_end', 'idle'].map(state => ({ type: 'status', state })),
    ]) this.publish({ ...msg, gatewayEphemeral: true });
  }
}

export class Events {
  streams = new Map();
  clients = 0;

  constructor(catalog) {
    this.catalog = catalog;
    for (const source of catalog.sources) {
      source.onEvent = (nativeId, event) => {
        if (!event || typeof event.type !== 'string' || !catalog.online(source)) return;
        const entry = source.byNative.get(nativeId);
        if (source.host === 'server' && this.pending &&
            (!entry || this.pending.some(item => item.nativeId === nativeId))) {
          if (this.pending.length < 500) {
            const size = Buffer.byteLength(JSON.stringify(event));
            if (this.pendingBytes + size <= MAX_REPLAY_BYTES) {
              this.pending.push({ nativeId, event });
              this.pendingBytes += size;
            }
          }
          return;
        }
        if (entry) this.stream(entry)?.publish(event);
      };
      source.adapter.on('event', source.onEvent);
    }
    this.heartbeat = setInterval(() => {
      for (const stream of this.streams.values()) {
        for (const res of stream.clients) write(res, ':heartbeat\n\n');
      }
    }, 15_000);
    this.heartbeat.unref();
  }

  // Only one server create can be in flight. Do not expose any new native
  // thread's events until the adapter confirms the ID of the created thread.
  beginCreate() {
    this.pending = [];
    this.pendingBytes = 0;
  }

  endCreate(entry) {
    const pending = this.pending;
    this.pending = undefined;
    if (!entry) return;
    for (const item of pending) {
      if (item.nativeId === entry.nativeId) this.stream(entry)?.publish(item.event);
    }
  }

  stream(entry) {
    let stream = this.streams.get(entry.id);
    if (!stream && this.streams.size >= MAX_STREAMS) {
      const idle = [...this.streams.values()].find(s => s.clients.size === 0 && !s.opening);
      if (!idle) return;
      this.streams.delete(idle.id);
    }
    if (stream) this.streams.delete(entry.id);
    else stream = new Stream(entry);
    this.streams.set(entry.id, stream);
    return stream;
  }

  changed(source) {
    for (const stream of this.streams.values()) {
      if (stream.source !== source) continue;
      if (!this.catalog.entries.has(stream.id)) {
        for (const res of stream.clients) res.end();
        this.streams.delete(stream.id);
      } else if (!this.catalog.online(source)) {
        stream.unavailable();
      } else {
        stream.offline = false;
      }
    }
  }

  messages(id, after) {
    const stream = this.streams.get(id);
    if (!stream) return [];
    return stream.ring.filter(entry => entry.id > after)
      .map(entry => ({ ...entry.message, id: entry.id }));
  }

  async connect(entry, res, cursor, replay) {
    if (res.destroyed) return;
    if (this.clients >= MAX_CLIENTS) throw Object.assign(new Error(), { statusCode: 429 });
    const { source } = entry;
    const stream = this.stream(entry);
    const before = stream.last;
    let dispose;
    let closed = false;
    this.clients++;
    this.opening.add(res);
    stream.opening = (stream.opening || 0) + 1;
    res.once('close', () => {
      closed = true;
      this.clients--;
      this.opening.delete(res);
      stream.clients.delete(res);
      if (source.host === 'mac' && !stream.clients.size && !stream.opening) {
        // The next relay watch reconciles the complete transcript and controls
        // on the Mac. Replaying an older local copy would duplicate stale menus.
        stream.ring = [];
        stream.bytes = 0;
      }
      safeDispose(dispose);
    });
    try {
      // Subscribe first. Synchronous reconciliation can supersede old menus.
      dispose = await source.adapter.subscribe(entry.nativeId);
      if (closed) return safeDispose(dispose);
      if (!this.catalog.online(source) || !this.catalog.entries.has(entry.id) ||
          this.streams.get(entry.id) !== stream) throw Object.assign(new Error(), { statusCode: 503 });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      write(res, ':ok\n\n');
      const after = cursor !== undefined ? (cursor <= before ? cursor : 0) : replay ? 0 : before;
      for (const item of stream.ring) {
        if (item.id > after) send(res, item);
      }
      stream.clients.add(res);
    } finally {
      this.opening.delete(res);
      stream.opening--;
    }
  }

  opening = new Set();

  close() {
    for (const res of this.opening) res.destroy();
    clearInterval(this.heartbeat);
    for (const source of this.catalog.sources) source.adapter.off('event', source.onEvent);
    for (const stream of this.streams.values()) {
      for (const res of stream.clients) res.end();
    }
    this.streams.clear();
  }
}
