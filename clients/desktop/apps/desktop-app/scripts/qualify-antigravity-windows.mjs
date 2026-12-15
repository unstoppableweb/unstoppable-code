// Exercise the Settings installer and ACP startup on a clean Windows runner.
// Account-backed turns use qualify-runtime.mjs and qualify-write-approval.mjs.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import installerModule from '../../../packages/desktop-shared/src/node/antigravity/runtime-installer.ts';
import artifactsModule from '../../../packages/desktop-shared/src/node/antigravity/runtime-artifacts.ts';
import runtimeModule from '../../../packages/desktop-shared/src/node/antigravity/runtime.ts';
import spawnModule from '../../../packages/desktop-shared/src/node/provider-process/spawn.ts';

assert.equal(process.platform, 'win32');
const artifact = artifactsModule.getAntigravityRuntimeArtifact();
assert.ok(artifact, 'Windows runner needs a pinned Antigravity artifact.');
const scratch = await mkdtemp(join(tmpdir(), 'Antigravity qualification '));
try {
  const managedRootDir = join(scratch, 'managed');
  const installer = new installerModule.AntigravityRuntimeInstaller({
    root: managedRootDir,
    allowDownload: () => true,
    artifact,
  });
  const signal = AbortSignal.timeout(180_000);
  const installed = await installer.install(signal, () => {});
  const cwd = join(scratch, 'workspace');
  await mkdir(cwd);
  const runtime = await runtimeModule.openAntigravityRuntime({
    cwd,
    profile: join(scratch, 'Google profile'),
    managedRootDir,
    spawnProcess: spawnModule.spawnProviderProcessDirect,
    assertEnabled: () => {},
    owner: { kind: 'discovery', id: 'windows-install-qualification' },
    onUpdate: () => {},
    signal,
  });
  try {
    assert.equal(runtime.executable, await realpath(installed));
    const agent = runtime.client.getInitialization().agentInfo;
    assert.equal(agent?.version, artifact.version);
    console.log(
      `Verified Windows ${process.arch} managed ZIP, executable digest, Google Authenticode signature and ACP startup for ${agent.name} ${agent.version}.`,
    );
  } finally {
    await runtime.close();
  }
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
