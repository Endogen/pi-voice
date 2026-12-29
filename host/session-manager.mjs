import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { discoverConnections } from '../discovery.mjs';
import { alive, resumable, stoppedRecords } from '../running.mjs';
import { protocolVersion, validId, validSessionId } from '../config.mjs';
import { fail } from '../transport.mjs';

const active = (entry) => ['ready', 'starting', 'unavailable', 'closing', 'close-error', 'incompatible'].includes(entry.status);
const publicEntry = (e) => ({ handle: e.handle, managed: Boolean(e.managed), pid: e.pid, instanceId: e.instanceId, sessionId: e.sessionId,
  title: e.title || 'New session', cwd: e.cwd, model: e.model, busy: e.busy, pending: e.pending, replyId: e.replyId,
  status: e.status, error: e.error, operationId: e.operationId, updated: e.updated,
  capabilities: { close: Boolean(e.managed && e.compatible && ['ready', 'close-error'].includes(e.status)) } });

function compatibleWorker(worker) {
  return worker.protocolVersion === protocolVersion && validId(worker.instanceId) && validId(worker.handle);
}

// Only a matching host launch record grants lifecycle control over a worker.
function canUpdate(entry, worker) {
  return entry.status !== 'closed' && (!entry.managed || entry.instanceId === worker.instanceId);
}

function updateWorker(entry, worker, compatible, now) {
  const closing = ['closing', 'close-error'].includes(entry.status);
  entry.conversationSince ??= now;
  if (entry.sessionId !== worker.sessionId) {
    entry.conversationSince = now;
    delete entry.sessionFile;
    delete entry.identity;
  }
  Object.assign(entry, { pid: worker.pid, instanceId: worker.instanceId, compatible, sessionId: worker.sessionId,
    title: worker.title, cwd: worker.cwd, model: worker.model, busy: worker.busy, pending: worker.pending, replyId: worker.replyId,
    status: closing ? entry.status : compatible ? 'ready' : 'incompatible' });
  if (entry.status === 'ready') delete entry.error;
}

async function loadRecord(directory, entry, worker) {
  const record = await readFile(join(directory, 'running', `${worker.pid}.json`), 'utf8').then(JSON.parse).catch(() => null);
  if (record) applyRecord(entry, record);
}

function applyRecord(entry, record) {
  if (record.instanceId !== entry.instanceId || record.sessionId !== entry.sessionId) return;
  entry.sessionFile = record.sessionFile;
  entry.identity = record.identity;
  if (Number.isFinite(record.updated)) entry.updated = record.updated;
}

function sameProcess(entry, record) {
  if (entry.pid !== record.pid) return false;
  if (entry.instanceId && record.instanceId) return entry.instanceId === record.instanceId;
  return entry.sessionId === record.sessionId;
}

function newerConversation(entry, record) {
  // A last save from the same Pi can follow a terminal switch between polls.
  // An older record must never undo a switch we already saw or a later Close.
  const since = Math.max(entry.conversationSince ?? Infinity, entry.updated || 0, entry.closeIntent?.at || 0);
  return record.handle === entry.handle && validId(record.instanceId) && validSessionId(record.sessionId)
    && Number.isFinite(record.updated) && record.updated > since;
}

function recoverLastSave(entry, record) {
  if (entry.sessionId === record.sessionId) {
    // Pi may have saved its first message after our last successful probe.
    if (entry.status === 'stopped' && !entry.sessionFile) applyRecord(entry, record);
    return;
  }
  if (!['stopped', 'closed'].includes(entry.status) || !newerConversation(entry, record)) return;
  Object.assign(entry, { status: 'stopped', sessionId: record.sessionId, title: record.title, cwd: record.cwd,
    conversationSince: record.updated });
  delete entry.closeIntent;
  applyRecord(entry, record);
}

