import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import { createAntigravityRuntimeModule } from '@canopy/core-runtime/node/agent/providers';
import {
  ANTIGRAVITY_RUNTIME_VERSION,
  AntigravityRuntimeInstaller,
  getAntigravityRuntimeArtifact,
} from '@canopy/desktop-shared/node/antigravity/runtime-installer';
import { createDaemonEgressPolicy } from './egress-policy';

export function createDaemonAntigravityRuntime(
  dataRoot: string,
): RuntimeModule {
  const policy = createDaemonEgressPolicy();
  const allowsDownload = (): boolean =>
    policy.allowsAutomaticDaemonCall('runtime.npm-download');
  let cached: AntigravityRuntimeInstaller | undefined;
  function installer(): AntigravityRuntimeInstaller | undefined {
    if (cached) return cached;
    const artifact = getAntigravityRuntimeArtifact();
    if (!artifact) return undefined;
    cached = new AntigravityRuntimeInstaller({
      root: join(dataRoot, 'antigravity-runtime'),
      artifact,
      allowDownload: allowsDownload,
    });
    return cached;
  }
  const version = ANTIGRAVITY_RUNTIME_VERSION;
  return createAntigravityRuntimeModule({
    version,
    get supported(): boolean {
      return !!installer();
    },
    allowsDownload,
    async read() {
      const runtime = installer();
      const base = { version, supported: !!runtime };
      const state = await runtime?.inspect();
      if (state === 'verified')
        return { ...base, managed: true, phase: 'installed' };
      if (state === 'invalid')
        return {
          ...base,
          managed: false,
          phase: 'failed',
          problem: 'integrity',
        };
      return { ...base, managed: false, phase: 'idle' };
    },
    async install(signal, report) {
      await installer()?.install(signal, (phase) =>
        report(phase === 'downloading' ? 'downloading' : 'verifying'),
      );
    },
  });
}
