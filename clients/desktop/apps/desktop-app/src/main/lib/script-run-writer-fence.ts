import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import {
  forceStopScriptRunGroup,
  identifyScriptRunChild,
  listScriptRunGroup,
  reapScriptRunChild,
  stopScriptRunChild,
  type ScriptRunChild,
  type ScriptRunChildReap,
  type ScriptRunChildStop,
  type ScriptRunGroupListing,
  type ScriptRunGroupStop,
  type ScriptRunStopOwnership,
  type ScriptRunWriter,
  type ScriptRunWriterFence,
  type ScriptRunWriterState,
} from '@canopy/core-runtime/node/script/execution';
import type { PlatformSupervisionServices } from '@canopy/core-runtime';
import {
  selectOwnedChildNativePath,
  selectWindowsProcessPath,
} from '../canopy-runtime/electron-daemon-host';
import { isDaemonScriptStopPlatform } from './daemon-script-route-context';

let supervision: PlatformSupervisionServices | undefined;

function getSupervision(): PlatformSupervisionServices {
  if (supervision) return supervision;
  const os = hostPlatformOperatingSystem();
  const windowsProcessPath =
    os === 'win32' ? selectWindowsProcessPath({}) : undefined;
  const ownedChildPath =
    os === 'win32' ? selectOwnedChildNativePath({}) : undefined;
  supervision = hostPlatformServices(createPlatformEndpointServices(os), {
    ...(windowsProcessPath && { windowsProcessPath }),
    ...(ownedChildPath !== undefined && { ownedChildPath }),
  }).supervision;
  return supervision;
}

/** Electron main's run-log writer fence, over the host's process inspector (as `pipelines/pipeline-owner-fence.ts`). */
export const desktopScriptRunWriterFence: ScriptRunWriterFence = {
  spawner: 'electron',
  // A record without a spawner came from a daemon, which reaps it (CAN-6485).
  signalOnlySpawner: 'electron',
  // Where Stop routes to the daemon, main never ends a daemon-started run.
  get stopOwnership(): ScriptRunStopOwnership | undefined {
    let platform: ReturnType<typeof hostPlatformOperatingSystem> | null = null;
    try {
      platform = hostPlatformOperatingSystem();
    } catch {
      platform = null;
    }
    return isDaemonScriptStopPlatform(platform) ? 'own-or-legacy' : undefined;
  },
  async self(): Promise<ScriptRunWriter | null> {
    const found = await getSupervision().inspectProcess({ pid: process.pid });
    return found.state === 'running'
      ? { pid: process.pid, startIdentity: found.startIdentity }
      : null;
  },
  async inspect(writer: ScriptRunWriter): Promise<ScriptRunWriterState> {
    try {
      const found = await getSupervision().inspectProcess({ pid: writer.pid });
      if (found.state === 'running')
        return found.startIdentity === writer.startIdentity
          ? 'running'
          : 'gone';
      return found.state === 'absent' ? 'gone' : 'unverifiable';
    } catch {
      return 'unverifiable';
    }
  },
  /** A script process's identity as it starts, read as the daemon reads it (CAN-6485). */
  identifyChild(pid): Promise<ScriptRunChild | null> {
    return identifyScriptRunChild(pid, getSupervision());
  },
  /** The proven reap after an app crash (CAN-6485), as the daemon reaps (CAN-6482). */
  reapChild(child, options): Promise<ScriptRunChildReap> {
    return reapScriptRunChild(child, options, getSupervision());
  },
  /** A user's Stop of an orphaned run (CAN-6482 part 2), proven as the daemon proves it. */
  stopChild(child, mode): Promise<ScriptRunChildStop> {
    return stopScriptRunChild({ child, mode, supervision: getSupervision() });
  },
  /** An orphaned run's group members (CAN-6601), read as the daemon reads them. */
  listGroup(child, runStartedAtMs, runId): Promise<ScriptRunGroupListing> {
    return listScriptRunGroup({
      child,
      runStartedAtMs,
      runId,
      supervision: getSupervision(),
    });
  },
  /** A user's confirmed group Force stop (CAN-6601), proven as the daemon proves it. */
  stopGroup(
    child,
    runStartedAtMs,
    runId,
    members,
  ): Promise<ScriptRunGroupStop> {
    return forceStopScriptRunGroup({
      child,
      runStartedAtMs,
      runId,
      members,
      supervision: getSupervision(),
    });
  },
};