/** Single writer for lifecycle state. Dependencies are injectable for crash tests. */
export function createSessionManager({ directory, registry, launcher, client, cwd = homedir(), maxSessions = 4,
  discover = () => discoverConnections(directory), isAlive = alive, now = Date.now, startupTimeout = 45000, closeTimeout = 15000 }) {
  const manager = new SessionManager({ registry, launcher, client, cwd, directory, maxSessions,
    discover, isAlive, now, startupTimeout, closeTimeout });
  const serial = (action) => manager.serial(action);
  return {
    reconcile: () => serial(() => manager.reconcile()),
    initialize: () => serial(() => manager.initialize()),
    spawn: (id, source) => serial(() => manager.start(id, null, source)),
    restore: (id, handle) => serial(() => {
      if (!validId(handle)) throw fail(400, 'A valid session handle is required.');
      return manager.start(id, handle);
    }),
    select: (handle) => serial(() => manager.select(handle)),
    close: (handle, body) => serial(() => manager.close(handle, body)),
    forget: (handle) => serial(() => manager.forget(handle)),
    snapshot: () => serial(() => manager.snapshot()),
    selection: () => serial(() => manager.selection()),
    target: (handle) => serial(() => manager.target(handle)),
    prepareStop: () => serial(() => manager.prepareStop()),
  };
}

class SessionManager {
  queue = Promise.resolve();
  stopping = false;
  storageError;

  constructor(options) {
    Object.assign(this, options);
    this.data = this.registry.data;
  }

  entries() { return Object.values(this.data.entries); }

  chooseRemaining(except) {
    return this.entries().filter((e) => e.handle !== except && e.status === 'ready')
      .sort((a, b) => (b.viewed || 0) - (a.viewed || 0))[0]?.handle || null;
  }

  // A failed write can have an uncertain durable outcome (for example, a
  // directory fsync failure after rename). Stop actions until a restart loads
  // the actual journal; never act on an uncommitted in-memory intent.
  async save() {
    try { await this.registry.save(); }
    catch {
      this.storageError = fail(503, 'Could not persist Pi Voice state. Check storage and restart the host before continuing.');
      throw this.storageError;
    }
  }
  serial(action) {
    const result = this.queue.then(() => { if (this.storageError) throw this.storageError; return action(); });
    this.queue = result.catch(() => {});
    return result;
  }

  closeExpired(entry) {
    if (this.now() - entry.closeIntent.at < this.closeTimeout) return false;
    entry.status = 'close-error';
    entry.error = 'Pi has not exited. Review it in Termux or retry Close.';
    return true;
  }

  async requestClose(entry) {
    try { await this.client.request(entry, 'session/close', { sessionId: entry.closeIntent.sessionId }); }
    catch { /* A response may be lost on exit. Reconcile until the deadline. */ }
  }

  async retryClose(entry) {
    if (entry.sessionId !== entry.closeIntent.sessionId) {
      entry.status = 'close-error';
      entry.error = 'The conversation changed before shutdown. Review it before closing again.';
    } else if (!this.closeExpired(entry)) {
      await this.requestClose(entry);
    }
  }

  async observe(worker) {
    const compatible = compatibleWorker(worker);
    const handle = compatible ? worker.handle : `legacy-${worker.pid}`;
    let entry = this.data.entries[handle];
    if (entry && !canUpdate(entry, worker)) return;
    entry ||= this.data.entries[handle] = { handle, managed: false };
    updateWorker(entry, worker, compatible, this.now());
    await loadRecord(this.directory, entry, worker);
    if (entry.status === 'closing') await this.retryClose(entry);
    return handle;
  }

  missing(entry, live) {
    if (entry.status === 'starting') {
      if (this.now() - entry.started > this.startupTimeout) {
        entry.status = live ? 'unavailable' : 'failed';
        entry.error = 'Pi did not publish a compatible endpoint in time. Check its terminal.';
      }
    } else if (['closing', 'close-error'].includes(entry.status)) {
      this.checkExit(entry, live);
    } else if (active(entry)) {
      entry.status = live ? 'unavailable' : 'stopped';
    }
  }

