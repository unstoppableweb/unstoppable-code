import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
  type WorkspaceHooksUpdateRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import {
  CoreWorkspaceHooksUpdateParamsSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorkspaceHooksUpdateParams,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { isWritableScope } from './read-only-scope';

/**
 * `core.workspace.hooks.update` from Electron main to the daemon (CAN-4413).
 * The daemon serves it to this app's own proven peer only, never a window. On
 * a selected host, main sends the local window's own save on its own
 * session, with the execution context main captured for it in
 * `_meta.hookExecutionContext`: the desktop's selected navigation context, or
 * `null` while organization projects are off. A host that isn't selected, a
 * daemon found unreachable before the send, or one that doesn't offer the
 * operation keeps the save in process. Nothing falls back after the send: a
 * lost answer is refused as "may have completed".
 *
 * The context is captured just before the send, where the in-process command
 * captures it in admission. A context switch between the two binds the
 * context selected when main captured it; in process the window is the same
 * admission-to-queue gap.
 */

/** Which hosts send hook saves to the daemon. */
export const DAEMON_HOOK_SETTINGS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // CAN-9905: Windows main is the proven peer of the daemon it spawned
  // (CAN-5771 D19, #13001); an attached desktop is no peer and falls back pre-send.
  win32: true,
};

const HOOKS_UPDATE = 'core.workspace.hooks.update';
/** Offered only to the launching desktop's proven peer (core.worktree.write). */
const PEER_ONLY_OPERATION = 'core.worktree.hooks.setPaused';

/** The settings refusals a routed save answers as the in-process boundary does. */
const SETTINGS_REFUSALS: readonly ScriptHookSettingsRefusal[] = [
  'read-only-scope',
  'invalid-request',
  'not-found',
  'configuration-unavailable',
];

function isSettingsRefusal(
  reason: string,
): reason is ScriptHookSettingsRefusal {
  return SETTINGS_REFUSALS.some((refusal) => refusal === reason);
}

export interface DaemonHookSettingsClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonHookSettingsRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonHookSettingsClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /**
   * Main's capture of the context new chat and pipeline actions run as;
   * undefined while organization projects are off.
   */
  readonly captureExecutionContext: () => Promise<string | undefined>;
  /** Called with each routed save's settlement, so shutdown can wait for it. */
  readonly track?: (pending: Promise<unknown>) => void;
}

export interface DaemonHookSettingsRoute {
  /** True when the daemon took the save; false keeps it in process. */
  run(params: CoreWorkspaceHooksUpdateParams): Promise<boolean>;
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
      "The hook change may have completed. Check this project's hooks before trying again.",
    details: { idempotencyKey },
    retry: { kind: 'same_idempotency_key' },
  });
}

/**
 * A settings refusal, typed as the in-process boundary types it. The command
 * raises these before its decision, so nothing was written, whatever retry
 * the wire suggests. The script settings route shares it.
 */
export function settingsRefusal(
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

function setsHooks(params: CoreWorkspaceHooksUpdateParams): boolean {
  return params.change.kind === 'replace'
    ? params.change.hooks !== undefined
    : params.change.repos.some((repo) => repo.hooks !== undefined);
}

/** Constructing the route makes no daemon contact. */
export function createDaemonHookSettingsRoute(
  options: DaemonHookSettingsRouteOptions,
): DaemonHookSettingsRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_HOOK_SETTINGS_PLATFORMS[platform] === true;
  return {
    async run(params) {
      if (!selected || options.reachable?.() === false) return false;
      let client: DaemonHookSettingsClient;
      try {
        client = await options.session();
      } catch (error) {
        const reason = options.unreachableReason(error);
        if (reason === null) throw error;
        // Nothing was sent: an unreachable daemon keeps the in-process path.
        options.onFallback?.(reason);
        return false;
      }
      // The hook save is offered to any workspace writer; its peer marker is
      // checked only after the send. The hook pause, from the same W5 host,
      // is offered to the proven peer alone, so without it this session is
      // no peer (an attached desktop, as on a Windows reopen): keep it here.
      if (
        !client.manifest.has('operations', HOOKS_UPDATE) ||
        !client.manifest.has('operations', PEER_ONLY_OPERATION)
      )
        return false;
      const sent: CoreWorkspaceHooksUpdateParams = setsHooks(params)
        ? {
            ...params,
            _meta: {
              ...params._meta,
              hookExecutionContext:
                (await options.captureExecutionContext()) ?? null,
            },
          }
        : params;
      const key = sent._meta.idempotencyKey;
      const pending = (async (): Promise<boolean> => {
        try {
          await client.instruction(HOOKS_UPDATE, sent, {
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
          )
            throw mayHaveCompleted(key);
          throw new CanopyOperationError(payload);
        }
        return true;
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

let active: DaemonHookSettingsRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonHookSettingsRoute(
  route: DaemonHookSettingsRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/** The caller behind an unwired hook save, when main knows it. */
export type HookSettingsRouteCaller = CanopyCallerDescriptor;

/**
 * An unwired save on the registered route: true when the daemon took it,
 * false to run it in process. Only the local window's own IPC save is sent.
 * A read-only scope and a request the wire can't carry stay in process, so
 * their refusals are the boundary's own; so does a workspace the daemon's
 * fence reserves, which it would refuse.
 */
export function routeWorkspaceHooksUpdate(
  request: WorkspaceHooksUpdateRequest,
  routeCaller?: HookSettingsRouteCaller,
): Promise<boolean> {
  if (
    !active ||
    !isDaemonRoutableWindowCaller(routeCaller) ||
    !isWritableScope(request.workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(request.workspaceId)
  )
    return Promise.resolve(false);
  const params = CoreWorkspaceHooksUpdateParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    ...(request.expectedRevision !== undefined && {
      expectedRevision: request.expectedRevision,
    }),
    change: request.change,
    _meta: { idempotencyKey: request.idempotencyKey ?? randomUUID() },
  });
  if (!params.success) return Promise.resolve(false);
  return active.run(params.data);
}
