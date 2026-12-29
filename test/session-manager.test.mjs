import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createSessionManager } from '../host/session-manager.mjs';
import { openRegistry } from '../host/registry.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-voice-manager-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let registry = await openRegistry(directory);
  registry.data.initialized = true; await registry.save();
  let now = Date.now();
  let calls = 0;
  const live = [];
  const panes = new Set();
  const alive = new Set();
  const launcher = { present: async (e) => panes.has(e.handle), launch: async (e) => { calls++; panes.add(e.handle); } };
  const client = { request: async () => ({ ok: true }) };
  const options = () => ({ directory, registry, launcher, client, cwd: directory, discover: async () => live, isAlive: async (pid) => alive.has(pid), now: () => now });
  let manager = createSessionManager(options());
  return { directory, live, panes, alive, launcher, client, get calls() { return calls; }, get registry() { return registry; },
    get manager() { return manager; }, advance: (ms) => { now += ms; },
    async restart() { registry = await openRegistry(directory); manager = createSessionManager(options()); await manager.initialize(); },
    publish(handle, pid = 9001) {
      const e = registry.data.entries[handle]; alive.add(pid);
      live.push({ handle, pid, instanceId: e.instanceId, protocolVersion: 1, sessionId: `conversation-${handle}`, cwd: directory, title: 'Worker', managed: true });
    },
  };
}

test('capacity reservations are serialized across different operations, including unpublished live panes', async (t) => {
  const h = await fixture(t);
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => h.manager.spawn(randomUUID())));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 4);
  assert.equal(h.calls, 4);
  h.advance(50000);
  assert.equal((await h.manager.snapshot()).sessions.every((e) => e.status === 'unavailable'), true);
  await assert.rejects(h.manager.spawn(randomUUID()), { status: 409 });
});

test('durable launch reservation recovers after a host crash before launch and reuses existing panes', async (t) => {
  const h = await fixture(t);
  const id = randomUUID();
  h.launcher.launch = async () => { throw new Error('simulated host death'); };
  h.launcher.present = async () => true; // Outcome uncertain, retain reservation.
  await assert.rejects(h.manager.spawn(id), { status: 502 });
  const saved = Object.values(h.registry.data.entries)[0];
  let actual = 0;
  h.launcher.present = async (e) => h.panes.has(e.handle);
  h.launcher.launch = async (e) => { if (!h.panes.has(e.handle)) { actual++; h.panes.add(e.handle); } };
  await h.restart();
  assert.equal(actual, 1);
  await h.restart();
  assert.equal(actual, 1);
  assert.equal((await h.manager.spawn(id)).handle, saved.handle);
});

test('a crash during the very first launch retains the selected session on restart', async (t) => {
  const h = await fixture(t);
  h.registry.data.initialized = false;
  const launch = h.launcher.launch;
  h.launcher.launch = async (entry) => {
    await launch(entry);
    throw new Error('lost tmux acknowledgement');
  };
  await assert.rejects(h.manager.initialize(), { status: 502 });
  const [handle] = h.panes;
  h.publish(handle);
  await h.restart();
  const snapshot = await h.manager.snapshot();
  assert.equal(snapshot.selected, handle);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(h.calls, 1);
});

test('a late worker publication clears its startup error and shows the latest recorded activity time', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.advance(50000);
  assert.match((await h.manager.snapshot()).sessions[0].error, /in time/);
  h.publish(handle);
  await mkdir(join(h.directory, 'running'));
  const updated = Date.now() + 51000;
  await writeFile(join(h.directory, 'running', '9001.json'), JSON.stringify({ ...h.live[0], updated }));
  const entry = (await h.manager.snapshot()).sessions[0];
  assert.equal(entry.status, 'ready');
  assert.equal(entry.error, undefined);
  assert.equal(entry.updated, updated);
});

test('a close that timed out while the host was down requires an explicit retry', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  const entry = (await h.manager.snapshot()).sessions[0];
  let requests = 0;
  h.client.request = async () => { requests++; };
  await h.manager.close(handle, entry);
  h.advance(14999);
  await h.manager.reconcile();
  assert.equal(requests, 2, 'The same worker can receive a retry before the deadline');
  h.advance(1);
  await h.restart();
  assert.equal((await h.manager.snapshot()).sessions[0].status, 'close-error');
  assert.equal(requests, 2, 'An expired intent must not shut down a live task');
  await h.manager.close(handle, entry);
  assert.equal(requests, 3);
});

