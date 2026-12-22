import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_WORKSPACE_BOUND_CREATE_GRANTS,
  CoreWorkspaceBoundCreateResultSchema,
  type CanopyCallerDescriptor,
  type CoreWorkspaceBoundCreateParams,
  type CoreWorkspaceBoundCreateResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

/*
 * CAN-9907 L0 D1: Electron main's client for the organization project
 * setup's bound workspace creates (`core.workspace.bound.create`). core-daemon
 * decides and commits them; main keeps no create of its own for a bound
 * single-repo or multi-repo setup, so a daemon that cannot be reached is a
 * typed `unavailable` failure, never an in-process write.
 */

/** Every desktop platform sends bound creates to core-daemon. */
export const DAEMON_WORKSPACE_BOUND_CREATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_WORKSPACE_BOUND_CREATE_CLIENT_ID =
  'electron-main:workspace-bound-create';

const OPERATION = 'core.workspace.bound.create' as const;
/** Identity probes run Git per indexed single-repo checkout. */
const CREATE_DEADLINE_MS = 120_000;

type BoundCreateConnection = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type BoundCreateClient = Pick<
  BoundCreateConnection['client'],
  'instruction' | 'manifest' | 'signal'
>;

/** Injected by the route suite only. */
export interface WorkspaceBoundCreateRouteDeps {
  readonly os?: () => PlatformOperatingSystem;
  readonly isLatched?: () => boolean;
  readonly getClient?: () => Promise<BoundCreateClient>;
}

const lifetime = new AbortController();

export function unavailableBoundCreateError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.workspace.boundCreate.storageUnavailable',
    message:
      "The app's background service couldn't add the project. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

async function acquireClient(): Promise<BoundCreateClient> {
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: DAEMON_WORKSPACE_BOUND_CREATE_CLIENT_ID,
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_WORKSPACE_BOUND_CREATE_GRANTS.write],
  };
  return (await getElectronDaemonConnections().get(caller, lifetime.signal))
    .client;
}

function isLapsedLease(error: unknown): boolean {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

/** Whether a refusal says the id or checkout belongs to something else. */
export function isBoundCreateIdentityInUse(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.workspace.boundCreate.identityInUse'
  );
}

/** `core.workspace.bound.create` on core-daemon. */
export async function createBoundWorkspaceOnDaemon(
  params: CoreWorkspaceBoundCreateParams,
  deps: WorkspaceBoundCreateRouteDeps = {},
): Promise<CoreWorkspaceBoundCreateResult> {
  const os = (deps.os ?? hostPlatformOperatingSystem)();
  if (!DAEMON_WORKSPACE_BOUND_CREATE_PLATFORMS[os])
    throw unavailableBoundCreateError();
  const latched =
    deps.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw unavailableBoundCreateError();
  try {
    const client = await (deps.getClient ?? acquireClient)();
    // A daemon that does not offer the create decides nothing here.
    if (!client.manifest.has('operations', OPERATION))
      throw unavailableBoundCreateError();
    try {
      const result = await client.instruction(OPERATION, params, {
        metadata: {
          deadlineAt: new Date(Date.now() + CREATE_DEADLINE_MS).toISOString(),
        },
      });
      return CoreWorkspaceBoundCreateResultSchema.parse(result);
    } catch (error) {
      throw client.signal.aborted && !lifetime.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    if (daemonUnreachableReason(error) !== null || isLapsedLease(error))
      throw unavailableBoundCreateError();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
