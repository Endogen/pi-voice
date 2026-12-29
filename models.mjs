import { fail } from './transport.mjs';

// Explicit wire format: a Pi model also contains endpoints, headers and provider
// implementation details. None of those belong in the browser or session list.
export const modelReference = (model) => model ? { provider: model.provider, id: model.id } : null;
export const sameModel = (a, b) => a?.provider === b?.provider && a?.id === b?.id;
const identifier = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
export const validModelReference = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && identifier(value.provider) && identifier(value.id);
const positive = (value) => Number.isSafeInteger(value) && value > 0 ? value : undefined;
export function publicModel(model) {
  if (!validModelReference(model)) return;
  return {
    ...modelReference(model), name: typeof model.name === 'string' ? model.name.slice(0, 512) : model.id,
    input: ['text', 'image'].filter((input) => model.input?.includes(input)),
    reasoning: model.reasoning === true,
    contextWindow: positive(model.contextWindow), maxTokens: positive(model.maxTokens),
  };
}

// Mirrors Pi's getSupportedThinkingLevels. Pi clamps every request again and
// the level is always read back, so a mismatch is shown, never assumed.
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export function supportedThinkingLevels(model) {
  if (!model) return [];
  if (!model.reasoning) return ['off'];
  return thinkingLevels.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    return mapped !== null && (!['xhigh', 'max'].includes(level) || mapped !== undefined);
  });
}
function contextUsage(ctx) {
  let usage;
  try { usage = ctx.getContextUsage?.(); } catch { return null; }
  if (!usage) return null;
  return { tokens: Number.isSafeInteger(usage.tokens) && usage.tokens >= 0 ? usage.tokens : null, contextWindow: positive(usage.contextWindow) ?? null };
}

const modelKey = (model) => JSON.stringify([model?.provider, model?.id]);

function availableModels(available, scopedModels = []) {
  const seen = new Set();
  const models = available.map(publicModel).filter((model) => {
    if (!model) return false;
    const key = modelKey(model);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const scoped = new Set(scopedModels.map((item) => modelKey(item?.model)));
  for (const model of models) if (scoped.has(modelKey(model))) model.scoped = true;
  return models.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

class ModelSelection {
  switching = false;

  constructor(pi, getContext, blocked) {
    Object.assign(this, { pi, getContext, blocked });
  }

  supported() {
    return typeof this.pi.setModel === 'function' && typeof this.getContext()?.modelRegistry?.getAvailable === 'function';
  }

  available() {
    try { return this.getContext().modelRegistry.getAvailable(); }
    catch { throw fail(502, 'Could not read Pi’s model registry. Check its configuration in Termux.'); }
  }

  checkSupported() {
    if (!this.supported()) throw fail(501, 'Model switching is unavailable. Restart Pi after updating.');
  }

  checkSession(sessionId) {
    if (sessionId !== this.getContext()?.sessionManager.getSessionId()) throw fail(409, 'The Pi session changed. Refresh models before trying again.');
  }
  checkIdle() {
    const ctx = this.getContext();
    if (this.switching || this.blocked() || !ctx.isIdle() || ctx.hasPendingMessages()) {
      throw fail(409, 'Finish or stop the current task before changing models.');
    }
  }

  list() {
    this.checkSupported();
    const ctx = this.getContext();
    const models = availableModels(this.available(), ctx.scopedModels || []);
    const usage = contextUsage(ctx);
    return { sessionId: ctx.sessionManager.getSessionId(), current: modelReference(ctx.model), models,
      contextTokens: usage?.tokens ?? null, contextUsage: usage };
  }

  thinking() {
    if (typeof this.pi.getThinkingLevel !== 'function' || typeof this.pi.setThinkingLevel !== 'function') return { supported: false, level: null, levels: [] };
    let level;
    try { level = this.pi.getThinkingLevel(); } catch {}
    return { supported: true, level: thinkingLevels.includes(level) ? level : null, levels: supportedThinkingLevels(this.getContext()?.model) };
  }

  setThinking({ sessionId, level }) {
    if (!this.thinking().supported) throw fail(501, 'Thinking levels are unavailable. Restart Pi after updating.');
    if (!thinkingLevels.includes(level)) throw fail(400, 'Choose a valid thinking level.');
    this.checkSession(sessionId);
    // A level applies to Pi's next request, so a running task is fine; a model
    // change would re-clamp it underneath this request.
    if (this.switching || this.blocked()) throw fail(409, 'Wait for the current model change or session action to finish.');
    if (!supportedThinkingLevels(this.getContext().model).includes(level)) throw fail(422, 'This model does not support that thinking level.');
    this.pi.setThinkingLevel(level);
    return { ok: true, thinkingLevel: this.thinking().level };
  }

  checkSelection({ sessionId, provider, id, expectedModel }) {
    this.checkSupported();
    if (!validModelReference({ provider, id }) || !(expectedModel === null || validModelReference(expectedModel))) {
      throw fail(400, 'A model provider, ID and previous model selection are required.');
    }
    this.checkSession(sessionId);
    this.checkIdle();
    if (!sameModel(expectedModel, this.getContext().model)) throw fail(409, 'Pi’s model changed. Refresh models and review the selection.');
  }

  async select(selection) {
    this.checkSelection(selection);
    const { sessionId, provider, id } = selection;
    if (sameModel({ provider, id }, this.getContext().model)) return { ok: true, model: modelReference(this.getContext().model) };
    const model = this.available().find((candidate) => candidate.provider === provider && candidate.id === id);
    if (!model) throw fail(422, 'That model is no longer available. Configure its provider in Pi, then refresh models.');
    // Lock before awaiting Pi: HTTP prompts/listening/session controls must not
    // race provider authentication. Never call the runtime with persist:true.
    this.switching = true;
    try {
      return await this.applyModel(model, sessionId);
    } finally { this.switching = false; }
  }

  async applyModel(model, sessionId) {
    let selected;
    try { selected = await this.pi.setModel(model); }
    catch { throw fail(502, 'Pi could not confirm the model change. Check its provider configuration in Termux, then refresh.'); }
    this.checkSession(sessionId);
    if (selected === false) throw fail(422, 'Pi could not select this model. Check its provider authentication in Termux.');
    if (!sameModel(model, this.getContext().model)) throw fail(409, 'Pi selected a different model. Refresh models before continuing.');
    return { ok: true, model: modelReference(this.getContext().model) };
  }
}

/** Session-scoped adapter. Pi owns authentication, persistence and capabilities. */
export function createModelSelection({ pi, getContext, blocked = () => false }) {
  const selection = new ModelSelection(pi, getContext, blocked);
  return {
    supported: () => selection.supported(),
    get switching() { return selection.switching; },
    list: () => selection.list(),
    thinking: () => selection.thinking(),
    setThinking: (body) => selection.setThinking(body),
    select: (body) => selection.select(body),
  };
}
