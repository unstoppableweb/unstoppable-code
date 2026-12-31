import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  type CanopyClientInstructionOptions,
  type CanopyClientQueryOptions,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import {
  CORE_HOOK_CONFIG_GRANTS,
  CoreHookConfigSaveParamsSchema,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreHookConfigDeleteParams,
  type CoreHookConfigDeleteResult,
  type CoreHookConfigListParams,
  type CoreHookConfigListResult,
  type CoreHookConfigPauseChangeParams,
  type CoreHookConfigPauseResult,
  type CoreHookConfigPauseSetParams,
  type CoreHookConfigPausedGetParams,
  type CoreHookConfigPausedGetResult,
  type CoreHookConfigSaveParams,
  type CoreHookConfigSaveResult,
  type CoreHookConfigSourcesListParams,
  type CoreHookConfigSourcesListResult,
} from '@canopy/protocol/canopy-core';
import type { HookInputMap } from '@canopy/desktop-shared/hooks';
import { markIpcOperationPayload } from '@canopy/desktop-shared/ipc/operation-failure';
import { RemoteControlServiceError } from '../services/remote-control-service-error';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import type { ElectronDaemonClient } from './electron-daemon-host';

/*
 * `core.hookConfig.*` over `core-daemon` (CAN-9909 / CAN-3166): sources.list,
 * list, paused.get, save, delete, pause.change and pause.set route to the
 * daemon where `DAEMON_HOOK_CONFIG_PLATFORMS` selects it, with no local
 * fallback on daemon error. CAN-5771 supplies the owner credential to every
 * desktop spawn, including Windows.
 */

/** Platforms routing hooks config to core-daemon with the launch owner proof. */
export const DAEMON_HOOK_CONFIG_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** True when `platform` is enabled in `DAEMON_HOOK_CONFIG_PLATFORMS`. */
export function isDaemonHooksConfigPlatformSelected(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_HOOK_CONFIG_PLATFORMS[platform] === true;
}

export type HooksConfigDaemonClient = Pick<
  ElectronDaemonClient,
  'query' | 'instruction' | 'signal'
>;

export interface DaemonHooksConfigRouteOptions {
  /** Acquires a connected daemon client for a hooks-config query or instruction. */
  readonly connect: () => Promise<HooksConfigDaemonClient>;
  /** Test-only override; production reads `hostPlatformOperatingSystem()`. */
  readonly platform?: () => PlatformOperatingSystem | null;
}

