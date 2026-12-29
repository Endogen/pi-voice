'use strict';
const $ = (id) => document.getElementById(id);
function setText(id, text) { const node = $(id); if (node.textContent !== text) node.textContent = text; }
const storage = {
  get(key) { try { return localStorage.getItem(`pi-voice-${key}`); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(`pi-voice-${key}`, value); window.PiVoiceAndroid?.setUiPreference?.(key, value); } catch {} },
};
const token = location.hash.slice(1) || storage.get('token') || '';
if (location.hash) {
  storage.set('token', token);
  history.replaceState(null, '', location.pathname);
}
let state;
let connected = false;
let sending = false;
let listening = false;
let recognition;
let listenRequest;
let cancelSpeech = false;
let pendingMessage;
let lastMessages = '';
let lastFocus = '';
let optimisticQuestion;
let preferencesReady = typeof window.PiVoiceAndroid?.setUiPreference !== 'function';
let wakeSynced;
let wakeSyncing = false;
let attachments = [];
let preparingImages = false;
let attachmentButtons = [];
// A transcript waiting to be sent automatically. It is tied to one conversation
// and to the exact text; editing, switching or leaving the app cancels it.
let autoSend;
const autoSendDelay = 2000;
let readingSourceKey;
// The independent host owns the connection; every conversation has an explicit handle.
let pollCount = 0;
let noticeTimer;
let replyBaseline = null;
let reconnectOnFailure = false;
let offline = false;
let activityData;
let activitySupported = true;
let activityPolling = false;
const expandedSteps = new Set();
const dialogs = globalThis.PiVoiceDialogs.create({ element: $, createElement: (tag) => document.createElement(tag) });
function ask(options) {
  cancelAutoSendForDialog();
  return dialogs.ask(options);
}
const sessionsController = globalThis.PiVoiceSessions.create({
  element: $, api, app: () => ({ connected, sending, listening, preparingImages }),
  controls, poll: () => poll(), notice, haptic, confirm: ask, cancelAutoSend,
  currentHandle: () => currentHandle(), sessionStarting: () => sessionStarting(), modelChanging: () => modelChanging() || sessionOptions.busy,
  folder: (path) => folder(path), replyArrived,
  notificationHandled: (...args) => window.PiVoiceAndroid?.notificationHandled?.(...args),
  clearState,
  resetTarget: () => {
    optimisticQuestion = undefined; lastFocus = ''; lastMessages = '';
    resetActivity();
    cancelRecording(); cancelAutoSend(); playback.stop();
  },
});
const { state: sessionState, startNewSession, rememberSelection, finishNotification, openNotificationWhenReady,
  selectTarget, renderSessions, pollSessions } = sessionsController;
// The native shell pads its WebView by the system bars; never pad twice.
document.documentElement?.classList.toggle('native', Boolean(window.PiVoiceAndroid));
const playback = globalThis.PiVoicePlayback.create({
  onState: () => readingControls(),
  onError: (code) => {
    const hints = {
      upgrade: 'Update the Pi Voice app to read replies aloud.',
      unsupported: 'Read aloud is unavailable here. Update the Pi Voice app.',
      language: 'No voice for this language. Check Read-aloud language in Settings and install a matching Android voice.',
      'text-limit': 'This reply is too long to read aloud (maximum 32000 characters).',
      'audio-busy': 'Audio is busy. Stop other playback and try Read aloud again.',
      engine: 'The read-aloud engine chosen in Settings is not installed anymore. Choose another one.',
      interrupted: 'Read aloud stopped.',
    };
    notice(hints[code] || 'Could not read the reply. Check your text-to-speech engine/installed voices and try again.', true);
  },
});
const imageLimits = globalThis.PiVoiceImageLimits;
const sessionStarting = () => state?.newSessionAction?.status === 'starting';
const SpeechRecognition = globalThis.PiVoiceNativeRecognition || window.SpeechRecognition || window.webkitSpeechRecognition;
$('language').value = storage.get('language') || navigator.language || 'en-US';
const speechEngines = globalThis.PiVoiceSpeechEngines.create({
  element: $, createElement: (tag) => document.createElement(tag), bridge: window.PiVoiceAndroid, storage, webSpeech: Boolean(SpeechRecognition),
  changed: () => { if (!listening) $('listening').textContent = speechHint(); controls(); },
});
$('awake').checked = storage.get('awake') !== 'false';
// A new key: the pre-3.0 "autosend" preference stays ignored rather than
// silently switching sending without review back on.
$('auto-send').checked = storage.get('auto-send') === 'true';
$('read-language').value = storage.get('read-language') || navigator.language || 'en-US';
for (const id of ['notify', 'sound', 'haptics']) $(id).checked = storage.get(id) !== 'false';
// Light feedback through Android's haptics (no permission; follows the system
// touch-vibration setting). Older apps fall back to the Vibration API.
function haptic(kind) {
  if (!$('haptics').checked) return;
  const bridge = window.PiVoiceAndroid;
  if (typeof bridge?.haptic === 'function') bridge.haptic(kind);
  else navigator.vibrate?.(kind === 'reject' ? [30, 60, 30] : kind === 'confirm' ? 25 : 10);
}
// A two-note chime, synthesized: no audio file, nothing fetched. Android only
// lets audio start after a tap, so the context is created on the first one.
let audio;
function unlockAudio() {
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!audio && Context) { try { audio = new Context(); } catch {} }
  if (audio?.state === 'suspended') void audio.resume().catch(() => {});
}
function chime() {
  if (!audio || audio.state !== 'running') return;
  const start = audio.currentTime + 0.02;
  for (const [index, frequency] of [659.25, 987.77].entries()) {
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    const at = start + index * 0.13;
    tone.type = 'sine';
    tone.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.12, at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.35);
    tone.connect(gain).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.4);
  }
}
// A reply finished while the app is open. In the background, the app's
// notification takes over (the page is paused there).
function replyArrived() {
  if (document.hidden) return;
  if ($('sound').checked) chime();
  haptic('confirm');
}
const alertsCapable = () => typeof window.PiVoiceAndroid?.setReplyAlerts === 'function';
function alertHint() {
  const bridge = window.PiVoiceAndroid;
  let text = 'Shows a notification when a reply finishes while Pi Voice is in the background. Tap it to open that session.';
  if (!alertsCapable()) text = bridge ? 'Update the Pi Voice app to get reply notifications.' : 'Reply notifications need the Pi Voice app.';
  else if ($('notify').checked && bridge.replyAlertStatus?.() === 'off') text = 'Notifications are blocked. Allow them for Pi Voice in Android’s app settings.';
  setText('notify-status', text);
  $('notify-status').classList.toggle('error', text.startsWith('Notifications are blocked'));
}
// Keep the native receiver's preferences in step with Settings. Android 13+
// asks for permission the first time, or when the user turns notifications on.
function syncAlerts(ask = false) {
  if (alertsCapable()) {
    const first = storage.get('notify-asked') !== 'true';
    window.PiVoiceAndroid.setReplyAlerts($('notify').checked, $('sound').checked, Boolean(ask || first) && $('notify').checked);
    storage.set('notify-asked', 'true');
  }
  alertHint();
}
window.__piVoiceAlerts = alertHint;
// Native preferences survive the one-time move from a worker origin to the
// independent host. The allowlist excludes tokens and session selection.
window.__piVoiceRestorePreferences = (values) => {
  const booleans = ['awake', 'notify', 'sound', 'haptics', 'auto-send'];
  const strings = ['language', 'engine', 'read-language', 'speech-service', 'read-engine'];
  for (const key of [...booleans, ...strings, 'notify-asked', 'terminal-warned']) {
    const value = values?.[key];
    if (typeof value !== 'string' || value.length > 400) continue;
    try { localStorage.setItem(`pi-voice-${key}`, value); } catch {}
    if (booleans.includes(key)) $(key).checked = value === 'true';
    if (['language', 'read-language'].includes(key)) $(key).value = value;
  }
  speechEngines.restore(values || {});
  preferencesReady = true;
  void syncWakeLock();
  syncAlerts(); controls();
};

