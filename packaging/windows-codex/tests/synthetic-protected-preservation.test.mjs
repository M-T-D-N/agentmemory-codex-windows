import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {captureProtectedPreservation, verifyProtectedPreservation, ProtectedPreservationError} from '../verification/protected-preservation.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const address = (scope, key) => JSON.stringify([scope, key]);
const archiveKey = target => sha(JSON.stringify([target.kind, target.id, target.sessionId ?? null]));
const counts = [39, 1, 11, 34];
function fixture() {
  const selected = {rows: counts.map((count, index) => ({id: 'synthetic-session-' + index,
    identities: Array.from({length: count}, (_, n) => ({id: `synthetic-observation-${index}-${n}`}))}))};
  const state = new Map(), calls = [];
  for (const [index, session] of selected.rows.entries()) {
    const identity = {id: session.id, project: 'synthetic-project-' + index, agentId: 'synthetic-agent',
      cwd: 'D:/synthetic/project-' + index, startedAt: '2026-01-01T00:00:00.000Z', semanticGraphStatus: 'pending'};
    state.set(address('mem:sessions', session.id), identity);
    for (const [ordinal, item] of session.identities.entries()) {
      const narrative = 'SYNTHETIC_PRIVATE_BODY_' + item.id;
      state.set(address('mem:obs:' + session.id, item.id), {id: item.id, sessionId: session.id, project: identity.project,
        agentId: identity.agentId, timestamp: identity.startedAt, title: 'Synthetic title', narrative, type: 'conversation',
        facts: ['Synthetic fact'], concepts: [], files: [], importance: 5,
        codexSource: {version: 1, key: sha(item.id), nativeMessageId: 'synthetic-message-' + ordinal,
          kind: 'user', timestamp: identity.startedAt, ordinal, byteOffset: ordinal * 100, textDigest: sha(narrative)},
        logicalBodyBinding: {version: 'agentmemory.capture.logical-body.v1', key: 'cap_' + sha(item.id).slice(0, 40), sha256: sha(narrative)}});
    }
  }
  const selectionBytes = Buffer.from(JSON.stringify(selected, null, 2));
  const options = {selectionBytes, expectedSelectionSha256: sha(selectionBytes)};
  const auth = {bytes: Buffer.from('SYNTHETIC_PRIVATE_AUTH_CIPHERTEXT')};
  const effects = {
    async get(scope, key) { calls.push({scope, key}); return structuredClone(state.get(address(scope, key)) ?? null); },
    async readAuthCiphertext() { return Buffer.from(auth.bytes); },
  };
  return {selected, state, calls, options, effects, auth,
    firstSession: selected.rows[0].id,
    firstRow: () => state.get(address('mem:obs:' + selected.rows[0].id, selected.rows[0].identities[0].id))};
}
const reject = code => error => error instanceof ProtectedPreservationError && error.code === code && error.message === code;
async function baseline(f) { const value = await captureProtectedPreservation(f.options, f.effects); f.calls.length = 0; return value; }
function archive(f, kind = 'observation', patch = {}) {
  const target = kind === 'session' ? {kind, id: f.firstSession} : {kind, id: f.firstRow().id, sessionId: f.firstSession};
  const row = {version: 1, id: archiveKey(target), target, project: f.firstRow().project, state: 'archived', revision: 1,
    changedAt: '2026-01-01T00:00:00.000Z', reason: 'Synthetic archive', auditId: 'synthetic-audit', targetDigest: sha('synthetic-target'), ...patch};
  f.state.set(address('mem:archive:states', row.id), row); return row;
}

