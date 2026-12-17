import type { RuntimeService } from '@canopy/core-runtime';
import {
  MEMORY_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  readCanopyToolMemory,
  saveCanopyToolMemory,
  searchCanopyToolMemory,
  type CanopyToolCallerHost,
  type CanopyToolMemoryDispatcher,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import {
  createCanopyToolServer,
  type CanopyToolKey,
  type CanopyToolServerRegistration,
  type CanopyToolUiPort,
} from '@canopy/execution-engine/node/canopy-tools/tool-server';

/*
 * The daemon's Canopy tool server (CAN-9911 A8 8b-2), composed only behind
 * the agent host gate, as the turn runs are: the daemon-hosted sessions of
 * the agent host register their routes on it in process. A route serves the
 * families whose runtime and operations the daemon holds, plus
 * AskUserQuestion and ShowFiles when its host binds a UI port; every other
 * family fails closed. Nothing here calls Electron main.
 */

export const DAEMON_CANOPY_TOOL_SERVER_SERVICE = 'canopy-tool-server';

/**
 * The families the daemon serves over its own dispatcher. GetGitPreferences
 * is not one: the daemon's `core.config.get` does not serve the git namespace
 * (GitHub username prefix resolution stays in Electron main).
 */
const DAEMON_SERVED_TOOL_KEYS: readonly CanopyToolKey[] = [
  'save_memory',
  'search_memory',
  'read_memory',
];

/** The families a route serves only through the UI port its host binds. */
const UI_PORT_TOOL_KEYS: readonly CanopyToolKey[] = [
  'ask_user_question',
  'show_files',
];

/**
 * The CAN-4125 rows of the families above: the only operations their tools
 * may call, with the grant each call keeps. Electron main's table
 * (`agent-core-operations.ts`) holds the same rows.
 */
const MEMORY_OPERATION_GRANTS: Readonly<Record<string, readonly string[]>> = {
  'core.memory.entry.append': [MEMORY_GRANTS.write],
  'core.memory.search': [MEMORY_GRANTS.read],
  'core.memory.entry.get': [MEMORY_GRANTS.read],
};

class CanopyToolOperationRefusedError extends Error {
  constructor(readonly operation: string) {
    super('This tool cannot call that operation.');
    this.name = 'CanopyToolOperationRefusedError';
  }
}

function rowGrants(
  row: Readonly<Record<string, readonly string[]>>,
  name: string,
): readonly string[] | undefined {
  return Object.prototype.hasOwnProperty.call(row, name)
    ? row[name]
    : undefined;
}

function narrowed<Options extends { caller: CanopyCallerDescriptor }>(
  grants: readonly string[],
  options: Options,
): Options {
  return {
    ...options,
    caller: {
      ...options.caller,
      grants: options.caller.grants.filter((grant) => grants.includes(grant)),
    },
  };
}

function memoryDispatcher(
  target: () => CanopyToolMemoryDispatcher,
): CanopyToolMemoryDispatcher {
  return {
    query: (name, params, options) => {
      const grants = rowGrants(MEMORY_OPERATION_GRANTS, name);
      return grants === undefined
        ? Promise.reject(new CanopyToolOperationRefusedError(name))
        : target().query(name, params, narrowed(grants, options));
    },
    instruction: (name, params, options) => {
      const grants = rowGrants(MEMORY_OPERATION_GRANTS, name);
      return grants === undefined
        ? Promise.reject(new CanopyToolOperationRefusedError(name))
        : target().instruction(name, params, narrowed(grants, options));
    },
  };
}

/** One daemon-hosted agent session, as the agent host registers it. */
export interface DaemonCanopyToolSession {
  projectId: string;
  worktreeId: string;
  chatId: string;
  /** The provider the session runs, recorded with saved memory. */
  provider: string;
  sessionId?: string;
  /** The person-facing requests, once the host has a channel to the renderer. */
  ui?: CanopyToolUiPort;
  /** Aborts the route's in-flight calls, as the session's turn ends. */
  signal?: AbortSignal;
}

/** How the agent host registers its sessions' routes (8-C consumes this). */
export interface DaemonCanopyToolRoutes {
  /**
   * Registers a session route and returns its loopback MCP URL and the
   * `Authorization` header its client sends. Refused before the daemon has
   * started the server.
   */
  register(session: DaemonCanopyToolSession): CanopyToolServerRegistration;
}

/**
 * Routes that serve no family that can write (CAN-9909 G0-3b-2): with no
 * `ui` every tool call fails closed; with one, AskUserQuestion alone is
 * served, as a question wait of the turn (S2b).
 */
export interface DaemonCanopyToollessRoutes {
  register(
    signal: AbortSignal,
    ui?: Pick<CanopyToolUiPort, 'requestUserAnswers'>,
  ): CanopyToolServerRegistration;
}

export interface DaemonCanopyToolServer {
  readonly service: RuntimeService;
  readonly routes: DaemonCanopyToolRoutes;
  readonly toolless: DaemonCanopyToollessRoutes;
}

export function createDaemonCanopyToolServer(options: {
  /** The daemon's authority, which its tool calls run under. */
  authorityId: string;
  /** The MCP server name each route reports (the build brand's tool namespace). */
  serverName: string;
  /** The daemon's dispatcher, once its graph exists. */
  dispatcher: () => CanopyToolMemoryDispatcher;
}): DaemonCanopyToolServer {
  const server = createCanopyToolServer();
  const caller: CanopyToolCallerHost = {
    clientInstanceId: 'core-daemon-canopy-tools',
    authorityId: options.authorityId,
  };
  const memory = memoryDispatcher(options.dispatcher);
  return {
    service: {
      name: DAEMON_CANOPY_TOOL_SERVER_SERVICE,
      plane: 'core',
      // Nothing needs it until daemon-hosted sessions register routes, so a
      // host that cannot bind loopback still starts, degraded.
      required: false,
      start: () => server.start(),
      health: () =>
        server.listening()
          ? {
              name: DAEMON_CANOPY_TOOL_SERVER_SERVICE,
              status: 'pass',
              message: null,
            }
          : {
              name: DAEMON_CANOPY_TOOL_SERVER_SERVICE,
              status: 'warn',
              message: 'The Canopy tool server is not listening.',
              reason: 'not_listening',
            },
      // Cancel-work: close the listener and its in-flight calls.
      stop: { 3: () => server.stop() },
    },
    routes: {
      register: (session) => {
        const scope = {
          projectId: session.projectId,
          worktreeId: session.worktreeId,
        };
        return server.register({
          serverName: options.serverName,
          served: new Set([
            ...DAEMON_SERVED_TOOL_KEYS,
            ...(session.ui ? UI_PORT_TOOL_KEYS : []),
          ]),
          ...(session.signal && { signal: session.signal }),
          runtime: {
            ...session.ui,
            saveLocalMemory: (request) =>
              saveCanopyToolMemory(memory, caller, {
                ...request,
                ...scope,
                chatId: session.chatId,
                provider: session.provider,
                ...(session.sessionId !== undefined && {
                  sessionId: session.sessionId,
                }),
              }),
            searchLocalMemory: (request) =>
              searchCanopyToolMemory(memory, caller, { ...request, ...scope }),
            readLocalMemory: (request) =>
              readCanopyToolMemory(memory, caller, { ...request, ...scope }),
          },
        });
      },
    },
    toolless: {
      register: (signal, ui) =>
        server.register({
          serverName: options.serverName,
          served: new Set<CanopyToolKey>(
            ui?.requestUserAnswers ? ['ask_user_question'] : [],
          ),
          signal,
          runtime: ui?.requestUserAnswers
            ? { requestUserAnswers: ui.requestUserAnswers }
            : {},
        }),
    },
  };
}