$('read-language').disabled = !playback.supported;
setText('read-support', playback.supported ? 'Tap the speaker beside Pi’s completed reply to listen. Replies never play automatically.' : playback.needsUpgrade ? 'Update the Pi Voice app to enable Read aloud.' : 'Read aloud needs the Pi Voice app.');
function speechHint() {
  return attachments.length ? 'Review images, then send' : 'Review, then send';
}
function cancelAutoSend(message) {
  if (!autoSend) return;
  clearTimeout(autoSend.timer);
  autoSend = undefined;
  $('auto-send-edit').hidden = true;
  if (message) notice(message);
}
function cancelAutoSendForDialog() {
  // Modal dialogs make the countdown and its Edit button inaccessible.
  cancelAutoSend('Auto-send cancelled. Review the draft, then tap Send.');
}
function draftMatches(entry) {
  return state?.sessionId === entry.sessionId && state?.handle === entry.handle
    && $('draft').value.trim() === entry.text && !attachments.length;
}
function waitToSend(entry, message, delay) {
  if (entry.shown !== message) {
    entry.shown = message;
    notice(message);
  }
  entry.timer = setTimeout(() => autoSendTick(entry), delay);
}
function sendBlocked() {
  return modelChanging() || sessionOptions.busy || sessionStarting() || sending || preparingImages;
}
function autoSendTick(entry) {
  if (autoSend !== entry) return;
  if (!draftMatches(entry)) return cancelAutoSend('Auto-send cancelled. Review the draft, then tap Send.');
  if (entry.provider !== state.modelSelection?.provider) return cancelAutoSend('Auto-send cancelled. Pi changed providers. Review the model before sending.');
  const left = entry.deadline - Date.now();
  if (left > 0) return waitToSend(entry, `Sending in ${Math.ceil(left / 1000)} s… Tap Edit to review first.`, Math.min(250, left));
  if (!sessionReady()) return cancelAutoSend('Not sent: Pi is not connected. Your transcript is in the draft.');
  if (sendBlocked()) {
    const action = pendingAction();
    return waitToSend(entry, `Sending when Pi finishes ${action}… Tap Edit to review first.`, 500);
  }
  autoSend = undefined;
  $('auto-send-edit').hidden = true;
  void send();
}
function pendingAction() {
  return sessionOptions.busy ? 'compacting' : modelChanging() ? 'changing models' : 'the current step';
}
function scheduleAutoSend(text, provider) {
  cancelAutoSend();
  autoSend = { text, provider, sessionId: state.sessionId, handle: state.handle, deadline: Date.now() + autoSendDelay, shown: '' };
  $('auto-send-edit').hidden = false;
  autoSendTick(autoSend);
}

function notice(text, error = false) {
  clearTimeout(noticeTimer);
  setText('notice', text);
  $('notice').classList.toggle('error', error);
  $('notice').hidden = !text;
  // Confirmations fade out; errors stay until the next action replaces them.
  if (text && !error) noticeTimer = setTimeout(() => { if ($('notice').textContent === text) notice(''); }, 6000);
}
const sessionReady = () => connected && !sessionState.switchPending && Boolean(state?.handle) && !state?.empty;
const busyHere = () => Boolean(state?.busy || state?.pending || optimisticQuestion);
const currentHandle = () => state?.handle;
const sessionTarget = () => ({
  key: JSON.stringify([sessionState.selectionVersion, sessionState.targetHandle, state?.instanceId, state?.sessionId]),
  handle: state?.handle, sessionId: state?.sessionId,
});
const modelPicker = globalThis.PiVoiceModelPicker.create({
  element: $, createElement: (tag) => document.createElement(tag), request: api,
  target: sessionTarget,
  state: () => state,
  blockedReason: () => !sessionReady() ? 'Connect a ready Pi session before changing models.'
    : state.modelSwitching ? 'A model change is in progress. Wait for Pi to confirm it.'
      : sessionStarting() || sessionState.spawnRequest ? 'Wait for the new session to be ready.'
        : sessionOptions.busy ? 'Wait for Pi to finish compacting.'
          : busyHere() || sending ? 'Finish or stop the current task before changing models.'
            : listening || preparingImages ? 'Finish recording or preparing images before changing models.' : '',
  changed: controls, refresh: () => poll({ fresh: true }), notify: notice, confirm: ask, hasImages: () => attachments.length > 0,
});
const modelChanging = () => Boolean(state?.modelSwitching || modelPicker.busy);
function modelTarget() {
  const session = sessionTarget();
  const expectedModel = state?.modelSelection;
  return { ...session, expectedModel, key: JSON.stringify([session.key, expectedModel?.provider, expectedModel?.id]) };
}
const sessionOptions = globalThis.PiVoiceSessionOptions.create({
  element: $, createElement: (tag) => document.createElement(tag), request: api,
  target: modelTarget,
  state: () => state, context: () => modelPicker.context,
  // A thinking level applies to Pi's next request, so it may change mid-task.
  thinkingBlocked: () => !sessionReady() ? 'Connect a ready Pi session first.'
    : modelChanging() ? 'Wait for the model change to finish.'
      : sessionStarting() || sessionState.spawnRequest ? 'Wait for the new session to be ready.'
        : sessionOptions.busy ? 'Wait for Pi to finish compacting.' : '',
  compactBlocked: () => !sessionReady() ? 'Connect a ready Pi session first.'
    : modelChanging() ? 'Wait for the model change to finish.'
      : sessionStarting() || sessionState.spawnRequest ? 'Wait for the new session to be ready.'
        : busyHere() || sending ? 'Finish or stop the current task before compacting.' : '',
  changed: controls, refresh: () => poll({ fresh: true }), reloadContext: () => modelPicker.reload(), notify: notice, confirm: ask,
});
const folder = (path) => String(path || '').split('/').filter(Boolean).at(-1) || path || '';
function connectionLabel(working) {
  if (!state?.handle) return 'Connected · No active conversation';
  if (sessionOptions.compacting()) return 'Compacting';
  return working ? 'Working' : 'Ready';
}
function sessionTitle() {
  return state?.title || (state?.sessionName && state.sessionName !== 'Pi session' ? state.sessionName : 'Pi Voice');
}
function header() {
  const working = connected && (busyHere() || sending || modelChanging() || sessionOptions.compacting());
  const dot = $('status-dot');
  dot.classList.toggle('ready', connected && !working);
  dot.classList.toggle('working', working);
  dot.classList.toggle('offline', !connected);
  setText('session-title', sessionTitle());
  if (connected) setText('connection', [connectionLabel(working), folder(state?.cwd)].filter(Boolean).join(' · '));
  sessionBadge();
}
function sessionBadge() {
  const others = sessionState.sessions.filter((item) => item.handle !== currentHandle());
  const fresh = others.some((item) => sessionState.unread.has(item.handle));
  $('sessions-badge').hidden = !others.length;
  setText('sessions-badge', String(sessionState.sessions.length));
  $('sessions-badge').classList.toggle('unread', fresh);
  $('open-sessions').setAttribute('aria-label', `Switch session (${sessionState.sessions.length} running${fresh ? ', new reply' : ''})`);
}
// The Pi Voice app (0.1.4+) can restart Pi from the page, resuming the session.
const canReconnect = () => typeof window.PiVoiceAndroid?.reconnect === 'function';
function reconnect() {
  if (!canReconnect()) return;
  cancelRecording();
  playback.stop();
  notice('Starting Pi and resuming your conversation…');
  window.PiVoiceAndroid.reconnect();
}
function piVersion() {
  if (!state) return '—';
  return state.piVersion || (state.voiceVersion ? 'Unknown' : 'Restart Pi to show');
}
function versions() {
  const page = globalThis.PiVoiceVersion || 'Unknown';
  setText('voice-version', page);
  // Versions describe the connected Pi; backends before 1.8.0 report none.
  setText('pi-version', piVersion());
  const backend = state?.voiceVersion;
  $('version-hint').hidden = !state || backend === page;
  if (state && backend !== page) setText('version-hint', `This Pi still runs ${backend ? `the Pi Voice ${backend}` : 'an older Pi Voice'} backend. Restart Pi after its current task to finish updating.`);
}
function controls() {
  openNotificationWhenReady();
  modelPicker.sync();
  sessionOptions.sync();
  const starting = sessionStarting() || Boolean(sessionState.spawnRequest) || sessionState.switchPending;
  const switching = starting || modelChanging();
  const locked = switching || sending || preparingImages;
  const editingLocked = locked || listening;
  sessionControls(starting, editingLocked);
  draftControls(editingLocked);
  modelControls();
  header();
  versions();
  reconnectControls();
  microphoneControls(locked);
  activityControls();
  renderLatest(state?.messages || []);
  readingControls();
  terminalControls();
}
function sessionControls(starting, editingLocked) {
  $('new-session').disabled = !connected || editingLocked || sessionOptions.busy;
  $('stop-host-section').hidden = !connected || sessionState.sessions.some((item) => item.managed);
  $('sessions-new').disabled = $('new-session').disabled;
  $('new-session').classList.toggle('busy', starting);
  setText('new-session-label', starting ? 'Starting…' : 'New');
}