test('close intent survives endpoint disappearance and host restart; timeout never pretends exit', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  const entry = (await h.manager.snapshot()).sessions[0];
  await h.manager.close(handle, entry);
  h.live.length = 0; // Worker closes HTTP before the process has exited.
  assert.equal((await h.manager.snapshot()).sessions[0].status, 'closing');
  await h.restart();
  h.advance(20000);
  assert.equal((await h.manager.snapshot()).sessions[0].status, 'close-error');
  h.panes.clear(); h.alive.clear();
  assert.deepEqual((await h.manager.snapshot()).sessions, []);
  assert.equal(h.registry.data.entries[handle].status, 'closed');
  await h.restart();
  assert.equal(h.registry.data.entries[handle].status, 'closed');
});

test('external workers cannot grant themselves managed ownership and multiple external sessions are unambiguous', async (t) => {
  const h = await fixture(t);
  for (const pid of [101, 102]) {
    h.alive.add(pid);
    h.live.push({ pid, handle: `external-${pid}`, instanceId: randomUUID(), protocolVersion: 1, sessionId: `conversation-${pid}`, managed: true, cwd: h.directory });
  }
  const state = await h.manager.snapshot();
  assert.equal(state.sessions.length, 2);
  for (const entry of state.sessions) {
    assert.equal(entry.capabilities.close, false);
    await h.manager.select(entry.handle);
    await assert.rejects(h.manager.close(entry.handle, entry), { status: 409 });
  }
  assert.equal(h.calls, 0);
});

test('a changed conversation during close is never shut down by a retried old close intent', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID()); h.publish(handle);
  const entry = (await h.manager.snapshot()).sessions[0];
  let shutdowns = 0; h.client.request = async () => { shutdowns++; };
  await h.manager.close(handle, entry);
  h.live[0].sessionId = 'replacement-conversation';
  const current = (await h.manager.snapshot()).sessions[0];
  assert.equal(current.status, 'close-error');
  assert.equal(shutdowns, 1);
  await assert.rejects(h.manager.close(handle, entry), { status: 409 });
});

test('a later crash cannot turn a refused close into dismissal of the replacement conversation', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  await h.manager.close(handle, h.live[0]);
  h.live[0].sessionId = 'replacement';
  const sessionFile = join(h.directory, 'replacement.jsonl');
  await writeFile(sessionFile, '{}\n');
  await mkdir(join(h.directory, 'running'));
  await writeFile(join(h.directory, 'running', '9001.json'), JSON.stringify({ ...h.live[0], sessionFile }));
  assert.equal((await h.manager.snapshot()).sessions[0].status, 'close-error');
  h.live.length = 0;
  h.panes.clear();
  h.alive.clear();
  await h.restart();
  const { stopped } = await h.manager.snapshot();
  assert.deepEqual(stopped.map((e) => [e.handle, e.sessionId, e.restorable]), [[handle, 'replacement', true]]);
  await h.manager.restore(randomUUID(), handle);
  assert.equal(h.calls, 2);
  assert.equal(h.registry.data.entries[handle].sessionFile, sessionFile);
});

