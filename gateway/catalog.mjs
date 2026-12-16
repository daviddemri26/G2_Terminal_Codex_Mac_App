import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function identity(adapter) {
  const account = adapter.account;
  return typeof account === 'string' && account.length
    ? createHash('sha256').update(account).digest('hex') : null;
}

function normalize(row) {
  const time = Date.parse(row.timestamp);
  if (!Number.isFinite(time) || typeof row.id !== 'string' || !row.id.trim() ||
      row.id.length > 1024 || row.id.includes('\0')) throw new Error('Invalid catalog row');
  const label = typeof row.title === 'string' ? row.title : '';
  const title = Array.from(label.replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ').trim())
    .slice(0, 120).join('') || 'Codex session';
  return {
    nativeId: row.id, title, time,
    // A virtual folder for adapters that keep native paths private. It is
    // display metadata only and can never select the destination of a prompt.
    cwd: typeof row.cwd === 'string' && row.cwd.length ? row.cwd : 'G2',
    readOnly: row.readOnly === true,
    status: ['busy', 'awaiting', 'idle'].includes(row.status) ? row.status : 'idle',
  };
}

function deadline(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })])
    .finally(() => clearTimeout(timer));
}

// The host and authenticated account are part of every lookup. A title, sort index,
// working directory or native thread ID alone is never a routing instruction.
export class Catalog {
  sources = [];
  entries = new Map();
  closed = false;

  constructor(stateDir, server, mac, changed) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const dir = lstatSync(stateDir);
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) {
      throw new Error('Gateway state directory must be private');
    }
    const path = join(stateDir, 'gateway.sqlite');
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.uid !== process.getuid() || file.nlink !== 1)) {
      throw new Error('Invalid gateway database');
    }
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000; ' +
      'CREATE TABLE IF NOT EXISTS threads (' +
      'host TEXT, account TEXT, nativeId TEXT, id TEXT NOT NULL UNIQUE, title TEXT, time INTEGER, ' +
      'PRIMARY KEY(host, account, nativeId)) STRICT;');
    this.upsert = this.db.prepare(
      'INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(host, account, nativeId) ' +
      'DO UPDATE SET title=excluded.title, time=excluded.time RETURNING id'
    );
    this.hide = this.db.prepare('UPDATE threads SET title=NULL, time=NULL WHERE id=?');
    this.changed = changed;
    for (const [host, adapter] of [['server', server], ['mac', mac]]) {
      if (!adapter) continue;
      const source = { host, adapter, byNative: new Map(), generation: 0 };
      this.sources.push(source);
      source.onCatalog = () => {
        this.sync(source);
        source.refreshed = 0;
        if (source.pending) source.dirty = true;
        else this.refresh(source);
      };
      adapter.on('catalog', source.onCatalog);
      this.sync(source);
      this.refresh(source);
    }
  }

  sync(source) {
    const account = identity(source.adapter);
    const connected = Boolean(account && source.adapter.online);
    if (source.account === account && source.connected === connected) return;
    source.generation++;
    source.pending = undefined;
    source.dirty = false;
    source.connected = connected;
    source.ready = false;
    source.refreshed = 0;
    if (source.account !== account) {
      source.account = account;
      this.replace(source, !account ? [] : this.db.prepare(
        'SELECT nativeId, id, title, time FROM threads WHERE host=? AND account=? AND title IS NOT NULL'
      ).all(source.host, account));
    }
    this.changed(source);
  }

  replace(source, rows) {
    for (const { id } of source.byNative.values()) this.entries.delete(id);
    source.byNative.clear();
    for (const row of rows) {
      const entry = { ...row, source, account: source.account };
      source.byNative.set(row.nativeId, entry);
      this.entries.set(row.id, entry);
    }
  }

  save(source, row) {
    const old = source.byNative.get(row.nativeId);
    row.id = old?.id;
    if (old && old.time === row.time && old.title === row.title) return;
    const { id } = this.upsert.get(source.host, source.account, row.nativeId, row.id ?? randomUUID(), row.title, row.time);
    row.id = id;
  }

  snapshot(source, rows) {
    const latest = new Map();
    for (const raw of rows) {
      const row = normalize(raw);
      if (!latest.has(row.nativeId) || latest.get(row.nativeId).time < row.time) latest.set(row.nativeId, row);
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of latest.values()) this.save(source, row);
      for (const old of source.byNative.values()) {
        if (!latest.has(old.nativeId)) {
          // Retain only the stable mapping for temporarily hidden sessions.
          this.hide.run(old.id);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.replace(source, latest.values());
  }

  created(source, nativeId) {
    const row = normalize({ id: nativeId, title: 'New conversation', timestamp: new Date().toISOString() });
    const existing = source.byNative.get(nativeId);
    if (existing) return existing;
    this.save(source, row);
    const entry = { ...row, source, account: source.account };
    source.byNative.set(nativeId, entry);
    this.entries.set(row.id, entry);
    // Ignore any listing that started before the create acknowledgment.
    source.generation++;
    source.pending = undefined;
    source.refreshed = 0;
    return entry;
  }

  refresh(source) {
    if (this.closed) return;
    this.sync(source);
    if (!source.connected || Date.now() - source.refreshed < 1000) return;
    if (source.pending) return source.pending;
    const generation = source.generation;
    const valid = () => !this.closed && source.generation === generation &&
      source.adapter.online && source.account === identity(source.adapter);
    source.pending = Promise.resolve().then(() => valid() ? source.adapter.list() : null).then(rows => {
      if (!valid()) return;
      if (!Array.isArray(rows)) throw new Error('Invalid catalog');
      this.snapshot(source, rows);
      source.ready = true;
    }).catch(() => {
      if (valid()) source.ready = false;
    }).finally(() => {
      if (this.closed || source.generation !== generation) return;
      source.pending = undefined;
      source.refreshed = Date.now();
      this.sync(source);
      this.changed(source);
      if (source.dirty) {
        source.dirty = false;
        source.refreshed = 0;
        this.refresh(source);
      }
    });
    return source.pending;
  }

  async warm(source) {
    const pending = this.refresh(source);
    if (pending) await deadline(pending, source.host === 'server' && !source.ready ? 2500 : 400);
  }

  online(source) {
    return !this.closed && source.ready && source.adapter.online && source.account === identity(source.adapter);
  }

  async list(limit, cwd) {
    await Promise.all(this.sources.map(source => this.warm(source)));
    if (this.closed) return [];
    for (const source of this.sources) this.sync(source);
    return [...this.entries.values()]
      .filter(row => cwd === undefined || (this.online(row.source) && row.cwd === cwd))
      .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
      .slice(0, limit).map(row => {
        const online = this.online(row.source);
        const symbol = row.source.host === 'server' ? '●' : '■';
        return {
          id: row.id, provider: 'codex', timestamp: new Date(row.time).toISOString(),
          // Even can prepend a slash independently of connectivity.
          title: symbol + (online ? ' ' : '\\ ') + row.title,
          cwd: online ? row.cwd : '', status: online ? row.status : 'idle',
          readOnly: !online || row.readOnly, offline: !online,
        };
      });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const source of this.sources) source.adapter.off('catalog', source.onCatalog);
    this.db.close();
  }
}
