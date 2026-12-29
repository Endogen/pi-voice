import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, writeFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverHost, waitForConnection } from '../native/connection.mjs';
import { discoverConnections } from '../discovery.mjs';
import { enableExternalApps } from '../native/setup.mjs';

async function fixture(t, handler) {
  const directory = await mkdtemp(join(tmpdir(), 'pi-voice-native-'));
  await mkdir(join(directory, 'endpoints'), { mode: 0o700 });
  t.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const token = 'ab'.repeat(32);
  const server = http.createServer((req, res) => {
    calls++;
    if (handler) return handler(req, res);
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ pid: 4567, sessionId: 'native-session' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const endpoint = { pid: 4567, origin, token, url: 'https://example.invalid/do-not-use' };
  const path = join(directory, 'endpoints', '4567.json');
  await writeFile(path, JSON.stringify(endpoint), { mode: 0o600 });
  return { directory, endpoint, path, origin, token, server, calls: () => calls };
}

test('native discovery authenticates, checks PID and reconstructs URL instead of trusting discovery URL', async (t) => {
  const h = await fixture(t);
  const connections = await discoverConnections(h.directory);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].url, `${h.origin}/#${h.token}`);
  assert.equal(await discoverHost(h.directory), undefined, 'A worker is never the app host');
});

test('discovery limits concurrent probes so stale records cannot exhaust the bridge connection cap', async (t) => {
  const h = await fixture(t, (_req, res) => setTimeout(() => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ pid: 4567, sessionId: 'native-session' }));
  }, 75));
  h.server.maxConnections = 24; // Same cap as the actual Pi bridge.
  await Promise.all(Array.from({ length: 40 }, (_, i) => {
    const pid = 4000 + i;
    return writeFile(join(h.directory, 'endpoints', `${pid}.json`), JSON.stringify({ ...h.endpoint, pid }));
  }));
  const connections = await discoverConnections(h.directory);
  assert.equal(connections.length, 1, 'A pile of stale records must not hide the live Pi and cause duplicate startup');
  assert.equal(connections[0].pid, 4567);
});

test('native discovery rejects malformed, non-loopback and mismatched records without deleting them', async (t) => {
  const h = await fixture(t);
  for (const changes of [{ pid: 9999 }, { origin: 'http://localhost:8765' }, { origin: 'http://127.0.0.1:999999' }, { token: 'invalid' }]) {
    await writeFile(h.path, JSON.stringify({ ...h.endpoint, ...changes }));
    assert.deepEqual(await discoverConnections(h.directory), []);
    await access(h.path);
  }
  await writeFile(h.path, '{not-yet-complete');
  assert.deepEqual(await discoverConnections(h.directory), []);
  await access(h.path);
  assert.equal(h.calls(), 0, 'Invalid discovery does not even make a request');
});

test('native discovery ignores stale state PID and never follows redirects with the bearer token', async (t) => {
  const mismatch = await fixture(t, (req, res) => res.end(JSON.stringify({ pid: 9999, sessionId: 'stale' })));
  assert.deepEqual(await discoverConnections(mismatch.directory), []);
  const redirect = await fixture(t, (req, res) => { res.writeHead(302, { Location: `${mismatch.origin}/api/state` }); res.end(); });
  assert.deepEqual(await discoverConnections(redirect.directory), []);
  assert.equal(mismatch.calls(), 1, 'The redirect destination was never fetched');
});

test('native bootstrap only accepts an authenticated, identity-matched host endpoint', async (t) => {
  const h = await fixture(t, (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ role: 'host', protocolVersion: 1, pid: 4567, instanceId: 'host-instance' }));
  });
  const file = join(h.directory, 'host-endpoint.json');
  const endpoint = { role: 'host', protocolVersion: 1, pid: 4567, instanceId: 'host-instance', origin: h.origin };
  await writeFile(join(h.directory, 'token'), h.token);
  await writeFile(file, JSON.stringify(endpoint));
  assert.equal((await waitForConnection({ directory: h.directory, timeout: 1000 })).url, `${h.origin}/#${h.token}`);
  for (const changes of [{ instanceId: 'wrong-instance' }, { protocolVersion: 99 }, { role: 'worker' }, { origin: 'https://evil.example' }]) {
    await writeFile(file, JSON.stringify({ ...endpoint, ...changes }));
    assert.equal(await discoverHost(h.directory), undefined);
  }
  await assert.rejects(waitForConnection({ directory: h.directory, timeout: 30, interval: 1000 }), /host did not become ready/);
});

