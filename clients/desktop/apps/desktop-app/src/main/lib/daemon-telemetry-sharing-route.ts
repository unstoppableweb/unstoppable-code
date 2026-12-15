import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_CONFIG_TELEMETRY_SHARING_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { isDataSharingOptInFeature } from '@canopy/protocol/canopy-server';
import type { DataSharingOptInResult } from '@canopy/desktop-shared/types';
import { isCanopyCloudSessionExpired } from '../canopy-cloud/session-status';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  peekElectronDaemonHost,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { readCanopyCloudAccountWithStatus } from './canopy-cloud-account-store';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';
import {
  readTelemetrySharingChoiceRevision,
  runAfterPendingPreferenceSaves,
  syncPreferencesFromAuthority,
} from './preferences-store';

/**
 * Electron main's daemon route for `telemetry-sharing:enable-for-feature` via
 * `core.config.telemetrySharing.enable` (CAN-9905 / CAN-6997).
 *
 * Selected on macOS, Linux, and Windows (`win32: true`) over main's proven
 * launching desktop peer. Core-daemon owns both the cloud-account custody
 * policy check and the `preferences.json` write. Main binds its active account
 * identity (`expectedAccountId`), serializes dispatch after any pending
 * preference saves in main's outbox, refreshes a stale pre-handover session
 * once after verified owner handover, and has no in-process write fallback:
 * any daemon outage, mismatch, held outbox save, or refusal fails closed.
 * Inside the serialized step, right before dispatch, it drops the opt-in if a
 * newer Privacy (`telemetrySharing`) save landed since the request arrived,
 * and re-reads main's active account, refusing when it changed or is gone.
 */

export const DAEMON_TELEMETRY_SHARING_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_ENABLE = 'core.config.telemetrySharing.enable' as const;
const MAX_EXPECTED_ACCOUNT_ID_LENGTH = 256;

type AcquiredTelemetrySession = {
  readonly client: ElectronDaemonClient;
  readonly recoveredOwnership: boolean;
};

let owner = new AbortController();
let refreshedHandoverDaemonKey: string | null = null;
let inFlightAcquire: Promise<AcquiredTelemetrySession | null> | null = null;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readActiveMainAccountId(): Promise<string | null> {
  let read: Awaited<ReturnType<typeof readCanopyCloudAccountWithStatus>>;
  try {
    read = await readCanopyCloudAccountWithStatus({ cache: false });
  } catch {
    return null;
  }
  if (
    read.status !== 'ok' ||
    !read.entry ||
    !read.entry.apiKey.trim() ||
    isCanopyCloudSessionExpired(read.entry)
  ) {
    return null;
  }
  const accountId = read.entry.account?.id.trim();
  if (
    !accountId ||
    accountId.length === 0 ||
    accountId.length > MAX_EXPECTED_ACCOUNT_ID_LENGTH
  ) {
    return null;
  }
  return accountId;
}

function isVerifiedLaunchingPeer(): boolean {
  return peekElectronDaemonHost()?.owner.hasSpawned() === true;
}

async function claimDaemonOwnership(): Promise<void> {
  try {
    const { getDaemonPipelineOwnerClient } =
      await import('../canopy-runtime/electron-daemon-owner');
    await getDaemonPipelineOwnerClient();
  } catch {
    // Another desktop owns the daemon, or owner handover failed; the caller
    // rechecks `isVerifiedLaunchingPeer()` and fails closed when unproven.
  }
}

function daemonIdentityKey(client: ElectronDaemonClient): string {
  const identity: ElectronDaemonClient['identity'] | undefined =
    client.identity;
  return identity
    ? `${identity.runtimeId}\0${identity.daemonEpoch}`
    : 'default';
}

async function connectSession(caller: CanopyCallerDescriptor): Promise<{
  readonly session: ElectronDaemonSession<ElectronDaemonClient>;
  readonly client: ElectronDaemonClient;
}> {
  try {
    const session = await getElectronDaemonConnections().get(
      caller,
      owner.signal,
    );
    return { session, client: session.client };
  } catch (error) {
    throw owner.signal.aborted || daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'connection_lost');
  }
}

async function acquireSessionOnce(): Promise<AcquiredTelemetrySession | null> {
  const health = getElectronDaemonHealth();
  if (health.isLatched()) {
    return null;
  }
  health.setConsumerEnabled('preferences', true);

  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    logMainProcessWarn('Telemetry sharing enable unavailable', {
      operation: OP_ENABLE,
      code: 'data_root_mismatch',
    });
    return null;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:telemetry-sharing',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CONFIG_TELEMETRY_SHARING_GRANTS.write],
  };

  let connected = await connectSession(caller);
  let recoveredOwnership = false;
  if (!connected.client.manifest.has('operations', OP_ENABLE)) {
    const daemonKey = daemonIdentityKey(connected.client);
    if (refreshedHandoverDaemonKey === daemonKey) {
      return null;
    }
    if (!isVerifiedLaunchingPeer()) {
      recoveredOwnership = true;
      await claimDaemonOwnership();
    }
    if (!isVerifiedLaunchingPeer()) {
      return null;
    }
    // Reopen once after verified owner handover so a session opened before or
    // during handover does not stay stuck on an earlier grant-filtered manifest.
    recoveredOwnership = true;
    const previousKey = refreshedHandoverDaemonKey;
    refreshedHandoverDaemonKey = daemonKey;
    await connected.session.close().catch(() => undefined);
    try {
      connected = await connectSession(caller);
    } catch (error) {
      refreshedHandoverDaemonKey = previousKey;
      throw error;
    }
    refreshedHandoverDaemonKey = daemonIdentityKey(connected.client);
    if (!connected.client.manifest.has('operations', OP_ENABLE)) {
      return null;
    }
  }
  return { client: connected.client, recoveredOwnership };
}

