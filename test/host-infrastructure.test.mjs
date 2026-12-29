import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicJSON } from '../storage.mjs';
import { createWorkerClient } from '../host/worker-client.mjs';
import { createLauncher } from '../host/launcher.mjs';

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-voice-infrastructure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('failed record serialization preserves the durable record and removes its temporary file', async (t) => {
  const root = await directory(t);
  const file = join(root, 'state.json');
  await atomicJSON(file, { version: 1 });
  const cycle = {}; cycle.self = cycle;
  await assert.rejects(atomicJSON(file, cycle), TypeError);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1 });
  assert.deepEqual(await readdir(root), ['state.json']);
});

async function testWorker(t, handle) {
  const root = await directory(t);
  const worker = http.createServer(handle);
  await new Promise((resolve) => worker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { worker.close(resolve); worker.closeAllConnections(); }));
  const token = 'a'.repeat(64);
  const entry = { pid: 123, instanceId: 'instance-test' };
  await atomicJSON(join(root, 'endpoints', '123.json'), { ...entry, token, origin: `http://127.0.0.1:${worker.address().port}` });
  return { client: createWorkerClient(root, token), entry };
}

test('a request cancelled while waiting for a worker is never forwarded afterward', async (t) => {
  let forwarded = 0;
  const { client, entry } = await testWorker(t, (_req, res) => { forwarded++; res.end(); });
  const req = new PassThrough();
  Object.assign(req, { url: '/api/listen', method: 'POST', headers: {}, aborted: true });
  req.end();
  const res = new PassThrough(); res.writeHead = () => {};
  const closed = once(res, 'close'); res.destroy(); await closed;
  await client.forward(entry, req, res);
  assert.equal(forwarded, 0, 'A cancelled recording must not activate the microphone later');
});

test('unexpected tmux probe errors are not evidence that a session exited', async (t) => {
  const root = await directory(t);
  const tmux = join(root, 'tmux');
  const entry = { terminal: 'pi-voice-12345678' };
  await writeFile(tmux, '#!/bin/sh\nexit 2\n', { mode: 0o700 });
  const launcher = createLauncher({ tmux });
  await assert.rejects(launcher.present(entry), { code: 2 });
  await writeFile(tmux, '#!/bin/sh\nexit 1\n');
  assert.equal(await launcher.present(entry), false);
  await writeFile(tmux, '#!/bin/sh\nexit 0\n');
  assert.equal(await launcher.present(entry), true);
});

test('disconnecting an active forwarded recording closes its worker request', { timeout: 5000 }, async (t) => {
  const root = await directory(t);
  let started, cancelled;
  const listening = new Promise((resolve) => { started = resolve; });
  const stopped = new Promise((resolve) => { cancelled = resolve; });
  const worker = http.createServer((_req, res) => {
    res.once('close', cancelled);
    started(); // Keep speech pending until its caller disconnects.
  });
  const token = 'b'.repeat(64);
  const entry = { pid: 456, instanceId: 'recording-worker' };
  const client = createWorkerClient(root, token);
  const host = http.createServer((req, res) => { void client.forward(entry, req, res).catch(() => res.destroy()); });
  for (const server of [worker, host]) {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  }
  await atomicJSON(join(root, 'endpoints', '456.json'), { ...entry, token, origin: `http://127.0.0.1:${worker.address().port}` });
  const controller = new AbortController();
  const response = fetch(`http://127.0.0.1:${host.address().port}/api/listen`, { method: 'POST', signal: controller.signal });
  await listening;
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await stopped;
});

test('launch forwards the saved session and agent directory only to a new terminal', async (t) => {
  const root = await directory(t);
  const tmux = join(root, 'tmux');
  const log = join(root, 'arguments');
  await writeFile(tmux, `#!/bin/sh
if [ "$3" = has-session ]; then test -f "$LOG"; exit $?; fi
printf '%s\\n' "$@" >> "$LOG"
`, { mode: 0o700 });
  const launcher = createLauncher({ tmux, pi: '/pi', env: { LOG: log, PI_CODING_AGENT_DIR: '/my agent' } });
  const entry = { terminal: 'pi-voice-12345678', cwd: root, handle: 'managed', instanceId: 'instance', sessionFile: '/saved session.jsonl' };
  await launcher.launch(entry);
  await launcher.launch(entry);
  const args = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(args.filter((arg) => arg === 'new-session').length, 1);
  assert.deepEqual(args.slice(-9), ['-e', 'PI_VOICE_MANAGED_ID=managed', '-e', 'PI_VOICE_INSTANCE_ID=instance',
    '-e', 'PI_CODING_AGENT_DIR=/my agent', '/pi', '--session', entry.sessionFile]);
});

test('a malformed or misidentified state is a worker failure, while a terminal session switch is valid', async (t) => {
  let state;
  const { client, entry } = await testWorker(t, (_req, res) => res.end(JSON.stringify(state)));
  Object.assign(entry, { handle: 'worker-handle', sessionId: 'old-session' });
  const next = { ...entry, sessionId: 'next-session', messages: [{ role: 'user', imageCount: 1 }, { role: 'assistant', text: 'Ready' }] };
  for (const change of [{ pid: 321 }, { handle: 'wrong-worker' }, { instanceId: 'restarted' },
    { sessionId: null }, { sessionId: '' }, { messages: {} }, { messages: [null] }, { messages: [{ role: 'user' }] },
    { messages: [{ role: 'user', text: 42, imageCount: 1 }] }, { messages: [{ role: 'tool', text: 'raw' }] }]) {
    state = { ...next, ...change };
    await assert.rejects(client.request(entry, 'state'), { status: 502 });
  }
  state = next;
  assert.deepEqual(await client.request(entry, 'state'), next);
});

test('a lost worker response is distinguishable from a host failure or a rejected command', async (t) => {
  const { client, entry } = await testWorker(t, (req, res) => {
    if (req.url === '/api/empty') return res.end('null');
    if (req.url === '/api/list') return res.end('[]');
    if (req.url === '/api/text') return res.end('"unexpected"');
    if (req.url === '/api/state') return res.destroy();
    if (req.url === '/api/partial') return res.end('{"text":"private reply');
    res.writeHead(409);
    res.end(JSON.stringify({ error: 'Conversation changed' }));
  });
  await assert.rejects(client.request(entry, 'session/close', {}), { status: 409, message: 'Conversation changed' });
  for (const path of ['state', 'partial', 'empty', 'list', 'text']) {
    await assert.rejects(client.request(entry, path), { status: 502, message: /^Pi stopped responding\./ });
  }
});
