import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicJSON } from '../storage.mjs';
import { validId } from '../config.mjs';

const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const statuses = new Set(['starting', 'ready', 'unavailable', 'incompatible', 'closing', 'close-error', 'closed', 'failed', 'stopped', 'forgotten']);

function validPort(port) {
  return port === undefined || (Number.isInteger(port) && port >= 1 && port <= 65535);
}

function validSelection(data) {
  return data.selected === null || (validId(data.selected) && Object.hasOwn(data.entries, data.selected));
}

function validEntry(handle, entry) {
  if (!validId(handle) || !object(entry) || entry.handle !== handle || !statuses.has(entry.status)) return false;
  if (entry.managed && !validOwner(entry)) return false;
  return !['closing', 'close-error'].includes(entry.status) || validCloseIntent(entry.closeIntent);
}

function validOwner(entry) {
  return validId(entry.instanceId) && /^pi-voice-[a-f0-9]{8}$/.test(entry.terminal || '');
}

function validCloseIntent(intent) {
  return object(intent) && typeof intent.sessionId === 'string';
}

function validate(data) {
  if (data?.version !== 1 || typeof data.initialized !== 'boolean' || !object(data.entries) || !object(data.operations)
    || !validSelection(data) || !validPort(data.port)) throw new Error('Unsupported Pi Voice host state.');
  validateEntries(data);
  validateOperations(data);
}

function validateEntries(data) {
  for (const [handle, entry] of Object.entries(data.entries)) {
    if (!validEntry(handle, entry)) throw new Error('Invalid Pi Voice lifecycle record. Preserve host-state.json before repairing it.');
  }
}

function validateOperations(data) {
  for (const [id, operation] of Object.entries(data.operations)) {
    if (!validId(id) || !object(operation) || typeof operation.kind !== 'string' || !Object.hasOwn(data.entries, operation.handle)) throw new Error('Invalid Pi Voice operation record.');
  }
}

export async function openRegistry(directory) {
  const file = join(directory, 'host-state.json');
  let data;
  try { data = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Pi Voice host state is unreadable. Preserve it before repairing it.');
    data = { version: 1, initialized: false, selected: null, entries: {}, operations: {} };
  }
  validate(data);
  data.entries = Object.assign(Object.create(null), data.entries);
  data.operations = Object.assign(Object.create(null), data.operations);
  return { data, save: () => atomicJSON(file, data) };
}
