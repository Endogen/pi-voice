import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, chmod, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { createVoiceBridge } from './bridge.mjs';
import { createWakeLock, processIdentity } from './wake-lock.mjs';
import { imageLimits } from './image-attachments.mjs';
import { createActivity } from './activity.mjs';
import { sendReplyAlert } from './notify.mjs';
import { writeRecord } from './running.mjs';
import { stateDir, loadToken, protocolVersion, validId } from './config.mjs';
import { atomicJSON } from './storage.mjs';
import { createModelSelection, modelReference } from './models.mjs';
import { fail } from './transport.mjs';
import { createWakeSettings } from './wake-settings.mjs';
export { stateDir } from './config.mjs';

const readVersion = async (file) => {
  const data = JSON.parse(await readFile(file, 'utf8'));
  return typeof data.version === 'string' ? { name: data.name, version: data.version.slice(0, 40) } : {};
};

// Versions shown in Settings. Pi's extension API has no version field: find
// Pi's package.json above the running CLI, else ask its (aliased) package.
export async function detectVersions(cli = process.argv[1]) {
  const voice = await readVersion(new URL('./package.json', import.meta.url)).then((data) => data.version, () => undefined);
  let pi;
  try {
    for (let directory = dirname(await realpath(cli)), i = 0; i < 6 && !pi; directory = dirname(directory), i++) {
      const data = await readVersion(join(directory, 'package.json')).catch(() => ({}));
      if (/pi-coding-agent$/.test(data.name || '')) pi = data.version;
    }
  } catch { /* No CLI path, e.g. a compiled binary. */ }
  if (!pi) pi = await import('@earendil-works/pi-coding-agent').then((module) => String(module.VERSION || '') || undefined, () => undefined);
  return { voice, pi };
}

const tmuxBinary = () => (process.env.PREFIX ? join(process.env.PREFIX, 'bin', 'tmux') : 'tmux');

// Which terminal shows this Pi. Only the native host's private tmux server can
// be attached from the app; its session names are fixed and validated again
// by the native shell before anything runs.
export function detectTerminal(env = process.env) {
  const socket = (env.TMUX || '').split(',')[0];
  if (!socket || socket.split('/').at(-1) !== 'pi-voice-native') return Promise.resolve({});
  return probeTerminal(socket, env.TMUX_PANE);
}

function probeTerminal(socket, pane) {
  return new Promise((resolve) => execFile(tmuxBinary(), ['-S', socket, 'display-message', '-p', ...(pane ? ['-t', pane] : []), '#S'], { timeout: 5000 }, (error, stdout) => {
    const session = String(stdout || '').trim();
    resolve(!error && /^pi-voice(-[a-f0-9]{8})?$/.test(session) ? { session } : {});
  }));
}

// Missing metadata can be a transient tmux failure, not an unmanaged Pi.
// State/summary/activity polls share one non-blocking probe. Retry failures
// after a cooldown; no background timers or repeated commands once identified.
export function createTerminal({ detect = detectTerminal, now = Date.now } = {}) {
  let terminal = {};
  let pending;
  let retryAt = 0;
  return () => {
    if (!terminal.session && !pending && now() >= retryAt) {
      pending = Promise.resolve().then(detect)
        .then((found) => { terminal = found; }, () => {})
        .finally(() => { retryAt = now() + 5000; pending = undefined; });
    }
    return terminal;
  };
}

function textOf(message) {
  if (typeof message.content === 'string') return message.content;
  return (message.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

function firstQuestion(context) {
  for (const entry of context.sessionManager.getBranch()) {
    if (entry.type !== 'message' || entry.message.role !== 'user') continue;
    const text = textOf(entry.message).replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 80);
  }
}

function readMessages(context) {
  const branch = context.sessionManager.getBranch();
  const messages = [];
  // Tool-only turns can outnumber visible messages by a wide margin.
  for (let i = branch.length - 1; i >= 0 && messages.length < 40; i--) {
    const entry = branch[i];
    if (entry.type !== 'message' || !['user', 'assistant'].includes(entry.message.role)) continue;
    const message = publicMessage(entry);
    if (message.text.trim() || message.imageCount || message.stopReason) messages.push(message);
  }
  return messages.reverse();
}

// Never return base64 in the frequently polled state/history response.
function publicMessage({ id, message }) {
  const result = { id, role: message.role, text: textOf(message).slice(-24000) };
  const images = Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image').length : 0;
  if (images) result.imageCount = images;
  if (failedAnswer(message)) {
    result.stopReason = message.stopReason;
    if (message.stopReason === 'error') result.error = String(message.errorMessage || 'The model request failed.').slice(0, 1000);
  }
  return result;
}

function failedAnswer(message) {
  return message.role === 'assistant' && ['error', 'aborted'].includes(message.stopReason);
}

function latestAnswer(ctx) {
  return lastSuccessfulReply(ctx?.sessionManager?.getBranch?.() || []);
}

function lastSuccessfulReply(branch) {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    if (failedAnswer(entry.message)) return;
    if (textOf(entry.message).trim()) return entry;
  }
}

