import {
  CORE_INTEGRATION_CREDENTIAL_VALIDATE_SCHEMA_REVISION,
  type CanopyCloudCredentialStatus,
  type CoreIntegrationCredentialValidateResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  isDaemonCloudRouteSelected,
  isSameCloudOrigin,
  untilAborted,
} from './daemon-cloud-endpoint-route';

const OP = 'core.integration.cloudAccount.endpoint.get';
const owner = new AbortController();
const selected = isDaemonCloudRouteSelected;
const failure = (error: unknown): string =>
  daemonUnreachableReason(error) ?? 'declined';

const VALIDATE_OP = 'core.integration.credential.validate';
/** Covers attach, the endpoint read and the daemon's two 15 s Cloud requests. */
export const DAEMON_CLOUD_KEY_VALIDATE_DEADLINE_MS = 40_000;

/** A key's verdict with the Settings status it maps back to. */
export type DaemonCloudKeyVerdict = CoreIntegrationCredentialValidateResult & {
  readonly cloudStatus: CanopyCloudCredentialStatus;
};

/** Why core-daemon gave no verdict; never a reason to probe in main. */
export type DaemonCloudKeyUnavailableReason =
  | 'route_off'
  | 'health_latched'
  | 'another_build'
  | 'not_offered'
  | 'endpoint_mismatch'
  | 'no_status'
  | 'deadline_exceeded'
  | 'daemon_unavailable';

export type DaemonCloudKeyAnswer =
  | DaemonCloudKeyVerdict
  | { readonly unavailable: DaemonCloudKeyUnavailableReason };

const unavailable = (
  reason: DaemonCloudKeyUnavailableReason,
): DaemonCloudKeyAnswer => ({ unavailable: reason });

/**
 * `settings:validate-canopy-cloud-api-key` and App Advisor's key check
 * (CAN-9905): core-daemon probes every Cloud key, a candidate or the one the
 * app's account store holds, when its Cloud is `expected`, main's own. When
 * it cannot (the route is off, the daemon is another build's or another
 * Cloud's, does not offer the operation at revision 2, refuses, answers
 * without a status or misses the deadline) the answer says why, and the
 * caller reports the check unavailable: main never probes a key itself.
 * A caller's cancellation rejects. The daemon stores nothing.
 */
export async function validateCanopyCloudApiKeyInDaemon(
  expected: string,
  secret: string,
  signal: AbortSignal,
): Promise<DaemonCloudKeyAnswer> {
  if (!selected()) return unavailable('route_off');
  signal.throwIfAborted();
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(),
    DAEMON_CLOUD_KEY_VALIDATE_DEADLINE_MS,
  );
  const deadline = AbortSignal.any([signal, timeout.signal]);
  try {
    if (getElectronDaemonHealth().isLatched())
      return unavailable('health_latched');
    // The shared session keeps its own owner; only this wait is bounded.
    const client = await untilAborted(attachForValidate(), deadline);
    // Only this build's daemon carries the key: another build's may answer
    // a refusal with the server's own text.
    if (isAdmittedAnotherBuildDaemon(client.identity))
      return unavailable('another_build');
    // The version stamp alone cannot tell a daemon built before the fixed
    // refusal text: only a host advertising that revision gets the key.
    if (
      !client.manifest.has('operations', OP) ||
      !client.manifest.has('operations', VALIDATE_OP) ||
      (client.manifest.schemaRevisions?.get(VALIDATE_OP) ?? 1) <
        CORE_INTEGRATION_CREDENTIAL_VALIDATE_SCHEMA_REVISION
    )
      return unavailable('not_offered');
    const { baseUrl } = await client.query(OP, {}, { signal: deadline });
    // Another Cloud's daemon never sees the key.
    if (!isSameCloudOrigin(baseUrl, expected)) {
      logMainProcessWarn('Cloud endpoint daemon read', {
        code: 'endpoint_mismatch',
        reason: baseUrl ? 'other_cloud' : 'no_cloud',
      });
      return unavailable('endpoint_mismatch');
    }
    // The key leaves only for a caller still waiting.
    deadline.throwIfAborted();
    const verdict = await client.instruction(
      VALIDATE_OP,
      {
        credentialKind: 'canopyCloud.apiKey',
        secret,
        includeCloudStatus: true,
      },
      { signal: deadline },
    );
    const { cloudStatus } = verdict;
    // A success without its snapshot cannot rebuild main's status.
    return cloudStatus && (!verdict.valid || cloudStatus.snapshot)
      ? { ...verdict, cloudStatus }
      : unavailable('no_status');
  } catch (error) {
    signal.throwIfAborted();
    const reason = timeout.signal.aborted
      ? 'deadline_exceeded'
      : failure(error);
    logMainProcessWarn('Cloud key validate daemon read', {
      code: 'daemon_unavailable',
      reason,
    });
    return unavailable(
      reason === 'deadline_exceeded' ? reason : 'daemon_unavailable',
    );
  } finally {
    clearTimeout(timer);
  }
}

/** The key-check session; it outlives one caller's wait (owner signal). */
async function attachForValidate(): Promise<ElectronDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const session = await getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:cloud-key-validate',
      authorityId,
      interfaceKind: 'desktop',
      grants: ['core.integration.read', 'core.integration.write'],
    },
    owner.signal,
  );
  return session.client;
}
