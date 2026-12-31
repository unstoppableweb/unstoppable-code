import { CanopyClientError } from '@canopy/core-client';
import type {
  CanopyClientInstructionOptions,
  CanopyClientQueryOptions,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyUnavailableError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_TERMINAL_SETTINGS_GRANTS,
  type CanopyCallerDescriptor,
  type CoreTerminalSettings,
  type CoreTerminalSettingsGetParams,
  type CoreTerminalSettingsUpdateParams,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type { CoreTerminalSettingsHandlers } from '@canopy/core-runtime/node/terminal';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isElectronW5HandoffPending,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * Electron main's `core.terminal.settings.get` and `.update` on the daemon
 * (CAN-9905). Where the daemon holds preferences (macOS, Linux, and Windows),
 * Electron main's desktop dispatcher sends terminal-settings calls on main's
 * own peer session for every caller main admits. Decide preference ownership
 * and held changes before checking connectivity. A pre-send outage refuses
 * every caller typed, with nothing in process (CAN-9913 L7 S5). Once a call
 * is sent, its failure is the answer.
 */

/** Which hosts send terminal settings calls to the daemon (macOS, Linux, and Windows). */
export const DAEMON_TERMINAL_SETTINGS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const GET = 'core.terminal.settings.get';
const UPDATE = 'core.terminal.settings.update';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function toOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

export interface DaemonTerminalSettingsClient {
  query(
    name: typeof GET,
    params: CoreTerminalSettingsGetParams,
    options?: CanopyClientQueryOptions,
  ): Promise<CoreTerminalSettings>;
  instruction(
    name: typeof UPDATE,
    params: CoreTerminalSettingsUpdateParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreTerminalSettings>;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
  readonly signal: AbortSignal;
}

export interface DaemonTerminalSettingsRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly eligible?: () => boolean;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonTerminalSettingsClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonTerminalSettingsRoute {
  get(
    params: CoreTerminalSettingsGetParams,
    context: CanopyHandlerContext,
    inProcess: () => ReturnType<
      CoreTerminalSettingsHandlers['queries'][typeof GET]
    >,
  ): ReturnType<CoreTerminalSettingsHandlers['queries'][typeof GET]>;
  update(
    params: CoreTerminalSettingsUpdateParams,
    context: CanopyHandlerContext,
    inProcess: () => ReturnType<
      CoreTerminalSettingsHandlers['instructions'][typeof UPDATE]
    >,
  ): ReturnType<CoreTerminalSettingsHandlers['instructions'][typeof UPDATE]>;
}

/** Constructing the route makes no daemon contact. */
export function createDaemonTerminalSettingsRoute(
  options: DaemonTerminalSettingsRouteOptions,
): DaemonTerminalSettingsRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_TERMINAL_SETTINGS_PLATFORMS[platform] === true;

  async function acquire(
    operation: typeof GET | typeof UPDATE,
  ): Promise<DaemonTerminalSettingsClient | null> {
    if (!selected || options.eligible?.() === false) return null;
    let client: DaemonTerminalSettingsClient | undefined;
    if (options.reachable?.() !== false) {
      try {
        client = await options.session();
      } catch (error) {
        const reason = options.unreachableReason(error);
        if (reason === null) throw toOperationError(error);
        options.onFallback?.(reason);
      }
    }
    if (!client)
      throw canopyUnavailableError(undefined, {
        kind: operation === GET ? 'same_request' : 'same_idempotency_key',
      });
    // Require UPDATE (proven-peer only) for both operations so an attached
    // desktop without peer proof never splits daemon reads against in-process
    // PreferenceOutboxPort writes.
    if (
      !client.manifest.has('operations', operation) ||
      !client.manifest.has('operations', UPDATE)
    )
      return null;
    return client;
  }

  return {
    // Window and relay callers (Ruling 15:41 Q3) take this route as their own.
    // DEBT(CAN-9913 R1): interim main-forward on proven-peer session; remove when caller binds its own daemon identity
    // (Remote Control bridge, agent action, wire and main callers).
    async get(params, context, inProcess) {
      const client = await acquire(GET);
      if (!client) return inProcess();
      const metadata =
        params._meta ??
        (context.metadata.deadlineAt !== undefined ||
        context.metadata.traceparent !== undefined ||
        context.metadata.tracestate !== undefined
          ? {
              ...(context.metadata.deadlineAt !== undefined && {
                deadlineAt: context.metadata.deadlineAt,
              }),
              ...(context.metadata.traceparent !== undefined && {
                traceparent: context.metadata.traceparent,
              }),
              ...(context.metadata.tracestate !== undefined && {
                tracestate: context.metadata.tracestate,
              }),
            }
          : undefined);
      try {
        return await client.query(GET, params, {
          signal: context.signal,
          ...(metadata !== undefined && { metadata }),
        });
      } catch (error) {
        if (client.signal.aborted) options.onFallback?.('connection_lost');
        throw toOperationError(error);
      }
    },

    async update(params, context, inProcess) {
      // DEBT(CAN-9913 R1): interim main-forward on proven-peer session; remove when caller binds its own daemon identity
      const client = await acquire(UPDATE);
      if (!client) return inProcess();
      try {
        return await client.instruction(UPDATE, params, {
          signal: context.signal,
          metadata: params._meta,
        });
      } catch (error) {
        if (client.signal.aborted) options.onFallback?.('connection_lost');
        throw toOperationError(error);
      }
    },
  };
}

const owner = new AbortController();

/** Main's own peer session for terminal settings get and update. */
async function defaultSession(): Promise<DaemonTerminalSettingsClient> {
  getElectronDaemonHealth().setConsumerEnabled('terminal_settings', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:terminal-settings',
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      CORE_TERMINAL_SETTINGS_GRANTS.read,
      CORE_TERMINAL_SETTINGS_GRANTS.write,
    ],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * Wraps the terminal settings adapter's handlers so they route to the daemon
 * on macOS, Linux, and Windows where the daemon holds preferences.
 */
export function daemonTerminalSettings(
  handlers: CoreTerminalSettingsHandlers,
  options: Pick<DaemonTerminalSettingsRouteOptions, 'platform'> = {},
): CoreTerminalSettingsHandlers {
  const route = createDaemonTerminalSettingsRoute({
    ...options,
    eligible: () => {
      if (isElectronW5HandoffPending()) return false;
      const health = getElectronDaemonHealth();
      return (
        health.isConsumerEnabled('preferences') &&
        health.getStatus().settingsHeld !== true
      );
    },
    reachable: () => !getElectronDaemonHealth().isLatched(),
    session: defaultSession,
    unreachableReason: daemonUnreachableReason,
    onFallback: (reason) =>
      getElectronDaemonHealth().noteFallback('terminal_settings', reason),
  });
  return {
    queries: {
      [GET]: (params, context) =>
        route.get(params, context, () =>
          handlers.queries[GET](params, context),
        ),
    },
    instructions: {
      [UPDATE]: (params, context) =>
        route.update(params, context, () =>
          handlers.instructions[UPDATE](params, context),
        ),
    },
  };
}
