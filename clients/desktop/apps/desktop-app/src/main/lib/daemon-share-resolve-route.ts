import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_SHARE_GRANTS,
  type CanopyCallerDescriptor,
  type CoreShareResolveParams,
  type CoreShareResolveResult,
} from '@canopy/protocol/canopy-core';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { daemonHostPlatform, declinedKind } from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's daemon route for the deep-link landing's share read
 * (`core.share.resolve`, CAN-9913 L7). Core-daemon is the only reader: an
 * unselected host, a latched or unreachable daemon, another data root, or a
 * daemon that declines the operation answers `cloud-unreachable`, never a
 * read from main.
 */

/** Every host: the read needs only the daemon's Cloud custody (no POSIX). */
export const DAEMON_SHARE_RESOLVE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const UNREACHABLE: CoreShareResolveResult = {
  ok: false,
  reason: 'cloud-unreachable',
};

const owner = new AbortController();

function unavailable(code: string, reason: string): CoreShareResolveResult {
  logMainProcessWarn('Share resolve daemon operation unavailable', {
    code,
    reason,
  });
  return UNREACHABLE;
}

export async function resolveShareInDaemon(
  params: Omit<CoreShareResolveParams, '_meta'>,
): Promise<CoreShareResolveResult> {
  const platform = daemonHostPlatform();
  if (
    platform === null ||
    !DAEMON_SHARE_RESOLVE_PLATFORMS[platform] ||
    getElectronDaemonHealth().isLatched()
  )
    return unavailable('platform_unselected', 'daemon_unselected');
  try {
    const context = await getElectronDaemonFilesContext();
    if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir())))
      return unavailable('data_root_mismatch', 'another data root spelling');
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:share-resolve',
      authorityId: context.authorityId,
      interfaceKind: 'desktop',
      grants: [CORE_SHARE_GRANTS.read],
    };
    const session = (
      await getElectronDaemonConnections().get(caller, owner.signal)
    ).client;
    if (!session.manifest.has('operations', 'core.share.resolve'))
      return unavailable('daemon_declined', 'operation_not_advertised');
    return await session.query('core.share.resolve', params);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) return unavailable('daemon_unreachable', reason);
    return unavailable(
      'daemon_declined',
      declinedKind(error) ?? 'unexpected_error',
    );
  }
}
