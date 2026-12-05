import {createHash} from 'node:crypto';

const sha = value => createHash('sha256').update(value).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const exact = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim() && value !== '*' && !/[\x00-\x1f]/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export class ProtectedPreservationError extends Error {
  constructor(code) { super(code); this.name = 'ProtectedPreservationError'; this.code = code; }
}
const need = (value, code) => { if (!value) throw new ProtectedPreservationError(code); };

function canonical(value, active = new Set(), depth = 0) {
  need(depth <= 64, 'PRESERVATION_JSON_INVALID');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { need(Number.isFinite(value), 'PRESERVATION_JSON_INVALID'); return JSON.stringify(value); }
  need(object(value) || Array.isArray(value), 'PRESERVATION_JSON_INVALID');
  const prototype = Object.getPrototypeOf(value), descriptors = Object.getOwnPropertyDescriptors(value);
  need((Array.isArray(value) ? prototype === Array.prototype : prototype === Object.prototype || prototype === null) &&
    !active.has(value) && !Object.getOwnPropertySymbols(value).length && !('toJSON' in value) &&
    Object.values(descriptors).every(field => !field.get && !field.set), 'PRESERVATION_JSON_INVALID');
  active.add(value);
  try {
    if (Array.isArray(value)) {
      need(Object.keys(value).length === value.length && Array.from({length: value.length}, (_, i) => Object.hasOwn(value, i)).every(Boolean), 'PRESERVATION_JSON_INVALID');
      return '[' + value.map(item => canonical(item, active, depth + 1)).join(',') + ']';
    }
    return '{' + Object.keys(value).sort().filter(key => descriptors[key].value !== undefined)
      .map(key => JSON.stringify(key) + ':' + canonical(descriptors[key].value, active, depth + 1)).join(',') + '}';
  } finally { active.delete(value); }
}
const digest = value => sha(canonical(value));
const keys = (value, expected) => object(value) && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));

function selection({selectionBytes, expectedSelectionSha256}) {
  need(selectionBytes instanceof Uint8Array && hex(expectedSelectionSha256) && sha(selectionBytes) === expectedSelectionSha256, 'PRESERVATION_SELECTION_PIN_MISMATCH');
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(selectionBytes)); }
  catch { throw new ProtectedPreservationError('PRESERVATION_SELECTION_INVALID'); }
  need(keys(value, ['rows']) && Array.isArray(value.rows) && value.rows.length > 0, 'PRESERVATION_SELECTION_INVALID');
  const sessionIds = new Set(), observationIds = new Set();
  for (const row of value.rows) {
    need(keys(row, ['id', 'identities']) && exact(row.id) && !sessionIds.has(row.id) && Array.isArray(row.identities) && row.identities.length > 0,
      'PRESERVATION_SELECTION_INVALID');
    sessionIds.add(row.id);
    for (const identity of row.identities) {
      need(keys(identity, ['id']) && exact(identity.id) && !observationIds.has(identity.id), 'PRESERVATION_SELECTION_INVALID');
      observationIds.add(identity.id);
    }
  }
  return value.rows;
}

function validateSnapshot(value, selected, pin) {
  need(keys(value, ['version', 'selectionSha256', 'authCiphertextSha256', 'sessions']) && value.version === 1 &&
    value.selectionSha256 === pin && hex(value.authCiphertextSha256) && Array.isArray(value.sessions) && value.sessions.length === selected.length,
  'PRESERVATION_BASELINE_INVALID');
  const sessions = new Set();
  for (const row of value.sessions) {
    const expected = selected.find(item => item.id === row?.id);
    need(keys(row, ['id', 'identitySha256', 'archiveSha256', 'observations']) && expected && !sessions.has(row.id) &&
      hex(row.identitySha256) && hex(row.archiveSha256) && Array.isArray(row.observations) && row.observations.length === expected.identities.length,
    'PRESERVATION_BASELINE_INVALID');
    sessions.add(row.id);
    const ids = new Set(), expectedIds = new Set(expected.identities.map(item => item.id));
    for (const observation of row.observations) {
      need(keys(observation, ['id', 'rowSha256', 'archiveSha256']) && expectedIds.has(observation.id) && !ids.has(observation.id) &&
        hex(observation.rowSha256) && hex(observation.archiveSha256), 'PRESERVATION_BASELINE_INVALID');
      ids.add(observation.id);
    }
  }
}

function archiveKey(target) { return sha(JSON.stringify([target.kind, target.id, target.sessionId ?? null])); }
function archiveDigest(row, target, project) {
  if (row === null) return digest(null);
  const allowed = ['version', 'id', 'target', 'project', 'state', 'revision', 'changedAt', 'reason', 'auditId', 'targetDigest', 'importPendingDigest'];
  need(object(row) && row.version === 1 && row.id === archiveKey(target) && digest(row.target) === digest(target) &&
    row.project === project && ['archived', 'restored'].includes(row.state) && Number.isSafeInteger(row.revision) && row.revision >= 1 &&
    typeof row.changedAt === 'string' && Number.isFinite(Date.parse(row.changedAt)) && exact(row.auditId) &&
    typeof row.reason === 'string' && row.reason.trim() && row.reason.length <= 1000 && hex(row.targetDigest) &&
    (row.importPendingDigest === undefined || hex(row.importPendingDigest)) && Object.keys(row).every(key => allowed.includes(key)),
  'PRESERVATION_ARCHIVE_INVALID');
  return digest(row);
}