test('preserves all pinned 85 selected rows, four identities, 89 archive addresses and authentication without publishing private values', async () => {
  const f = fixture(), before = await baseline(f);
  const result = await verifyProtectedPreservation({...f.options, before}, f.effects);
  assert.equal(result.observations, 85); assert.equal(result.sessionCount, 4); assert.deepEqual(result.perSessionCounts, counts);
  assert.equal(result.authenticationPreserved, true); assert.equal(result.wholeDatabaseEquivalence, false);
  assert.equal(f.calls.length, 178); assert.equal(f.calls.filter(row => row.scope === 'mem:archive:states').length, 89);
  const publicResult = JSON.stringify(result);
  for (const value of ['SYNTHETIC_PRIVATE', before.authCiphertextSha256, ...f.selected.rows.map(row => row.id)]) assert(!publicResult.includes(value));
  assert(!/[a-f0-9]{64}/.test(publicResult));
});
test('allows unrelated new observations and session progress while preserving the pinned sample', async () => {
  const f = fixture(), before = await baseline(f);
  f.state.set(address('mem:obs:' + f.firstSession, 'synthetic-new'), {...f.firstRow(), id: 'synthetic-new'});
  Object.assign(f.state.get(address('mem:sessions', f.firstSession)), {semanticGraphStatus: 'complete', semanticGraphThroughObservationId: 'synthetic-new', updatedAt: '2026-02-01T00:00:00.000Z'});
  assert.equal((await verifyProtectedPreservation({...f.options, before}, f.effects)).observations, 85);
});
test('preserves already deleted/restored/archived records instead of hiding them', async () => {
  const f = fixture(); f.firstRow().deleted = true;
  f.firstRow().emptyDeletion = {state: 'restored', version: 2, changedAt: '2026-01-01T00:00:00Z', reason: 'Synthetic restore', auditId: 'synthetic-empty-audit'};
  archive(f); archive(f, 'session', {state: 'restored'});
  const before = await baseline(f);
  assert.equal((await verifyProtectedPreservation({...f.options, before}, f.effects)).observations, 85);
});
test('JSON object key order alone is not a content change', async () => {
  const f = fixture(), before = await baseline(f), row = f.firstRow();
  f.state.set(address('mem:obs:' + f.firstSession, row.id), Object.fromEntries(Object.entries(row).reverse()));
  await verifyProtectedPreservation({...f.options, before}, f.effects);
});
for (const field of ['narrative', 'title', 'facts', 'codex-key', 'codex-text', 'body-binding', 'deleted-flag', 'false-vs-absent', 'empty-deleted', 'empty-restored']) {
  test('rejects unchanged-count selected row mutation: ' + field, async () => {
    const f = fixture(), before = await baseline(f), row = f.firstRow();
    if (field === 'narrative' || field === 'title') row[field] += ' changed';
    if (field === 'facts') row.facts = ['same count replacement'];
    if (field === 'codex-key') row.codexSource.key = sha('replaced-key');
    if (field === 'codex-text') row.codexSource.textDigest = sha('replaced-original-binding');
    if (field === 'body-binding') row.logicalBodyBinding.sha256 = sha('different-logical-body');
    if (field === 'deleted-flag') row.deleted = true;
    if (field === 'false-vs-absent') row.deleted = false;
    if (field === 'empty-deleted' || field === 'empty-restored') row.emptyDeletion = {state: field === 'empty-deleted' ? 'deleted' : 'restored', version: 1};
    assert.equal(f.state.size, 89);
    await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects), reject('PRESERVATION_OBSERVATION_CHANGED'));
  });
}
for (const mutation of ['create-observation', 'create-session', 'state', 'revision', 'remove', 'pending-import']) {
  test('rejects archive marker change without changing canonical rows: ' + mutation, async () => {
    const f = fixture(); let row;
    if (!mutation.startsWith('create-')) row = archive(f);
    const before = await baseline(f);
    if (mutation === 'create-observation') archive(f);
    if (mutation === 'create-session') archive(f, 'session');
    if (mutation === 'state') row.state = 'restored';
    if (mutation === 'revision') row.revision++;
    if (mutation === 'remove') f.state.delete(address('mem:archive:states', row.id));
    if (mutation === 'pending-import') row.importPendingDigest = sha('synthetic-pending');
    await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects), reject('PRESERVATION_ARCHIVE_CHANGED'));
  });
}
for (const field of ['project', 'agentId', 'cwd', 'startedAt']) test('rejects session identity change: ' + field, async () => {
  const f = fixture(), before = await baseline(f);
  f.state.get(address('mem:sessions', f.firstSession))[field] += '-changed';
  await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects), error => error instanceof ProtectedPreservationError);
});
for (const field of ['id', 'sessionId', 'project', 'agentId']) test('rejects a wrong canonical row identity: ' + field, async () => {
  const f = fixture(), before = await baseline(f); f.firstRow()[field] += '-replacement';
  await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects), reject('PRESERVATION_OBSERVATION_IDENTITY_MISMATCH'));
});
test('rejects a missing exact row even when another row keeps the count unchanged', async () => {
  const f = fixture(), before = await baseline(f), row = f.firstRow();
  f.state.delete(address('mem:obs:' + f.firstSession, row.id));
  f.state.set(address('mem:obs:' + f.firstSession, 'replacement'), {...row, id: 'replacement'});
  assert.equal(f.state.size, 89);
  await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects), reject('PRESERVATION_OBSERVATION_IDENTITY_MISMATCH'));
});
test('selection substitution with the same 85 counts fails the independent byte pin before reading', async () => {
  const f = fixture(); f.selected.rows[0].identities[0].id = 'replacement';
  await assert.rejects(captureProtectedPreservation({...f.options, selectionBytes: Buffer.from(JSON.stringify(f.selected))}, f.effects), reject('PRESERVATION_SELECTION_PIN_MISMATCH'));
  assert.equal(f.calls.length, 0);
});
for (const kind of ['session', 'observation', 'cross-session observation', 'empty group', 'empty selection']) test('rejects an invalid independently pinned selection: ' + kind, async () => {
  const f = fixture();
  if (kind === 'session') f.selected.rows[1].id = f.selected.rows[0].id;
  if (kind === 'observation') f.selected.rows[0].identities[1].id = f.selected.rows[0].identities[0].id;
  if (kind === 'cross-session observation') f.selected.rows[1].identities[0].id = f.selected.rows[0].identities[0].id;
  if (kind === 'empty group') f.selected.rows[0].identities.length = 0;
  if (kind === 'empty selection') f.selected.rows.length = 0;
  const selectionBytes = Buffer.from(JSON.stringify(f.selected));
  await assert.rejects(captureProtectedPreservation({selectionBytes, expectedSelectionSha256: sha(selectionBytes)}, f.effects), reject('PRESERVATION_SELECTION_INVALID'));
  assert.equal(f.calls.length, 0);
});
test('counts the exact independently selected rows for a different installation', async () => {
  const f = fixture();
  const selectionBytes = Buffer.from(JSON.stringify({ rows: [f.selected.rows[1]] }));
  const options = { selectionBytes, expectedSelectionSha256: sha(selectionBytes) };
  const before = await captureProtectedPreservation(options, f.effects);
  const proof = await verifyProtectedPreservation({ ...options, before }, f.effects);
  assert.deepEqual(proof.perSessionCounts, [1]);
  assert.equal(proof.observations, 1);
  assert.equal(proof.sessionCount, 1);
});
for (const kind of ['legacy', 'duplicate-session', 'duplicate-observation', 'substitute-observation']) test('rejects invalid private baseline before reading current state: ' + kind, async () => {
  const f = fixture(); let before = await baseline(f);
  if (kind === 'legacy') before = {sessions: []};
  if (kind === 'duplicate-session') before.sessions[1] = structuredClone(before.sessions[0]);
  if (kind === 'duplicate-observation') before.sessions[0].observations[1] = structuredClone(before.sessions[0].observations[0]);
  if (kind === 'substitute-observation') before.sessions[0].observations[0].id = 'replacement';
  await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects), reject('PRESERVATION_BASELINE_INVALID'));
  assert.equal(f.calls.length, 0);
});
test('does not let a callback mutate the accepted before snapshot during verification', async () => {
  const f = fixture(), before = await baseline(f); f.firstRow().narrative += ' changed';
  const changed = await captureProtectedPreservation(f.options, f.effects), read = f.effects.get;
  f.effects.get = async (...args) => { before.sessions = structuredClone(changed.sessions); return read(...args); };
  await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects), reject('PRESERVATION_OBSERVATION_CHANGED'));
});
test('ciphertext replacement fails without exposing the ciphertext or its digest', async () => {
  const f = fixture(), before = await baseline(f); f.auth.bytes = Buffer.from('SYNTHETIC_DIFFERENT_AUTH');
  await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects), reject('PRESERVATION_AUTH_CHANGED'));
});
test('read failures do not echo source bodies, keys or paths and are not retried', async () => {
  const f = fixture(); let attempts = 0;
  f.effects.get = async () => { attempts++; throw Error('SYNTHETIC_PRIVATE_KEY_AND_BODY'); };
  await assert.rejects(captureProtectedPreservation(f.options, f.effects), reject('PRESERVATION_READ_FAILED'));
  assert.equal(attempts, 1);
});
test('aborted verification does no current read', async () => {
  const f = fixture(), before = await baseline(f), controller = new AbortController(); controller.abort();
  await assert.rejects(verifyProtectedPreservation({...f.options, before}, f.effects, controller.signal), reject('PRESERVATION_ABORTED'));
  assert.equal(f.calls.length, 0);
});