test('restore reserves a saved conversation and rejects overlapping restores; failed launch retains history', async (t) => {
  const h = await fixture(t);
  const file = join(h.directory, 'saved.jsonl'); await writeFile(file, '{}\n');
  const handle = randomUUID();
  h.registry.data.entries[handle] = { handle, cwd: h.directory, sessionFile: file, status: 'stopped' };
  const results = await Promise.allSettled([h.manager.restore(randomUUID(), handle), h.manager.restore(randomUUID(), handle)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(h.calls, 1);
  assert.equal(h.registry.data.entries[handle].sessionFile, file);
  h.panes.clear(); h.advance(50000); await h.manager.reconcile();
  assert.equal(h.registry.data.entries[handle].status, 'failed');
  await h.manager.restore(randomUUID(), handle);
  assert.equal(h.calls, 2);
});

test('service stop and New are serialized, and operation IDs do not consult object prototypes', async (t) => {
  const h = await fixture(t);
  assert.ok((await h.manager.spawn('constructor')).handle);
  h.panes.clear(); h.advance(50000); await h.manager.reconcile();
  await h.manager.prepareStop();
  await assert.rejects(h.manager.spawn(randomUUID()), { status: 503 });
});

test('restore requires an explicit valid handle and never falls through to New', async (t) => {
  const h = await fixture(t);
  for (const handle of [undefined, null, '', [], 'bad/handle']) {
    await assert.rejects(h.manager.restore(randomUUID(), handle), { status: 400 });
  }
  assert.equal(h.calls, 0);
  assert.equal(Object.keys(h.registry.data.operations).length, 0);
});

test('a conversation change invalidates recovery metadata until its own running record arrives', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID()); h.publish(handle);
  const file = join(h.directory, 'old.jsonl'); await writeFile(file, '{}\n');
  await mkdir(join(h.directory, 'running'));
  const record = { ...h.live[0], sessionFile: file, identity: 'old-identity' };
  await writeFile(join(h.directory, 'running', '9001.json'), JSON.stringify(record));
  await h.manager.reconcile();
  assert.equal(h.registry.data.entries[handle].sessionFile, file);
  h.live[0].sessionId = 'replacement-conversation';
  await h.manager.reconcile();
  assert.equal(h.registry.data.entries[handle].sessionFile, undefined);
  h.live.length = 0; h.panes.clear(); h.alive.clear();
  const stopped = (await h.manager.snapshot()).stopped.find((e) => e.handle === handle);
  assert.equal(stopped.restorable, false, 'The old history must never be restored as the replacement conversation');
});

test('failed durable writes stop lifecycle actions until recovery, before launching or closing a worker', async (t) => {
  for (const action of ['spawn', 'close']) {
    const h = await fixture(t);
    const { handle } = await h.manager.spawn(randomUUID()); h.publish(handle);
    const entry = (await h.manager.snapshot()).sessions[0];
    let shutdowns = 0; h.client.request = async () => { shutdowns++; };
    const calls = h.calls;
    h.registry.save = async () => { throw new Error('disk full'); };
    const id = randomUUID();
    await assert.rejects(action === 'spawn' ? h.manager.spawn(id) : h.manager.close(handle, entry));
    await assert.rejects(h.manager.reconcile(), { status: 503 });
    await assert.rejects(h.manager.spawn(id), { status: 503 });
    assert.equal(h.calls, calls);
    assert.equal(shutdowns, 0);
    await h.restart();
    assert.equal((await h.manager.snapshot()).sessions.length, 1);
    assert.equal(h.registry.data.entries[handle].status, 'ready');
  }
});

test('dismissing a failed selection picks a ready worker and survives a restart', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  const failed = randomUUID();
  h.registry.data.entries[failed] = { handle: failed, status: 'failed' };
  h.registry.data.selected = failed;
  await assert.rejects(h.manager.forget(handle), { status: 409 });
  assert.deepEqual(await h.manager.forget(failed), { ok: true });
  await h.restart();
  const snapshot = await h.manager.snapshot();
  assert.equal(snapshot.selected, handle);
  assert.deepEqual(snapshot.stopped, []);
});

test('restart refuses malformed host metadata, ownership, close intents and operation references', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  const entry = h.registry.data.entries[handle];
  for (const [override, message] of [
    [{ port: 65536 }, /Unsupported/],
    [{ selected: randomUUID() }, /Unsupported/],
    [{ entries: { [handle]: { ...entry, terminal: 'other' } } }, /lifecycle/],
    [{ entries: { [handle]: { ...entry, status: 'closing' } } }, /lifecycle/],
    [{ entries: { [handle]: { ...entry, handle: randomUUID() } } }, /lifecycle/],
    [{ operations: { [randomUUID()]: { kind: 'new:', handle: randomUUID() } } }, /operation/],
  ]) {
    await writeFile(join(h.directory, 'host-state.json'), JSON.stringify({ ...h.registry.data, ...override }));
    await assert.rejects(openRegistry(h.directory), message);
  }
});