async function capture(selected, pin, effects, signal) {
  const aborted = () => need(!signal?.aborted, 'PRESERVATION_ABORTED');
  need(typeof effects?.get === 'function' && typeof effects?.readAuthCiphertext === 'function', 'PRESERVATION_READER_REQUIRED');
  const get = async (scope, key) => {
    aborted();
    try { const row = await effects.get(scope, key, {signal}); aborted(); return row; }
    catch (error) { if (error instanceof ProtectedPreservationError) throw error; throw new ProtectedPreservationError('PRESERVATION_READ_FAILED'); }
  };
  const sessions = [];
  for (const chosen of selected) {
    const session = await get('mem:sessions', chosen.id);
    need(object(session) && session.id === chosen.id && exact(session.project), 'PRESERVATION_SESSION_IDENTITY_MISMATCH');
    const identity = Object.fromEntries(['id', 'project', 'agentId', 'cwd', 'startedAt'].filter(key => Object.hasOwn(session, key)).map(key => [key, session[key]]));
    const target = {kind: 'session', id: chosen.id};
    const entry = {id: chosen.id, identitySha256: digest(identity), archiveSha256: archiveDigest(await get('mem:archive:states', archiveKey(target)), target, session.project), observations: []};
    for (const selectedObservation of chosen.identities) {
      const row = await get('mem:obs:' + chosen.id, selectedObservation.id);
      need(object(row) && row.id === selectedObservation.id && row.sessionId === chosen.id &&
        (row.project === undefined || row.project === session.project) &&
        (row.agentId === undefined || session.agentId === undefined || row.agentId === session.agentId), 'PRESERVATION_OBSERVATION_IDENTITY_MISMATCH');
      need(row.deleted === undefined || typeof row.deleted === 'boolean', 'PRESERVATION_DELETION_INVALID');
      need(row.emptyDeletion === undefined || (object(row.emptyDeletion) && ['deleted', 'restored'].includes(row.emptyDeletion.state) &&
        Number.isSafeInteger(row.emptyDeletion.version) && row.emptyDeletion.version >= 1), 'PRESERVATION_DELETION_INVALID');
      const rowSha256 = digest(row);
      const observationTarget = {kind: 'observation', id: selectedObservation.id, sessionId: chosen.id};
      entry.observations.push({id: selectedObservation.id, rowSha256,
        archiveSha256: archiveDigest(await get('mem:archive:states', archiveKey(observationTarget)), observationTarget, session.project)});
    }
    sessions.push(entry);
  }
  aborted();
  let auth;
  try { auth = await effects.readAuthCiphertext({signal}); }
  catch { throw new ProtectedPreservationError('PRESERVATION_AUTH_READ_FAILED'); }
  aborted(); need(auth instanceof Uint8Array && auth.byteLength > 0, 'PRESERVATION_AUTH_INVALID');
  return {version: 1, selectionSha256: pin, authCiphertextSha256: sha(auth), sessions};
}

export async function captureProtectedPreservation(options, effects, signal) {
  const selected = selection(options);
  return capture(selected, options.expectedSelectionSha256, effects, signal);
}

export async function verifyProtectedPreservation(options, effects, signal) {
  const selected = selection(options), before = JSON.parse(canonical(options.before));
  validateSnapshot(before, selected, options.expectedSelectionSha256);
  const after = await capture(selected, options.expectedSelectionSha256, effects, signal);
  need(before.authCiphertextSha256 === after.authCiphertextSha256, 'PRESERVATION_AUTH_CHANGED');
  for (const oldSession of before.sessions) {
    const current = after.sessions.find(row => row.id === oldSession.id);
    need(oldSession.identitySha256 === current.identitySha256, 'PRESERVATION_SESSION_CHANGED');
    need(oldSession.archiveSha256 === current.archiveSha256, 'PRESERVATION_ARCHIVE_CHANGED');
    for (const observation of oldSession.observations) {
      const row = current.observations.find(item => item.id === observation.id);
      need(observation.rowSha256 === row.rowSha256, 'PRESERVATION_OBSERVATION_CHANGED');
      need(observation.archiveSha256 === row.archiveSha256, 'PRESERVATION_ARCHIVE_CHANGED');
    }
  }
  const perSessionCounts = after.sessions.map(row => row.observations.length);
  return {scope: 'selected-canonical-observations-and-archive-markers', observations: perSessionCounts.reduce((sum, n) => sum + n, 0), sessionCount: after.sessions.length,
    perSessionCounts, selectionPinMatched: true, authenticationPreserved: true,
    observationRowsPreserved: true, selectedArchiveMarkersPreserved: true, wholeDatabaseEquivalence: false};
}
