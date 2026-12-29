import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { termuxSpeech } from '../bridge.mjs';
import { createWakeLock } from '../wake-lock.mjs';

async function termux(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-voice-termux-'));
  const previous = process.env.PREFIX;
  process.env.PREFIX = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PREFIX;
    else process.env.PREFIX = previous;
    await rm(root, { force: true, recursive: true });
  });
  await mkdir(join(root, 'libexec'));
  await mkdir(join(root, 'bin'));
  return root;
}

test('speech command returns the final transcript, including a literal opening brace', async (t) => {
  const binary = join(await termux(t), 'libexec/termux-api');
  await writeFile(binary, '#!/bin/sh\ntest "$1" = SpeechToText || exit 1\necho partial\necho final\n', { mode: 0o700 });
  assert.equal(await termuxSpeech(), 'final');
  await writeFile(binary, '#!/bin/sh\necho "{transcript"\n');
  assert.equal(await termuxSpeech(), '{transcript');
});

test('speech distinguishes service errors, no speech, failure, cancellation and timeout', async (t) => {
  const binary = join(await termux(t), 'libexec/termux-api');
  for (const [command, status, message] of [
    [`echo '{"error":"service refused"}'`, 502, /service refused/],
    ['echo', 422, /No speech/],
    ['echo denied >&2; exit 1', 502, /Android speech failed: denied/],
  ]) {
    await writeFile(binary, '#!/bin/sh\n' + command + '\n', { mode: 0o700 });
    await assert.rejects(termuxSpeech(), { status, message });
  }
  await writeFile(binary, '#!/bin/sh\nexec sleep 3\n');
  await assert.rejects(termuxSpeech({ signal: AbortSignal.abort() }), { status: 409 });
  await assert.rejects(termuxSpeech({ timeout: 50 }), { status: 502, message: /timed out/ });
});

test('wake commands report missing or refused tools and recover with a working pair', async (t) => {
  const root = await termux(t);
  const wake = createWakeLock({ directory: join(root, 'wake') });
  const lock = join(root, 'bin/termux-wake-lock');
  await assert.rejects(wake.setEnabled(true), /not installed/);
  await writeFile(lock, '#!/bin/sh\necho denied >&2\n', { mode: 0o700 });
  await assert.rejects(wake.setEnabled(true), /failed: denied/);
  await writeFile(lock, '#!/bin/sh\nexit 0\n');
  await writeFile(join(root, 'bin/termux-wake-unlock'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  assert.equal((await wake.setEnabled(true)).active, true);
  assert.equal((await wake.close()).active, false);
});

test('only the private tmux socket and a recognized session are attachable', async (t) => {
  const { detectTerminal } = await import('../extension.mjs');
  const tmux = join(await termux(t), 'bin/tmux');
  const pane = { TMUX: '/tmp/pi-voice-native,123,0', TMUX_PANE: '%2' };
  await writeFile(tmux, '#!/bin/sh\ntest "$6" = "%2" || exit 1\necho pi-voice-0123abcd\n', { mode: 0o700 });
  assert.deepEqual(await detectTerminal(pane), { session: 'pi-voice-0123abcd' });
  assert.deepEqual(await detectTerminal({ ...pane, TMUX: '/tmp/default,123,0' }), {});
  await writeFile(tmux, '#!/bin/sh\necho other\n');
  assert.deepEqual(await detectTerminal(pane), {});
});