async function acquireSession(): Promise<AcquiredTelemetrySession | null> {
  if (inFlightAcquire !== null) {
    return inFlightAcquire;
  }
  const attempt = acquireSessionOnce();
  inFlightAcquire = attempt;
  try {
    return await attempt;
  } finally {
    if (inFlightAcquire === attempt) {
      inFlightAcquire = null;
    }
  }
}

export async function enableTelemetrySharingForFeatureInDaemon(
  request: unknown,
): Promise<DataSharingOptInResult> {
  if (!isRecord(request) || !isDataSharingOptInFeature(request.feature)) {
    return { status: 'refused', reason: 'invalid-request' };
  }
  const feature = request.feature;
  const organizationId = request.organizationId;
  if (organizationId !== null && typeof organizationId !== 'string') {
    return { status: 'refused', reason: 'invalid-request' };
  }

  const choiceRevision = readTelemetrySharingChoiceRevision();
  const expectedAccountId = await readActiveMainAccountId();
  if (expectedAccountId === null) {
    return { status: 'refused', reason: 'account-unavailable' };
  }

  const platform = hostPlatform();
  if (
    platform === null ||
    DAEMON_TELEMETRY_SHARING_PLATFORMS[platform] !== true ||
    getElectronDaemonHealth().isLatched()
  ) {
    return { status: 'refused', reason: 'save-failed' };
  }

  // Acquire the daemon session — including any verified-handover ownership
  // claim (whose takeover budget can wait up to 30s) — outside the shared
  // preference write queue so unrelated preference saves (domain or
  // client-local) are never blocked by ownership recovery.
  let acquired: AcquiredTelemetrySession | null;
  try {
    acquired = await acquireSession();
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('preferences', reason);
      logMainProcessWarn('Telemetry sharing enable unavailable', {
        operation: OP_ENABLE,
        code: 'daemon_unreachable',
        reason,
      });
    }
    return { status: 'refused', reason: 'save-failed' };
  }
  if (acquired === null) {
    return { status: 'refused', reason: 'save-failed' };
  }

  if (acquired.recoveredOwnership) {
    const currentAccountId = await readActiveMainAccountId();
    if (currentAccountId !== expectedAccountId) {
      return { status: 'refused', reason: 'account-unavailable' };
    }
  }

  const client = acquired.client;
  let serialized: Awaited<
    ReturnType<typeof runAfterPendingPreferenceSaves<DataSharingOptInResult>>
  >;
  try {
    serialized = await runAfterPendingPreferenceSaves(
      async (): Promise<DataSharingOptInResult> => {
        if (getElectronDaemonHealth().isLatched() || owner.signal.aborted) {
          return { status: 'refused', reason: 'save-failed' };
        }
        if (client.signal.aborted) {
          getElectronDaemonHealth().noteFallback(
            'preferences',
            'connection_lost',
          );
          return { status: 'refused', reason: 'save-failed' };
        }
        // Final dispatch boundary, after every queue and outbox wait: the
        // account must still be the one this request was bound to.
        if ((await readActiveMainAccountId()) !== expectedAccountId) {
          return { status: 'refused', reason: 'account-unavailable' };
        }
        // A newer Privacy choice saved while this opt-in waited (ownership
        // recovery, earlier saves, outbox drain) wins over the opt-in.
        if (readTelemetrySharingChoiceRevision() !== choiceRevision) {
          logMainProcessWarn('Telemetry sharing enable superseded', {
            operation: OP_ENABLE,
            code: 'newer_privacy_choice',
          });
          return { status: 'refused', reason: 'save-failed' };
        }
        if (getElectronDaemonHealth().isLatched() || owner.signal.aborted) {
          return { status: 'refused', reason: 'save-failed' };
        }

        let result: DataSharingOptInResult;
        try {
          result = await client.instruction(
            OP_ENABLE,
            {
              feature,
              organizationId,
              expectedAccountId,
            },
            { signal: owner.signal },
          );
        } catch (error) {
          const wrapped =
            client.signal.aborted && !owner.signal.aborted
              ? markUnreachable(error, 'connection_lost')
              : error;
          const reason = daemonUnreachableReason(wrapped);
          if (reason !== null) {
            getElectronDaemonHealth().noteFallback('preferences', reason);
          }
          return { status: 'refused', reason: 'save-failed' };
        }

        if (result.status === 'saved') {
          await syncPreferencesFromAuthority();
        }
        return result;
      },
    );
  } catch {
    return { status: 'refused', reason: 'save-failed' };
  }

  if (serialized.status !== 'ran') {
    return { status: 'refused', reason: 'save-failed' };
  }
  return serialized.result;
}

/** Tests only: abort and reset the shared main-process telemetry-sharing session. */
export function resetDaemonTelemetrySharingSessionForTests(): void {
  owner.abort();
  owner = new AbortController();
  refreshedHandoverDaemonKey = null;
  inFlightAcquire = null;
}
