import {
  antigravityArchiveLayout,
  getAntigravityRuntimeArtifact,
  type AntigravityRuntimeArtifact,
} from '@canopy/desktop-shared/node/antigravity/runtime-artifacts';
import { getAntigravityRuntimeRootDir } from '@canopy/execution-engine/pipelines/config-paths';
import { ManagedRuntimeInstaller } from '../lib/managed-runtime-installer';

/** Google ships the executable at the root of each platform archive. */
export class AntigravityRuntimeInstaller extends ManagedRuntimeInstaller {
  constructor(options: {
    root: string;
    artifact: AntigravityRuntimeArtifact;
    fetchArchive?: typeof fetch;
    allowLoopback?: boolean;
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
}

let cached: { key: string; installer: AntigravityRuntimeInstaller } | undefined;

/**
 * The installer for this device's pinned artifact, or undefined where the
 * manifest has none. One instance per root and artifact, so concurrent
 * installs share the installer's single download.
 */
export function getAntigravityRuntimeInstaller(
  fetchArchive?: typeof fetch,
): AntigravityRuntimeInstaller | undefined {
  const artifact = getAntigravityRuntimeArtifact();
  if (!artifact) return undefined;
  const root = getAntigravityRuntimeRootDir();
  const key = JSON.stringify([root, artifact]);
  if (cached?.key === key && !fetchArchive) return cached.installer;
  const installer = new AntigravityRuntimeInstaller({
    root,
    artifact,
    fetchArchive,
    allowLoopback: typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__,
  });
  if (!fetchArchive) cached = { key, installer };
  return installer;
}
