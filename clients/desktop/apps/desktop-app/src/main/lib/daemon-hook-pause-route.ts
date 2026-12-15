import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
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
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { isWritableScope } from './read-only-scope';

/**
 * `core.worktree.hooks.setPaused` from Electron main to the daemon
 * (CAN-8885). The daemon serves it to this app's own proven peer only, never
 * a window. On a selected host, main sends each unwired change on its own
 * session; a host that isn't selected, a daemon found unreachable before the
 * send, or one that doesn't offer the operation keeps the change in process.
 * Nothing falls back after the send: a lost answer is refused as "may have
 * completed". Main runs its list effects itself when a routed change lands
 * or its outcome is unknown, and never after no change or a refusal.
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
}

export interface DaemonHookPauseRoute {
  /** The daemon's outcome, or undefined when the change stays in process. */
  run(
    params: CoreWorktreeHooksSetPausedParams,
  ): Promise<W5WorktreeHooksPausedOutcome | undefined>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

function mayHaveCompleted(idempotencyKey: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The hook change may have completed. Check this worktree's hooks before trying again.",
    details: { idempotencyKey },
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
  return {
    async run(params) {
      if (!selected || options.reachable?.() === false) return undefined;
      let client: DaemonHookPauseClient;
      try {
        client = await options.session();
      } catch (error) {
        const reason = options.unreachableReason(error);
        if (reason === null) throw error;
        // Nothing was sent: an unreachable daemon keeps the in-process path.
        options.onFallback?.(reason);
        return undefined;
      }
      // A daemon that grants this peer no hook pause advertises none.
      if (!client.manifest.has('operations', SET_PAUSED)) return undefined;
      const key = params._meta.idempotencyKey;
      const pending = (async (): Promise<W5WorktreeHooksPausedOutcome> => {
        let answer: unknown;
        try {
          answer = await client.instruction(SET_PAUSED, params, {
            signal: client.signal,
          });
        } catch (error) {
          const payload = payloadOf(error);
          const refused = payload && settingsRefusal(payload);
          if (refused) throw refused;
          if (
            payload === null ||
            payload.retry.kind === 'same_idempotency_key' ||
            client.signal.aborted
          ) {
            await options.afterWrite(params.workspaceId);
            throw mayHaveCompleted(key);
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
 * The local desktop window's own IPC caller, the only caller whose change may
 * take the daemon route; every other caller stays in process. It is the
 * shared window check's rule, part by part and in its order, and moves to the
 * shared guard in CAN-8983.
 */
function isLocalWindowIpcCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    caller.clientInstanceId.startsWith('electron-web-contents:') &&
    caller.principalId === 'local-desktop-user' &&
    remoteBridgeOfCaller(caller) === null
  );
}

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
    routeCaller === undefined ||
    !isLocalWindowIpcCaller(routeCaller) ||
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
