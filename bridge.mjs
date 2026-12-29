import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { imageLimits, validateImages } from './image-attachments.mjs';
import { createApiServer, fail, readJSON } from './transport.mjs';
import { validId } from './config.mjs';
import { sameModel, validModelReference } from './models.mjs';

function transcript(stdout) {
  const output = stdout.trim();
  if (output.startsWith('{')) {
    let result;
    try { result = JSON.parse(output); } catch {} // Speech may itself start with a brace.
    if (result?.error) throw fail(502, String(result.error));
  }
  const text = output.split(/\r?\n/).filter(Boolean).at(-1);
  if (!text) throw fail(422, 'No speech detected. Check microphone permission or try Browser speech.');
  return text;
}

export function termuxSpeech({ signal, timeout = 45000 } = {}) {
  const prefix = process.env.PREFIX || '/data/data/com.termux/files/usr';
  return new Promise((resolve, reject) => {
    // Call the API binary directly: no shell, pipelines, or orphaned wrapper processes.
    execFile(`${prefix}/libexec/termux-api`, ['SpeechToText'], {
      signal, timeout, maxBuffer: 64 * 1024, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(fail(409, 'Listening cancelled.'));
      if (error) {
        return reject(fail(502, error.killed
          ? 'Speech timed out. Check Termux:API microphone permission, or use Browser speech.'
          : `Android speech failed: ${(stderr || error.message).trim().slice(0, 300)}`));
      }
      try { resolve(transcript(stdout)); }
      catch (problem) { reject(problem); }
    });
  });
}

function sessionSummary({ messages = [], ...summary }) {
  const last = messages.at(-1);
  const replied = last?.role === 'assistant' && !last.stopReason && last.text.trim();
  return { ...summary, replyId: replied ? last.id : null,
    preview: messages.findLast((message) => message.role === 'user')?.text?.slice(0, 160) || '' };
}

function validRetry(entry) {
  if (!Array.isArray(entry) || typeof entry[0] !== 'string' || entry[0].length > 200) return false;
  const retry = entry[1];
  return /^[a-f0-9]{64}$/.test(retry?.digest || '') && retry?.result?.ok === true;
}

function checkTarget({ headers }, { pid, instanceId }) {
  const target = headers['x-pi-voice-pid'];
  const instance = headers['x-pi-voice-instance'];
  if (target && target !== String(pid)) throw fail(410, 'That process has ended.');
  if (instance && instance !== instanceId) throw fail(410, 'That process instance has ended.');
}

function hasSession(body) {
  return body && typeof body === 'object' && !Array.isArray(body) && typeof body.sessionId === 'string';
}

function checkModel({ expectedModel }, state) {
  if (expectedModel === undefined) return; // Older pages only send the session.
  if (expectedModel !== null && !validModelReference(expectedModel)) throw fail(400, 'Invalid model reference.');
  if (!sameModel(expectedModel, state.modelSelection)) throw fail(409, 'Pi’s model changed. Review the active model before retrying.');
}

function occupied(state, listener) {
  return state.busy || state.pending || state.modelSwitching || listener;
}

function promptImages(body) {
  if (!body || typeof body.text !== 'string' || body.text.length > 16000) {
    throw fail(400, 'Enter a message up to 16000 characters.');
  }
  const images = validateImages(body.images);
  if (!body.text.trim() && !images.length) throw fail(400, 'Enter a message or attach an image.');
  if (!validId(body.id)) {
    throw fail(400, 'A valid message ID is required.');
  }
  return images;
}

function promptDigest(body, images) {
  // Keep only a digest for retries, not hundreds of base64 image copies.
  const hash = createHash('sha256').update(JSON.stringify(body.text));
  for (const image of images) hash.update(`\0${image.mimeType}\0${image.data.length}\0`).update(image.data);
  return hash.digest('hex');
}

function checkPrompt(state, images) {
  if (images.length && (!state.imageAttachments || !state.modelSupportsImages)) {
    throw fail(422, 'The connected Pi model does not support images. Select a vision-capable model first.');
  }
  if (state.modelSwitching) throw fail(409, 'A model change is in progress. Wait before sending.');
  if (state.compaction?.status === 'running') throw fail(409, 'Pi is compacting the conversation. Wait before sending.');
  if (state.newSessionAction?.status === 'starting') throw fail(409, 'A new session is starting. Wait before sending.');
}

