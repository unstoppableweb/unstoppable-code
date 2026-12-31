import { randomUUID } from 'node:crypto';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { W5RevisionConflictError } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
  type WorkspaceScriptsUpdateRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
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
import {
  acquireDaemonSession,
  hostPlatform,
  payloadOf,
} from './daemon-workspace-metadata-route';
import { isWritableScope } from './read-only-scope';

export const DAEMON_WORKSPACE_SCRIPTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const SCRIPTS_UPDATE = 'core.workspace.scripts.update';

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

export interface DaemonWorkspaceScriptsClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorkspaceScriptsRouteOptions {
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonWorkspaceScriptsClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly track?: (pending: Promise<unknown>) => void;
  readonly afterSend?: (workspaceId: string) => void;
}

export interface DaemonWorkspaceScriptsRoute {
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

const COMMIT_REFUSALS = new Map<string, W5CommitRefusedError['reason']>([
  ['idempotencyKeyReused', 'key-reused'],
  ['outcomeExpired', 'outcome-expired'],
  ['recoveryRequired', 'recovery-required'],
  ['requestInProgress', 'in-progress'],
]);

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

export function createDaemonWorkspaceScriptsRoute(
  options: DaemonWorkspaceScriptsRouteOptions,
): DaemonWorkspaceScriptsRoute {
  const platform = hostPlatform();
  const selected =
    platform !== null && DAEMON_WORKSPACE_SCRIPTS_PLATFORMS[platform];
  return {
    async run(params, idempotencyKey) {
      if (!selected) return false;
      const client = await acquireDaemonSession(options, true, idempotencyKey);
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

export function registerDaemonWorkspaceScriptsRoute(
  route: DaemonWorkspaceScriptsRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

export type WorkspaceScriptsRouteCaller = CanopyCallerDescriptor;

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