function modelState({ model }, models) {
  const { supported, level, levels } = models.thinking();
  return {
    model: model ? `${model.provider}/${model.id}` : 'No model selected',
    modelSelection: modelReference(model),
    modelSwitchingSupported: models.supported(),
    modelSwitching: models.switching,
    modelName: typeof model?.name === 'string' ? model.name.slice(0, 200) : undefined,
    thinkingSupported: supported, thinkingLevel: level, thinkingLevels: levels,
    imageAttachments: imageLimits,
    modelSupportsImages: Boolean(model?.input?.includes('image')),
  };
}

function busy(ctx) {
  return !ctx.isIdle() || ctx.hasPendingMessages();
}

function compactError(error) {
  return String(error?.message || 'Compaction failed.').slice(0, 300);
}

function compactionFailure(entry, error) {
  return entry.cancelled || /cancel|abort/i.test(error?.message || '') ? 'cancelled' : 'error';
}

function reconnectPort(port) {
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

function reportWakeStatus(ctx, active) {
  if (active) ctx.ui.notify('Termux wake lock requested. Android battery restrictions still apply.', 'info');
  else ctx.ui.notify('Stay awake could not be enabled. Check Android/Termux.', 'warning');
}

export default function installVoiceExtension(pi, { wakeLock = createWakeLock({ directory: join(stateDir, 'wake-lock') }), wakeSettings = createWakeSettings(stateDir), getTerminal = createTerminal(), alert = sendReplyAlert } = {}) {
  const voice = new VoiceExtension(pi, { wakeLock, wakeSettings, getTerminal, alert });
  pi.on('session_start', (event, ctx) => voice.sessionStart(event, ctx));
  pi.on('session_shutdown', (event) => voice.stop(event));
  voice.trackActivity();
  pi.registerCommand('voice-new-session', {
    description: 'Internal Pi Voice new-session control',
    handler: (args, ctx) => voice.replaceSession(args, ctx),
  });
  pi.registerCommand('voice', {
    description: 'Connect the Pi Voice app to this Pi (/voice stop | awake | sleep)',
    handler: (args, ctx) => voice.command(args, ctx),
  });
}

class VoiceExtension {
  // Stop must identify the work being displayed, even across a runtime reload.
  runId = randomUUID();
  managedId = validId(process.env.PI_VOICE_MANAGED_ID) ? process.env.PI_VOICE_MANAGED_ID : undefined;
  activity = createActivity();
  identity = processIdentity(process.pid);
  endpointFile = join(stateDir, 'endpoints', `${process.pid}.json`);
  // Runtime replacement carries identity and accepted hashes, never a stale context.
  reconnectFile = join(stateDir, `reconnect-${process.pid}.json`);
  retries = [];
  versions = {};
  closing = false;
  awakeRequested = false;
  wakeRevision = 0;
  wakeSave = Promise.resolve();

  constructor(pi, { wakeLock, wakeSettings, getTerminal, alert }) {
    Object.assign(this, { pi, wakeLock, wakeSettings, getTerminal, alert });
    this.identify(process.env.PI_VOICE_INSTANCE_ID);
    this.models = createModelSelection({ pi, getContext: () => this.context,
      blocked: () => this.changingSession() || this.compacting() });
    void detectVersions().then((found) => { this.versions = found; }, () => {});
  }

  identify(id) {
    this.instanceId = validId(id) ? id : randomUUID();
    this.handle = this.managedId || `external-${process.pid}-${this.instanceId}`;
  }

  changingSession() { return this.closing || this.newSessionAction?.status === 'starting'; }

  compacting() { return this.compaction?.status === 'running'; }

  worker(ctx) {
    return { pid: process.pid, handle: this.handle, instanceId: this.instanceId, protocolVersion,
      managed: Boolean(this.managedId), sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd };
  }

  title(ctx, fallback = 'New session') {
    return ctx.sessionManager.getSessionName() || firstQuestion(ctx) || fallback;
  }

  snapshot() {
    // Read after Pi persists message_end, including during a long tool call.
    const { context, versions, compaction, newSessionAction } = this;
    return {
      ...this.worker(context), role: 'worker',
      sessionName: context.sessionManager.getSessionName() || 'Pi session',
      title: this.title(context),
      voiceVersion: versions.voice,
      piVersion: versions.pi,
      terminal: this.getTerminal(),
      activity: this.activity.current(),
      sessionPersistent: Boolean(context.sessionManager.getSessionFile()),
      ...modelState(context, this.models),
      compactSupported: typeof context.compact === 'function',
      runId: this.runId,
      compaction: compaction ? { status: compaction.status, error: compaction.error, tokensBefore: compaction.tokensBefore, ended: compaction.ended } : undefined,
      busy: !context.isIdle(),
      pending: context.hasPendingMessages(),
      wakeLock: this.wakeLock.status(),
      newSessionAction: newSessionAction ? { id: newSessionAction.id, status: newSessionAction.status, error: newSessionAction.error } : undefined,
      messages: readMessages(context),
    };
  }

  async saveRecord() {
    if (this.closing) return;
    const ctx = this.context;
    try {
      await writeRecord(stateDir, { ...this.worker(ctx), sessionFile: ctx.sessionManager.getSessionFile(),
        title: this.title(ctx), identity: await this.identity });
    } catch { /* Running records are best effort. */ }
  }

  checkCompaction() {
    if (typeof this.context.compact !== 'function') throw fail(501, 'Compaction is unavailable. Restart Pi after updating.');
    if (this.compacting()) throw fail(409, 'Pi is already compacting this conversation.');
    if (this.changingSession() || this.models.switching || busy(this.context)) {
      throw fail(409, 'Finish or stop the current task before compacting.');
    }
  }

  compact() {
    this.checkCompaction();
    this.runId = randomUUID();
    // Stop also cancels a running compaction. Ignore stale completion callbacks.
    const entry = { status: 'running' };
    this.compaction = entry;
    const settle = (status, details) => {
      if (this.compaction === entry && entry.status === 'running') Object.assign(entry, { status, ended: Date.now(), ...details });
    };
    try {
      this.context.compact({
        onComplete: (result) => settle('done', { tokensBefore: Number.isSafeInteger(result?.tokensBefore) ? result.tokensBefore : undefined }),
        onError: (error) => settle(compactionFailure(entry, error), { error: compactError(error) }),
      });
    } catch (error) {
      settle('error', { error: compactError(error) });
      throw fail(502, `Pi could not compact: ${entry.error}`);
    }
    return { ok: true };
  }

  onClose() {
    // Only app-started sessions: never quit a Pi the user runs in a terminal.
    if (!this.managedId) throw fail(409, 'Only sessions started from the app can be closed here. Quit this one in Termux.');
    // Closed on purpose: stop its task (Pi only quits once idle) and
    // never offer it for restoring later.
    this.closing = true;
    setImmediate(() => {
      try { if (!this.context.isIdle()) this.context.abort(); } catch {}
      this.context.shutdown();
    });
    return { ok: true };
  }

  onPrompt(text, images = []) {
    if (images.length && !this.context.model?.input?.includes('image')) {
      throw fail(422, 'Select a vision-capable model before sending images.');
    }
    const queued = !this.context.isIdle();
    const content = images.length ? [...(text ? [{ type: 'text', text }] : []), ...images] : text;
    // Text/speech with or without images is literal, never a slash command.
    this.pi.sendUserMessage(content, { deliverAs: 'followUp', expandPromptTemplates: false });
    return { ok: true, queued };
  }

  onAbort() { if (this.compacting()) this.compaction.cancelled = true; this.context.abort(); }

  async onAwake(enabled) {
    // Keep saved defaults in request order. Terminal overrides and shutdown
    // supersede this worker's pending change without changing the saved default.
    const revision = ++this.wakeRevision;
    const save = this.wakeSave.then(() => this.wakeSettings.save(enabled));
    this.wakeSave = save.catch(() => {});
    await save;
    if (revision !== this.wakeRevision || !this.bridge) return this.wakeLock.status();
    this.awakeRequested = enabled;
    return this.wakeLock.setEnabled(enabled, { refresh: true });
  }

  onNewSession(id, sessionId) {
    if (this.newSessionAction?.id === id) return { ok: true, id };
    if (this.newSessionAction?.status === 'starting') throw fail(409, 'A new session is already starting.');
    const action = { id, sessionId, ticket: randomBytes(16).toString('hex'), status: 'starting' };
    this.newSessionAction = action;
    setImmediate(() => {
      try {
        // Only this fixed, explicit control action is executable. Dictated
        // messages still use expandPromptTemplates: false above.
        this.pi.sendUserMessage(`/voice-new-session ${action.ticket}`, { deliverAs: 'followUp', expandPromptTemplates: true });
      } catch (error) { action.status = 'error'; action.error = error.message; }
    });
    return { ok: true, id };
  }

  // Isolated RPC runs must not compete with interactive workers for the first free port.
  async start(ctx, port = ctx.mode === 'rpc' ? 0 : undefined) {
    this.context = ctx;
    if (this.bridge) return this.bridge;
    if (this.starting) return this.starting;
    this.starting = this.connect(ctx, port);
    try { return await this.starting; } finally { this.starting = undefined; }
  }

  async connect(ctx, port) {
    const token = await loadToken();
    this.bridgeToken = token;
    const created = await createVoiceBridge({
      token, port, instanceId: this.instanceId, retries: this.retries,
      getState: () => this.snapshot(),
      getActivity: () => ({ ...this.activity.snapshot(), terminal: this.getTerminal() }),
      getModels: () => this.models.list(),
      onModel: (selection) => this.models.select(selection),
      onThinking: (body) => this.models.setThinking(body),
      onCompact: () => this.compact(),
      onClose: () => this.onClose(),
      onPrompt: (text, images) => this.onPrompt(text, images),
      onAbort: () => this.onAbort(),
      onAwake: (enabled) => this.onAwake(enabled),
      onNewSession: (id, sessionId) => this.onNewSession(id, sessionId),
    });
    try {
      await mkdir(join(stateDir, 'endpoints'), { recursive: true, mode: 0o700 });
      await atomicJSON(this.endpointFile, { ...this.worker(ctx), origin: created.origin, token, role: 'worker' });
      await chmod(this.endpointFile, 0o600);
    } catch (error) {
      await created.close();
      throw error;
    }
    this.bridge = created;
    await this.saveRecord();
    if (ctx.mode === 'tui') ctx.ui.setStatus('pi-voice', `Voice ready · /voice · ${new URL(created.origin).port}`);
    return created;
  }

  async saveReconnect(old, event) {
    if (old && ['new', 'resume', 'fork', 'reload'].includes(event?.reason)) {
      // The replacement runtime keeps the port and the stay-awake state.
      await atomicJSON(this.reconnectFile, { port: Number(new URL(old.origin).port), awake: this.awakeRequested, instanceId: this.instanceId, retries: old.retryState() })
        .catch((error) => this.context?.ui.notify(`Pi Voice reconnect: ${error.message}`, 'warning'));
    } else await unlink(this.reconnectFile).catch(() => {});
  }

  async stop(event) {
    if (this.starting) await this.starting.catch(() => {});
    this.wakeRevision++;
    const old = this.bridge;
    this.retries = old?.retryState() || this.retries;
    this.bridge = undefined;
    await this.saveReconnect(old, event);
    await old?.close();
    await this.wakeLock.close().catch((error) => this.context?.ui.notify(`Pi Voice stay-awake cleanup: ${error.message}. Run termux-wake-unlock if needed.`, 'warning'));
    await unlink(this.endpointFile).catch(() => {});
    if (this.context?.mode === 'tui') this.context.ui.setStatus('pi-voice', undefined);
  }

  async restoreWake(ctx, reconnect, revision) {
    try {
      const enabled = typeof reconnect?.awake === 'boolean' ? reconnect.awake : await this.wakeSettings.load();
      if (revision !== this.wakeRevision || !this.bridge) return;
      this.awakeRequested = enabled;
      if (this.awakeRequested) await this.wakeLock.setEnabled(true);
    } catch (error) { ctx.ui.notify(`Pi Voice stay awake: ${error.message}`, 'warning'); }
  }

  async reconnect(reason) {
    const saved = reason === 'startup' ? undefined : await readFile(this.reconnectFile, 'utf8').then(JSON.parse).catch(() => undefined);
    await unlink(this.reconnectFile).catch(() => {});
    if (validId(saved?.instanceId)) this.identify(saved.instanceId);
    this.retries = Array.isArray(saved?.retries) ? saved.retries : [];
    return saved;
  }

  async sessionStart(event, ctx) {
    if (ctx.mode !== 'tui' && !(ctx.mode === 'rpc' && process.env.PI_VOICE_RPC === '1')) return;
    const revision = this.wakeRevision;
    try {
      const reconnect = await this.reconnect(event.reason);
      await this.start(ctx, reconnectPort(reconnect?.port));
      await this.restoreWake(ctx, reconnect, revision);
    } catch (error) {
      ctx.ui.notify(`Pi Voice: ${error.message}`, 'error');
    }
  }

  replyFinished(ctx) {
    const answer = latestAnswer(ctx);
    if (!this.bridge || !answer || answer.id === this.answerBefore) return;
    this.answerBefore = answer.id;
    try {
      this.alert({ token: this.bridgeToken, pid: process.pid, handle: this.handle, sessionId: ctx.sessionManager.getSessionId(), text: textOf(answer.message),
        title: this.title(ctx, 'Pi replied') });
    } catch { /* Alerts are best effort. */ }
  }

  async agentStart(ctx) {
    this.runId = randomUUID();
    this.activity.start(); this.answerBefore = latestAnswer(ctx)?.id;
    // Reassert the shared Termux lock before work, even if a prior command
    // failed or another Termux client released the Android lock meanwhile.
    if (this.bridge && this.awakeRequested) {
      await this.wakeLock.setEnabled(true, { refresh: true })
        .catch((error) => ctx.ui.notify(`Pi Voice stay awake: ${error.message}`, 'warning'));
    }
  }

  trackActivity() {
    const track = {
      agent_start: (_event, ctx) => this.agentStart(ctx),
      agent_settled: (_event, ctx) => { this.activity.settle(); if (this.bridge) { this.replyFinished(ctx); return this.saveRecord(); } },
      session_info_changed: () => { if (this.bridge) return this.saveRecord(); },
      message_update: (event) => this.activity.stream(event.assistantMessageEvent),
      tool_execution_start: (event) => this.activity.toolStart(event),
      tool_execution_update: (event) => this.activity.toolUpdate(event),
      tool_execution_end: (event) => this.activity.toolEnd(event),
      ui_prompt_start: (event) => this.activity.promptStart(event),
      ui_prompt_end: () => this.activity.promptEnd(),
    };
    for (const event of ['message_end', 'agent_start', 'agent_settled', 'model_select', 'session_tree', 'session_compact', 'session_info_changed', 'message_update', 'tool_execution_start', 'tool_execution_update', 'tool_execution_end', 'ui_prompt_start', 'ui_prompt_end']) {
      this.pi.on(event, async (data, ctx) => {
        if (this.bridge && ctx) this.context = ctx;
        try { await track[event]?.(data || {}, ctx); } catch { /* Activity is informational only. */ }
      });
    }
  }

  // Session replacement is only safe from a command context, not a lifecycle
  // context captured by the HTTP server. The one-use ticket ties this internal
  // command to an authenticated browser action; typing/dictating it is not enough.
  async replaceSession(args, ctx) {
    const action = this.newSessionAction;
    if (!action || action.status !== 'starting' || args.trim() !== action.ticket) return;
    action.ticket = undefined;
    return this.beginSession(ctx, action);
  }

  async beginSession(ctx, action) {
    const reject = (message) => { action.status = 'error'; action.error = message; };
    if (action.sessionId !== ctx.sessionManager.getSessionId()) { reject('The Pi session changed. Review it and try again.'); return; }
    if (busy(ctx)) { reject('Pi is busy. Finish or stop its task, then try again.'); return; }
    try {
      const result = await ctx.newSession();
      // On success this runtime is invalidated. Do not use ctx or pi again.
      if (result.cancelled) reject('New session was cancelled by Pi. Your conversation is unchanged.');
    } catch (error) { reject(`Could not start a new session: ${error.message}`); }
  }

  async command(args, ctx) {
    const action = args.trim();
    if (action === 'stop') { await this.stop(); ctx.ui.notify('Pi Voice disconnected from this Pi.', 'info'); return; }
    if (action === 'sleep') {
      this.wakeRevision++;
      this.awakeRequested = false;
      try { await this.wakeLock.setEnabled(false); ctx.ui.notify('Pi Voice stay awake disabled for this session.', 'info'); }
      catch (error) { ctx.ui.notify(error.message, 'error'); }
      return;
    }
    if (action && action !== 'awake') { ctx.ui.notify('Usage: /voice [stop|awake|sleep]', 'warning'); return; }
    await this.connectCommand(ctx, action);
  }

  async connectCommand(ctx, action) {
    try {
      await this.start(ctx);
      this.wakeRevision++;
      this.awakeRequested = true;
      await this.wakeLock.setEnabled(true, { refresh: true }).catch((error) => ctx.ui.notify(`Stay awake unavailable: ${error.message}`, 'warning'));
      if (action === 'awake') reportWakeStatus(ctx, this.wakeLock.status().active);
      else ctx.ui.notify('Pi Voice is connected. Open the Pi Voice app.', 'info');
    } catch (error) {
      ctx.ui.notify(`Pi Voice: ${error.message}`, 'error');
    }
  }
}
