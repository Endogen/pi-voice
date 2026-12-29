// A bounded, in-memory log of what Pi is doing in the current run: tool calls
// with a tail of their output, reply writing and terminal prompts. Private
// model reasoning is never recorded, only that a thinking step happened.
const maxSteps = 60;
const maxOutput = 4000;
const maxText = 2000;

const tail = (text, max) => (text.length > max ? `…${text.slice(-max)}` : text);
const clip = (value, max = 200) => String(value).replace(/\s+/g, ' ').trim().slice(0, max);
function textOf(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
}
// One readable line per tool call: the command, path or first string argument.
export function summarize(args) {
  if (!args || typeof args !== 'object') return typeof args === 'string' ? clip(args) : '';
  for (const key of ['command', 'path', 'file_path', 'filePath', 'pattern', 'query', 'url']) {
    if (typeof args[key] === 'string' && args[key]) return clip(args[key]);
  }
  const first = Object.values(args).find((value) => typeof value === 'string' && value);
  if (first) return clip(first);
  return describeArgs(args);
}

function describeArgs(args) {
  try { return clip(JSON.stringify(args)); } catch { return ''; }
}

export function createActivity(now = Date.now) {
  return new Activity(now);
}

class Activity {
  version = 0;
  sequence = 0;
  steps = [];
  tools = new Map();

  constructor(now) { this.now = now; }

  add(step) {
    const entry = { id: ++this.sequence, started: this.now(), status: 'running', ...step };
    this.steps.push(entry);
    if (this.steps.length > maxSteps) {
      const removed = this.steps.shift();
      for (const [id, tool] of this.tools) if (tool === removed) this.tools.delete(id);
    }
    this.version++;
    return entry;
  }

  finish(entry, status = 'done') {
    if (!entry || entry.status !== 'running') return;
    entry.status = status;
    entry.ended = this.now();
    this.version++;
  }

  // Each run starts a fresh log: it answers "what is Pi doing now".
  start() {
    this.steps = [];
    this.tools.clear();
    this.writing = this.thinking = this.prompt = undefined;
    this.version++;
  }

  settle() {
    for (const entry of this.steps) this.finish(entry);
    this.tools.clear();
    this.prompt = undefined;
    this.version++;
  }

  stream(event) {
    if (!event) return;
    if (event.type === 'thinking_start') { this.finish(this.thinking); this.thinking = this.add({ kind: 'thinking' }); }
    else if (event.type === 'thinking_end') { this.finish(this.thinking); this.thinking = undefined; }
    else if (event.type === 'text_start') { this.finish(this.writing); this.writing = this.add({ kind: 'text', text: '' }); }
    else if (event.type === 'text_delta') this.appendText(event.delta);
    else if (event.type === 'text_end') { this.finish(this.writing); this.writing = undefined; }
  }

  appendText(delta) {
    if (typeof delta !== 'string') return;
    if (!this.writing) this.writing = this.add({ kind: 'text', text: '' });
    this.writing.text = tail(this.writing.text + delta, maxText);
    this.version++;
  }

  toolStart({ toolCallId, toolName, args }) {
    const entry = this.add({ kind: 'tool', name: clip(toolName || 'tool', 60), summary: summarize(args), output: '' });
    this.tools.set(toolCallId, entry);
  }

  toolUpdate({ toolCallId, partialResult }) {
    const entry = this.tools.get(toolCallId);
    const text = textOf(partialResult);
    if (!entry || !text) return;
    entry.output = tail(text, maxOutput);
    this.version++;
  }

  toolEnd({ toolCallId, result, isError }) {
    const entry = this.tools.get(toolCallId);
    if (!entry) return;
    const text = textOf(result);
    if (text) entry.output = tail(text, maxOutput);
    this.tools.delete(toolCallId);
    this.finish(entry, isError ? 'error' : 'done');
  }

  promptStart({ kind, title }) {
    this.prompt = { kind: clip(kind || 'input', 20), title: clip(title || '', 160) };
    this.add({ kind: 'prompt', name: this.prompt.kind, summary: this.prompt.title });
  }

  promptEnd() {
    this.prompt = undefined;
    for (const entry of this.steps) if (entry.kind === 'prompt') this.finish(entry);
    this.version++;
  }

  // Small enough for every state poll: the current step only.
  current() {
    const running = this.steps.filter((entry) => entry.status === 'running' && entry.kind !== 'text');
    const step = running.at(-1) || this.steps.filter((entry) => entry.status === 'running').at(-1);
    return { version: this.version, prompt: this.prompt, ...(step ? { step: { kind: step.kind, name: step.name, summary: step.summary } } : {}) };
  }

  snapshot() {
    return { version: this.version, prompt: this.prompt, steps: this.steps.map((entry) => ({ ...entry })) };
  }
}
