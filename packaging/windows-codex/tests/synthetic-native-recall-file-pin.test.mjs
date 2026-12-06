import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { produceNativeRecallFilePin } from '../verification/native-operating-e2e.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture() {
  const installRoot = resolve('D:/synthetic/installed');
  const releaseRoot = resolve('D:/synthetic/candidate');
  const sourceRoot = 'D:/synthetic/codex';
  const moduleBytes = Buffer.from('inert synthetic diagnostics identity');
  const relative = 'runtime/r-test/agentmemory/dist/diagnostics.mjs';
  const manifestBytes = Buffer.from(JSON.stringify({
    release_revision: 'r-test',
    immutable_files: [{ path: relative, sha256: hash(moduleBytes) }],
  }));
  const installed = {
    installation_status: 'activated',
    release_revision: 'r-test',
    release_manifest_sha256: hash(manifestBytes),
    package_relative_path: 'runtime/r-test/agentmemory',
  };
  const config = {
    installRoot, releaseRoot, sourceRoot, expectedRevision: 'r-test',
    relativePath: 'sessions/rollout-synthetic.jsonl',
    scope: { sessionId: 'synthetic-session', cwd: 'D:/synthetic/project', sourceIdentityDigest: 'a'.repeat(64) },
  };
  const files = new Map([
    [join(installRoot, 'config/install-manifest.json'), Buffer.from(JSON.stringify(installed))],
    [join(releaseRoot, 'release-manifest.json'), manifestBytes],
    [join(installRoot, 'config/codex-workspace.json'), Buffer.from(JSON.stringify({ codex_source_root: sourceRoot }))],
    [join(installRoot, relative), moduleBytes],
  ]);
  let calls = 0;
  const dependencies = {
    async readFile(path, encoding) {
      assert(files.has(path), 'Unexpected metadata read');
      const bytes = files.get(path);
      return encoding ? bytes.toString(encoding) : bytes;
    },
    async loadDiagnostics(path) {
      assert.equal(path, join(installRoot, relative));
      return {
        async readNativeRecallFilePin(input) {
          calls++;
          assert.deepEqual(input, { sourceRoot, relativePath: config.relativePath, scope: config.scope });
          return {
            kind: 'codex-native-recall-file-pin-v1', dev: '3271495041', ino: '9007199254740993',
            sourceIdentityDigest: input.scope.sourceIdentityDigest, measuredAt: '2026-01-01T00:00:00Z',
          };
        },
      };
    },
    registerWorker: () => assert.fail('Pin producer must not contact engine'),
    fetch: () => assert.fail('Pin producer must not contact REST'),
    secret: () => assert.fail('Pin producer must not read authentication'),
    writeFile: () => assert.fail('Pin producer must not write'),
  };
  return { config, dependencies, files, installed, modulePath: join(installRoot, relative), count: () => calls };
}

test('official pin-recall producer uses exact public diagnostics output without any API/auth/write or cursor', async () => {
  const f = fixture();
  const pin = await produceNativeRecallFilePin(f.config, f.dependencies);
  assert.equal(pin.ino, '9007199254740993');
  assert.notEqual(pin.ino, String(Number(pin.ino)));
  assert.equal(f.count(), 1);
});

for (const failure of ['candidate', 'module', 'profile', 'revision']) {
  test('pin producer rejects ' + failure + ' mismatch before physical pin acquisition', async () => {
    const f = fixture();
    if (failure === 'candidate') {
      f.installed.release_manifest_sha256 = 'b'.repeat(64);
      f.files.set(join(f.config.installRoot, 'config/install-manifest.json'), Buffer.from(JSON.stringify(f.installed)));
    }
    if (failure === 'module') f.files.set(f.modulePath, Buffer.from('changed module'));
    if (failure === 'profile') f.config.sourceRoot = 'D:/different/profile';
    if (failure === 'revision') f.config.expectedRevision = 'other';
    await assert.rejects(produceNativeRecallFilePin(f.config, f.dependencies));
    assert.equal(f.count(), 0);
  });
}
