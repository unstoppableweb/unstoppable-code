import { randomUUID } from 'node:crypto';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { W5RevisionConflictError } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import type { WorkspaceScriptsUpdateRequest } from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import {
  CoreWorkspaceScriptsUpdateParamsSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorkspaceScriptsUpdateParams,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { settingsRefusal } from './daemon-hook-settings-route';
import {
  acquireDaemonSession,
  hostPlatform,
  payloadOf,
} from './daemon-workspace-metadata-route';
import { isWritableScope } from './read-only-scope';

/**
 * `core.workspace.scripts.update` from Electron main to the daemon
 * (CAN-9912, CAN-9913 PR 7.11bi). The daemon's hosted metadata module
 * (W7a-3) serves it, and every same-user connection holds
 * `core.workspace.write` there, so no peer proof is needed. Only the local
 * window's own saves are sent; a host that isn't selected or a daemon that
 * doesn't offer the operation keeps the save in process. When `failClosed`
 * is enabled (production), a pre-send daemon outage (latched, host setup or
 * dial/connection failure, or a pre-dispatch lapsed lease) refuses as
 * `unavailable` with the same idempotency key and zero local write or
 * `afterSend`. Nothing falls back after the send: a lost answer is refused
 * as "may have completed".
 */

/** Which hosts send script saves to the daemon. */
export const DAEMON_WORKSPACE_SCRIPTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const SCRIPTS_UPDATE = 'core.workspace.scripts.update';

export interface DaemonWorkspaceScriptsClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorkspaceScriptsRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorkspaceScriptsClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /** Called with each routed save's settlement, so shutdown can wait for it. */
  readonly track?: (pending: Promise<unknown>) => void;
  /**
   * Called once a sent save settles, answered or not, with its workspace: the
   * daemon may have written that manifest, so main stops serving it cached.
   */
  readonly afterSend?: (workspaceId: string) => void;
  /**
   * When true, pre-send daemon outages (latched, host setup or dial/connection
   * failure, or pre-dispatch lapsed lease) refuse as `unavailable` with the
   * same idempotency key rather than falling back in process. Defaults to
   * false.
   */
  readonly failClosed?: boolean;
}

export interface DaemonWorkspaceScriptsRoute {
  /** True when the daemon took the save; false keeps it in process. */
  run(
    params: CoreWorkspaceScriptsUpdateParams,
    idempotencyKey: string,
  ): Promise<boolean>;
}

function scriptsUnavailable(
  idempotencyKey: string,
  leaseLapsed?: boolean,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: leaseLapsed
      ? 'The background service is unavailable. Try again.'
      : 'The script change may have completed. Check this workspace before trying again.',
    details: leaseLapsed
      ? { idempotencyKey, reason: 'lease_lapsed' }
      : { idempotencyKey },
    retry: { kind: 'same_idempotency_key' },
  });
}

const WORKSPACE_ERROR_PREFIX = 'core.workspace.';

/**
 * The daemon's commit-log refusals by their A7 code suffix, so the script
 * boundary maps them to the same `core.script.*` codes as an in-process save.
 */
const COMMIT_REFUSALS = new Map<string, W5CommitRefusedError['reason']>([
  ['idempotencyKeyReused', 'key-reused'],
  ['outcomeExpired', 'outcome-expired'],
  ['recoveryRequired', 'recovery-required'],
  ['requestInProgress', 'in-progress'],
]);

/** A definite W5 commit refusal as the error an in-process save raises. */
function commitRefusal(payload: CanopyErrorPayload): Error | undefined {
  const { code, details: raw, message } = payload;
  if (!code?.startsWith(WORKSPACE_ERROR_PREFIX)) return undefined;
  const suffix = code.slice(WORKSPACE_ERROR_PREFIX.length);
  const details =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? raw
      : undefined;
  if (suffix === 'revisionConflict') {
    return details &&
      typeof details.resource === 'string' &&
      typeof details.expected === 'number' &&
      typeof details.actual === 'number'
      ? new W5RevisionConflictError(
          details.resource,
          details.expected,
          details.actual,
        )
      : new W5CommitRefusedError('revision-conflict', message);
  }
  const reason = COMMIT_REFUSALS.get(suffix);
  if (reason === undefined) return undefined;
  return new W5CommitRefusedError(
    reason === 'recovery-required' && details?.reason === 'unapplied-change'
      ? 'unapplied-change'
      : reason,
    message,
  );
}

/** Constructing the route makes no daemon contact. */
export function createDaemonWorkspaceScriptsRoute(
  options: DaemonWorkspaceScriptsRouteOptions,
): DaemonWorkspaceScriptsRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_WORKSPACE_SCRIPTS_PLATFORMS[platform];
  const failClosed = Boolean(options.failClosed);
  return {
    async run(params, idempotencyKey) {
      if (!selected || (!failClosed && options.reachable?.() === false))
        return false;
      const client = await acquireDaemonSession(
        options,
        failClosed,
        idempotencyKey,
      );
      if (!client || !client.manifest.has('operations', SCRIPTS_UPDATE))
        return false;
      const pending = (async (): Promise<boolean> => {
        try {
          await client.instruction(SCRIPTS_UPDATE, params, {
            signal: client.signal,
            metadata: { idempotencyKey },
          });
        } catch (error) {
          const payload = payloadOf(error);
          if (
            failClosed &&
            payload !== null &&
            payload.kind === 'not_found' &&
            payload.code === undefined &&
            payload.message === DAEMON_LEASE_REQUIRED_MESSAGE &&
            payload.retry.kind !== 'same_idempotency_key'
          )
            throw scriptsUnavailable(idempotencyKey, true);
          options.afterSend?.(params.workspaceId);
          const refused =
            payload && (settingsRefusal(payload) ?? commitRefusal(payload));
          if (refused) throw refused;
          if (
            payload === null ||
            payload.retry.kind === 'same_idempotency_key' ||
            client.signal.aborted
          )
            throw scriptsUnavailable(idempotencyKey);
          throw new CanopyOperationError(payload);
        }
        options.afterSend?.(params.workspaceId);
        return true;
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

let active: DaemonWorkspaceScriptsRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonWorkspaceScriptsRoute(
  route: DaemonWorkspaceScriptsRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/** The caller behind an unwired script save, when main knows it. */
export type WorkspaceScriptsRouteCaller = CanopyCallerDescriptor;

/**
 * An unwired save on the registered route: true when the daemon took it,
 * false to run it in process. Only the local window's own IPC save is sent.
 * A read-only scope and a request the wire can't carry stay in process, so
 * their refusals are the boundary's own; so does a workspace the daemon's
 * fence reserves, which it would refuse.
 */
export function routeWorkspaceScriptsUpdate(
  request: WorkspaceScriptsUpdateRequest,
  routeCaller?: WorkspaceScriptsRouteCaller,
): Promise<boolean> {
  const { workspaceId, expectedRevision, change, idempotencyKey } = request;
  if (
    !active ||
    !isDaemonRoutableWindowCaller(routeCaller) ||
    !isWritableScope(workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId)
  )
    return Promise.resolve(false);
  const params = CoreWorkspaceScriptsUpdateParamsSchema.safeParse({
    workspaceId,
    ...(expectedRevision !== undefined && { expectedRevision }),
    change,
  });
  if (!params.success) return Promise.resolve(false);
  return active.run(params.data, idempotencyKey ?? randomUUID());
}