test('incomplete worker identities stay incompatible even when the remaining fields match', async (t) => {
  const h = await fixture(t);
  const worker = { handle: randomUUID(), instanceId: randomUUID(), protocolVersion: 1, sessionId: 'external' };
  h.live.push({ ...worker, pid: 7101, handle: '' }, { ...worker, pid: 7102, instanceId: '' },
    { ...worker, pid: 7103, protocolVersion: 0 });
  const { sessions } = await h.manager.snapshot();
  assert.deepEqual(sessions.map(({ handle, status }) => [handle, status]), [
    ['legacy-7101', 'incompatible'], ['legacy-7102', 'incompatible'], ['legacy-7103', 'incompatible'],
  ]);
});

test('a different worker cannot claim a managed handle or revive a closed session', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  const original = h.live[0];
  h.live[0] = { ...original, instanceId: randomUUID() };
  const pending = (await h.manager.snapshot()).sessions[0];
  assert.equal(pending.status, 'starting');
  assert.equal(pending.instanceId, original.instanceId);
  h.live[0] = original;
  await h.manager.close(handle, original);
  h.live.length = 0;
  h.alive.clear();
  h.panes.clear();
  assert.deepEqual((await h.manager.snapshot()).sessions, []);
  h.live.push(original);
  assert.deepEqual((await h.manager.snapshot()).sessions, []);
});

test('closing the selected worker falls back only to a worker still ready after the same scan', async (t) => {
  const h = await fixture(t);
  const handles = [];
  for (const pid of [3101, 3102, 3103]) {
    const { handle } = await h.manager.spawn(randomUUID());
    h.publish(handle, pid);
    handles.push(handle);
  }
  await h.manager.select(handles[1]);
  await h.manager.select(handles[0]);
  await h.manager.close(handles[0], h.live[0]);
  h.live.splice(0, 2);
  h.alive.delete(3101);
  h.alive.delete(3102);
  h.panes.delete(handles[0]);
  h.panes.delete(handles[1]);
  const snapshot = await h.manager.snapshot();
  assert.equal(snapshot.selected, handles[2]);
  assert.equal(snapshot.stopped[0].handle, handles[1]);
  await h.restart();
  assert.equal((await h.manager.snapshot()).selected, handles[2]);
});

test('the last running record can make a stopped worker restorable between host polls', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  await h.manager.select(handle);
  const sessionFile = join(h.directory, 'just-saved.jsonl');
  await writeFile(sessionFile, '{}\n');
  await mkdir(join(h.directory, 'running'));
  await writeFile(join(h.directory, 'running', '9001.json'), JSON.stringify({ ...h.live[0], sessionFile }));
  h.live.length = 0;
  h.panes.clear();
  h.alive.clear();
  const snapshot = await h.manager.snapshot();
  assert.equal(snapshot.stopped.length, 1);
  assert.equal(snapshot.stopped[0].restorable, true);
  await h.restart();
  assert.equal(h.calls, 2);
  assert.equal(h.registry.data.entries[handle].sessionFile, sessionFile);
});

for (const closing of [false, true]) {
  test(`a terminal conversation saved after the last host poll survives a crash${closing ? ' during Close' : ''}`, async (t) => {
    const h = await fixture(t);
    const { handle } = await h.manager.spawn(randomUUID());
    h.publish(handle);
    const oldFile = join(h.directory, 'previous.jsonl');
    const newFile = join(h.directory, 'latest.jsonl');
    await writeFile(oldFile, '{}\n');
    await writeFile(newFile, '{}\n');
    await mkdir(join(h.directory, 'running'));
    const path = join(h.directory, 'running', '9001.json');
    const now = Date.now();
    await writeFile(path, JSON.stringify({ ...h.live[0], sessionFile: oldFile, updated: now }));
    await h.manager.select(handle);
    if (closing) await h.manager.close(handle, h.live[0]);
    // The host never sees the replacement via discovery, only its final save.
    h.advance(2000);
    await writeFile(path, JSON.stringify({ ...h.live[0], sessionId: 'newer-session', title: 'Latest', sessionFile: newFile, updated: now + 1000 }));
    h.live.length = 0;
    h.panes.clear();
    h.alive.clear();
    const { stopped } = await h.manager.snapshot();
    assert.deepEqual(stopped.map((e) => [e.handle, e.sessionId, e.title, e.restorable]), [[handle, 'newer-session', 'Latest', true]]);
    await h.restart();
    if (closing) await h.manager.restore(randomUUID(), handle);
    assert.equal(h.calls, 2);
    assert.equal(h.registry.data.entries[handle].sessionFile, newFile);
  });
}

