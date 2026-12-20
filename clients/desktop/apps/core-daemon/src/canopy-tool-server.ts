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
  type CanopyToolClaudeHookHandler,
  type CanopyToolKey,
  type CanopyToolServerRegistration,
  type CanopyToolStructuredResult,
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

/**
 * Which memory tools a Claude worker's route serves. Workers run Claude with
 * `bypassPermissions`, so a read-only or report-only worker stays so only
 * because its route has no tool that writes (Electron main's
 * `resolveClaudeWorkerMemoryToolExposure` derives it from the launch).
 */
export type DaemonClaudeWorkerMemoryExposure =
  | 'read-write'
  | 'read-only'
  | 'none';

/** One unattended Claude worker launch, as the daemon's worker runner registers it. */
export interface DaemonClaudeWorkerSession {
  /**
   * The launch's session key: one live route per key, so a retry closes its
   * predecessor's route before it registers again.
   */
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  /** The chat the worker records under (its own id when it has no chat). */
  chatId: string;
  /** The Claude session id, recorded with saved memory. */
  sessionId?: string;
  memoryExposure: DaemonClaudeWorkerMemoryExposure;
  /** Answers the worker's Claude hook events. */
  hooks: CanopyToolClaudeHookHandler;
  /** The worker's ReportStructuredResult tool, when it owes one. */
  structuredResult?: CanopyToolStructuredResult;
  /** Aborts the route's in-flight calls and hooks, as the launch settles. */
  signal?: AbortSignal;
}

export interface DaemonClaudeWorkerRouteRegistration extends CanopyToolServerRegistration {
  readonly hookUrl: string;
}

/**
 * The per-session routes of unattended Claude workers (CAN-9909 B1): each
 * worker launch gets its own MCP endpoint and hook endpoint under one bearer
 * token, in place of Electron main's integration server. Inert until the
 * daemon's worker runner (B4) registers its launches; interactive Claude
 * terminals keep Electron main's server.
 */
export interface DaemonClaudeWorkerRoutes {
  /**
   * Registers a worker launch's route. Refused before the server listens and
   * while another live route holds the session key.
   */
  register(
    session: DaemonClaudeWorkerSession,
  ): DaemonClaudeWorkerRouteRegistration;
  /** Whether a live route holds the session key. */
  has(sessionKey: string): boolean;
}

export interface DaemonCanopyToolServer {
  readonly service: RuntimeService;
  /** Starts the loopback HTTP listener if not already listening (idempotent). */
  ensureStarted(): Promise<void>;
  /** Closes the loopback HTTP listener and all registered worker routes. */
  stop(): Promise<void>;
  readonly routes: DaemonCanopyToolRoutes;
  readonly toolless: DaemonCanopyToollessRoutes;
  readonly claudeWorkers: DaemonClaudeWorkerRoutes;
}

/**
 * The memory families a worker route serves for its exposure. The worker
 * surface's other families (chat search, the Agent Ledger, pipeline agent
 * actions) are not served by the daemon yet, so they are not listed and
 * every call to them fails closed.
 */
function workerMemoryToolKeys(
  exposure: DaemonClaudeWorkerMemoryExposure,
): readonly CanopyToolKey[] {
  switch (exposure) {
    case 'read-write':
      return DAEMON_SERVED_TOOL_KEYS;
    case 'read-only':
      return ['search_memory', 'read_memory'];
    case 'none':
      return [];
  }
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
  const workerRoutes = new Map<string, CanopyToolServerRegistration>();
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let stopped = false;
  const ensureStarted = async (): Promise<void> => {
    if (stopped) {
      throw new Error('The Canopy tool server has stopped.');
    }
    if (server.listening()) return;
    if (!startPromise) {
      startPromise = server.start().finally(() => {
        startPromise = undefined;
      });
    }
    await startPromise;
    // `stop()` is the only owner of the listener's close: it joins this bind
    // before closing, so a stop that raced startup never resolves early.
    if (stopped) {
      throw new Error('The Canopy tool server has stopped.');
    }
  };
  const stop = async (): Promise<void> => {
    stopped = true;
    if (stopPromise) {
      await stopPromise;
      return;
    }
    stopPromise = (async (): Promise<void> => {
      // Join every bind that started before `stopped` was set.
      while (startPromise) {
        try {
          await startPromise;
        } catch {
          // Startup failed; proceed to stop cleanup.
        }
      }
      workerRoutes.clear();
      await server.stop();
    })();
    await stopPromise;
  };
  return {
    ensureStarted,
    stop,
    service: {
      name: DAEMON_CANOPY_TOOL_SERVER_SERVICE,
      plane: 'core',
      // Nothing needs it until daemon-hosted sessions register routes, so a
      // host that cannot bind loopback still starts, degraded.
      required: false,
      start: () => ensureStarted(),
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
      // Cancel-work: close the listener and its in-flight calls. Its routes
      // go with it, so worker session keys are free again.
      stop: {
        3: () => stop(),
      },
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
    claudeWorkers: {
      has: (sessionKey) => workerRoutes.has(sessionKey),
      register: (session) => {
        const { sessionKey } = session;
        if (workerRoutes.has(sessionKey)) {
          throw new Error(
            'A Claude worker route is already registered for this session.',
          );
        }
        const scope = {
          projectId: session.projectId,
          worktreeId: session.worktreeId,
        };
        const registration = server.register({
          serverName: options.serverName,
          served: new Set(workerMemoryToolKeys(session.memoryExposure)),
          ...(session.signal && { signal: session.signal }),
          claudeHooks: session.hooks,
          ...(session.structuredResult && {
            structuredResult: session.structuredResult,
          }),
          runtime: {
            saveLocalMemory: (request) =>
              saveCanopyToolMemory(memory, caller, {
                ...request,
                ...scope,
                chatId: session.chatId,
                provider: 'claude',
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
        const { hookUrl } = registration;
        if (hookUrl === undefined) {
          registration.close();
          throw new Error('The Canopy tool server gave no hook endpoint.');
        }
        let closed = false;
        const workerRegistration: DaemonClaudeWorkerRouteRegistration = {
          routeId: registration.routeId,
          url: registration.url,
          authorization: registration.authorization,
          hookUrl,
          close: () => {
            if (closed) return;
            closed = true;
            registration.close();
            if (workerRoutes.get(sessionKey) === registration) {
              workerRoutes.delete(sessionKey);
            }
          },
        };
        workerRoutes.set(sessionKey, registration);
        return workerRegistration;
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