function draftControls(editingLocked) {
  const hasDraft = Boolean($('draft').value.trim() || attachments.length);
  $('prompt-box').classList.toggle('has-draft', hasDraft);
  $('prompt-box').classList.toggle('listening', listening);
  $('clear').hidden = !hasDraft || listening;
  $('clear').disabled = editingLocked;
  $('draft').readOnly = editingLocked;
  $('draft').placeholder = listening ? 'Listening…' : 'Ask Pi anything…';
  attachmentControls(editingLocked, hasDraft);
}
function attachmentControls(editingLocked, hasDraft) {
  // Compaction pauses sending, not typing, recording or attaching.
  const disabled = editingLocked || !sessionReady();
  const unsupported = attachments.length > 0 && state?.modelSupportsImages === false;
  $('send').disabled = disabled || sessionOptions.busy || unsupported || !hasDraft;
  $('attach').disabled = disabled;
  $('image-input').disabled = disabled;
  for (const button of attachmentButtons) button.disabled = editingLocked;
}
function modelControls() {
  $('open-model').hidden = listening || !sessionReady();
  const chip = sessionOptions.label();
  setText('model-chip-label', chip.name);
  setText('model-chip-level', chip.level);
  $('model-chip-level').hidden = !chip.level;
  $('open-model').setAttribute('aria-label', `Model: ${chip.name}${chip.levelName ? `, thinking level ${chip.levelName}` : ''}`);
}

function reconnectControls() {
  $('reconnect').hidden = !offline || !canReconnect();
  $('restore-banner').hidden = (!connected && !sessionState.notificationTarget) || !sessionState.stopped.length;
  setText('restore-label', `${sessionState.stopped.length} earlier session${sessionState.stopped.length === 1 ? '' : 's'} stopped · Restore`);
}

