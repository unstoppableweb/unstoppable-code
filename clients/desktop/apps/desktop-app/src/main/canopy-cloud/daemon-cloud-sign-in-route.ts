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

/*
 * `settings:canopy-cloud-sign-in-step`, the browser sign-in and App Advisor's
 * sign-in (CAN-9905): core-daemon makes every Cloud request of the sign-in
 * (`core.integration.cloudAccount.signIn.step`) on macOS, Linux and Windows.
 * The step goes only to this build's daemon, over the launching desktop's
 * trusted connection, and only when the daemon's Cloud is main's own: a
 * signed-in answer carries the new desktop credential, and the request may
 * carry a password, a code or a key. Any daemon that cannot take the step is
 * a typed failure; main never makes the request itself.
 */

const ENDPOINT_OP = 'core.integration.cloudAccount.endpoint.get';
const STEP_OP = 'core.integration.cloudAccount.signIn.step';
/** Bounds the attach and endpoint read; the step keeps the daemon's deadlines. */
export const DAEMON_CLOUD_SIGN_IN_ATTACH_DEADLINE_MS = 15_000;
/** Past the daemon's own exchange deadline, so only a wedged step trips it. */
export const DAEMON_CLOUD_SIGN_IN_STEP_DEADLINE_MS = 120_000;

const owner = new AbortController();

/** Why core-daemon did not take a sign-in step; for logs, never the UI. */
export type DaemonCloudSignInUnavailableReason =
  | 'route_off'
  | 'health_latched'
  | 'another_build'
  | 'not_offered'
  | 'endpoint_mismatch'
  | 'local_only'
  | 'deadline_exceeded'
  | 'daemon_unavailable';

/** A sign-in step core-daemon could not take; main never takes it instead. */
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

/** The sign-in session; it outlives one caller's wait (owner signal). */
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

/** A daemon refusal's payload field, without trusting its shape. */
function refusalField(error: unknown, field: 'code' | 'kind'): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  const payload: unknown = Reflect.get(error, 'payload');
  return typeof payload === 'object' && payload !== null
    ? Reflect.get(payload, field)
    : Reflect.get(error, field);
}

/**
 * Runs one sign-in step on core-daemon. Rejects with a classified
 * {@link DaemonCloudSignInUnavailableError} when the daemon cannot take it,
 * with the caller's own abort reason when `signal` aborts, and with main's
 * own error when no Cloud is configured.
 */
export async function runCloudSignInStepInDaemon(
  params: CoreCloudAccountSignInStepParams,
  signal?: AbortSignal,
): Promise<CoreCloudAccountSignInStepResult> {
  // No configured Cloud: main's own error, as before the move.
  const expected = getCanopyCloudBaseUrl();
  if (!isDaemonCloudRouteSelected()) throw unavailable('route_off');
  signal?.throwIfAborted();
  const attachTimeout = AbortSignal.timeout(
    DAEMON_CLOUD_SIGN_IN_ATTACH_DEADLINE_MS,
  );
  const attachDeadline = signal
    ? AbortSignal.any([signal, attachTimeout])
    : attachTimeout;
  let client: ElectronDaemonClient;
  try {
    if (getElectronDaemonHealth().isLatched())
      throw unavailable('health_latched');
    client = await untilAborted(attachForSignIn(), attachDeadline);
    // Only this build's daemon sees a password, a code or a key.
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
      { signal: attachDeadline },
    );
    // Another Cloud's daemon never takes a step.
    if (!isSameCloudOrigin(baseUrl, expected))
      throw unavailable('endpoint_mismatch');
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DaemonCloudSignInUnavailableError) throw error;
    throw unavailable(
      attachTimeout.aborted ? 'deadline_exceeded' : 'daemon_unavailable',
    );
  }
  signal?.throwIfAborted();
  const stepTimeout = AbortSignal.timeout(
    DAEMON_CLOUD_SIGN_IN_STEP_DEADLINE_MS,
  );
  const stepDeadline = signal
    ? AbortSignal.any([signal, stepTimeout])
    : stepTimeout;
  try {
    return await client.instruction(STEP_OP, params, { signal: stepDeadline });
  } catch (error) {
    signal?.throwIfAborted();
    if (
      refusalField(error, 'code') === 'core.integration.cloudAccount.localOnly'
    )
      throw unavailable('local_only');
    // Input the step's schema refuses (a blank email or code) is the
    // person's to fix, not a service outage.
    if (refusalField(error, 'kind') === 'invalid_argument')
      throw new Error('Check the details you entered and try again.');
    throw unavailable(
      stepTimeout.aborted ? 'deadline_exceeded' : 'daemon_unavailable',
    );
  }
}
