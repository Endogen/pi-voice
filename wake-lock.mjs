import { mkdir, readFile, writeFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

function commandFailure(command, error, stderr) {
  if (error?.code === 'ENOENT') return new Error(`${command} is not installed.`);
  const reason = stderr || error?.message || 'Android refused the request';
  return new Error(`${command} failed: ${reason.trim()}`);
}

function runTermux(command) {
  const executable = join(process.env.PREFIX || '/data/data/com.termux/files/usr', 'bin', command);
  return new Promise((resolve, reject) => {
    execFile(executable, [], { timeout: 4000, maxBuffer: 8192 }, (error, _stdout, stderr) => {
      if (!error && !/error|exception|denied|not found/i.test(stderr)) return resolve();
      reject(commandFailure(command, error, stderr));
    });
  });
}
function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
export async function processIdentity(pid) {
  try {
    const text = await readFile(`/proc/${pid}/stat`, 'utf8');
    const start = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
    const boot = await readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '');
    return `${boot.trim()}:${start}`;
  } catch { return null; }
}

async function staleGuard(guard, alive) {
  const owner = Number(await readFile(join(guard, 'owner'), 'utf8').catch(() => ''));
  if (owner) return !alive(owner);
  const info = await stat(guard).catch(() => null);
  return info && Date.now() - info.mtimeMs > 15000;
}

async function acquireGuard(guard, pid, alive) {
  const deadline = Date.now() + 7000;
  for (;;) {
    try {
      await mkdir(guard, { mode: 0o700 });
      try { await writeFile(join(guard, 'owner'), String(pid), { mode: 0o600 }); }
      catch (problem) { await rm(guard, { recursive: true, force: true }); throw problem; }
      return;
    } catch (problem) {
      if (problem.code !== 'EEXIST') throw problem;
      if (await staleGuard(guard, alive)) {
        await rm(guard, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error('Stay-awake management is busy. Try again.');
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
}

async function liveLease(file, owner, alive, identity) {
  const lease = await readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  if (!lease || !alive(owner)) return false;
  const current = await identity(owner);
  return !lease.identity || !current || lease.identity === current;
}

async function hasOtherSessions({ directory, pid, alive, identity }) {
  let shared = false;
  for (const name of await readdir(directory)) {
    if (!/^\d+\.json$/.test(name) || name === `${pid}.json`) continue;
    const file = join(directory, name);
    if (await liveLease(file, Number(name.slice(0, -5)), alive, identity)) shared = true;
    else await rm(file, { force: true });
  }
  return shared;
}

async function updateLease({ run, directory, pid, identity }, enabled, shared) {
  const ownFile = join(directory, `${pid}.json`);
  if (!enabled) {
    if (!shared) await run('termux-wake-unlock');
    await rm(ownFile, { force: true });
    return;
  }
  await run('termux-wake-lock');
  try { await writeFile(ownFile, JSON.stringify({ pid, identity: await identity(pid) }), { mode: 0o600 }); }
  catch (problem) {
    if (!shared) await run('termux-wake-unlock').catch(() => {});
    throw problem;
  }
}

async function applyWakeLock(session, state, enabled) {
  const { directory, pid, alive } = session;
  const guard = join(directory, '.guard');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await acquireGuard(guard, pid, alive);
  try {
    const shared = await hasOtherSessions(session);
    await updateLease(session, enabled, shared);
    Object.assign(state, { active: enabled, shared, error: null });
  } finally { await rm(guard, { recursive: true, force: true }); }
}

// Android has ONE wake lock for all of Termux, not one per Pi process. Track
// cooperating Pi Voice sessions so stopping one does not unlock another's CPU.
// A manually acquired Termux lock cannot be distinguished; see README.md.
export function createWakeLock({ directory, pid = process.pid, run = runTermux, alive = processAlive, identity = processIdentity } = {}) {
  const session = { directory, pid, run, alive, identity };
  const state = { active: false, shared: false, error: null };
  const status = () => ({ ...state });
  let queue = Promise.resolve();

  function setEnabled(enabled, { refresh = false } = {}) {
    const result = queue.then(async () => {
      if (enabled === state.active && !(enabled && refresh)) {
        state.error = null;
        return status();
      }
      try {
        await applyWakeLock(session, state, enabled);
        return status();
      } catch (problem) {
        state.error = problem.message;
        throw problem;
      }
    });
    queue = result.catch(() => {});
    return result;
  }
  return { status, setEnabled, close: () => setEnabled(false) };
}
