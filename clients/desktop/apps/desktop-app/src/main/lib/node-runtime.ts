import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  bundledRuntimeTarget,
  verifyBundledNodeRuntime,
} from '@canopy/core-platform/packaged-runtime';
import { app } from 'electron';
import { join, resolve } from 'node:path';

/** Host-selected, private interpreter; never Electron, the SEA CLI or PATH. */
export async function getDesktopNodeRuntime(): Promise<{
  nodeProcess: { command: string };
  tsxCli: string;
}> {
  const platform = hostOperatingSystem();
  const target =
    platform === null ? null : bundledRuntimeTarget(platform, process.arch);
  if (platform === null || target === null) {
    throw new Error(
      `Unsupported desktop Node target: ${platform}-${process.arch}`,
    );
  }
  const directory = app.isPackaged
    ? join(process.resourcesPath, 'node-runtime')
    : resolve(process.cwd(), '.cache', 'desktop-node', target);
  try {
    const verified = await verifyBundledNodeRuntime(directory, {
      platform,
      arch: process.arch,
      requireTsx: true,
    });
    return {
      nodeProcess: { command: verified.nodeExecutablePath },
      tsxCli: verified.tsxCli,
    };
  } catch {
    throw new Error(
      `Bundled Node/TSX runtime is unavailable at ${directory}; stage the desktop Node runtime before launching development builds.`,
    );
  }
}
