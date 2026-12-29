import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createApiServer, readJSON, fail } from '../transport.mjs';
import { stateDir, loadToken, protocolVersion, validId } from '../config.mjs';
import { openRegistry } from './registry.mjs';
import { atomicJSON } from '../storage.mjs';
import { createLauncher } from './launcher.mjs';
import { createWorkerClient } from './worker-client.mjs';
import { createSessionManager } from './session-manager.mjs';

const workerRoutes = new Set(['GET /api/activity', 'GET /api/models', 'POST /api/model', 'POST /api/thinking', 'POST /api/compact', 'POST /api/prompt', 'POST /api/abort', 'POST /api/awake', 'POST /api/listen', 'POST /api/listen/cancel']);

async function sessionAction(manager, path, handle, body, send) {
  if (typeof body !== 'object' || body === null) throw fail(400, 'Expected an action.');
  switch (path) {
    case '/api/session/spawn': send(202, await manager.spawn(body.id, handle)); return;
    case '/api/session/select':
      checkSelection(body.handle);
      send(200, await manager.select(body.handle)); return;
    case '/api/session/restore': send(202, await manager.restore(body.id, body.handle)); return;
    case '/api/session/forget': send(200, await manager.forget(body.handle)); return;
    case '/api/session/close': send(202, await manager.close(handle, body)); return;
    default: throw fail(404, 'Unknown session action.');
  }
}

function checkSelection(handle) {
  if (handle !== null && !validId(handle)) throw fail(400, 'A valid session handle is required.');
}

async function forwardWorker({ manager, client }, handle, req, res) {
  if (!handle) throw fail(400, 'Select a session before sending commands.');
  const entry = await manager.target(handle);
  if (req.headers['x-pi-voice-instance'] !== entry.instanceId) throw fail(409, 'Pi restarted. Review the conversation before retrying.');
  await client.forward(entry, req, res);
}

async function selectedWorker(manager, selected, handle) {
  if (!selected) return;
  try { return await manager.target(selected); }
  catch (error) { if (handle || error.status !== 410) throw error; }
}

async function sendState(host, handle, send) {
  const { registry, manager, client, version } = host;
  const selected = handle || registry.data.selected;
  const entry = await selectedWorker(manager, selected, handle);
  if (!entry) {
    const current = registry.data.entries[selected];
    send(200, { empty: true, title: 'Pi Voice', messages: [], voiceVersion: version,
      sessionId: '', selected, status: current?.status || 'empty', error: current?.error || host.startupError });
  } else {
    const state = await client.request(entry, 'state');
    if (selected === registry.data.selected) host.startupError = undefined;
    send(200, { ...state, handle: entry.handle, instanceId: entry.instanceId });
  }
}

async function sendSessions(host, send) {
  const snapshot = await host.manager.snapshot();
  if (snapshot.sessions.some((item) => item.handle === snapshot.selected && item.status === 'ready')) host.startupError = undefined;
  send(200, { ...snapshot, protocolVersion, startupError: host.startupError });
}

async function route(host, { req, res, path, send }) {
  if (!await host.published) throw fail(503, 'Pi Voice could not initialize its storage.');
  const handle = req.headers['x-pi-voice-session'];
  if (handle !== undefined && !validId(handle)) throw fail(400, 'Invalid session handle.');
  const key = `${req.method} ${path}`;
  if (workerRoutes.has(key)) return forwardWorker(host, handle, req, res);
  if (req.method === 'POST' && path.startsWith('/api/session/')) {
    return sessionAction(host.manager, path, handle, await readJSON(req), send);
  }
  return hostAction(host, key, handle, send);
}

async function hostAction(host, key, handle, send) {
  switch (key) {
    case 'GET /api/health':
      send(200, { role: 'host', protocolVersion, pid: process.pid, instanceId: host.instanceId });
      return;
    case 'GET /api/sessions': return sendSessions(host, send);
    case 'GET /api/state': return sendState(host, handle, send);
    case 'POST /api/host/stop':
      await host.manager.prepareStop();
      send(202, { ok: true });
      setImmediate(() => { void host.stop(); });
      return;
    default: throw fail(404, 'Not found.');
  }
}

export async function createHost({ directory = stateDir, port = 8865, interval = 1500, launcher = createLauncher(), managerOptions = {} } = {}) {
  const token = await loadToken(directory);
  const registry = await openRegistry(directory);
  const client = createWorkerClient(directory, token);
  const manager = createSessionManager({ directory, registry, launcher, client, ...managerOptions });
  const instanceId = randomUUID();
  const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  let stopping = false;
  let timer;
  let finish;
  let publish;
  const published = new Promise((resolve) => { publish = resolve; });
  const closed = new Promise((resolve) => { finish = resolve; });
  const host = { manager, registry, client, version, instanceId, published, stop };
  const server = await createApiServer({ token, port: registry.data.port || port, fallbackPorts: !registry.data.port && port !== 0, serveAssets: true,
    handle: (request) => route(host, request),
  });
  async function stop() {
    if (stopping) return closed;
    stopping = true;
    clearTimeout(timer);
    await server.close();
    await ready.catch(() => {});
    await manager.reconcile().catch(() => {});
    await rm(join(directory, 'host-endpoint.json'), { force: true });
    finish();
  }
  try {
    registry.data.port = Number(new URL(server.origin).port);
    await registry.save();
    await atomicJSON(join(directory, 'host-endpoint.json'), { role: 'host', protocolVersion, pid: process.pid, instanceId, origin: server.origin });
  } catch (error) { publish(false); await server.close(); throw error; }
  const ready = manager.initialize().catch((error) => { host.startupError = error.message; });
  publish(true); // Port and endpoint are durable; initialization is first in the manager queue.
  async function tick() {
    await manager.reconcile().catch((error) => { host.startupError = error.message; });
    if (!stopping) timer = setTimeout(tick, interval);
  }
  void ready.then(() => { if (!stopping) timer = setTimeout(tick, interval); });
  return { origin: server.origin, url: server.url, manager, ready, closed, close: stop };
}