function state(bridge, { req, send }) {
  const { getState } = bridge;
  const state = { ...getState(), listening: Boolean(bridge.listener) };
  if (new URL(req.url, 'http://127.0.0.1').searchParams.get('summary') !== '1') send(200, state);
  else send(200, sessionSummary(state));
}

function activity({ getActivity }, { send }) {
  if (!getActivity) throw fail(501, 'Live activity is not installed. Restart Pi after updating.');
  send(200, getActivity());
}

function models({ getModels }, { send }) {
  if (!getModels) throw fail(501, 'Model switching is not installed. Restart Pi after updating.');
  send(200, getModels());
}

async function model(bridge, { req, send }) {
  const { getState, onModel } = bridge;
  const body = await readJSON(req);
  if (!hasSession(body)) throw fail(400, 'A model selection and current session ID are required.');
  const state = getState();
  if (body.sessionId !== state.sessionId) throw fail(409, 'The Pi session changed. Refresh models before trying again.');
  if (!onModel) throw fail(501, 'Model switching is not installed. Restart Pi after updating.');
  if (occupied(state, bridge.listener) || state.compaction?.status === 'running' || state.newSessionAction?.status === 'starting') {
    throw fail(409, 'Finish or stop the current task/recording before changing models.');
  }
  send(200, await onModel(body));
}

async function thinking({ getState, onThinking }, { req, send }) {
  const body = await readJSON(req);
  if (!hasSession(body) || typeof body.level !== 'string') throw fail(400, 'A thinking level and current session ID are required.');
  if (!onThinking) throw fail(501, 'Thinking levels are not installed. Restart Pi after updating.');
  const state = getState();
  if (body.sessionId !== state.sessionId) throw fail(409, 'The Pi session changed. Review it before changing the thinking level.');
  checkModel(body, state);
  send(200, onThinking(body));
}

async function compact(bridge, { req, send }) {
  const { getState, onCompact } = bridge;
  const body = await readJSON(req);
  if (!hasSession(body)) throw fail(400, 'The current session ID is required.');
  if (!onCompact) throw fail(501, 'Compaction is not installed. Restart Pi after updating.');
  const state = getState();
  if (body.sessionId !== state.sessionId) throw fail(409, 'The Pi session changed. Review it before compacting.');
  checkModel(body, state);
  if (occupied(state, bridge.listener) || state.newSessionAction?.status === 'starting') {
    throw fail(409, 'Finish or stop the current task/recording before compacting.');
  }
  send(202, onCompact());
}

async function closeSession({ getState, onClose }, { req, send }) {
  const body = await readJSON(req);
  if (getState().modelSwitching) throw fail(409, 'Wait for the model change before closing this session.');
  if (!body || typeof body.sessionId !== 'string' || body.sessionId !== getState().sessionId) throw fail(409, 'The Pi session changed. Review it before closing.');
  if (!onClose) throw fail(501, 'Closing sessions is not installed. Restart Pi after updating.');
  send(202, onClose());
}

async function prompt({ getState, onPrompt, submissions }, { req, send }) {
  const body = await readJSON(req, imageLimits.maxRequestBytes);
  const images = promptImages(body);
  const state = getState();
  if (body.sessionId !== state.sessionId) {
    throw fail(409, 'The Pi session changed. Review the connected session and send again.');
  }
  const digest = promptDigest(body, images);
  const submissionKey = `${body.sessionId}:${body.id}`;
  const existing = submissions.get(submissionKey);
  if (existing) {
    if (existing.digest !== digest) throw fail(409, 'Message ID was already used for different text or images.');
    send(200, existing.result);
    return;
  }
  // An accepted retry above needs no new model request.
  checkModel(body, state);
  checkPrompt(state, images);
  // onPrompt must enqueue synchronously, so duplicate requests cannot race.
  const result = onPrompt(body.text.trim(), images);
  submissions.set(submissionKey, { digest, result });
  if (submissions.size > 200) submissions.delete(submissions.keys().next().value);
  send(200, result);
}