test('native setup is explicit and preserves unrelated Termux properties and comments', () => {
  const contents = '# leave comments\nextra-keys = test\nallow-external-apps = false\n';
  assert.equal(enableExternalApps(contents), '# leave comments\nextra-keys = test\nallow-external-apps=true\n');
  assert.equal(enableExternalApps('allow-external-apps=true\n'), 'allow-external-apps=true\n');
  const appended = enableExternalApps('# allow-external-apps = false');
  assert.match(appended, /^# allow-external-apps = false\n/);
  assert.match(appended, /\nallow-external-apps=true\n$/);
});

test('Android launcher keeps the original opaque icon separate from the transparent logo', async () => {
  const launcher = await readFile(new URL('../artwork/icon-launcher-512.png', import.meta.url));
  const logo = await readFile(new URL('../public/icon-512.png', import.meta.url));
  for (const image of [launcher, logo]) {
    assert.deepEqual(image.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(image.readUInt32BE(16), 512);
    assert.equal(image.readUInt32BE(20), 512);
  }
  assert.equal(launcher[25], 2, 'The launcher is opaque RGB, not the transparent RGBA logo');
  assert.equal(logo[25], 6, 'The shared logo retains its alpha channel');
  assert.equal(createHash('sha256').update(launcher).digest('hex'), '418a2ac6551f0e466c9a066a8931e1789ccf92056c3e7001de7038dbccef3349', 'Use the exact original 512px export from be008a7');
  const build = await readFile(new URL('../native/build.mjs', import.meta.url), 'utf8');
  assert.ok(build.includes("await copyFile(new URL('../artwork/icon-launcher-512.png', import.meta.url), join(root, 'res/drawable/launcher.png'));"));
  assert.ok(build.includes("await copyFile(new URL('../public/icon-512.png', import.meta.url), join(root, 'res/drawable/icon.png'));"));
  const manifest = await readFile(new URL('../native/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.match(manifest, /<application[^>]*android:icon="@drawable\/launcher"/);
  assert.doesNotMatch(manifest, /<activity[^>]*android:(?:icon|roundIcon)=/, 'The launcher Activity must inherit the application icon');
});

test('native loading panel and Android 12+ splash retain the transparent logo', async () => {
  const source = await readFile(new URL('../native/java/com/pivoice/app/MainActivity.java', import.meta.url), 'utf8');
  assert.match(source, /icon\.setImageResource\(com\.pivoice\.app\.R\.drawable\.icon\)/);
  const styles = await readFile(new URL('../native/res/values/styles.xml', import.meta.url), 'utf8');
  assert.match(styles, /<style name="BaseAppTheme" parent="android:style\/Theme.Material.NoActionBar">/);
  assert.match(styles, /<style name="AppTheme" parent="BaseAppTheme" \/>/);
  assert.doesNotMatch(styles, /windowSplashScreen/, 'API 31 splash attributes must not leak into older Android resources');
  const splash = await readFile(new URL('../native/res/values-v31/styles.xml', import.meta.url), 'utf8');
  assert.match(splash, /<style name="AppTheme" parent="BaseAppTheme">/);
  assert.match(splash, /<item name="android:windowSplashScreenAnimatedIcon">@drawable\/icon<\/item>/, 'Without an override Android would reuse the opaque launcher icon');
});

test('native Android contract has fixed commands, non-exported result receiver and a narrow JS bridge', async () => {
  const source = await readFile(new URL('../native/java/com/pivoice/app/MainActivity.java', import.meta.url), 'utf8');
  const manifest = await readFile(new URL('../native/AndroidManifest.xml', import.meta.url), 'utf8');
  const script = await readFile(new URL('../native/host.sh', import.meta.url), 'utf8');
  const methods = [...source.matchAll(/@JavascriptInterface public \w+ (\w+)/g)].map((match) => match[1]);
  assert.deepEqual(methods, ['setUiPreference', 'speechServices', 'readAloudEngines', 'speakText', 'speakTextWith', 'stopReading', 'startSpeech', 'startSpeechWith', 'stopSpeech', 'abortSpeech', 'haptic', 'setReplyAlerts', 'replyAlertStatus', 'notificationHandled', 'reconnect', 'openTerminal']);
  // Engine IDs from the page are validated and must match an installed service.
  assert.match(source, /EngineChoice\.recognizer\(service\)/);
  assert.match(source, /SpeechEngines\.installedRecognizer\(this, service\) \? SpeechRecognizer\.createSpeechRecognizer\(this, ComponentName\.unflattenFromString\(service\)\)/);
  assert.match(source, /EngineChoice\.validPackage\(engine\) \? engine : null/);
  const receiver = await readFile(new URL('../native/java/com/pivoice/app/ReplyReceiver.java', import.meta.url), 'utf8');
  // Reply alerts: HMAC-verified before anything else, then only in the background.
  assert.match(receiver, /if \(!ReplyAlerts\.verify\(prefs\.getString\(Prefs\.TOKEN, null\)[^\n]+\) return;\s+\/\/[^\n]+\s+if \(MainActivity\.inForeground\(\)/);
  assert.match(receiver, /PendingIntent\.FLAG_IMMUTABLE/);
  assert.match(source, /JSONObject.quote\(handle\)/, 'Notification handles are quoted, never interpreted as script');
  assert.match(source, /key.equals\(Prefs.openKey\(this\)\)/);
  assert.doesNotMatch(source, /cancelAll\(\)/, 'Opening one session must not dismiss other sessions’ replies');
  assert.match(source, /openRequest\.complete\(handle, sessionId\)/, 'Only the matching page acknowledgement consumes a request');
  assert.match(source, /onSaveInstanceState[\s\S]*?state.putString\(EXTRA_HANDLE, openRequest.handle\)/);
  assert.match(source, /if \(state != null\) openRequest.take\([^\n]+\);\s+else takeOpenRequest\(getIntent\(\)\);/, 'Recreation cannot resurrect a consumed launch Intent');
  assert.match(source, /openDeliveryAttempts >= 20/, 'A missing or outdated page hook cannot cause an unbounded retry loop');
  assert.match(source, /intent.removeExtra\(EXTRA_HANDLE\)/, 'Consumed notifications are not replayed on recreation');
  assert.match(source, /JSONObject.quote\(sessionId == null \? "" : sessionId\)/);
  assert.match(receiver, /setData\(android.net.Uri.parse\("pivoice-session:" \+ tag\)\)/, 'PendingIntent identity includes the conversation, not just extras or a hash');
  assert.match(receiver, /putExtra\(MainActivity.EXTRA_SESSION_ID, sessionId\)/);
  assert.equal([...manifest.matchAll(/android:exported="true"/g)].length, 2, 'Only the launcher Activity and the signed reply receiver are exported');
  assert.match(manifest, /<receiver android:name=".ReplyReceiver" android:exported="true" \/>/);
  assert.match(source, /public void reconnect\(\) \{[\s\S]*?if \(!trustedPage\(\) \|\| !resumed \|\| nonce != null\) return;\s+connect\(\);/, 'Reconnect takes no input and never overlaps an attempt');
  // The page may only name a validated native tmux session; the command is fixed.
  assert.match(source, /final String name = TerminalTarget\.session\(session\);\s+if \(name == null\) return;/);
  assert.match(source, /command\(PREFIX \+ "\/bin\/tmux", TerminalTarget\.attachArguments\(name\), null\)/);
  assert.match(source, /attach\.putExtra\("com\.termux\.RUN_COMMAND_BACKGROUND", false\)/);
  assert.match(source, /attach\.putExtra\("com\.termux\.RUN_COMMAND_SESSION_ACTION", "0"\)/, 'Termux action 0 selects the attached Pi; 1 would keep an unrelated tab selected');
  assert.doesNotMatch(source, /RUN_COMMAND_SESSION_ACTION", "1"/);
  assert.match(source, /openTerminal[\s\S]*?trustedPage\(\) \|\| !resumed \|\| !web\.hasWindowFocus\(\)/);
  assert.match(manifest, /android.intent.action.TTS_SERVICE/);
  assert.match(source, /replySpeaker\.shutdown\(\)/);
  assert.match(source, /replySpeaker\.stop\(\);\s+web.onPause\(\)/);
  assert.match(source, /getBundleExtra\("result"\)/, 'Match TermuxConstants, not an invented result key');
  assert.match(source, /RUN_COMMAND_BACKGROUND", true/);
  assert.match(source, /RUN_COMMAND_BACKGROUND_CUSTOM_LOG_LEVEL", "0"/);
  assert.match(source, /FLAG_ONE_SHOT/);
  assert.match(source, /new Intent\(this, ResultReceiver.class\)/);
  assert.match(source, /setWebContentsDebuggingEnabled\(false\)/);
  assert.match(source, /setAllowFileAccess\(false\)/);
  assert.match(source, /onShowFileChooser/);
  assert.match(source, /RequestPolicy\.allows\(origin, request\.getUrl\(\)\.toString\(\), request\.isForMainFrame\(\)\)/, 'Use the executable, tested request boundary for JPEG previews');
  assert.match(source, /onJsConfirm/);
  assert.match(source, /JSONObject.quote\(text/);
  assert.match(manifest, /receiver android:name=".ResultReceiver" android:exported="false"/);
  assert.doesNotMatch(manifest, /android.intent.action.VIEW|BROWSABLE|sharedUserId/);
  assert.match(script, /app-launch.lock/);
  assert.match(script, /flock" -n -E 0/);
});

test('native host reuses a running host and closes cleanly on cancellation', async (t) => {
  const { runNativeHost } = await import('../native/host.mjs');
  const { openRegistry } = await import('../host/registry.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'pi-voice-service-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const registry = await openRegistry(directory);
  registry.data.initialized = true;
  await registry.save();
  const controller = new AbortController();
  const running = runNativeHost({ directory, port: 0, signal: controller.signal });
  try {
    await waitForConnection({ directory, interval: 20, timeout: 5000 });
    assert.deepEqual(await runNativeHost({ directory }), { reused: true });
  } finally { controller.abort(); }
  assert.deepEqual(await running, { reused: false });
  await assert.rejects(access(join(directory, 'host-endpoint.json')), { code: 'ENOENT' });
});

test('native setup inspects by default, backs up once on enable, and reloads settings', async (t) => {
  const { setupNative } = await import('../native/setup.mjs');
  const home = await mkdtemp(join(tmpdir(), 'pi-voice-settings-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const calls = [];
  const options = { home, prefix: home, exec: async (tool) => calls.push(tool), log() {} };
  const path = join(home, '.termux/termux.properties');
  await assert.rejects(setupNative(['--other'], options), /Usage/);
  await setupNative([], options);
  await assert.rejects(access(path), { code: 'ENOENT' });
  await mkdir(join(home, '.termux'));
  const original = 'allow-external-apps=false\n';
  await writeFile(path, original);
  await setupNative(['--enable'], options);
  await setupNative(['--enable'], options);
  assert.equal(await readFile(path, 'utf8'), 'allow-external-apps=true\n');
  const backups = (await readdir(join(home, '.termux'))).filter((file) => file.includes('.before-'));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(join(home, '.termux', backups[0]), 'utf8'), original);
  assert.deepEqual(calls, Array(2).fill(join(home, 'bin/termux-reload-settings')));
});

test('Android keeps a tapped notification until the current request acknowledges the displayed conversation', async () => {
  const sources = new URL('../native/java/com/pivoice/app/', import.meta.url);
  const receiver = await readFile(new URL('ReplyReceiver.java', sources), 'utf8');
  const activity = await readFile(new URL('MainActivity.java', sources), 'utf8');
  assert.equal(receiver.includes('.setAutoCancel(true)'), false, 'A tap can fail to load the requested conversation');
  const acknowledge = activity.slice(activity.indexOf('private void acknowledgeNotification'), activity.indexOf('@JavascriptInterface public void reconnect'));
  assert.match(acknowledge, /String tag = openRequest\.complete\(handle, sessionId\);\s+if \(tag == null\) return;/, 'An older tap cannot retire another notification');
  assert.match(acknowledge, /if \(opened\) \{[^}]*notifications\.cancel\(tag, 0\)/);
});
