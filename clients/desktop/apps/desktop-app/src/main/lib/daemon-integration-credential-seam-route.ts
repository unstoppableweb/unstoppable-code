/**
 * Lane 7 slice 7.9j (CAN-9913): Integration credential write route for the
 * Lane 7 seam. Returned by `createIntegrationCredentialDaemonRoute` and
 * registered under DAEMON_DOMAIN_IDS.integrationCredential. Callers that
 * resolve the route via getDaemonDomainRoute get this object; they call its
 * methods directly and receive typed errors — no silent in-process fallback
 * when the route is on.
 *
 * The daemon vault is the authoritative store; Electron main acts as a
 * forwarding proxy for credential.set and credential.clear. Both ops require
 * `core.integration.write`, which every desktop-peer session holds.
 *
 * win32: true — Windows main is the proven peer since CAN-5771 D19.
 */

import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_INTEGRATION_GRANTS,
  type CanopyErrorPayload,
  type CoreIntegrationCredentialClearParams,
  type CoreIntegrationCredentialResult,
  type CoreIntegrationCredentialSetParams,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/** Which hosts forward integration credential writes to the daemon vault. All OS — win32 proven peer since CAN-5771 D19. */
export const DAEMON_INTEGRATION_CREDENTIAL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface IntegrationCredentialRequest {
  readonly idempotencyKey: string;
  readonly signal: AbortSignal;
}

export interface IntegrationCredentialClearRequest {
  readonly signal: AbortSignal;
}

export interface IntegrationCredentialDaemonRoute {
  set(
    params: CoreIntegrationCredentialSetParams,
    request: IntegrationCredentialRequest,
  ): Promise<CoreIntegrationCredentialResult>;
  clear(
    params: CoreIntegrationCredentialClearParams,
    request: IntegrationCredentialClearRequest,
  ): Promise<CoreIntegrationCredentialResult>;
}

const owner = new AbortController();

/**
 * The session itself, for a stream main keeps open across daemon restarts
 * (the shared-run comment events, CAN-10301 A2): its lease reconnects.
 */
export async function getIntegrationCredentialSession(): Promise<
  ElectronDaemonSession<ElectronDaemonClient>
> {
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  return getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:integration-credential',
      authorityId,
      interfaceKind: 'desktop',
      grants: [CORE_INTEGRATION_GRANTS.write],
    },
    owner.signal,
  );
}

async function getSession(): Promise<ElectronDaemonClient> {
  return (await getIntegrationCredentialSession()).client;
}

function retryFor(
  payload: CanopyErrorPayload,
  keyed: boolean,
): CanopyErrorPayload {
  return keyed &&
    (payload.kind === 'unavailable' || payload.kind === 'deadline_exceeded') &&
    payload.retry.kind === 'same_request'
    ? { ...payload, retry: { ...payload.retry, kind: 'same_idempotency_key' } }
    : payload;
}

function wrapError(error: unknown, keyed: boolean, lost: boolean): never {
  const reason =
    daemonUnreachableReason(error) ?? (lost ? 'connection_lost' : null);
  const normalized =
    error instanceof CanopyClientError
      ? new CanopyOperationError(retryFor(error.payload, keyed), error)
      : error instanceof CanopyOperationError
        ? new CanopyOperationError(
            retryFor(error.payload, keyed),
            error.runtimeCause,
          )
        : reason
          ? new CanopyOperationError(
              {
                kind: 'unavailable',
                message: 'Desktop daemon is unreachable.',
                retry: {
                  kind: keyed ? 'same_idempotency_key' : 'same_request',
                },
              },
              error,
            )
          : error;
  throw reason ? markUnreachable(normalized, reason) : normalized;
}

export async function runOnDaemon<T>(
  keyed: boolean,
  run: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  let session: ElectronDaemonClient | undefined;
  try {
    session = await getSession();
    return await run(session);
  } catch (error) {
    wrapError(
      error,
      keyed,
      session !== undefined && session.signal.aborted && !owner.signal.aborted,
    );
  }
}

/**
 * Returns the integration credential daemon route when this platform is
 * selected, or null on ineligible platforms (CAN-9913 PR 7.9j).
 * Called by the Lane 7 cutover factory.
 */
export function createIntegrationCredentialDaemonRoute(): IntegrationCredentialDaemonRoute | null {
  try {
    if (!DAEMON_INTEGRATION_CREDENTIAL_PLATFORMS[hostPlatformOperatingSystem()])
      return null;
  } catch {
    return null;
  }
  return {
    set: (params, { idempotencyKey, signal }) =>
      runOnDaemon(true, (s) =>
        s.instruction('core.integration.credential.set', params, {
          metadata: { idempotencyKey },
          signal,
        }),
      ),
    clear: (params, { signal }) =>
      runOnDaemon(false, (s) =>
        s.instruction('core.integration.credential.clear', params, { signal }),
      ),
  };
}
