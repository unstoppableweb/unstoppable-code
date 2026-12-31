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
export const DAEMON_CLOUD_KEY_VALIDATE_DEADLINE_MS = 40_000;

export type DaemonCloudKeyVerdict = CoreIntegrationCredentialValidateResult & {
  readonly cloudStatus: CanopyCloudCredentialStatus;
};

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
    const client = await untilAborted(attachForValidate(), deadline);
    if (isAdmittedAnotherBuildDaemon(client.identity))
      return unavailable('another_build');
    if (
      !client.manifest.has('operations', OP) ||
      !client.manifest.has('operations', VALIDATE_OP) ||
      (client.manifest.schemaRevisions?.get(VALIDATE_OP) ?? 1) <
        CORE_INTEGRATION_CREDENTIAL_VALIDATE_SCHEMA_REVISION
    )
      return unavailable('not_offered');
    const { baseUrl } = await client.query(OP, {}, { signal: deadline });
    if (!isSameCloudOrigin(baseUrl, expected)) {
      logMainProcessWarn('Cloud endpoint daemon read', {
        code: 'endpoint_mismatch',
        reason: baseUrl ? 'other_cloud' : 'no_cloud',
      });
      return unavailable('endpoint_mismatch');
    }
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