async function newSession(bridge, { req, send }) {
  const { getState, onNewSession } = bridge;
  const body = await readJSON(req);
  if (!body || !validId(body.id) || typeof body.sessionId !== 'string') {
    throw fail(400, 'A valid request ID and current session ID are required.');
  }
  const state = getState();
  if (body.sessionId !== state.sessionId) throw fail(409, 'The Pi session changed. Review it before starting another.');
  if (!onNewSession) throw fail(501, 'New-session support is not installed. Restart Pi after updating.');
  if (occupied(state, bridge.listener) || state.compaction?.status === 'running') throw fail(409, 'Finish or stop the current task/recording before starting a new session.');
  // The callback accepts synchronously, then defers session replacement so
  // this acknowledgement is sent before Pi shuts down the old bridge.
  send(202, onNewSession(body.id, body.sessionId));
}

async function awake({ onAwake }, { req, send }) {
  const body = await readJSON(req);
  if (!body || typeof body.enabled !== 'boolean') throw fail(400, 'A boolean enabled setting is required.');
  if (!onAwake) throw fail(501, 'Stay-awake support is not installed. Restart Pi after updating.');
  try { send(200, { wakeLock: await onAwake(body.enabled) }); }
  catch (error) { throw fail(502, error.message); }
}

async function abort({ getState, onAbort }, { req, send }) {
  const body = await readJSON(req);
  if (!body || typeof body.sessionId !== 'string' || !body.sessionId) throw fail(400, 'The current session ID is required. Refresh the app after updating.');
  const state = getState();
  if (body.sessionId !== state.sessionId) throw fail(409, 'The Pi session changed. Review the connected session before stopping it.');
  // Older pages only send the session ID.
  if (body.runId !== undefined && body.runId !== state.runId) throw fail(409, 'The task changed. Review it before stopping.');
  onAbort();
  send(200, { ok: true });
}

function cancelListen(bridge, { send }) {
  bridge.listener?.abort();
  send(200, { ok: true });
}

async function listen(bridge, { res, send }) {
  const { getState, speech } = bridge;
  if (getState().modelSwitching) throw fail(409, 'A model change is in progress. Wait before recording.');
  if (getState().newSessionAction?.status === 'starting') throw fail(409, 'A new session is starting. Wait before recording.');
  if (bridge.listener) throw fail(409, 'Android speech is already listening.');
  const controller = new AbortController();
  bridge.listener = controller;
  const cancel = () => controller.abort();
  res.once('close', cancel);
  try {
    const text = await speech({ signal: controller.signal });
    if (!controller.signal.aborted) send(200, { text });
    else throw fail(409, 'Listening cancelled.');
  } finally {
    res.off('close', cancel);
    if (bridge.listener === controller) bridge.listener = undefined;
  }
}

const routes = new Map([
  ['GET /api/state', state],
  ['GET /api/activity', activity],
  ['GET /api/models', models],
  ['POST /api/model', model],
  ['POST /api/thinking', thinking],
  ['POST /api/compact', compact],
  ['POST /api/session/close', closeSession],
  ['POST /api/prompt', prompt],
  ['POST /api/session/new', newSession],
  ['POST /api/awake', awake],
  ['POST /api/abort', abort],
  ['POST /api/listen/cancel', cancelListen],
  ['POST /api/listen', listen],
]);

/** Adapter for exactly one Pi process. No discovery, launch, or peer relay. */
export async function createVoiceBridge({ token, port = 8765, pid = process.pid, retries = [], speech = termuxSpeech, ...callbacks }) {
  const submissions = new Map(retries.slice(-200).filter(validRetry));
  const bridge = { ...callbacks, pid, speech, submissions };
  const server = await createApiServer({ token, port, fallbackPorts: true, onClose: () => bridge.listener?.abort(),
    handle(request) {
      checkTarget(request.req, bridge);
      const route = routes.get(`${request.req.method} ${request.path}`);
      if (!route) throw fail(404, 'Not found.');
      return route(bridge, request);
    },
  });
  return { ...server, retryState: () => [...submissions] };
}