  checkExit(entry, live) {
    if (!live) {
      // A refused close belongs to the old conversation, even after Pi exits.
      entry.status = entry.sessionId === entry.closeIntent.sessionId ? 'closed' : 'stopped';
      if (entry.status === 'stopped') delete entry.closeIntent;
      delete entry.error;
    } else if (entry.status === 'closing') this.closeExpired(entry);
  }

  async checkMissing(seen) {
    for (const entry of this.entries()) {
      if (seen.has(entry.handle) || ['closed', 'forgotten'].includes(entry.status)) continue;
      const processLive = entry.pid && await this.isAlive(entry.pid, entry);
      const terminalLive = entry.managed && await this.launcher.present(entry);
      this.missing(entry, processLive || terminalLive);
    }
    // Choose only after every other missing worker has been accounted for.
    const selected = this.data.selected;
    if (selected && this.data.entries[selected].status === 'closed') this.data.selected = this.chooseRemaining(selected);
  }

  async importStopped() {
    for (const old of await stoppedRecords(this.directory, { isAlive: this.isAlive })) {
      const known = this.entries().find((entry) => sameProcess(entry, old));
      if (known) {
        recoverLastSave(known, old);
        continue;
      }
      if (this.entries().some((entry) => entry.sessionFile === old.sessionFile)) continue;
      // Import recovery metadata only. A record never grants control of a process.
      const handle = randomUUID();
      this.data.entries[handle] = { handle, managed: false, status: 'stopped', title: old.title, cwd: old.cwd,
        sessionFile: old.sessionFile, sessionId: old.sessionId, instanceId: old.instanceId, updated: old.updated, pid: old.pid };
    }
  }

  async reconcile() {
    const before = JSON.stringify(this.data);
    const seen = new Set();
    for (const worker of await this.discover()) {
      const handle = await this.observe(worker);
      if (handle) seen.add(handle);
    }
    await this.checkMissing(seen);
    await this.importStopped();
    if (JSON.stringify(this.data) !== before) await this.save();
  }

  async restoreCandidate(restore) {
    if (!restore) return;
    const entry = this.data.entries[restore];
    if (!entry || !['stopped', 'failed'].includes(entry.status) || !await resumable(entry)) {
      throw fail(409, 'That conversation cannot be restored now.');
    }
    return entry;
  }

  checkCapacity(entry) {
    if (this.entries().filter(active).length >= this.maxSessions) throw fail(409, `Up to ${this.maxSessions} sessions can run at once. Close one first.`);
    if (entry?.sessionFile && this.entries().some((e) => e !== entry && active(e) && e.sessionFile === entry.sessionFile)) throw fail(409, 'That conversation is already open or starting.');
  }

  async reserve(id, kind, restore, source) {
    let entry = await this.restoreCandidate(restore);
    this.checkCapacity(entry);
    const base = source && this.data.entries[source];
    if (source && !base) throw fail(410, 'The source session is no longer known.');
    entry ||= { handle: randomUUID(), cwd: base?.cwd || this.cwd, title: 'New session' };
    Object.assign(entry, { managed: true, compatible: true, instanceId: randomUUID(), operationId: id,
      terminal: `pi-voice-${randomBytes(4).toString('hex')}`, status: 'starting', started: this.now(), updated: this.now() });
    delete entry.pid; delete entry.identity; delete entry.error; delete entry.closeIntent;
    this.data.entries[entry.handle] = entry;
    this.data.operations[id] = { kind, handle: entry.handle };
    // The first worker and its selection must survive the same crash.
    if (!this.data.initialized) this.data.selected = entry.handle;
    this.data.initialized = true;
    await this.save(); // Durable reservation BEFORE creating a process.
    return entry;
  }

