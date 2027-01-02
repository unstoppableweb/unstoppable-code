import type { RuntimeService } from '@canopy/core-runtime';
import {
  MEMORY_GRANTS,
  type BotTurnAgent,
  type CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  type CORE_MEMORY_QUERY_DEFINITIONS,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import {
  canopyToolPipelineYamlNotFound,
  createCanopyToolWatcher,
  deleteCanopyToolWatchers,
  listCanopyToolWatchers,
  readCanopyToolMemory,
  readCanopyToolPipelineYaml,
  saveCanopyToolMemory,
  searchCanopyToolMemory,
  type CanopyToolCallerHost,
  type CanopyToolMemoryDispatcher,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import {
  canopyToolDefinition,
  createCanopyToolServer,
  isCodexTurnToolKey,
  type CanopyToolCallLimit,
  type CanopyToolCallRunner,
  type CanopyToolOwnCallRunner,
  type CanopyToolClaudeHookHandler,
  type CanopyToolKey,
  type CanopyToolRouteAccess,
  type CanopyToolServerRegistration,
  type CanopyToolServerRouteTool,
  type CanopyToolStructuredResult,
  type CanopyToolUiPort,
} from '@canopy/execution-engine/node/canopy-tools/tool-server';
import {
  assertInTurn,
  createDaemonTurnCoreTools,
  daemonTurnCoreToolKeys,
  type DaemonTurnCoreToolPorts,
} from './canopy-turn-core-tools';
import {
  appChatToolSetOf,
  claudeRouteTools,
  type DaemonAppChatToolSets,
  type DaemonAppChat,
} from './app-chat-tools';
import {
  addDaemonTurnSecretTools,
  daemonSecretToolKeys,
} from './agent-secret-turn-tools';
import {
  turnMayGetSecrets,
  type DaemonSecretHiding,
  type DaemonTurnSecrets,
} from './agent-secret-turn-guard';
import type { DaemonToolSignIns } from './chat-turn-tool-sign-in';
import {
  createDaemonTurnDeferredTools,
  DAEMON_TURN_DEFERRED_TOOL_KEYS,
  type DaemonTurnDeferredToolPorts,
} from './canopy-turn-deferred-tools';
import {
  addDaemonTurnInterfaceTools,
  createDaemonTurnAppTools,
  createDaemonTurnRunReads,
  offeredDaemonTurnAppToolKeys,
  type DaemonTurnAppToolPorts,
  DAEMON_TURN_INTERFACE_TOOL_KEYS,
  type DaemonTurnInterfacePorts,
} from './canopy-turn-interface-tools';
import {
  createDaemonTurnTools,
  daemonTurnDelegationTools,
  daemonTurnToolKeys,
  isCoworkTurnChat,
  limitedToolOperations,
  type DaemonTurnLedgerTools,
  type DaemonTurnToolChat,
  type DaemonTurnToolPorts,
  type DaemonTurnTools,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';
import {
  createDaemonOwnedToolAccess,
  daemonOwnedToolKeys,
  type DaemonOwnedToolAccess,
  type DaemonOwnedToolPorts,
} from './canopy-turn-owned-tools';
import {
  createDaemonTurnVisualTools,
  daemonTurnVisualToolKeys,
  type DaemonTurnVisualPorts,
} from './canopy-turn-visual-tools';

export const DAEMON_CANOPY_TOOL_SERVER_SERVICE = 'canopy-tool-server';

const DAEMON_SERVED_TOOL_KEYS: readonly CanopyToolKey[] = [
  'save_memory',
  'search_memory',
  'read_memory',
];

const UI_PORT_TOOL_KEYS: readonly CanopyToolKey[] = [
  'ask_user_question',
  'show_files',
];

const MEMORY_OPERATION_GRANTS: Readonly<Record<string, readonly string[]>> = {
  'core.memory.entry.append': [MEMORY_GRANTS.write],
  'core.memory.search': [MEMORY_GRANTS.read],
  'core.memory.entry.get': [MEMORY_GRANTS.read],
};

function daemonOwnedToolRuntime(
  access: DaemonOwnedToolAccess,
  caller: CanopyToolCallerHost,
  session: DaemonTurnToolSession,
  gitHubRefused?: DaemonToolSignIns['gitHubRefused'],
): Pick<DaemonTurnTools['runtime'], 'loadPipelineYaml' | 'watchers'> {
  const { projectId, worktreeId, chatId } = session;
  const recipient = { workspaceId: projectId, worktreeId, chatId };
  const gate = access.gate(session);
  return {
    loadPipelineYaml: async (request) =>
      (await gate.workflowHidden(request.pipelineId))
        ? canopyToolPipelineYamlNotFound(request.pipelineId)
        : readCanopyToolPipelineYaml(access.pipelines, caller, {
            ...request,
            projectId,
            worktreeId,
          }),
    watchers: {
      get repoId(): string | undefined {
        return gate.repoId();
      },
      list: async (search, signal) =>
        listCanopyToolWatchers(
          access.watchers,
          caller,
          recipient,
          search,
          gate.inTurn(signal),
        ),
      create: async (request, call) => {
        const bots = await gate.followUpBots();
        const messageId = session.turn?.()?.messageId;
        const report = await createCanopyToolWatcher(
          access.watchers,
          caller,
          recipient,
          request,
          {
            ...call,
            signal: gate.inTurn(call.signal),
            chatTurn: false,
            ...(bots && {
              botTurn: { origins: { kind: 'set', origins: [...bots] } },
            }),
          },
        );
        if (messageId !== undefined && report.failure)
          gitHubRefused?.(
            { projectId, worktreeId, chatId },
            messageId,
            report.failure,
          );
        return report;
      },
      delete: async (watcherIds, call) =>
        deleteCanopyToolWatchers(
          access.watchers,
          caller,
          recipient,
          watcherIds,
          { ...call, signal: gate.inTurn(call.signal) },
        ),
    },
  };
}

export type { CanopyToolServerRouteTool };

export interface DaemonCanopyToolSession {
  projectId: string;
  worktreeId: string;
  chatId: string;
  provider: string;
  sessionId?: string;
  ui?: CanopyToolUiPort;
  signal?: AbortSignal;
}

export interface DaemonCanopyToolRoutes {
  register(session: DaemonCanopyToolSession): CanopyToolServerRegistration;
}

export type RequestUserAnswers = NonNullable<
  CanopyToolUiPort['requestUserAnswers']
>;

export const questionToolDefinition = (): ReturnType<
  typeof canopyToolDefinition
> => canopyToolDefinition('AskUserQuestion');

export interface DaemonTurnToolRegistration extends CanopyToolServerRegistration {
  readonly ledger?: DaemonTurnLedgerTools;
  readonly serves?: (key: CanopyToolKey) => boolean;
}

export type DaemonAppChatPart = 'question';

export interface DaemonTurnToolLimit {
  readonly allows: (key: CanopyToolKey) => boolean;
  readonly run: CanopyToolCallRunner;
  readonly runOwn?: CanopyToolOwnCallRunner;
}

function limitedKeys(
  keys: Set<CanopyToolKey>,
  allows: (key: CanopyToolKey) => boolean,
): Set<CanopyToolKey> {
  const add = keys.add.bind(keys);
  for (const key of [...keys]) if (!allows(key)) keys.delete(key);
  keys.add = (key): Set<CanopyToolKey> => (allows(key) ? add(key) : keys);
  return keys;
}

const appChatAgentOf = ({
  provider,
}: Pick<DaemonTurnToolSession, 'provider'>): BotTurnAgent =>
  provider === 'opencode' || provider === 'cursor' || provider === 'copilot'
    ? provider
    : 'claude';

const limitOf =
  (
    { limit, turn }: DaemonTurnToolSession,
    serverName: string,
  ): CanopyToolCallLimit =>
  ({ name, args, toolUseId, signal }) =>
    !limit || name === questionToolDefinition().name
      ? Promise.resolve(null)
      : limit({
          toolName: `mcp__${serverName}__${name}`,
          toolInput: args,
          toolUseId,
          cwd: turn?.()?.cwd,
          signal,
        });

export interface DaemonCanopyTurnSession extends DaemonTurnToolSession {
  readonly hidesAnswers?: DaemonSecretHiding;
}

export interface DaemonCanopyTurnRoutes {
  serverNameFor?(
    scope: Pick<WorkerAgentTurnScope, 'workspaceId' | 'worktreeId'>,
  ): string | undefined;
  register(
    signal: AbortSignal,
    ui?: Pick<CanopyToolUiPort, 'requestUserAnswers'>,
    session?: DaemonCanopyTurnSession,
    access?: CanopyToolRouteAccess,
    limit?: DaemonTurnToolLimit,
    appChatPart?: DaemonAppChatPart,
  ): DaemonTurnToolRegistration;
}

export type DaemonClaudeWorkerMemoryExposure =
  | 'read-write'
  | 'read-only'
  | 'none';

export interface DaemonClaudeWorkerSession {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  sessionId?: string;
  memoryExposure: DaemonClaudeWorkerMemoryExposure;
  hooks: CanopyToolClaudeHookHandler;
  structuredResult?: CanopyToolStructuredResult;
  signal?: AbortSignal;
}

export interface DaemonClaudeWorkerRouteRegistration extends CanopyToolServerRegistration {
  readonly hookUrl: string;
}

export interface DaemonClaudeWorkerRoutes {
  register(
    session: DaemonClaudeWorkerSession,
  ): DaemonClaudeWorkerRouteRegistration;
  has(sessionKey: string): boolean;
}

export interface DaemonCanopyToolServer {
  readonly service: RuntimeService;
  ensureStarted(): Promise<void>;
  stop(): Promise<void>;
  readonly routes: DaemonCanopyToolRoutes;
  readonly turns: DaemonCanopyTurnRoutes;
  readonly turnToolKeys: (
    chat: DaemonTurnToolChat,
  ) => Promise<readonly CanopyToolKey[]>;
  readonly claudeWorkers: DaemonClaudeWorkerRoutes;
}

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
  authorityId: string;
  serverName: string;
  dispatcher: () => CanopyToolMemoryDispatcher;
  turnTools?: DaemonTurnToolPorts;
  ownedTools?: DaemonOwnedToolPorts;
  turnCoreTools?: DaemonTurnCoreToolPorts;
  turnInterface?: DaemonTurnInterfacePorts;
  appChatTools?: DaemonAppChatToolSets;
  turnDeferredTools?: DaemonTurnDeferredToolPorts;
  turnAppTools?: DaemonTurnAppToolPorts;
  turnSecrets?: DaemonTurnSecrets;
  turnVisuals?: DaemonTurnVisualPorts;
  gitHubRefused?: DaemonToolSignIns['gitHubRefused'];
}): DaemonCanopyToolServer {
  const server = createCanopyToolServer();
  const caller: CanopyToolCallerHost = {
    clientInstanceId: 'core-daemon-canopy-tools',
    authorityId: options.authorityId,
  };
  const memory = limitedToolOperations<
    typeof CORE_MEMORY_QUERY_DEFINITIONS,
    typeof CORE_MEMORY_INSTRUCTION_DEFINITIONS
  >(MEMORY_OPERATION_GRANTS, options.dispatcher);
  const turnTools =
    options.turnTools && createDaemonTurnTools(options.turnTools, caller);
  const ownedTools =
    options.ownedTools && createDaemonOwnedToolAccess(options.ownedTools);
  const turnCoreTools =
    options.turnCoreTools &&
    createDaemonTurnCoreTools(options.turnCoreTools, caller);
  const turnVisualTools =
    options.turnVisuals &&
    createDaemonTurnVisualTools(
      options.turnVisuals,
      caller,
      options.turnSecrets,
    );
  const deferredTools =
    options.turnDeferredTools &&
    createDaemonTurnDeferredTools(options.turnDeferredTools, caller);
  const runReads =
    options.turnTools &&
    options.turnAppTools &&
    createDaemonTurnRunReads(options.turnAppTools, {
      serverName: options.serverName,
      dataRoot: options.turnTools.dataRoot,
      dispatcher: options.turnTools.dispatcher,
      caller,
    });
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
      while (startPromise) {
        try {
          await startPromise;
        } catch {}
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
          local: registration.local,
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
    turnToolKeys: (chat) => {
      const owned = ownedTools ? daemonOwnedToolKeys(chat) : [];
      const own = turnTools ? daemonTurnToolKeys(chat) : [];
      if (own.length === 0) return Promise.resolve(owned);
      const keys = [
        ...own,
        ...owned,
        ...(options.turnCoreTools
          ? daemonTurnCoreToolKeys(options.turnCoreTools)
          : []),
        ...(options.turnInterface ? DAEMON_TURN_INTERFACE_TOOL_KEYS : []),
        ...(deferredTools && chat.loadsMoreTools
          ? DAEMON_TURN_DEFERRED_TOOL_KEYS
          : []),
        ...(options.turnAppTools
          ? offeredDaemonTurnAppToolKeys(chat, options.turnAppTools)
          : []),
        ...(options.turnSecrets && chat.provider !== 'antigravity'
          ? daemonSecretToolKeys()
          : []),
        ...(options.turnVisuals
          ? daemonTurnVisualToolKeys(options.turnVisuals)
          : []),
      ];
      return Promise.resolve(
        chat.provider === 'codex' ? keys.filter(isCodexTurnToolKey) : keys,
      );
    },
    turns: {
      serverNameFor: (scope) =>
        appChatToolSetOf(options.appChatTools, scope)?.claudeServerName,
      register: (signal, ui, session, access, limit, appChatPart) => {
        const asksOnly =
          appChatPart === 'question' && session?.hidesSecrets === true;
        const tools = session && !asksOnly ? turnTools?.(session) : undefined;
        const all = tools?.served ?? new Set<CanopyToolKey>();
        const served = limit ? limitedKeys(all, limit.allows) : all;
        const runtime: DaemonTurnTools['runtime'] = tools?.runtime ?? {};
        const appChat = session && {
          workspaceId: session.projectId,
          worktreeId: session.worktreeId,
          chatId: session.chatId,
        };
        const set = appChat && appChatToolSetOf(options.appChatTools, appChat);
        const ask = ui?.requestUserAnswers;
        if (ask && !set?.question) {
          served.add('ask_user_question');
          runtime.requestUserAnswers = ask;
        }
        if (session && !asksOnly && ownedTools) {
          for (const key of daemonOwnedToolKeys(session)) served.add(key);
          Object.assign(
            runtime,
            daemonOwnedToolRuntime(
              ownedTools,
              caller,
              session,
              options.gitHubRefused,
            ),
          );
        }
        const core =
          session && tools && turnCoreTools?.(session, { served, runtime });
        if (session && tools && options.turnInterface)
          addDaemonTurnInterfaceTools(options.turnInterface, session, {
            served,
            runtime,
          });
        const hostTools =
          session && tools && !access && !limit
            ? daemonTurnDelegationTools(session)
            : undefined;
        const appTools =
          session && tools && options.turnAppTools && runReads
            ? createDaemonTurnAppTools(
                options.turnAppTools,
                runReads,
                session,
                core?.hostFamilies,
              )
            : undefined;
        if (session && appTools && options.turnAppTools)
          for (const key of offeredDaemonTurnAppToolKeys(
            session,
            options.turnAppTools,
          ))
            served.add(key);
        const visuals =
          session &&
          tools &&
          turnVisualTools?.(session, appTools ?? core?.hostFamilies);
        if (visuals && options.turnVisuals)
          for (const key of daemonTurnVisualToolKeys(options.turnVisuals))
            served.add(key);
        if (session?.provider === 'codex')
          for (const key of served)
            if (!isCodexTurnToolKey(key)) served.delete(key);
        const secrets =
          session?.hidesSecrets &&
          turnMayGetSecrets(session) &&
          (tools || asksOnly) &&
          options.turnSecrets
            ? addDaemonTurnSecretTools(options.turnSecrets, session, served)
            : undefined;
        const families = visuals ?? appTools ?? core?.hostFamilies;
        const setTools =
          set &&
          ((): ReturnType<typeof claudeRouteTools> => {
            const chat: DaemonAppChat = {
              scope: appChat,
              harness: appChatAgentOf(session),
              turn: () => (session.active() ? session.turn?.() : undefined),
              ...(session.smallImages && { smallImages: session.smallImages }),
              approvedMode: (tool, input, toolUseId) =>
                Promise.resolve(
                  session.appToolGrants?.take(tool, input, toolUseId),
                ),
              approvedBotMode: (tool, input, toolUseId) =>
                Promise.resolve(
                  session.botToolGrants?.take(tool, input, toolUseId),
                ),
            };
            const question = ask && set.question?.(chat, ask);
            return claudeRouteTools([
              ...(question ? [question] : []),
              ...(appChatPart === 'question' ? [] : set.tools(chat)),
            ]);
          });
        const fixedTools = set?.changesPerTurn ? undefined : setTools?.();
        const deferred = session?.loadsMoreTools
          ? tools && deferredTools?.(session)
          : undefined;
        if (deferred)
          for (const key of DAEMON_TURN_DEFERRED_TOOL_KEYS) served.add(key);
        const hide = session?.hidesAnswers;
        const registration = server.register({
          serverName: set?.claudeServerName ?? options.serverName,
          ...(hide && {
            hideAnswer: (text): string | undefined => {
              const hidden = hide(text)?.value;
              return typeof hidden === 'string' ? hidden : undefined;
            },
          }),
          ...(setTools && {
            routeTools: (): ReturnType<typeof claudeRouteTools> =>
              fixedTools ?? setTools(),
          }),
          served,
          signal,
          runtime,
          ...(session && {
            admitCall: (): void => assertInTurn(session),
            inCowork: isCoworkTurnChat(session),
          }),
          ...(access && { access }),
          ...(session?.limit && {
            limitCall: limitOf(
              session,
              set?.claudeServerName ?? options.serverName,
            ),
          }),
          ...(limit && {
            runCall: limit.run,
            ...(limit.runOwn && { runOwnCall: limit.runOwn }),
          }),
          ...core,
          ...(hostTools && { hostTools }),
          ...(appTools && { hostFamilies: appTools }),
          ...(visuals && { hostFamilies: visuals }),
          ...((secrets || deferred) && {
            hostFamilies: {
              execute: (
                key,
                rawArgs,
                context,
              ): ReturnType<NonNullable<typeof secrets>['execute']> =>
                deferred?.execute(key, rawArgs, context) ??
                secrets?.execute(key, rawArgs, context) ??
                families?.execute(key, rawArgs, context),
            },
          }),
        });
        const ledger =
          tools?.ledger ??
          (appChat && session && appChatAgentOf(session) === 'claude'
            ? set?.ledger?.(appChat, 'claude')
            : undefined);
        return {
          ...registration,
          ...(ledger && { ledger }),
          ...(tools && {
            serves: (key: CanopyToolKey) =>
              served.has(key) && (access?.offers(key) ?? true),
          }),
        };
      },
    },
  };
}