test('only newer evidence for the same handle can supersede an intentional Close', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  await h.manager.reconcile();
  h.advance(1000);
  await h.manager.close(handle, h.live[0]);
  const closedAt = h.registry.data.entries[handle].closeIntent.at;
  const sessionFile = join(h.directory, 'another.jsonl');
  await writeFile(sessionFile, '{}\n');
  await mkdir(join(h.directory, 'running'));
  const other = { ...h.live[0], sessionId: 'other-conversation', updated: closedAt + 1, sessionFile };
  h.live.length = 0;
  h.panes.clear();
  h.alive.clear();
  for (const change of [{ updated: closedAt }, { handle: randomUUID() }, { sessionId: 'bad/id' }, { updated: 'unknown' }]) {
    await writeFile(join(h.directory, 'running', '9001.json'), JSON.stringify({ ...other, ...change }));
    assert.deepEqual((await h.manager.snapshot()).stopped, []);
  }
  await writeFile(join(h.directory, 'running', '9001.json'), JSON.stringify({ ...other, sessionId: 'next' }));
  assert.equal((await h.manager.snapshot()).stopped[0]?.sessionId, 'next');
});

test('a later worker that reused a closed PID can still be recovered', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  await h.manager.close(handle, h.live[0]);
  h.live.length = 0;
  h.panes.clear();
  h.alive.clear();
  await h.manager.reconcile();
  const sessionFile = join(h.directory, 'another.jsonl');
  await writeFile(sessionFile, '{}\n');
  await mkdir(join(h.directory, 'running'));
  const other = { pid: 9001, instanceId: randomUUID(), sessionId: 'later-conversation', cwd: h.directory, sessionFile };
  await writeFile(join(h.directory, 'running', '9001.json'), JSON.stringify(other));
  const snapshot = await h.manager.snapshot();
  assert.equal(snapshot.stopped.length, 1);
  assert.equal(snapshot.stopped[0].sessionId, other.sessionId);
  assert.equal(snapshot.stopped[0].managed, false);
  assert.equal(h.registry.data.entries[handle].status, 'closed');
});

test('a malformed path in a saved record does not break the rest of the session list', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  const stopped = randomUUID();
  h.registry.data.entries[stopped] = { handle: stopped, status: 'stopped', cwd: h.directory, sessionFile: 42 };
  const snapshot = await h.manager.snapshot();
  assert.equal(snapshot.sessions[0].handle, handle);
  assert.equal(snapshot.stopped[0].restorable, false);
  await assert.rejects(h.manager.restore(randomUUID(), stopped), { status: 409 });
});

test('legacy records respect a closed conversation while unrelated PIDs remain restorable', async (t) => {
  const h = await fixture(t);
  const { handle } = await h.manager.spawn(randomUUID());
  h.publish(handle);
  const { sessionId } = h.live[0];
  await h.manager.close(handle, h.live[0]);
  h.live.length = 0;
  h.panes.clear();
  h.alive.clear();
  await mkdir(join(h.directory, 'running'));
  for (const pid of [9001, 9002]) {
    const sessionFile = join(h.directory, pid + '.jsonl');
    await writeFile(sessionFile, '{}\n');
    const legacy = { pid, cwd: h.directory, sessionFile, sessionId: pid === 9001 ? sessionId : 'unrelated' };
    await writeFile(join(h.directory, 'running', pid + '.json'), JSON.stringify(legacy));
  }
  const { stopped } = await h.manager.snapshot();
  assert.deepEqual(stopped.map((item) => item.sessionId), ['unrelated']);
  assert.equal(stopped[0].restorable, true);
});

test('an older running record cannot replace the last known save of a stopped session', async (t) => {
  const h = await fixture(t);
  const handle = randomUUID();
  const entry = { handle, pid: 9001, sessionId: 'current', instanceId: randomUUID(), cwd: h.directory,
    sessionFile: join(h.directory, 'current.jsonl'), updated: 500, status: 'stopped' };
  h.registry.data.entries[handle] = entry;
  await writeFile(entry.sessionFile, '{}\n');
  await mkdir(join(h.directory, 'running'));
  await writeFile(join(h.directory, 'running', '9001.json'), JSON.stringify({ ...entry, updated: 100 }));
  const { stopped } = await h.manager.snapshot();
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].updated, 500);
});