export interface DaemonHooksConfigRoute {
  listSources(
    params: CoreHookConfigSourcesListParams,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreHookConfigSourcesListResult>;
  list(
    params: CoreHookConfigListParams,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreHookConfigListResult>;
  getPaused(
    params: CoreHookConfigPausedGetParams,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreHookConfigPausedGetResult>;
  save(
    params: CoreHookConfigSaveParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreHookConfigSaveResult>;
  delete(
    params: CoreHookConfigDeleteParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreHookConfigDeleteResult>;
  changePause(
    params: CoreHookConfigPauseChangeParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreHookConfigPauseResult>;
  setPaused(
    params: CoreHookConfigPauseSetParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreHookConfigPauseResult>;
}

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

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

function refusalReasonOf(
  payload: CanopyErrorPayload,
): ScriptHookSettingsRefusal | undefined {
  const details = payload.details;
  if (
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    typeof details.reason === 'string' &&
    isSettingsRefusal(details.reason)
  ) {
    return details.reason;
  }
  return undefined;
}

function attachDaemonFailure<T extends Error>(
  rebuilt: T,
  payload: CanopyErrorPayload,
  cause: unknown,
): T {
  markIpcOperationPayload(rebuilt, payload);
  try {
    Object.defineProperty(rebuilt, 'cause', {
      value: cause,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // Keep the marked error if `cause` cannot be defined.
  }
  return rebuilt;
}

/**
 * Unwraps a daemon hooks-config error into the legacy error contract expected
 * by desktop IPC handlers, Portal, and App Advisor callers while preserving
 * the daemon's typed payload, retry directive, and diagnostic reference for
 * `readIpcOperationFailure` / `readIpcOperationDiagnostic`.
 */
export function unwrapHookConfigError(
  error: unknown,
  options?: { readonly mapNotFoundToRemoteControl?: boolean },
): never {
  const payload = payloadOf(error);
  if (payload) {
    if (
      options?.mapNotFoundToRemoteControl &&
      (payload.kind === 'not_found' ||
        payload.code === 'core.hookConfig.notFound' ||
        payload.code === 'core.hookConfig.repositoryNotFound')
    ) {
      throw attachDaemonFailure(
        new RemoteControlServiceError('not_found', payload.message),
        payload,
        error,
      );
    }
    const reason = refusalReasonOf(payload);
    if (reason) {
      throw attachDaemonFailure(
        new ScriptHookSettingsRefusedError(reason, payload.message),
        payload,
        error,
      );
    }
    if (payload.kind === 'not_found') {
      throw attachDaemonFailure(
        new ScriptHookSettingsRefusedError('not-found', payload.message),
        payload,
        error,
      );
    }
    // Preserve unmapped typed daemon errors (e.g. revisionConflict,
    // idempotencyKeyReused, unavailable) intact so IPC retains code & retry.
    throw error;
  }
  if (
    options?.mapNotFoundToRemoteControl &&
    error instanceof ScriptHookSettingsRefusedError &&
    error.reason === 'not-found'
  ) {
    throw new RemoteControlServiceError('not_found', error.message);
  }
  throw error;
}

/** Strips undefined entries from a HookInputMap so it matches the wire schema. */
export function definedHookEntries(
  hooks: HookInputMap,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(hooks)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/** Builds validated `core.hookConfig.save` params from desktop hook inputs. */
export function buildHookConfigSaveParams(input: {
  readonly workspaceId: string;
  readonly target:
    | { readonly kind: 'project'; readonly hooks: HookInputMap }
    | { readonly kind: 'workspace-root'; readonly hooks: HookInputMap }
    | {
        readonly kind: 'workspace-repo';
        readonly repos: ReadonlyArray<{
          readonly repoId: string;
          readonly hooks: HookInputMap;
        }>;
      };
  readonly executionContext?: string | null;
  readonly idempotencyKey?: string;
}): CoreHookConfigSaveParams {
  const idempotencyKey = input.idempotencyKey ?? randomUUID();
  const target =
    input.target.kind === 'workspace-repo'
      ? {
          kind: 'workspace-repo' as const,
          repos: input.target.repos.map((repo) => {
            const entries = definedHookEntries(repo.hooks);
            return Object.keys(entries).length > 0
              ? { repoId: repo.repoId, hooks: entries }
              : { repoId: repo.repoId };
          }),
        }
      : {
          kind: input.target.kind,
          hooks: definedHookEntries(input.target.hooks),
        };
  return CoreHookConfigSaveParamsSchema.parse({
    workspaceId: input.workspaceId,
    target,
    _meta: {
      idempotencyKey,
      ...(input.executionContext !== undefined
        ? { hookExecutionContext: input.executionContext }
        : {}),
    },
  });
}

export function createDaemonHooksConfigRoute(
  options: DaemonHooksConfigRouteOptions,
): DaemonHooksConfigRoute {
  const connect = (): Promise<HooksConfigDaemonClient> => {
    if (
      !isDaemonHooksConfigPlatformSelected(
        options.platform ? options.platform() : hostPlatform(),
      )
    ) {
      throw new CanopyClientError({
        kind: 'capability_unavailable',
        message: 'Hooks configuration is unavailable on this platform.',
        retry: { kind: 'never' },
      });
    }
    return options.connect();
  };
  return {
    async listSources(params, queryOptions) {
      const client = await connect();
      return client.query('core.hookConfig.sources.list', params, {
        signal: client.signal,
        ...queryOptions,
      });
    },
    async list(params, queryOptions) {
      const client = await connect();
      return client.query('core.hookConfig.list', params, {
        signal: client.signal,
        ...queryOptions,
      });
    },
    async getPaused(params, queryOptions) {
      const client = await connect();
      return client.query('core.hookConfig.paused.get', params, {
        signal: client.signal,
        ...queryOptions,
      });
    },
    async save(params, instructionOptions) {
      const client = await connect();
      return client.instruction('core.hookConfig.save', params, {
        signal: client.signal,
        ...instructionOptions,
      });
    },
    async delete(params, instructionOptions) {
      const client = await connect();
      return client.instruction('core.hookConfig.delete', params, {
        signal: client.signal,
        ...instructionOptions,
      });
    },
    async changePause(params, instructionOptions) {
      const client = await connect();
      return client.instruction('core.hookConfig.pause.change', params, {
        signal: client.signal,
        ...instructionOptions,
      });
    },
    async setPaused(params, instructionOptions) {
      const client = await connect();
      return client.instruction('core.hookConfig.pause.set', params, {
        signal: client.signal,
        ...instructionOptions,
      });
    },
  };
}

const owner = new AbortController();

async function connectDefault(): Promise<HooksConfigDaemonClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:hooks-config',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_HOOK_CONFIG_GRANTS.read, CORE_HOOK_CONFIG_GRANTS.write],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

const defaultRoute: DaemonHooksConfigRoute = createDaemonHooksConfigRoute({
  connect: connectDefault,
});

let activeRoute: DaemonHooksConfigRoute | null = null;

/** Returns the active hooks-config daemon route (or the default production route). */
export function getDaemonHooksConfigRoute(): DaemonHooksConfigRoute {
  return activeRoute ?? defaultRoute;
}

/** Registers a test or custom hooks-config route; returns an unregister callback. */
export function registerDaemonHooksConfigRoute(
  route: DaemonHooksConfigRoute,
): () => void {
  activeRoute = route;
  return (): void => {
    if (activeRoute === route) activeRoute = null;
  };
}
