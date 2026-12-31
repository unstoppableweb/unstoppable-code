import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { PreferenceMigrationStore } from '@canopy/core-runtime/node/preferences/domain';
import {
  CORE_CATALOG_MCP_PROXY_HOST_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_HOST_STREAM_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  MCP_PROXY_HOST_PEER_GRANT,
  type CanopyCallerDescriptor,
  type McpProxyState,
} from '@canopy/protocol/canopy-core';
import {
  createMcpProxyHostChannel,
  type McpProxyHostChannel,
  type McpProxyHostChannelOptions,
  type McpProxyHostOutcome,
} from './mcp-proxy-host-channel';

/*
 * CAN-9911: `core.catalog.mcpServer.proxy.getState` and `.applyPort` on
 * core-daemon, the writer of `preferences.json`. The daemon owns the
 * `mcpProxyPort` preference and the port-change decision; Electron main
 * keeps the loopback listener and only answers listener requests over the
 * MCP proxy host channel. `applyPort` keeps the order and rollback main ran
 * in process: check the port is free, persist it, bind it (or prefer it
 * while stopped), and on a failure restore the previous preference and, for
 * a stopped listener, the previous preferred port. A bind whose reply is lost
 * is `outcomeUnknown`: the daemon neither retries it nor rolls the
 * preference back, since the listener may already be on the new port.
 * Both operations are served only to the launching desktop's proven peer.
 */

/** The launching desktop's proven peer's grant for both ops and the channel. */
export const DAEMON_MCP_PROXY_PEER_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [MCP_PROXY_HOST_PEER_GRANT];

type ProxyPreferences = Pick<PreferenceMigrationStore, 'read' | 'update'>;

/** Every operation here acts only under the proven peer's live lease. */
export const DAEMON_MCP_PROXY_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_PROXY_HOST_STREAM_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_MCP_PROXY_HOST_INSTRUCTION_DEFINITIONS),
];

export interface DaemonMcpProxyPort {
  readonly module: RuntimeModule;
  readonly channel: McpProxyHostChannel;
}

const STATE_UNAVAILABLE = 'MCP proxy state is unavailable.';
const APPLY_UNAVAILABLE = 'Could not apply MCP proxy port.';

function unavailable(
  message: string,
  retry: 'same_request' | 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.mcpServer.proxy.unavailable',
    message,
    retry: { kind: retry },
  });
}

/** Main's own listener message, as the in-process host threw it. */
function portRefusal(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.mcpServer.proxy.portInUse',
    message,
    retry: { kind: 'never' },
  });
}

function failureOf(outcome: McpProxyHostOutcome): CanopyOperationError {
  if (!outcome.ok && 'message' in outcome) return portRefusal(outcome.message);
  if (!outcome.ok && outcome.reason === 'outcomeUnknown')
    return unavailable(
      'The MCP proxy port change could not be confirmed. Check the proxy port before trying again.',
      'never',
    );
  return unavailable(APPLY_UNAVAILABLE, 'same_request');
}

function requirePeer(context: CanopyHandlerContext): void {
  if (!context.caller.grants.includes(MCP_PROXY_HOST_PEER_GRANT))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'The MCP proxy is managed by the desktop app.',
      retry: { kind: 'never' },
    });
}

export function createDaemonMcpProxyPort(options: {
  /** The daemon's preferences document; absent until it is composed. */
  readonly preferences: () => ProxyPreferences | undefined;
  readonly channel?: McpProxyHostChannelOptions;
}): DaemonMcpProxyPort {
  const channel = createMcpProxyHostChannel(options.channel);
  let nextParentId = 0;
  // One port decision at a time, as main's single listener expects.
  let tail: Promise<unknown> = Promise.resolve();
  const serialized = <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.catch(() => undefined);
    return next;
  };

  const preferencesOrThrow = (message: string): ProxyPreferences => {
    const preferences = options.preferences();
    if (!preferences) throw unavailable(message, 'same_request');
    return preferences;
  };

  const getState = (context: CanopyHandlerContext): Promise<McpProxyState> =>
    serialized(async () => {
      const preferences = preferencesOrThrow(STATE_UNAVAILABLE);
      let port: number;
      try {
        port = (await preferences.read()).mcpProxyPort;
      } catch {
        throw unavailable(STATE_UNAVAILABLE, 'same_request');
      }
      const outcome = await channel.send(
        'setPreferredPort',
        { port },
        { parentId: ++nextParentId, signal: context.signal },
      );
      if (outcome.ok && outcome.method !== 'checkPort') return outcome.result;
      throw unavailable(STATE_UNAVAILABLE, 'same_request');
    });

  const applyPort = (
    port: number,
    context: CanopyHandlerContext,
  ): Promise<McpProxyState> =>
    serialized(async () => {
      const preferences = preferencesOrThrow(APPLY_UNAVAILABLE);
      const parentId = ++nextParentId;
      const sendOptions = { parentId, signal: context.signal };
      let previous: number;
      try {
        previous = (await preferences.read()).mcpProxyPort;
      } catch {
        throw unavailable(APPLY_UNAVAILABLE, 'same_request');
      }
      // A stopped listener prefers the previous port again; a running one
      // already restored itself. Best effort: the failure is what returns.
      const restoreListener = async (): Promise<void> => {
        await channel.send(
          'restorePreferredPort',
          { port: previous },
          { parentId },
        );
      };

      const check = await channel.send('checkPort', { port }, sendOptions);
      if (!check.ok) {
        await restoreListener();
        throw failureOf(check);
      }
      try {
        await preferences.update(() => ({ mcpProxyPort: port }));
      } catch {
        await restoreListener();
        throw unavailable(APPLY_UNAVAILABLE, 'same_request');
      }
      const bound = await channel.send('bindPort', { port }, sendOptions);
      if (bound.ok && bound.method !== 'checkPort') return bound.result;
      if (!bound.ok && bound.reason === 'outcomeUnknown')
        throw failureOf(bound);
      try {
        await preferences.update(() => ({ mcpProxyPort: previous }));
      } finally {
        await restoreListener();
      }
      throw failureOf(bound);
    });

  const module = defineRuntimeModule({
    name: 'core.catalog.mcpServer.proxy',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
      instructions: {
        ...CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
        ...CORE_CATALOG_MCP_PROXY_HOST_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_CATALOG_MCP_PROXY_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.catalog.mcpServer.proxy.getState': (_params, context) => {
          requirePeer(context);
          return getState(context);
        },
      },
      instructions: {
        'core.catalog.mcpServer.proxy.applyPort': ({ port }, context) => {
          requirePeer(context);
          return applyPort(port, context);
        },
        ...channel.handlers.instructions,
      },
      streams: channel.handlers.streams,
    },
  });
  return { module, channel };
}
