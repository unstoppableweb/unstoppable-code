import { BRAND } from '@canopy/brand/current';
import { classifyError } from '@canopy/protocol/app-errors';
import {
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
  type CoreCloudAccountSignInStepParams,
  type CoreCloudAccountSignInStepResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getCanopyCloudBaseUrl } from './config';
import {
  isDaemonCloudRouteSelected,
  isSameCloudOrigin,
  untilAborted,
} from './daemon-cloud-endpoint-route';

const ENDPOINT_OP = 'core.integration.cloudAccount.endpoint.get';
const STEP_OP = 'core.integration.cloudAccount.signIn.step';
export const DAEMON_CLOUD_SIGN_IN_ATTACH_DEADLINE_MS = 15_000;
export const DAEMON_CLOUD_SIGN_IN_STEP_DEADLINE_MS = 120_000;

const owner = new AbortController();

export type DaemonCloudSignInUnavailableReason =
  | 'route_off'
  | 'health_latched'
  | 'another_build'
  | 'not_offered'
  | 'endpoint_mismatch'
  | 'local_only'
  | 'deadline_exceeded'
  | 'daemon_unavailable';

export class DaemonCloudSignInUnavailableError extends Error {
  constructor(readonly reason: DaemonCloudSignInUnavailableReason) {
    super(
      `The background service is unavailable, so you couldn't log in to ${BRAND.displayName} Cloud. Try again.`,
    );
    this.name = 'DaemonCloudSignInUnavailableError';
  }
}

function unavailable(reason: DaemonCloudSignInUnavailableReason): Error {
  logMainProcessWarn('Cloud sign-in daemon step', {
    code: 'daemon_unavailable',
    reason,
  });
  return classifyError(
    new DaemonCloudSignInUnavailableError(reason),
    'external.service_unavailable',
  );
}

async function attachForSignIn(): Promise<ElectronDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const session = await getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:cloud-sign-in',
      authorityId,
      interfaceKind: 'desktop',
      grants: [
        'core.integration.read',
        'core.integration.write',
        CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
      ],
    },
    owner.signal,
  );
  return session.client;
}

function refusalField(error: unknown, field: 'code' | 'kind'): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  const payload: unknown = Reflect.get(error, 'payload');
  return typeof payload === 'object' && payload !== null
    ? Reflect.get(payload, field)
    : Reflect.get(error, field);
}

export async function runCloudSignInStepInDaemon(
  params: CoreCloudAccountSignInStepParams,
): Promise<CoreCloudAccountSignInStepResult> {
  const expected = getCanopyCloudBaseUrl();
  if (!isDaemonCloudRouteSelected()) throw unavailable('route_off');
  const attachTimeout = AbortSignal.timeout(
    DAEMON_CLOUD_SIGN_IN_ATTACH_DEADLINE_MS,
  );
  let client: ElectronDaemonClient;
  try {
    if (getElectronDaemonHealth().isLatched())
      throw unavailable('health_latched');
    client = await untilAborted(attachForSignIn(), attachTimeout);
    if (isAdmittedAnotherBuildDaemon(client.identity))
      throw unavailable('another_build');
    if (
      !client.manifest.has('operations', ENDPOINT_OP) ||
      !client.manifest.has('operations', STEP_OP)
    )
      throw unavailable('not_offered');
    const { baseUrl } = await client.query(
      ENDPOINT_OP,
      {},
      { signal: attachTimeout },
    );
    if (!isSameCloudOrigin(baseUrl, expected))
      throw unavailable('endpoint_mismatch');
  } catch (error) {
    if (error instanceof DaemonCloudSignInUnavailableError) throw error;
    throw unavailable(
      attachTimeout.aborted ? 'deadline_exceeded' : 'daemon_unavailable',
    );
  }
  const stepTimeout = AbortSignal.timeout(
    DAEMON_CLOUD_SIGN_IN_STEP_DEADLINE_MS,
  );
  try {
    return await client.instruction(STEP_OP, params, { signal: stepTimeout });
  } catch (error) {
    if (
      refusalField(error, 'code') === 'core.integration.cloudAccount.localOnly'
    )
      throw unavailable('local_only');
    if (refusalField(error, 'kind') === 'invalid_argument')
      throw new Error('Check the details you entered and try again.');
    throw unavailable(
      stepTimeout.aborted ? 'deadline_exceeded' : 'daemon_unavailable',
    );
  }
}