function microphoneControls(locked) {
  $('listening').classList.toggle('subtle', !listening);
  $('listening').classList.toggle('live', listening);
  const mic = $('microphone');
  mic.disabled = locked || (!sessionReady() && !listening);
  speechEngines.lock(listening);
  $('language').disabled = listening;
  const label = listening ? 'Stop listening' : 'Speak';
  mic.setAttribute('aria-pressed', String(listening));
  $('microphone-label').textContent = label;
  mic.setAttribute('aria-label', label);
  mic.title = label;
  mic.classList.toggle('active', listening);
  if (!listening) setText('listening', speechHint());
}
function canStop() {
  return sessionReady() && !sending && (busyHere() || sessionOptions.compacting());
}
function activityControls() {
  const working = Boolean(connected && (busyHere() || sending || sessionOptions.compacting()));
  $('thinking').hidden = !working;
  setText('thinking-label', activityLabel());
  $('thinking').classList.toggle('waiting', Boolean(state?.activity?.prompt) && !sending);
  $('thinking').classList.toggle('clickable', true);
  $('open-activity').hidden = !sessionReady();
  $('latest-answer').setAttribute('aria-busy', String(working));
  $('abort').hidden = !working;
  $('abort').disabled = !canStop();
}
function activityLabel() {
  if (sending) return 'Sending…';
  if (sessionOptions.compacting()) return 'Compacting the conversation…';
  const { prompt, step } = state?.activity || {};
  if (prompt) return `Waiting for you in Termux${prompt.title ? `: ${prompt.title}` : ''}`;
  if (state?.pending) return 'Follow-up queued';
  return stepLabel(step);
}
function stepLabel(step) {
  const kind = step?.kind;
  if (kind === 'tool') return [step.name, step.summary].filter(Boolean).join(' · ');
  if (kind === 'thinking') return 'Thinking…';
  if (kind === 'text') return 'Writing the reply…';
  return 'Pi is thinking…';
}
const terminalSession = () => {
  const session = activityData?.terminal?.session || state?.terminal?.session || '';
  return /^pi-voice(-[a-f0-9]{8})?$/.test(session) ? session : '';
};
function elapsed(step) {
  const seconds = Math.max(0, ((step.ended || Date.now()) - step.started) / 1000);
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  return `${Math.floor(rounded / 60)}m ${String(rounded % 60).padStart(2, '0')}s`;
}
function stepElement(step) {
  const open = expandedSteps.has(step.id);
  const item = document.createElement('div');
  item.className = `step ${step.kind} ${step.status}${open ? ' open' : ''}`;
  const row = document.createElement('button');
  row.className = 'step-row';
  row.setAttribute('aria-expanded', String(open));
  const icon = document.createElement('span');
  icon.className = 'step-icon';
  icon.textContent = step.status === 'done' ? '✓' : step.status === 'error' ? '!' : '';
  const main = document.createElement('span');
  main.className = 'step-main';
  const name = document.createElement('span');
  name.className = 'step-name';
  name.textContent = { tool: step.name, thinking: 'Thinking', text: 'Writing the reply', prompt: 'Waiting for you in Termux' }[step.kind] || step.kind;
  main.append(name);
  if (step.summary) {
    const summary = document.createElement('span');
    summary.className = 'step-summary';
    summary.textContent = step.summary;
    main.append(summary);
  }
  const time = document.createElement('span');
  time.className = 'step-time';
  time.textContent = elapsed(step);
  row.append(icon, main, time);
  row.addEventListener('click', () => {
    if (expandedSteps.has(step.id)) expandedSteps.delete(step.id);
    else expandedSteps.add(step.id);
    renderActivity();
  });
  item.append(row);
  appendStepDetails(item, step, open);
  return item;
}
function appendStepDetails(item, step, open) {
  // Finished steps stay one line until tapped; running or failed ones show output.
  if (step.kind === 'tool' && step.output && (open || step.status !== 'done')) {
    const output = document.createElement('pre');
    output.className = 'step-output';
    // Collapsed: the last lines only, like a terminal's live tail.
    output.textContent = open ? step.output : step.output.split('\n').slice(-6).join('\n');
    item.append(output);
  } else if (step.kind === 'text' && step.text) {
    const text = document.createElement('div');
    text.className = 'step-text';
    text.textContent = step.text;
    item.append(text);
  }
}
function emptyActivity(text) {
  const empty = document.createElement('p');
  empty.className = 'activity-empty';
  empty.textContent = text;
  return empty;
}
function renderActivity() {
  const body = $('activity-body');
  // Follow new steps like a terminal, unless the user scrolled up to read.
  const following = !(body.scrollHeight - body.scrollTop - body.clientHeight > 48);
  const steps = activityData?.steps || [];
  if (!activitySupported) $('activity-list').replaceChildren(emptyActivity('Restart Pi once to see its live activity here.'));
  else if (!steps.length) $('activity-list').replaceChildren(emptyActivity(busyHere() ? 'Waiting for Pi’s first step…' : 'Nothing is running. The steps of Pi’s next task appear here: tools, their output and the reply being written.'));
  else $('activity-list').replaceChildren(...steps.map(stepElement));
  if (following) body.scrollTop = body.scrollHeight;
  terminalControls();
}
function terminalHint(bridge, session) {
  if (!bridge) return 'Open this page in the Pi Voice app to switch to Pi’s terminal.';
  if (typeof bridge.openTerminal !== 'function') return 'Update the Pi Voice app to open Pi’s terminal from here.';
  if (session) return 'Opens this Pi’s live terminal in Termux. To leave it running, press Ctrl+B then D. Ctrl+C or Ctrl+D would stop Pi.';
  if (!state?.voiceVersion) return 'Restart Pi after its current task to identify this session’s terminal.';
  return 'The app could not identify this session’s terminal. It will keep checking; you can also open Termux manually.';
}
function terminalReady(bridge, session) {
  return connected && !sessionState.switchPending && session && typeof bridge?.openTerminal === 'function';
}
function terminalControls() {
  const session = terminalSession();
  const bridge = window.PiVoiceAndroid;
  $('open-terminal').hidden = !bridge;
  $('open-terminal').disabled = !terminalReady(bridge, session);
  setText('terminal-hint', terminalHint(bridge, session));
}
async function openTerminal() {
  const session = terminalSession();
  const bridge = window.PiVoiceAndroid;
  if (terminalReady(bridge, session)) {
    if (storage.get('terminal-warned') !== 'true') {
      if (!await ask({ title: 'Open Pi’s terminal?', message: 'Termux will show Pi’s live terminal. Keys go straight to Pi: Ctrl+C or Ctrl+D would stop it. Press Ctrl+B then D to leave it running.', confirm: 'Open terminal' })) return;
      if (terminalSession() !== session || !terminalReady(bridge, session)) return;
      storage.set('terminal-warned', 'true');
    }
    cancelRecording();
    playback.stop();
    bridge.openTerminal(session);
  }
}
function resetActivity() {
  activityData = undefined;
  activitySupported = true;
  expandedSteps.clear();
  if ($('activity-dialog').open) renderActivity();
}
const activityTarget = () => JSON.stringify([sessionTarget().key, state?.runId]);
async function pollActivity() {
  if (activityPolling || !sessionReady()) return;
  activityPolling = true;
  const requested = activityTarget();
  try {
    const next = await api('activity');
    if (requested !== activityTarget()) return;
    activitySupported = true;
    activityData = next;
  } catch (error) {
    if (requested !== activityTarget()) return;
    if ([404, 501].includes(error.status)) { activitySupported = false; activityData = undefined; }
  } finally {
    activityPolling = false;
    if ($('activity-dialog').open) renderActivity();
  }
}
function finishedReply(answer) {
  return !answer?.stopReason && Boolean(answer?.text?.trim());
}
function readingTarget() {
  if (!state || sessionState.switchPending || busyHere() || sending || sessionStarting()) return;
  const { question, answer } = latestExchange(state.messages || []);
  if (!finishedReply(answer)) return;
  return { text: answer.text, key: JSON.stringify([sessionTarget().key, question, answer]) };
}
function readingControls() {
  const target = readingTarget();
  if (playback.active && (!target || target.key !== readingSourceKey || listening)) playback.stop();
  if (!playback.active) readingSourceKey = undefined;
  setReadingButton(playback.active, !target && !playback.active);
}
function setReadingButton(active, hidden) {
  $('read-aloud').hidden = hidden;
  $('read-aloud').disabled = !playback.supported || listening || hidden;
  $('read-aloud').setAttribute('aria-pressed', String(active));
  $('read-aloud').setAttribute('aria-label', active ? 'Stop reading Pi’s reply' : 'Read Pi’s latest reply aloud');
  const label = active ? 'Stop reading' : 'Read aloud';
  $('read-aloud').title = label;
  $('read-aloud').classList.toggle('active', active);
  setText('read-label', label);
}
function readReply() {
  if (playback.active) { playback.stop(); return; }
  const target = readingTarget();
  if (!target || listening || document.hidden) return;
  readingSourceKey = target.key;
  playback.speak(globalThis.PiVoiceMarkdown.speechText(target.text), $('read-language').value.trim(), speechEngines.voice);
}
function imageSupportError() {
  if (!state?.imageAttachments) return 'Restart Pi once to enable image attachments, then refresh this page.';
  if (!state.modelSupportsImages) return 'The connected model does not support images. Select a vision-capable model in Pi first.';
}
function setAttachments(next) {
  attachments = next;
  pendingMessage = undefined;
  attachmentButtons = [];
  $('attachments').replaceChildren(...attachments.map((item) => {
    const card = document.createElement('div');
    card.className = 'attachment';
    const image = document.createElement('img');
    image.src = item.preview;
    image.alt = item.name;
    const name = document.createElement('span');
    name.className = 'attachment-name';
    name.textContent = item.name;
    const remove = document.createElement('button');
    remove.className = 'attachment-remove quiet';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${item.name}`);
    remove.addEventListener('click', () => {
      if (sending || listening || preparingImages || sessionStarting() || modelChanging()) return;
      setAttachments(attachments.filter((other) => other !== item));
      controls();
    });
    attachmentButtons.push(remove);
    card.append(image, name, remove);
    return card;
  }));
  $('attachments').hidden = !attachments.length;
  $('image-hint').hidden = !attachments.length;
}
function drawImage(bitmap, canvas) {
  if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > imageLimits.maxPixels) throw new Error('Image is too large to process safely (maximum 40 megapixels).');
  const scale = Math.min(1, imageLimits.maxEdge / Math.max(bitmap.width, bitmap.height));
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Image processing is unavailable. Update Android System WebView.');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
}

async function encodeImage(canvas, file) {
  // Re-encoding strips original metadata and keeps uploads small. Transparent
  // pixels become white; JPEG/PNG/WebP inputs all use JPEG on the wire.
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  if (!blob || blob.type !== 'image/jpeg') throw new Error('Could not prepare this image. Try a smaller file.');
  if (blob.size > imageLimits.maxImageBytes) throw new Error('Prepared image exceeds 3 MiB. Crop it or choose a smaller image.');
  const preview = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read this image. Try selecting it again.'));
    reader.readAsDataURL(blob);
  });
  if (typeof preview !== 'string' || !preview.startsWith('data:image/jpeg;base64,')) throw new Error('Could not encode this image.');
  return { name: String(file.name || 'Image').slice(0, 120), size: blob.size, mimeType: 'image/jpeg', data: preview.slice(preview.indexOf(',') + 1), preview };
}

async function prepareImage(file) {
  let bitmap;
  try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { throw new Error(`Could not decode ${file.name || 'image'}. Choose a valid JPEG, PNG or WebP.`); }
  const canvas = document.createElement('canvas');
  try {
    drawImage(bitmap, canvas);
    return await encodeImage(canvas, file);
  } finally { bitmap.close(); canvas.width = 0; canvas.height = 0; }
}
function inputBlocked() {
  return !connected || sending || preparingImages || sessionStarting() || modelChanging();
}

function checkFiles(files) {
  const unsupported = imageSupportError();
  if (unsupported) return unsupported;
  if (files.length + attachments.length > imageLimits.maxCount) return 'Attach at most 4 images per message.';
  if (files.some((file) => !['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || !file.size || file.size > imageLimits.maxOriginalBytes)) {
    return 'Choose JPEG, PNG or WebP files up to 15 MiB each. SVG, GIF and HEIC are not supported.';
  }
}

async function prepareImages(files) {
  const ready = [];
  let total = attachments.reduce((sum, image) => sum + image.size, 0);
  for (const file of files) {
    const image = await prepareImage(file);
    total += image.size;
    if (total > imageLimits.maxTotalBytes) throw new Error('Prepared images exceed 8 MiB total. Attach fewer or smaller images.');
    ready.push(image);
  }
  return ready;
}

function attachPreparedImages(sessionId, ready) {
  if (sessionId !== state?.sessionId) throw new Error('Pi switched sessions while images were preparing. Review the session and select them again.');
  setAttachments([...attachments, ...ready]);
  notice(`${attachments.length} image${attachments.length === 1 ? '' : 's'} attached. Add a question by typing or speaking, then tap Send.`);
}

async function addImages(selection) {
  if (inputBlocked() || listening) return;
  const files = Array.from(selection || []);
  if (!files.length) return;
  const problem = checkFiles(files);
  if (problem) { notice(problem, true); return; }
  const sessionId = state.sessionId;
  preparingImages = true;
  controls();
  notice('Preparing image previews…');
  try {
    attachPreparedImages(sessionId, await prepareImages(files));
  } catch (error) { notice(error.message, true); }
  finally { preparingImages = false; controls(); }
}
function requestHeaders(handle, body) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body) headers['Content-Type'] = 'application/json';
  if (handle) {
    const target = state?.handle === handle ? state : sessionState.sessions.find((item) => item.handle === handle);
    headers['X-Pi-Voice-Session'] = String(handle);
    headers['X-Pi-Voice-Instance'] = target?.instanceId || '';
  }
  return headers;
}

async function api(path, { method = 'GET', body, signal, handle = sessionState.targetHandle } = {}) {
  const response = await fetch(`/api/${path}`, {
    method, signal: signal || (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined), cache: 'no-store',
    headers: requestHeaders(handle, body),
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return result;
}
function renderBody(element, text, markdown, prefix = '') {
  element.className = `${prefix}message-body plain-text`;
  if (markdown) {
    try {
      element.innerHTML = globalThis.PiVoiceMarkdown.render(text);
      element.className = `${prefix}message-body markdown-body`;
      return;
    } catch { /* Keep replies visible even if rendering fails. */ }
  }
  element.textContent = text;
}
function latestExchange(messages) {
  let questionIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') { questionIndex = i; break; }
  }
  const question = messages[questionIndex];
  const answer = messages.slice(questionIndex + 1).filter((message) => message.role === 'assistant').at(-1);
  return { question, answer };
}
function displayQuestion(message) {
  if (!message) return '';
  const count = message.imageCount || 0;
  return [message.text, count ? `[${count} image${count === 1 ? '' : 's'} attached]` : ''].filter(Boolean).join('\n');
}
function displayAnswer(message, active = false) {
  if (!message) return '';
  if (active && message.stopReason) return [message.text, 'Pi reported an interrupted reply and is still working. Check Activity for progress.'].filter(Boolean).join('\n\n');
  const failure = message.stopReason === 'error' ? `Pi could not finish this reply: ${message.error || 'The model request failed.'}\n\nCheck the connection and Activity, then send a message to continue when ready.`
    : message.stopReason === 'aborted' ? 'This task was stopped before it finished. Review Activity before continuing.' : '';
  return [message.text, failure].filter(Boolean).join('\n\n');
}
function emptyHostMessage({ status, error } = {}) {
  if (error) return error;
  if (status === 'starting') return 'Starting Pi…';
  if (status === 'closing') return 'Closing the conversation…';
  return 'Start a new session or restore one from Sessions.';
}
function emptyAnswer(busy, question) {
  if (state?.empty || (!state && connected)) return emptyHostMessage(state);
  if (busy) return 'Working on your request… Tap the line above to watch live.';
  return question ? 'No reply yet. Ask Pi to continue, or send your next question.' : 'Tap the microphone or type a question below.';
}
function renderLatest(messages) {
  const { question, answer } = latestExchange(messages);
  const waiting = Boolean(optimisticQuestion);
  const questionText = displayQuestion(optimisticQuestion || question);
  const busy = connected && (busyHere() || sending);
  const answerText = waiting ? '' : displayAnswer(answer, busy);
  const placeholder = answerText ? '' : emptyAnswer(busy, questionText);
  renderExchange({ questionText, answerText, placeholder, busy });
}
function renderExchange({ questionText, answerText, placeholder, busy }) {
  const key = JSON.stringify([questionText, answerText, placeholder]);
  if (key === lastFocus) return;
  lastFocus = key;
  $('question-card').hidden = !questionText;
  setText('latest-question', questionText);
  const pane = $('latest-answer');
  // Leave the DOM and scroll position untouched on ordinary, unchanged polls.
  if (pane.dataset.content !== answerText || pane.dataset.question !== questionText || !answerText) {
    if (answerText) renderBody(pane, answerText, true, 'answer-pane ');
    else {
      pane.className = `answer-pane empty-answer${busy || questionText ? '' : ' idle-empty'}`;
      pane.textContent = placeholder;
    }
    pane.dataset.content = answerText;
    pane.dataset.question = questionText;
    pane.scrollTop = 0;
  }
}
function showWakeStatus(status) {
  if (!status) return;
  setText('wake-status', status.error || (status.active ? 'Stay awake is on while this voice session runs.' : status.shared ? 'Off for this session; other Pi sessions may still keep Termux awake.' : 'Stay awake is off. Android may suspend Termux.'));
}
function wakeTarget() {
  return JSON.stringify([state?.handle, state?.instanceId, state?.sessionId, $('awake').checked]);
}
async function syncWakeLock() {
  if (!preferencesReady || !sessionReady() || wakeSyncing) return;
  const target = wakeTarget();
  if (target === wakeSynced) return;
  wakeSynced = target;
  wakeSyncing = true;
  $('awake').disabled = true;
  let status;
  try {
    const result = await api('awake', { method: 'POST', body: { enabled: $('awake').checked } });
    status = result.wakeLock;
  } catch (error) {
    status = { error: [404, 501].includes(error.status) ? 'Restart Pi once to enable automatic stay-awake controls.' : `Stay-awake request failed: ${error.message}` };
  } finally {
    wakeSyncing = false;
    $('awake').disabled = false;
  }
  if (target === wakeTarget()) showWakeStatus(status);
  else void syncWakeLock();
}
function renderMessages(messages) {
  const key = JSON.stringify(messages);
  if (key === lastMessages) return;
  lastMessages = key;
  // Pi stores messages oldest-first. Reverse a copy for display, never the session data.
  // Do not force-scroll: new replies must not pull the user away from older messages.
  $('messages').replaceChildren(...[...messages].reverse().map((message) => {
    const article = document.createElement('article');
    article.className = `message ${message.role === 'user' ? 'user' : 'assistant'}`;
    const name = document.createElement('strong');
    name.className = 'message-role';
    name.textContent = message.role === 'user' ? 'You' : 'Pi';
    const text = document.createElement('div');
    renderBody(text, message.role === 'user' ? displayQuestion(message) : displayAnswer(message), message.role === 'assistant');
    article.append(name, text);
    return article;
  }));
}
function clearState() {
  state = undefined;
  setText('session', 'No active conversation');
  setText('directory', '');
  setText('model', '');
}
function unavailableWorker(message) {
  if (!connected) void pollSessions();
  connected = true;
  offline = false;
  reconnectOnFailure = false;
  sessionState.switchPending = false;
  $('connection').classList.toggle('disconnected', false);
  if (!sessionState.spawnRequest) notice(message, true);
}
const poll = globalThis.PiVoicePolling.create({
  capture: () => ({ handle: sessionState.targetHandle, version: sessionState.selectionVersion }),
  isCurrent: (capture) => capture.version === sessionState.selectionVersion,
  load: (capture) => api('state', { handle: capture.handle }),
  apply(next) {
    if (sessionState.notificationTarget?.started && (next.handle !== sessionState.notificationTarget.handle || (sessionState.notificationTarget.sessionId && next.sessionId !== sessionState.notificationTarget.sessionId))) {
      return unavailableWorker('That notification belongs to a different conversation. Open Sessions to find or restore the original.');
    }
    if (!sessionState.targetHandle && next.handle) sessionState.targetHandle = next.handle;
    const userSwitch = sessionState.switchPending;
    sessionState.switchPending = false;
    const wasConnected = connected;
    const changed = state && (state.sessionId !== next.sessionId || state.instanceId !== next.instanceId);
    const newRun = state && state.runId !== next.runId;
    const replaced = changed && !state.empty && !userSwitch;
    // A terminal follow-up can overtake our question between polls. The preview
    // only fills the gap until Pi's history advances.
    const latest = latestExchange(next.messages);
    if (optimisticQuestion && (changed || JSON.stringify(latest) !== optimisticQuestion.baseline)) optimisticQuestion = undefined;
    // A reply counts once the session is idle again with a different answer
    // than when it was last idle. Pi may store the final message while still
    // busy, so consecutive polls are not compared. Switches only set a baseline.
    const lastReply = latest.answer;
    const answer = finishedReply(lastReply) ? lastReply.id : null;
    const sameSession = state && !changed && !userSwitch && state.handle === next.handle;
    const idle = !next.busy && !next.pending;
    const replied = Boolean(sameSession && idle && answer && answer !== replyBaseline);
    if (!sameSession || idle) replyBaseline = answer;
    state = next;
    connected = true;
    offline = false;
    if (replied) replyArrived();
    reconnectOnFailure = false;
    sessionsController.viewed(next, replyBaseline);
    $('session').textContent = next.empty ? 'No active conversation' : `${next.sessionName} · ${next.sessionId.slice(0, 8)}`;
    $('directory').textContent = next.cwd || '';
    $('model').textContent = next.model || '';
    $('connection').classList.toggle('disconnected', false);
    if (!wakeSyncing && next.wakeLock) showWakeStatus(next.wakeLock);
    void syncWakeLock();
    if (changed || newRun) resetActivity();
    if (changed) {
      // Do not automatically send a recording into a newly selected session.
      cancelRecording();
      cancelAutoSend();
      if (replaced) notice('Pi switched sessions. Review the connected session before sending.', true);
    } else if (!wasConnected) {
      notice('Connected. Ready when you are.');
      void pollSessions();
    }
    if ($('history-dialog').open) renderMessages(next.messages);
    if (sessionState.notificationTarget?.started) {
      rememberSelection(next.handle);
      notice('');
      return true;
    }
  },
  failed(error, capture) {
    // Losing a worker leaves the independent host available for recovery.
    if ([410, 502].includes(error.status)) {
      if (sessionState.notificationTarget?.started) {
        return unavailableWorker('The notified conversation is unavailable. Open Sessions to restore it or start a new one.');
      }
      const message = 'That session is unavailable. Choose another session or Restore.';
      if (capture.handle) {
        selectTarget(undefined);
        notice(message, true);
        return true;
      }
      clearState();
      return unavailableWorker(message);
    }
    connected = false;
    offline = true;
    setText('connection', 'Disconnected');
    $('connection').classList.toggle('disconnected', true);
    if (error.status !== 401) wakeSynced = undefined;
    if (sessionState.notificationTarget) {
      reconnectOnFailure = false;
      notice(error.status === 401 ? error.message : error.status ? 'Could not open the notified conversation. Try again or open Sessions.' : error.message || 'Could not reach the notified conversation. Try again or open Sessions.', true);
    } else if (error.status === 401) notice(error.message, true);
    else if (reconnectOnFailure && canReconnect()) { reconnectOnFailure = false; reconnect(); }
    else notice(canReconnect() ? 'Pi isn’t running. Tap Reconnect to start it and resume your conversation.'
      : window.PiVoiceAndroid ? 'Pi isn’t running. Update the Pi Voice app to reconnect from here, or close the app and tap its icon.'
        : 'Pi is not reachable. Open the Pi Voice app to start it.', true);
  },
  settled(openedNotification) {
    controls();
    if (openedNotification) finishNotification(true);
  },
});
function validateDraft(text) {
  if (attachments.length) {
    const unsupported = imageSupportError();
    if (unsupported) return unsupported;
  }
  if (text.length > 16000) return 'Message is too long (maximum 16000 characters).';
}

function prepareSubmission(text) {
  // Keep the retry ID with the unchanged draft, even if the user checks another session.
  const key = JSON.stringify([state.handle, state.instanceId, state.sessionId, text]);
  if (pendingMessage?.key !== key) {
    pendingMessage = { key, id: crypto.randomUUID() };
    // A retry can already be in history, so never wait for a second copy to appear.
    if (!state.busy) optimisticQuestion = { text, imageCount: attachments.length, baseline: JSON.stringify(latestExchange(state.messages)) };
  }
  const body = { id: pendingMessage.id, text, sessionId: state.sessionId, expectedModel: state.modelSelection };
  if (attachments.length) body.images = attachments.map(({ mimeType, data }) => ({ mimeType, data }));
  return body;
}

function confirmSubmission({ queued }) {
  $('draft').value = '';
  setAttachments([]);
  if (queued) optimisticQuestion = undefined;
  notice(queued ? 'Sent — queued after Pi’s current task.' : 'Sent to Pi.');
  haptic('confirm');
}

async function send() {
  cancelAutoSend();
  const text = $('draft').value.trim();
  if ((!text && !attachments.length) || !sessionReady() || listening || sendBlocked()) return;
  const problem = validateDraft(text);
  if (problem) { notice(problem, true); return; }
  const body = prepareSubmission(text);
  sending = true;
  controls();
  try {
    const result = await api('prompt', { method: 'POST', body });
    confirmSubmission(result);
    await poll();
  } catch (error) {
    optimisticQuestion = undefined;
    notice(`Not confirmed: ${error.message} Your text and images are kept. Check the conversation before retrying.`, true);
    haptic('reject');
  } finally {
    sending = false;
    controls();
  }
}
function appendSpeech(base, text) {
  return [base.trim(), text.trim()].filter(Boolean).join('\n');
}
function cancelRecording() {
  if (!listening) return;
  cancelSpeech = true;
  if (recognition) abortRecognition(recognition);
  // Closing this response cancels only its own server-side recognizer. A
  // session-global cancel could accidentally stop another tab's recording.
  listenRequest?.abort();
}
function abortRecognition({ engine, recording }) {
  // An interrupted service may never deliver its end event.
  finishRecording(recording);
  try { engine.abort(); } catch {}
}
function stopRecognition(current) {
  try { current.engine.stop(); }
  catch {
    if (current.recording.finished) return;
    current.recording.error = true;
    abortRecognition(current);
    notice('Could not stop speech. Review your draft before sending.', true);
  }
}
function acceptTranscript(recording) {
  $('draft').value = appendSpeech(recording.base, recording.transcript);
  controls();
  if ($('auto-send').checked && !attachments.length && !document.hidden && !sheetOpen()) scheduleAutoSend($('draft').value.trim(), recording.provider);
  else notice(attachments.length ? 'Transcript and images ready. Review them, then tap Send.' : 'Transcript ready. Review it, then tap Send to Pi.');
}

function finishRecording(recording) {
  if (recording.finished) return;
  recording.finished = true;
  listening = false;
  recognition = undefined;
  listenRequest = undefined;
  $('listening').textContent = speechHint();
  controls();
  if (cancelSpeech || recording.sessionId !== state?.sessionId) {
    notice('Listening cancelled. Nothing was sent.');
  } else if (!recording.error) {
    if (recording.transcript.trim()) acceptTranscript(recording);
    else notice('No speech detected. Try again.', true);
  }
}

function speechResult(recording, event) {
  if (recording.finished || cancelSpeech) return;
  const final = [];
  const interim = [];
  for (const result of event.results) (result.isFinal ? final : interim).push(result[0].transcript);
  recording.transcript = final.join(' ');
  $('draft').value = appendSpeech(recording.base, [...final, ...interim].join(' '));
}

function speechError(recording, event) {
  if (recording.finished) return;
  recording.error = true;
  const hints = {
    'not-allowed': 'Allow microphone permission for Pi Voice in Android app settings.',
    'audio-capture': 'Microphone unavailable. Close other apps using it.',
    'network': 'Speech service network error. Check internet or try the Termux:API engine.',
    'no-speech': 'No speech detected. Try again.',
    'language-not-supported': 'Try another speech language in settings.',
    'service-not-allowed': 'Speech service is unavailable. Try the Termux:API engine.',
    'service-unavailable': 'The speech service chosen in Settings is not available. Choose another one in Settings.',
    'aborted': 'Listening cancelled.',
  };
  notice(hints[event.error] || `Speech error: ${event.error}. Try the Termux:API engine.`, true);
}

function createRecognition(recording) {
  const engine = new SpeechRecognition();
  engine.service = speechEngines.service;
  engine.lang = $('language').value.trim() || 'en-US';
  engine.continuous = false;
  engine.interimResults = true;
  engine.maxAlternatives = 1;
  engine.onresult = (event) => speechResult(recording, event);
  engine.onerror = (event) => speechError(recording, event);
  engine.onend = () => finishRecording(recording);
  return engine;
}

function browserSpeech(recording) {
  if (!SpeechRecognition) {
    recording.error = true;
    notice('Speech recognition is unavailable. Use the Termux:API engine in Settings or your keyboard’s microphone.', true);
    finishRecording(recording);
    return;
  }
  try {
    recognition = { engine: createRecognition(recording), recording };
    recognition.engine.start();
  } catch (err) {
    recording.error = true;
    notice(`Could not start speech: ${err.message}`, true);
    finishRecording(recording);
  }
}

async function termuxRecording(recording) {
  listenRequest = new AbortController();
  try {
    const result = await api('listen', { method: 'POST', signal: listenRequest.signal });
    recording.transcript = result.text;
  } catch (err) {
    recording.error = true;
    if (err.name !== 'AbortError') notice(err.message, true);
  } finally { finishRecording(recording); }
}

async function startSpeech() {
  if (listening) {
    if (recognition) stopRecognition(recognition);
    else cancelRecording();
    return;
  }
  if (inputBlocked()) return;
  cancelAutoSend();
  playback.stop(); // Never record Pi's own spoken answer into a new prompt.
  const recording = { base: $('draft').value, sessionId: state.sessionId, provider: state.modelSelection?.provider, transcript: '', error: false, finished: false };
  cancelSpeech = false;
  listening = true;
  haptic('toggle');
  $('listening').textContent = $('auto-send').checked && !attachments.length ? 'Listening… Sends when you pause' : 'Listening… Pause when done';
  controls();
  if (speechEngines.mode === 'browser') browserSpeech(recording);
  else await termuxRecording(recording);
}
$('attach').addEventListener('click', () => {
  if (inputBlocked() || listening) return;
  cancelAutoSend('Auto-send cancelled. Images always wait for Send.');
  const unsupported = imageSupportError();
  if (unsupported) notice(unsupported, true);
  else $('image-input').click();
});
$('image-input').addEventListener('change', () => {
  const files = Array.from($('image-input').files || []);
  $('image-input').value = ''; // Picking the same file again must still fire change.
  void addImages(files);
});
$('stop-host').addEventListener('click', async () => {
  if (!await ask({ title: 'Stop the Pi Voice service?', message: 'No session is running. Reconnect starts the service again.', confirm: 'Stop service', danger: true })) return;
  try { await api('host/stop', { method: 'POST', body: {}, handle: null }); connected = false; offline = true; notice('Pi Voice service stopped.'); controls(); }
  catch (error) { notice(error.message, true); }
});
$('new-session').addEventListener('click', () => { void startNewSession(); });
$('microphone').addEventListener('click', () => { void startSpeech(); });
$('read-aloud').addEventListener('click', readReply);
$('read-language').addEventListener('change', () => {
  playback.stop();
  storage.set('read-language', $('read-language').value.trim());
});
$('send').addEventListener('click', () => { void send(); });
$('draft').addEventListener('input', () => { cancelAutoSend('Auto-send cancelled. Tap Send when ready.'); controls(); });
// Tapping into the draft means the user wants to edit it first.
$('draft').addEventListener('pointerdown', () => cancelAutoSend('Auto-send cancelled. Tap Send when ready.'));
$('auto-send-edit').addEventListener('click', () => { cancelAutoSend('Auto-send cancelled. Tap Send when ready.'); $('draft').focus?.(); });
$('clear').addEventListener('click', () => { cancelAutoSend(); $('draft').value = ''; setAttachments([]); controls(); });
async function stopWork() {
  if (!canStop()) return;
  const target = sessionTarget();
  const { runId } = state;
  const current = () => target.key === sessionTarget().key && runId === state?.runId;
  const compacting = sessionOptions.compacting();
  const question = compacting
    ? { title: 'Stop compacting?', message: 'The conversation stays as it was.', confirm: 'Stop', danger: true }
    : { title: 'Stop Pi’s current task?', message: 'Already completed actions cannot be undone.', confirm: 'Stop task', danger: true };
  if (!await ask(question) || !canStop() || !current() || compacting !== sessionOptions.compacting()) return;
  await requestStop(target, runId, current);
}
async function requestStop(target, runId, current) {
  try {
    await api('abort', { method: 'POST', handle: target.handle, body: { sessionId: target.sessionId, runId } });
    if (!current()) return;
    optimisticQuestion = undefined;
    notice('Stop requested.');
    haptic('tap');
    await poll({ fresh: true });
  } catch (err) { if (current()) notice(err.message, true); }
}
$('abort').addEventListener('click', stopWork);
for (const id of ['notify', 'sound', 'haptics']) {
  $(id).addEventListener('change', () => {
    storage.set(id, String($(id).checked));
    if (id === 'haptics' && $(id).checked) haptic('toggle');
    if (id !== 'haptics') syncAlerts(id === 'notify' && $(id).checked);
  });
}
// From a reply notification: show the session it came from.
window.__piVoiceOpenSession = (handle, sessionId = '') => {
  if (typeof handle !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(handle) || typeof sessionId !== 'string' || (sessionId && !/^[a-zA-Z0-9-]{1,128}$/.test(sessionId))) return false;
  if (sessionState.notificationTarget?.handle === handle && sessionState.notificationTarget.sessionId === sessionId) return true;
  sessionState.notificationTarget = { handle, sessionId, started: false };
  reconnectOnFailure = false;
  controls();
  return true; // Accepted, not yet opened: Android waits for notificationHandled.
};
document.addEventListener('pointerdown', unlockAudio, { capture: true });
$('language').addEventListener('change', () => {
  storage.set('language', $('language').value);
  controls();
});
$('auto-send').addEventListener('change', () => {
  storage.set('auto-send', String($('auto-send').checked));
  if (!$('auto-send').checked) cancelAutoSend('Auto-send cancelled. Tap Send when ready.');
});
$('awake').addEventListener('change', () => {
  storage.set('awake', String($('awake').checked));
  wakeSynced = undefined;
  void syncWakeLock();
});
for (const name of ['sessions', 'activity', 'history', 'settings', 'model']) {
  const dialog = $(`${name}-dialog`);
  $(`open-${name}`).addEventListener('click', () => {
    cancelAutoSendForDialog();
    if (name === 'history') renderMessages(state?.messages || []);
    if (name === 'sessions') { renderSessions(); void pollSessions(); }
    if (name === 'activity') { renderActivity(); void pollActivity(); }
    if (name === 'settings') speechEngines.refresh();
    dialog.showModal();
    if (name === 'model') { controls(); void modelPicker.open(); }
  });
  $(`close-${name}`).addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
}
document.addEventListener('visibilitychange', () => {
  // Coming back to a stopped Pi: the native app restarts it once by itself.
  if (!document.hidden) { reconnectOnFailure = true; alertHint(); void poll(); }
  // Never auto-send a recording that was interrupted by switching apps.
  else { cancelRecording(); cancelAutoSend('Auto-send cancelled because you left the app. Tap Send when ready.'); playback.stop(); }
});
window.addEventListener?.('pagehide', () => playback.stop());
// Pull down on the conversation (scrolled to the top) to re-sync with Pi, or
// to restart it when it has stopped. Built in the page: the native shell has
// no AndroidX swipe-refresh widget, and Chrome's own is unavailable here.
const pullThreshold = 64;
const pull = { start: undefined, distance: 0, active: false };
let refreshing = false;
const sheetOpen = () => ['sessions', 'activity', 'history', 'settings', 'model', 'confirm'].some((name) => $(`${name}-dialog`).open);
const atTop = () => !($('latest-answer').scrollTop > 0) && !($('latest-question').scrollTop > 0);
function showPull(distance, settle = false) {
  const indicator = $('pull-indicator');
  indicator.classList.toggle('settle', settle);
  indicator.classList.toggle('ready', distance >= pullThreshold);
  // CSSOM, not a style attribute: the page's CSP blocks inline styles.
  if (!indicator.style) return;
  indicator.style.setProperty('--pull', `${distance}px`);
  indicator.style.setProperty('--pull-opacity', String(Math.min(1, distance / pullThreshold)));
  indicator.style.setProperty('--pull-turn', `${distance * 4}deg`);
}
async function refresh() {
  if (refreshing) return;
  if (!connected && canReconnect()) { showPull(0, true); reconnect(); return; }
  refreshing = true;
  showPull(52, true);
  $('pull-indicator').classList.toggle('refreshing', true);
  const shown = new Promise((resolve) => setTimeout(resolve, 500));
  try {
    await poll();
    await Promise.all([pollSessions(), $('activity-dialog').open ? pollActivity() : undefined, shown]);
  } finally {
    refreshing = false;
    $('pull-indicator').classList.toggle('refreshing', false);
    showPull(0, true);
  }
}
$('exchange').addEventListener('touchstart', (event) => {
  pull.start = undefined;
  if (event.touches.length !== 1 || refreshing || sheetOpen() || !atTop()) return;
  pull.start = { x: event.touches[0].clientX, y: event.touches[0].clientY };
  pull.distance = 0;
  pull.active = false;
}, { passive: true });
$('exchange').addEventListener('touchmove', (event) => {
  if (!pull.start || event.touches.length !== 1) return;
  const dx = event.touches[0].clientX - pull.start.x;
  const dy = event.touches[0].clientY - pull.start.y;
  if (!pull.active) {
    // Leave sideways swipes (code blocks, tables) and upward scrolling alone.
    if (dy < -6 || Math.abs(dx) > 12 && Math.abs(dx) > dy) { pull.start = undefined; return; }
    if (dy < 10) return;
    pull.active = true;
  }
  event.preventDefault();
  const was = pull.distance;
  pull.distance = Math.min(110, Math.max(0, (dy - 10) * 0.5));
  if (was < pullThreshold && pull.distance >= pullThreshold) haptic('tick');
  showPull(pull.distance);
}, { passive: false });
const endPull = () => {
  if (!pull.start) return;
  const go = pull.active && pull.distance >= pullThreshold;
  pull.start = undefined;
  pull.active = false;
  pull.distance = 0;
  if (go) void refresh();
  else showPull(0, true);
};
$('exchange').addEventListener('touchend', endPull);
$('exchange').addEventListener('touchcancel', () => { pull.active = false; endPull(); });
$('thinking').addEventListener('click', () => $('open-activity').click());
$('reconnect').addEventListener('click', reconnect);
$('restore-banner').addEventListener('click', () => $('open-sessions').click());
$('open-terminal').addEventListener('click', () => { void openTerminal(); });
$('sessions-new').addEventListener('click', () => { $('sessions-dialog').close(); void startNewSession(); });
setInterval(() => {
  if (document.hidden) return;
  void poll();
  // Other sessions change less often; check them every few seconds.
  if (sessionState.spawnRequest || $('sessions-dialog').open || ++pollCount % 4 === 0) void pollSessions();
  if ($('activity-dialog').open) void pollActivity();
}, 1500);
setAttachments([]);
// The current APK restores native preferences at onPageFinished before syncing
// notifications. Older APKs have no preference migration callback.
if (preferencesReady) syncAlerts();
void poll();
controls();
