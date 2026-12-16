import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLocalMenu, decodeLocalChoice, MAX_LOCAL_DRAFT_LENGTH, MAX_LOCAL_QUEUE_ENTRIES } from '../bridge/local-interaction.mjs';

const refuse = (statusCode = 409) => Object.assign(new Error('Rejected'), { statusCode, outcomeUnknown: false });

export function transport(socketPath, data) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(data));
    const req = request({ socketPath, agent: false, path: '/rpc', method: 'POST',
      signal: AbortSignal.timeout(20000), headers: { 'Content-Length': body.length } }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        if ((size += chunk.length) > 16 * 1024 * 1024) res.destroy(new Error('Oversize'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks));
          if (res.statusCode === 200) resolve(result);
          else reject(result.refused ? refuse(res.statusCode) : new Error('Unavailable'));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Persist only pending drafts explicitly queued by the wearer. Never retry an
// in-flight entry on boot. Keep its position until the user inspects the chat.
export class Local extends EventEmitter {
  online = false;
  closed = false;
  watching = new Map();
  pending = new Map();
  menus = new Map();
  locked = new Set();
  snapshots = new Map();
  last = new Map();
  constructor({ stateDir, socketPath, rpc = data => transport(socketPath, data) }) {
    super();
    this.rpc = rpc;
    this.db = new DatabaseSync(join(stateDir, 'local.sqlite'));
    this.db.exec(`PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY, account TEXT, serial INTEGER);
      INSERT OR IGNORE INTO meta VALUES (1,NULL,0);
      CREATE TABLE IF NOT EXISTS queue(account TEXT, thread TEXT, id TEXT PRIMARY KEY, text TEXT, phase TEXT);
      UPDATE queue SET phase='unknown' WHERE phase='sending';`);
    this.account = this.db.prepare('SELECT account FROM meta').get().account;
  }
  async probe() {
    if (this.probing || this.closed) return;
    this.probing = true;
    try {
      const { account, version } = await this.rpc({ op: 'health' });
      if (this.closed) return;
      if (typeof account !== 'string' || !account) throw refuse(401);
      this.version = /^\d+\.\d+\.\d+$/.test(version) ? version : undefined;
      this.setIdentity(account, true);
    } catch (e) {
      if (!this.closed) this.setIdentity(e.statusCode === 401 ? null : this.account, false);
    } finally { this.probing = false; }
  }
  setIdentity(account, online) {
    if (this.account === account && this.online === online) return;
    if (account !== this.account) {
      this.db.prepare('UPDATE meta SET account=?').run(account);
      this.pending.clear();
      this.watching.clear();
    }
    this.online = online;
    this.account = account;
    this.snapshots.clear();
    this.last.clear();
    this.menus.clear();
    this.emit('catalog');
  }
  async call(op, id, extra = {}) {
    const account = this.account;
    if (!this.online || this.closed) throw refuse(503);
    try {
      const result = await this.rpc({ op, id, account, ...extra });
      if (this.closed || this.account !== account) throw new Error('Identity changed');
      return result;
    } catch (e) {
      if (!this.closed && this.account === account && (!e.statusCode || e.statusCode === 401)) {
        this.setIdentity(e.statusCode === 401 ? null : account, false);
      }
      throw e;
    }
  }
  list() { return this.call('list'); }
  history(id, limit) { return this.call('history', id, { limit }); }
  async status(id) {
    const { state, readOnly } = await this.call('snapshot', id);
    return { state: this.menus.has(id) ? 'awaiting' : state, readOnly,
      ...(readOnly && { detail: 'Read-only' }) };
  }
  async subscribe(id) {
    this.watching.set(id, (this.watching.get(id) ?? 0) + 1);
    this.poll(id).catch(() => {});
    return () => {
      const n = this.watching.get(id);
      if (n > 1) this.watching.set(id, n - 1);
      else {
        this.watching.delete(id);
        if (!this.pending.has(id) && this.last.get(id)?.state !== 'busy') this.last.delete(id);
      }
    };
  }
  send(id, event) { this.emit('event', id, event); }
  notice(id, message) { this.send(id, { type: 'notification', message }); }
  entries(id) {
    return this.db.prepare('SELECT id,text,phase FROM queue WHERE account=? AND thread=? ORDER BY rowid')
      .all(this.account, id);
  }
  phase(id, phase) {
    this.db.prepare("UPDATE queue SET phase=? WHERE account=? AND thread=? AND phase IN ('queued','paused')")
      .run(phase, this.account, id);
  }
  async exclusive(id, run) {
    if (this.locked.has(id)) throw refuse();
    this.snapshots.delete(id);
    this.locked.add(id);
    try { return await run(); } finally { this.locked.delete(id); }
  }
  async start(id, text, delivery, turn) {
    const result = await this.call(turn ? 'steer' : 'prompt', id, { text, delivery, turn });
    const session = result?.sessionId;
    if (!session || (id && session !== id) || !result.turn) throw new Error('Unconfirmed response');
    this.pending.set(session, result.turn);
    this.send(session, { type: 'status', state: 'busy' });
    return result;
  }
  async prompt(id, text, delivery) {
    return this.exclusive(id, async () => {
      if (id) {
        const state = await this.call('snapshot', id);
        if (state.readOnly) throw refuse(403);
        if (state.state === 'busy' || this.menus.has(id) || this.entries(id).length) {
          if (text.length > MAX_LOCAL_DRAFT_LENGTH) throw refuse(413);
          this.open(id, state, 'draft', text);
          return { sessionId: id, draft: true, sent: false };
        }
      }
      return this.start(id, text, delivery);
    });
  }
  reset(id) {
    this.menus.delete(id);
    this.send(id, { type: 'status', state: 'text_end', bridgeLocalReset: true });
  }
  open(id, state, stage, draftText, selectedId) {
    if (state.readOnly || !state.turn || (stage === 'interrupt' && state.state !== 'busy')) throw refuse();
    const menu = createLocalMenu({ server: true, stage, turnId: state.turn, draftText, selectedId,
      mode: state.state === 'busy' ? 'steer' : 'send', queueEntries: this.entries(id),
      presentationNumber: this.db.prepare('UPDATE meta SET serial=serial+1 RETURNING serial').get().serial });
    this.reset(id);
    this.menus.set(id, { menu, until: Date.now() + 180000 });
    this.send(id, { ...menu.presentation.event, bridgeLocalInteraction: true });
    this.send(id, { type: 'status', state: 'awaiting', bridgeLocalInteraction: true });
  }
  async interrupt(id) {
    return this.exclusive(id, async () => {
      const state = await this.call('snapshot', id);
      this.open(id, state, state.state === 'busy' ? 'interrupt' : 'queue-list');
    });
  }
  async answer(id, kind, body) {
    return this.exclusive(id, async () => {
      const current = this.menus.get(id);
      if (kind !== 'question' || !current?.menu || current.until < Date.now()) throw refuse();
      const { menu } = current;
      let action;
      try { action = decodeLocalChoice(menu, body).choiceId; } catch { throw refuse(); }
      const state = await this.call('snapshot', id);
      this.reset(id);
      if (state.readOnly || state.turn !== menu.turnId ||
          JSON.stringify(menu.queueEntries) !== JSON.stringify(this.entries(id))) throw refuse();
      if (action === 'add') {
        this.menus.set(id, { until: Date.now() + 180000 });
        this.notice(id, 'Dictate your prompt, then choose how to send it.');
      } else if (action === 'stop') {
        if (state.state !== 'busy') throw refuse();
        this.phase(id, 'paused');
        await this.call('interrupt', id, { turn: state.turn });
      } else if (action === 'steer' || action === 'send') {
        if ((action === 'steer') !== (state.state === 'busy')) {
          this.open(id, state, 'draft', menu.draftText);
          return;
        }
        await this.start(id, menu.draftText, randomUUID(), action === 'steer' ? state.turn : undefined);
      } else if (action === 'queue') {
        const rows = this.entries(id);
        if (rows.length >= MAX_LOCAL_QUEUE_ENTRIES) throw refuse(409);
        const phase = rows.some(r => r.phase !== 'queued') ? 'paused' : 'queued';
        this.db.prepare('INSERT INTO queue VALUES (?,?,?,?,?)')
          .run(this.account, id, randomUUID(), menu.draftText, phase);
        this.notice(id, 'Queued (' + (rows.length + 1) + ')');
      } else if (action.startsWith('item:')) {
        this.open(id, state, 'queue-item', undefined, action.slice(5));
      } else if (action === 'view-queue' || (action === 'back' && menu.stage === 'queue-item')) {
        this.open(id, state, 'queue-list');
      } else if (action === 'remove' || action === 'clear') {
        this.db.prepare('DELETE FROM queue WHERE account=? AND thread=? AND (? IS NULL OR id=?)')
          .run(this.account, id, menu.selectedId ?? null, menu.selectedId ?? null);
      } else if (action === 'pause' || action === 'resume') {
        this.phase(id, action === 'pause' ? 'paused' : 'queued');
      }
      if (!this.menus.has(id)) this.send(id, { type: 'status', state: this.pending.has(id) ? 'busy' : state.state });
    });
  }
  async drain(id) {
    const row = this.entries(id)[0];
    if (row?.phase !== 'queued') return;
    this.db.prepare("UPDATE queue SET phase='sending' WHERE id=?").run(row.id);
    try {
      await this.start(id, row.text, row.id);
      this.db.prepare('DELETE FROM queue WHERE id=?').run(row.id);
    } catch (error) {
      if (this.closed) return;
      this.db.prepare('UPDATE queue SET phase=? WHERE id=?')
        .run(error.outcomeUnknown === false ? 'paused' : 'unknown', row.id);
      this.notice(id, 'Queue paused. Check the conversation.');
    }
  }
  render(id, state) {
    const before = this.last.get(id);
    const own = this.pending.has(id) && this.pending.get(id) === state.turn;
    this.last.set(id, state);
    if (this.last.size > 96) this.last.delete(this.last.keys().next().value);
    if (!own && state.state !== 'busy' && before?.state !== 'busy') return;
    const full = (data, commentary) => (data?.messages ?? [])
      .filter(m => (m.phase === 'commentary') === commentary).map(m => m.text).join('\n\n');
    const comment = full(state, true);
    if (comment && comment !== full(before, true)) this.send(id, {
      type: 'task_progress', completed: 0, total: 1, current: comment.split('\n\n').at(-1) });
    const text = full(state, false), prior = before?.turn === state.turn ? full(before, false) : '';
    if (text.length > prior.length && text.startsWith(prior)) {
      if (!prior) this.send(id, { type: 'status', state: 'text_start' });
      this.send(id, { type: 'text_delta', text: text.slice(prior.length) });
    }
    if (state.state !== 'busy') {
      this.pending.delete(id);
      this.send(id, { type: 'status', state: 'text_end' });
      this.send(id, { type: 'result', success: state.result === 'completed', text, turns: 1 });
      this.send(id, { type: 'status', state: 'idle' });
      this.emit('catalog');
    }
  }
  async poll(id) {
    if (this.locked.has(id)) return;
    // Discard reads overtaken by a mutation or a fresher poll.
    const generation = Symbol();
    this.snapshots.set(id, generation);
    let state;
    try { state = await this.call('snapshot', id); }
    catch (error) {
      if (this.snapshots.get(id) === generation) this.snapshots.delete(id);
      throw error;
    }
    if (this.closed || this.snapshots.get(id) !== generation) return;
    return this.exclusive(id, async () => {
      if (this.menus.get(id)?.until < Date.now()) this.reset(id);
      if (this.menus.has(id)) return;
      if (this.pending.has(id) && state.turn !== this.pending.get(id)) {
        if (!state.turn || state.state !== 'busy') return;
        this.pending.delete(id);
        this.phase(id, 'paused');
      }
      this.render(id, state);
      if (state.state === 'idle' && !state.readOnly) await this.drain(id);
      if (!this.pending.has(id) && !this.watching.has(id)) this.last.delete(id);
    });
  }
  async tick() {
    if (!this.online || this.closed || this.polling) return;
    this.polling = true;
    const rows = this.db.prepare("SELECT DISTINCT thread FROM queue WHERE account=? AND phase='queued'").all(this.account);
    const ids = new Set([...this.watching.keys(), ...this.pending.keys(), ...this.menus.keys(), ...rows.map(r => r.thread)]);
    try { await Promise.allSettled(Array.from(ids, id => this.poll(id))); }
    finally { this.polling = false; }
  }
  close() {
    this.closed = true;
    this.db.close();
  }
}
