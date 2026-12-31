import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { lstat } from 'node:fs/promises';
import { ManagedRuntimeInstaller } from '../managed-runtime/installer';
import { verifyAntigravityExecutable } from './runtime-integrity';
import {
  antigravityArchiveLayout,
  type AntigravityRuntimeArtifact,
} from './runtime-artifacts';
export { getAntigravityRuntimeArtifact } from './runtime-artifacts';
export { ANTIGRAVITY_RUNTIME_VERSION } from './runtime-metadata';
export { verifyAntigravityExecutable } from './runtime-integrity';
export { verifyManagedExecutable } from '../managed-runtime/verification';

/** Google ships the executable at the root of each platform archive. */
export class AntigravityRuntimeInstaller extends ManagedRuntimeInstaller {
  private verifiedStamp?: string;
  constructor(options: {
    root: string;
    artifact: AntigravityRuntimeArtifact;
    allowDownload: () => boolean;
  }) {
    const layout = antigravityArchiveLayout(options.artifact);
    super({
      ...options,
      label: 'Antigravity',
      ...layout,
      archivePath: layout.executableName,
      source: 'github-release',
    });
  }

  async inspect(
    callerSignal?: AbortSignal,
  ): Promise<'missing' | 'verified' | 'invalid'> {
    callerSignal?.throwIfAborted();
    const info = await lstat(this.executable, { bigint: true }).catch(
      () => undefined,
    );
    if (!info) return 'missing';
    if (!info.isFile() || !(await this.isInstalled())) return 'invalid';
    try {
      const signal = callerSignal
        ? AbortSignal.any([callerSignal, AbortSignal.timeout(60_000)])
        : AbortSignal.timeout(60_000);
      if (hostPlatformOperatingSystem() === 'win32') {
        await verifyAntigravityExecutable(this.executable, signal);
      } else {
        const stamp = [
          info.dev,
          info.ino,
          info.size,
          info.mtimeNs,
          info.ctimeNs,
        ].join(':');
        if (stamp !== this.verifiedStamp) {
          await this.verify(signal);
          this.verifiedStamp = stamp;
        }
      }
      return 'verified';
    } catch (error) {
      if (callerSignal?.aborted) throw error;
      return 'invalid';
    }
  }
}