  async start(id, restore, source) {
    if (this.stopping) throw fail(503, 'Pi Voice is stopping. Reconnect before starting a session.');
    if (!validId(id)) throw fail(400, 'A valid operation ID is required.');
    const kind = restore ? `restore:${restore}` : `new:${source || ''}`;
    const previous = this.data.operations[id];
    if (previous) {
      if (previous.kind !== kind) throw fail(409, 'That operation ID was already used for another action.');
      return { ok: true, id, handle: previous.handle };
    }
    await this.reconcile();
    const entry = await this.reserve(id, kind, restore, source);
    try { await this.launcher.launch(entry); }
    catch (error) {
      // An exec timeout can have created the named pane. Reconcile it first.
      if (!await this.launcher.present(entry).catch(() => true)) { entry.status = 'failed'; entry.error = error.message; await this.save(); }
      throw fail(502, 'Could not confirm Pi startup. Check Sessions before trying again.');
    }
    return { ok: true, id, handle: entry.handle };
  }

  async initialize() {
    await this.reconcile();
    // Recover durable reservations before deciding whether to create a worker.
    for (const entry of this.entries().filter((e) => e.status === 'starting')) await this.launcher.launch(entry);
    if (!this.data.initialized) return this.chooseInitialSession();
    const selected = this.data.selected && this.data.entries[this.data.selected];
    if (selected?.status === 'stopped' && await resumable(selected)) await this.start(randomUUID(), this.data.selected);
  }

  async chooseInitialSession() {
    const existing = this.entries().find((e) => e.status === 'ready');
    if (existing) {
      this.data.selected = existing.handle;
      this.data.initialized = true;
      await this.save();
      return;
    }
    const saved = this.entries().filter((e) => e.status === 'stopped').sort((a, b) => (b.updated || 0) - (a.updated || 0))[0];
    await this.start(randomUUID(), saved?.handle);
  }

  async select(handle) {
    await this.reconcile();
    if (handle !== null && this.data.entries[handle]?.status !== 'ready') throw fail(409, 'That session is not ready.');
    this.data.selected = handle;
    if (handle) this.data.entries[handle].viewed = this.now();
    await this.save();
    return { ok: true, selected: handle };
  }

  async close(handle, body) {
    await this.reconcile();
    const entry = this.data.entries[handle];
    if (!entry?.managed || !entry.compatible) throw fail(409, 'Only compatible sessions created by this host can be closed here.');
    if (entry.instanceId !== body.instanceId || entry.sessionId !== body.sessionId) throw fail(409, 'The session changed. Review it before closing.');
    if (entry.status === 'closed' || entry.status === 'closing') return { ok: true, status: entry.status };
    if (!['ready', 'close-error'].includes(entry.status)) throw fail(409, 'That session is unavailable. Open its terminal to inspect it.');
    entry.status = 'closing'; entry.closeIntent = { at: this.now(), sessionId: body.sessionId }; delete entry.error;
    await this.save();
    await this.requestClose(entry);
    return { ok: true, status: 'closing' };
  }

  async forget(handle) {
    await this.reconcile();
    const entry = this.data.entries[handle];
    if (!entry || !['failed', 'stopped'].includes(entry.status)) throw fail(409, 'Only stopped sessions can be dismissed.');
    entry.status = 'forgotten';
    if (this.data.selected === handle) this.data.selected = this.chooseRemaining(handle);
    await this.save(); return { ok: true };
  }

  async snapshot() {
    await this.reconcile();
    return { selected: this.data.selected, sessions: this.entries().filter(active).map(publicEntry),
      stopped: await Promise.all(this.entries().filter((e) => ['stopped', 'failed'].includes(e.status)).map(async (e) => ({ ...publicEntry(e), restorable: Boolean(await resumable(e)) }))) };
  }

  async selection() {
    // Reconciliation can change the selection when a worker finishes closing.
    await this.reconcile();
    const entry = this.data.selected && this.data.entries[this.data.selected];
    return entry && { ...entry };
  }

  async target(handle) {
    await this.reconcile();
    const entry = this.data.entries[handle];
    if (!entry || entry.status !== 'ready') throw fail(410, 'That session is not available. Choose another session or restore it.');
    return { ...entry };
  }

  async prepareStop() {
    await this.reconcile();
    if (this.entries().some((e) => e.managed && active(e))) throw fail(409, 'Close managed sessions before stopping Pi Voice.');
    this.stopping = true;
  }
}
