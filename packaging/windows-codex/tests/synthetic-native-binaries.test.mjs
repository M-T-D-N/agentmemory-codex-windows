import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { powershellEnvironment } from '../npm/cli.mjs';

test('Windows stages the pinned binary and preserves existing output on both rejection paths', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(process.env.AGENTMEMORY_SYNTHETIC_TEST_ROOT, 'native-input-'));
  const expected = Buffer.from('synthetic downstream State');
  await writeFile(join(root, 'approved.bin'), expected, { flag: 'wx' });
  await writeFile(join(root, 'stock.bin'), 'synthetic upstream State', { flag: 'wx' });
  const hash = createHash('sha256').update(expected).digest('hex');
  const module = fileURLToPath(new URL('../build/windows-native-inputs.ps1', import.meta.url));
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const command = `
    $ErrorActionPreference = 'Stop'
    . $env:NATIVE_INPUT_MODULE
    Read-AgentMemoryNativeInput -Path .\\approved.bin -ExpectedSha256 $env:NATIVE_TEST_HASH -Destination .\\shipped.bin
    try {
      Read-AgentMemoryNativeInput -Path .\\stock.bin -ExpectedSha256 $env:NATIVE_TEST_HASH -Destination .\\invalid.bin
      throw 'Unpinned input was accepted'
    } catch { if ($_.Exception.Message -notlike 'Native input SHA-256 mismatch:*') { throw } }
    try {
      Read-AgentMemoryNativeInput -Path .\\approved.bin -ExpectedSha256 $env:NATIVE_TEST_HASH -Destination .\\shipped.bin
      throw 'Existing output was replaced'
    } catch [System.IO.IOException] {}
    exit 0
  `;
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    cwd: root, env: { ...powershellEnvironment(), NATIVE_INPUT_MODULE: module, NATIVE_TEST_HASH: hash },
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(root)).sort(), ['approved.bin', 'shipped.bin', 'stock.bin']);
  assert.deepEqual(await readFile(join(root, 'shipped.bin')), expected);
  await rm(root, { recursive: true });
});
