import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import type { WorktreeHooksSetPausedRequest } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-pause';
import {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import {
  decodeW5WorktreeHooksPausedOutcome,
  type W5WorktreeHooksPausedOutcome,
} from '@canopy/core-runtime/node/w5/worktree-outcome';
import {
  CoreWorktreeHooksSetPausedParamsSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorktreeHooksSetPausedParams,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  acquireDaemonSession,
  hostPlatform,
  payloadOf,
} from './daemon-workspace-metadata-route';
import { isWritableScope } from './read-only-scope';

/**
 * `core.worktree.hooks.setPaused` from Electron main to the daemon (CAN-8885,
 * CAN-9913). The daemon serves it to this app's own proven peer only, never a
 * window. On a selected host, main sends each unwired local-window change on
 * its own session; a host that isn't selected, or a daemon that doesn't offer
 * the operation to this peer, keeps the change in process. When `failClosed`
 * is enabled (production), a pre-send daemon outage (latched, host setup or
 * dial/connection failure, pre-send session abort, or a pre-dispatch lapsed
 * lease) refuses as `unavailable` with the same idempotency key and zero local
 * write or `afterWrite`. Nothing falls back after the send: a lost answer is
 * refused as "may have completed". Main runs its list effects itself when a
 * routed change lands or its outcome is unknown, and never after no change or
 * a refusal.
 */

/** Which hosts send hook pauses to the daemon. */
export const DAEMON_HOOK_PAUSE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // CAN-9905: Windows main is the proven peer of the daemon it spawned
  // (CAN-5771 D19, #13001); an attached desktop is no peer and falls back pre-send.
  win32: true,
};

const SET_PAUSED = 'core.worktree.hooks.setPaused';

/** The settings refusals a routed change answers as the in-process boundary does. */
const SETTINGS_REFUSALS: readonly ScriptHookSettingsRefusal[] = [
  'read-only-scope',
  'invalid-request',
  'not-found',
  'configuration-unavailable',
  'worktrees-unavailable',
];

function isSettingsRefusal(
  reason: string,
): reason is ScriptHookSettingsRefusal {
  return SETTINGS_REFUSALS.some((refusal) => refusal === reason);
}

export interface DaemonHookPauseClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonHookPauseRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonHookPauseClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /** Main's list effects for a routed change that landed or may have. */
  readonly afterWrite: (workspaceId: string) => Promise<void>;
  /** Called with each routed change's settlement, so shutdown can wait for it. */
  readonly track?: (pending: Promise<unknown>) => void;
  /**
   * When true, pre-send daemon outages (latched, host setup or dial/connection
   * failure, pre-send session abort, or pre-dispatch lapsed lease) refuse as
   * `unavailable` with the same idempotency key and zero `afterWrite` rather
   * than falling back in process. Defaults to false.
   */
  readonly failClosed?: boolean;
}

export interface DaemonHookPauseRoute {
  /** The daemon's outcome, or undefined when the change stays in process. */
  run(
    params: CoreWorktreeHooksSetPausedParams,
  ): Promise<W5WorktreeHooksPausedOutcome | undefined>;
}

function hookPauseUnavailable(
  idempotencyKey: string,
  reason?: 'lease_lapsed' | 'connection_lost',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      reason !== undefined
        ? 'The background service is unavailable. Try again.'
        : "The hook change may have completed. Check this worktree's hooks before trying again.",
    details:
      reason !== undefined ? { idempotencyKey, reason } : { idempotencyKey },
    retry: { kind: 'same_idempotency_key' },
  });
}

/**
 * A settings refusal, typed as the in-process boundary types it. The command
 * raises these before its decision, so nothing was written, whatever retry
 * the wire suggests.
 */
function settingsRefusal(
  payload: CanopyErrorPayload,
): ScriptHookSettingsRefusedError | undefined {
  const details = payload.details;
  const reason =
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    typeof details.reason === 'string'
      ? details.reason
      : undefined;
  return reason !== undefined && isSettingsRefusal(reason)
    ? new ScriptHookSettingsRefusedError(reason, payload.message)
    : undefined;
}

/** Constructing the route makes no daemon contact. */
export function createDaemonHookPauseRoute(
  options: DaemonHookPauseRouteOptions,
): DaemonHookPauseRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_HOOK_PAUSE_PLATFORMS[platform] === true;
  const failClosed = Boolean(options.failClosed);
  return {
    async run(params) {
      if (!selected || (!failClosed && options.reachable?.() === false))
        return undefined;
      const key = params._meta.idempotencyKey;
      const client = await acquireDaemonSession(options, failClosed, key);
      // A daemon that grants this peer no hook pause advertises none.
      if (!client || !client.manifest.has('operations', SET_PAUSED))
        return undefined;
      if (failClosed && client.signal.aborted) {
        options.onFallback?.('connection_lost');
        throw hookPauseUnavailable(key, 'connection_lost');
      }
      const pending = (async (): Promise<W5WorktreeHooksPausedOutcome> => {
        let answer: unknown;
        try {
          answer = await client.instruction(SET_PAUSED, params, {
            signal: client.signal,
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
            throw hookPauseUnavailable(key, 'lease_lapsed');
          const refused = payload && settingsRefusal(payload);
          if (refused) throw refused;
          if (
            payload === null ||
            payload.retry.kind === 'same_idempotency_key' ||
            client.signal.aborted
          ) {
            await options.afterWrite(params.workspaceId);
            throw hookPauseUnavailable(key);
          }
          throw new CanopyOperationError(payload);
        }
        const outcome = decodeW5WorktreeHooksPausedOutcome(answer);
        if (outcome.changed) await options.afterWrite(params.workspaceId);
        return outcome;
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

let active: DaemonHookPauseRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonHookPauseRoute(
  route: DaemonHookPauseRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/** The caller behind an unwired hook pause, when main knows it. */
export type HookPauseRouteCaller = CanopyCallerDescriptor;

/**
 * An unwired change on the registered route: the daemon's outcome, or
 * undefined to run it in process. Only the local window's own IPC change is
 * sent. A read-only scope and a request the wire can't carry stay in
 * process, so their refusals are the boundary's own; so does a workspace the
 * daemon's fence reserves, which it would refuse.
 */
export function routeWorktreeHookPause(
  request: WorktreeHooksSetPausedRequest,
  routeCaller?: HookPauseRouteCaller,
): Promise<W5WorktreeHooksPausedOutcome | undefined> {
  if (
    !active ||
    !isDaemonRoutableWindowCaller(routeCaller) ||
    !isWritableScope(request.workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(request.workspaceId)
  )
    return Promise.resolve(undefined);
  const params = CoreWorktreeHooksSetPausedParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
    ...(request.expectedRevision !== undefined && {
      expectedRevision: request.expectedRevision,
    }),
    change: request.change,
    _meta: { idempotencyKey: request.idempotencyKey ?? randomUUID() },
  });
  if (!params.success) return Promise.resolve(undefined);
  return active.run(params.data);
}
