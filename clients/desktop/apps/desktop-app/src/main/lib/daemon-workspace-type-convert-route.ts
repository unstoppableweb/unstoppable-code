import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreWorkspaceTypeConvertParamsSchema,
  CoreWorkspaceTypeConvertResultSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  acquireDaemonSession,
  hostPlatform,
  isDefiniteRefusal,
  payloadOf,
} from './daemon-workspace-metadata-route';
import { isWritableScope } from './read-only-scope';

/**
 * A project's conversion to single-repo, decided by the daemon (CAN-9912,
 * CAN-3819). The daemon's W5 host reads the project's records, rewrites its
 * source repository's `canopy.json` and commits the index entry and manifest
 * in one decision; Electron main only sends the operation. The conversion to
 * multi-repo also regenerates the instructions file, which the daemon does
 * not write yet, so it stays in process.
 *
 * Only the local window's own conversion is sent, on main's own session. A
 * host that isn't selected, or a session that doesn't offer the conversion or
 * isn't the daemon's proven peer, keeps it in process. A daemon outage before
 * the send (latched, host setup or connection failure) refuses as
 * `unavailable` with retry `same_request` and converts nothing in process
 * (CAN-9913 PR 7.11ac, Ruling 17:00 option b). Nothing runs in process after
 * a send: a lost answer is refused as "may have completed", with the key it
 * was sent with, so one conversion is never decided twice.
 */

/**
 * Which hosts send the conversion to the daemon. The daemon converts only for
 * the launching desktop's proven peer, which Windows main is too since its
 * spawns carry the owner credential (CAN-5771 D19, CAN-9905). A desktop that
 * only attached, as after a reopen before the owner handover, is no peer: the
 * route sees that in the manifest and keeps the conversion in process.
 */
export const DAEMON_WORKSPACE_TYPE_CONVERT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const TYPE_CONVERT = 'core.workspace.type.convert';
/** Offered only to the launching desktop's proven peer (core.worktree.write). */
const PEER_ONLY_OPERATION = 'core.worktree.hooks.setPaused';

export interface DaemonWorkspaceTypeConvertClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorkspaceTypeConvertRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorkspaceTypeConvertClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /** Called with each routed conversion's settlement, so shutdown can wait. */
  readonly track?: (pending: Promise<unknown>) => void;
}

export interface DaemonWorkspaceTypeConvertRoute {
  /**
   * True when the daemon took the conversion; false keeps it in process. A
   * daemon outage before the send refuses as `unavailable`.
   */
  convertToSingleRepo(workspaceId: string): Promise<boolean>;
}

const maybeConverted = new WeakSet<object>();

/** True for the route's own "may have been converted" refusal. */
export function mayHaveBeenConverted(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && maybeConverted.has(error)
  );
}

function mayHaveCompleted(idempotencyKey: string): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'unavailable',
    message:
      'This project may have been converted. Check the project before trying again.',
    details: { idempotencyKey },
    retry: { kind: 'after_refresh', resource: 'workspaces' },
  });
  maybeConverted.add(error);
  return error;
}

/** Constructing the route makes no daemon contact. */
export function createDaemonWorkspaceTypeConvertRoute(
  options: DaemonWorkspaceTypeConvertRouteOptions,
): DaemonWorkspaceTypeConvertRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null &&
    DAEMON_WORKSPACE_TYPE_CONVERT_PLATFORMS[platform] === true;
  return {
    convertToSingleRepo(workspaceId) {
      if (!selected) return Promise.resolve(false);
      const key = randomUUID();
      const params = CoreWorkspaceTypeConvertParamsSchema.safeParse({
        workspaceId,
        targetKind: 'single_repo',
        _meta: { idempotencyKey: key },
      });
      if (!params.success) return Promise.resolve(false);
      const pending = (async (): Promise<boolean> => {
        // A latched or unreachable daemon refuses with nothing sent; the
        // conversion's own key is minted per save, so the retry is a new
        // request, never a may-have-converted refusal.
        const client = (await acquireDaemonSession(
          options,
          true,
        )) as DaemonWorkspaceTypeConvertClient;
        // The conversion is offered to any workspace writer; its peer marker
        // is checked only after the send. The hook pause, from the same W5
        // host, is offered to the proven peer alone, so without it this
        // session is no peer (an attached desktop, as on a reopen): keep it
        // here rather than be refused after the send.
        if (
          !client.manifest.has('operations', TYPE_CONVERT) ||
          !client.manifest.has('operations', PEER_ONLY_OPERATION)
        )
          return false;
        try {
          CoreWorkspaceTypeConvertResultSchema.parse(
            await client.instruction(TYPE_CONVERT, params.data, {
              signal: client.signal,
              metadata: { idempotencyKey: key },
            }),
          );
          return true;
        } catch (error) {
          const payload = payloadOf(error);
          // A typed refusal keeps its payload and decided nothing. Anything
          // else after the send, a malformed answer included, may have
          // been applied.
          if (payload !== null && isDefiniteRefusal(payload))
            throw new CanopyOperationError(payload);
          throw mayHaveCompleted(key);
        }
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

let active: DaemonWorkspaceTypeConvertRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonWorkspaceTypeConvertRoute(
  route: DaemonWorkspaceTypeConvertRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/**
 * `core.workspace.type.convert` to single-repo: true when the daemon took it.
 * Only the local window's own conversion of a writable project the daemon's
 * fence does not reserve is sent; everything else keeps its in-process call.
 */
export function routeWorkspaceSingleRepoConversion(
  workspaceId: string,
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  if (
    active === null ||
    !isDaemonRoutableWindowCaller(caller) ||
    !isWritableScope(workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId)
  )
    return Promise.resolve(false);
  return active.convertToSingleRepo(workspaceId);
}
