import { createHash } from 'node:crypto';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function naturalProof(kind, result, { worker = '2026-01-01T00:00:00Z', startedAt = new Date().toISOString(), completedAt = startedAt, sequence = 1 } = {}) {
  const inventory = { count: 2, digest: digest('ordered synthetic IDs'), scope: digest('synthetic scope') };
  return { version: 1, kind, workerStartedAt: worker, runId: kind === 'discovery' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222', sequence,
    startedAt, completedAt, inventory, visited: 2, pages: 2, visitedSha256: inventory.digest, boundarySha256: digest('synthetic page chain'),
    scopeStable: true, coverageComplete: true, failureCount: 0, failureSha256: digest(null), result: structuredClone(result) };
}
