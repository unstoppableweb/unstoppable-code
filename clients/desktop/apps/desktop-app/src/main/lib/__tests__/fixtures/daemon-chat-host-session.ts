import { mkdtemp, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_SCOPE_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { DaemonAgentWorker } from '../../../../../../core-daemon/src/agent-host-worker';
import type * as CodexCommands from '../../../../../../core-daemon/src/chat-codex-background-work';
import type * as ChatHost from '../../../../../../core-daemon/src/chat-host';
import type * as Handoff from '../../../../../../core-daemon/src/chat-turn-handoff';
import type * as Launch from '../../../../../../core-daemon/src/chat-turn-launch';
import type * as Messaging from '../../../../../../core-daemon/src/chat-host-messaging';
import type * as Ownership from '../../../../../../core-daemon/src/chat-turn-ownership';
import type * as SplitLock from '../../../../../../core-daemon/src/chat-turn-split-lock';
import type * as Rows from '../../../../../../core-daemon/src/worktree-row-source';
import type * as Operations from '@canopy/core-runtime/node/operations/daemon';
import * as daemonAccess from '../../../canopy-runtime/electron-daemon-access';
import { routeChatMessagingInstructions } from '../../../canopy-runtime/daemon-chat-messaging-route';
import { routeChatSendToDaemon } from '../../../canopy-runtime/daemon-chat-send-launch';

export interface TestChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonCall {
  readonly operation: string;
  readonly params: unknown;
}

export interface DaemonChatHostSession {
  readonly repository: ChatStateV2Repository;
  intercept(handler: ((call: DaemonCall) => Promise<void>) | undefined): void;
  createChat(scope: TestChatScope, chatId: string): Promise<void>;
  send(
    scope: TestChatScope,
    chatId: string,
    messageId: string,
    options?: { readonly taken: boolean },
  ): Promise<void>;
  finish(messageId: string): Promise<void>;
  running(messageId: string): boolean;
  stopped(messageId: string): boolean;
  codexCommands(
    scope: TestChatScope,
    chats: readonly CodexCommands.DaemonChatCodexBackgroundWork[],
  ): void;
  splitLocked(locked: (scope: TestChatScope) => Promise<boolean>): void;
  disconnect(failure?: Error, clientInstanceId?: string): void;
  stop(): Promise<void>;
}

type Handler = (params: unknown, context: unknown) => Promise<unknown>;

const DAEMON_ROWS: readonly StorageOwnershipRow[] =
  ((): StorageOwnershipRow[] => {
    const agent = new Set<string>(AGENT_HOST_NAMESPACES);
    const known = new Set<string>(STORAGE_OWNERSHIP.map(({ id }) => id));
    return [
      ...STORAGE_OWNERSHIP.map((row): StorageOwnershipRow =>
        agent.has(row.id) || row.id === 'operation_ledger'
          ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
          : row,
      ),
      ...AGENT_HOST_NAMESPACES.filter((id) => !known.has(id)).map(
        (id): StorageOwnershipRow => ({
          id,
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 1,
          backupPolicy: 'required_before_flip',
        }),
      ),
    ];
  })();

function peerContext(idempotencyKey?: string): CanopyHandlerContext {
  return {
    requestId: `peer-${idempotencyKey ?? 'read'}`,
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main-peer',
      authorityId: 'daemon',
      interfaceKind: 'desktop',
      grants: [
        'core.chat.read',
        'core.chat.write',
        'core.chat.agentSend',
        'core.chat.events.all',
        CORE_CHAT_SCOPE_GRANTS.flush,
        CORE_CHAT_SCOPE_GRANTS.host,
      ],
    },
    lease: { leaseId: 'electron-main-peer' },
    metadata: idempotencyKey === undefined ? {} : { idempotencyKey },
    signal: new AbortController().signal,
  } as unknown as CanopyHandlerContext;
}

function overTheWire(error: unknown): unknown {
  const payload: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'payload')
      : undefined;
  return payload === undefined
    ? error
    : new CanopyClientError(payload as CanopyErrorPayload);
}

export async function startDaemonChatHostSession(options: {
  readonly dataRoot: string;
  readonly beforeBind?: (messageId: string) => Promise<void> | undefined;
  readonly onBind?: (
    params: Parameters<DaemonAgentWorker['bindTurn']>[0],
  ) => 'refuse' | void;
  readonly asLaunchingDesktop?: true;
  readonly afterCall?: (call: DaemonCall) => Promise<void>;
  readonly checkoutOf: (scope: TestChatScope) => string;
}): Promise<DaemonChatHostSession> {
  const { dataRoot, checkoutOf } = options;
  const peer = (key?: string): CanopyHandlerContext => {
    const context = peerContext(key);
    return options.asLaunchingDesktop
      ? {
          ...context,
          caller: {
            ...context.caller,
            dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
          },
        }
      : context;
  };
  let daemon:
    | {
        readonly codexCommands: typeof CodexCommands;
        readonly chatHost: typeof ChatHost;
        readonly handoff: typeof Handoff;
        readonly launch: typeof Launch;
        readonly messaging: typeof Messaging;
        readonly ownership: typeof Ownership;
        readonly rows: typeof Rows;
        readonly operations: typeof Operations;
        readonly splitLock: typeof SplitLock;
      }
    | undefined;
  await jest.isolateModulesAsync(async () => {
    daemon = {
      codexCommands:
        await import('../../../../../../core-daemon/src/chat-codex-background-work'),
      chatHost: await import('../../../../../../core-daemon/src/chat-host'),
      handoff:
        await import('../../../../../../core-daemon/src/chat-turn-handoff'),
      launch:
        await import('../../../../../../core-daemon/src/chat-turn-launch'),
      messaging:
        await import('../../../../../../core-daemon/src/chat-host-messaging'),
      ownership:
        await import('../../../../../../core-daemon/src/chat-turn-ownership'),
      rows: await import('../../../../../../core-daemon/src/worktree-row-source'),
      operations: await import('@canopy/core-runtime/node/operations/daemon'),
      splitLock:
        await import('../../../../../../core-daemon/src/chat-turn-split-lock'),
    };
  });
  if (!daemon) throw new Error('Expected the daemon modules');
  const { chatHost, codexCommands, launch, messaging, splitLock } = daemon;
  let releaseSplitLock = (): void => undefined;

  const ends = new Map<
    string,
    (status: 'completed' | 'cancelled' | 'failed') => void
  >();
  const runIds = new Map<string, string>();
  const stopped = new Set<string>();
  const notTaken = new Set<string>();
  const handoffs = daemon.handoff.createDaemonChatTurnHandoffs({
    worker: () => ({
      bindTurn: async (params): ReturnType<DaemonAgentWorker['bindTurn']> => {
        const { turnId, turnRunId } = params;
        const held = options.beforeBind?.(turnId);
        if (held) await held;
        if (options.onBind?.(params) === 'refuse') notTaken.add(turnId);
        runIds.set(turnId, turnRunId);
        const result = new Promise<never>((resolve) => {
          ends.set(turnId, (status) =>
            resolve({
              turnRunId,
              status,
              eventCount: 0,
              ...(status === 'failed' && {
                error: {
                  code: 'worker.agent.turnFailed',
                  message: 'The provider failed.',
                },
              }),
            } as never),
          );
        });
        return Promise.resolve({
          consume: () => {
            if (!notTaken.has(turnId))
              return Promise.resolve('accepted' as const);
            ends.get(turnId)?.('failed');
            return Promise.resolve('not_accepted' as const);
          },
          revoke: () => {
            stopped.add(turnId);
            ends.get(turnId)?.('cancelled');
            return { consumed: true };
          },
          result,
        });
      },
    }),
    chatStateRevision: () => 0,
  });
  const releaseRows = daemon.rows.installDaemonWorktreeRowSource(dataRoot);
  const ledgerRoot = await mkdtemp(join(tmpdir(), 'canopy-chat-ledger-'));
  const operations = daemon.operations.createDaemonOperationService({
    dataRoot: ledgerRoot,
    ownership: DAEMON_ROWS,
  });
  const { daemonChatTurnParking } = daemon.ownership;
  let attempts: Launch.DaemonChatTurnAttempts | undefined;
  const roots = new Map<string, string>();
  const host = chatHost.composeDaemonChatHost(
    { canonicalDataRoot: dataRoot, ownership: DAEMON_ROWS, operations },
    {
      ...chatHost.DAEMON_CHAT_HOST_SEAMS,
      ...(options.asLaunchingDesktop && {
        archive: {
          revokeClosedChatSecrets: (): Promise<void> => Promise.resolve(),
        },
      }),
      checkWriterAuthority: () => Promise.resolve({ kind: 'admitted' }),
      autoRetryTransientErrors: () => Promise.resolve(true),
      retrySignals: () => (): void => undefined,
      transientRetryTiming: { policy: { delaysMs: [120_000], maxAttempts: 1 } },
      turnAttemptsFrom: ({
        getRepository,
        ownership,
        getTurns,
        trackRun,
        wakeQueue,
        chatScopeWithoutWorktreeRows,
      }) => {
        const composed = launch.createDaemonChatTurnAttempts({
          getRepository,
          chatScopeWithoutWorktreeRows,
          ...daemonChatTurnParking(ownership),
          modelPolicy: () => Promise.resolve('allowed'),
          modelDefault: () => Promise.resolve('main-default-model'),
          endTurn: messaging.createDaemonChatTurnEnd(),
          facts: {
            noSecrets: ({ attemptRef }) =>
              Promise.resolve({
                attemptRef,
                current: 'absent',
                allChats: 'absent',
                files: 'absent',
                ambient: 'absent',
              }),
            ambient: ({ attemptRef }) =>
              Promise.resolve({ attemptRef, ambientTurn: 'no' }),
            credential: ({ attemptRef }) =>
              Promise.resolve({
                attemptRef,
                defaultProfile: true,
                equivalentCredentials: true,
              }),
          },
          fileRoots: {
            resolveFileRoot: (scope, id) =>
              roots.get(id) ??
              (options.asLaunchingDesktop && id === 'root'
                ? checkoutOf(scope)
                : null),
            resolveAttachmentsRoot: () => Promise.resolve(ledgerRoot),
          },
          wakeQueue,
          handoff: handoffs.handoff({
            getRepository,
            ownership,
            getTurns,
            trackRun,
            settleRun: (run, outcome) => composed.settleRun(run, outcome),
            onReleased: (chat) => composed.foregroundReleased(chat),
          }),
          providerStop: {
            held: (turnRunId) => handoffs.holdsRun(turnRunId),
            revoke: (turnRunId) => {
              handoffs.stopRun(turnRunId);
            },
          },
          foregroundBlocker: handoffs.foreground(ownership).blocker,
        });
        attempts = composed;
        return composed;
      },
    },
  );
  const signal = new AbortController().signal;
  await host.service.start?.(signal);
  const repository = host.repository();
  if (!repository) throw new Error('The daemon chat host did not start');

  const handlerOf = (
    kind: 'queries' | 'instructions',
    name: string,
  ): Handler => {
    const found = host.modules
      ?.map(
        ({ handlers }) =>
          (handlers[kind] as unknown as Record<string, Handler | undefined>)[
            name
          ],
      )
      .find((each) => each !== undefined);
    if (!found) throw new Error(`The daemon does not serve ${name}`);
    return found;
  };
  let up = true;
  let down: { failure: Error; clientInstanceId?: string } | undefined;
  let before: ((call: DaemonCall) => Promise<void>) | undefined;
  const call = async (
    kind: 'queries' | 'instructions',
    operation: string,
    params: unknown,
    key?: string,
  ): Promise<unknown> => {
    const sent: unknown = JSON.parse(JSON.stringify(params));
    try {
      await before?.({ operation, params: sent });
      const meta: unknown = Reflect.get(Object(sent), '_meta');
      const metaKey: unknown = Reflect.get(Object(meta), 'idempotencyKey');
      const answer = await handlerOf(kind, operation)(
        sent,
        peer(key ?? (typeof metaKey === 'string' ? metaKey : undefined)),
      );
      await options.afterCall?.({ operation, params: sent });
      return JSON.parse(JSON.stringify(answer)) as unknown;
    } catch (error) {
      throw overTheWire(error);
    }
  };
  const client = {
    manifest: { has: (): boolean => true },
    query: (operation: string, params: unknown): Promise<unknown> =>
      call('queries', operation, params),
    instruction: (
      operation: string,
      params: unknown,
      sendOptions?: { metadata?: { idempotencyKey?: string } },
    ): Promise<unknown> =>
      call(
        'instructions',
        operation,
        params,
        sendOptions?.metadata?.idempotencyKey,
      ),
  };
  const connections = daemonAccess.getElectronDaemonConnections;
  const spies = [
    jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockImplementation(() =>
        Promise.resolve({
          authorityId: 'daemon',
          canonicalDataRoot: dataRoot,
        }),
      ),
    jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockImplementation(
      () =>
        ({
          get: (
            caller: CanopyCallerDescriptor,
            ...rest: [AbortSignal]
          ): Promise<unknown> => {
            const trustedSends =
              options.asLaunchingDesktop === true &&
              caller.clientInstanceId === 'electron-main:trusted-sends';
            if (
              !trustedSends &&
              !caller.clientInstanceId.startsWith('electron-main:chat')
            )
              return connections().get(caller, ...rest);
            if (!up)
              return Promise.reject(new Error('The daemon is not running.'));
            return down &&
              (down.clientInstanceId ?? caller.clientInstanceId) ===
                caller.clientInstanceId
              ? Promise.reject(down.failure)
              : Promise.resolve({ client });
          },
        }) as never,
    ),
  ];

  const messagingRoute = routeChatMessagingInstructions(
    {
      'core.chat.message.send': () =>
        Promise.reject(new Error('The in-process send must not run')),
    },
    (_scope, work) => work(),
    {
      route: () => 'daemon',
      daemon: {
        send: async (params, attempt, _signal, metadata) => {
          attempt.markReached();
          attempt.markDispatched();
          return (await handlerOf('instructions', 'core.chat.message.send')(
            params,
            peer(metadata?.idempotencyKey ?? params.commandId),
          )) as never;
        },
      },
    },
  );
  const scopes = new Map<string, TestChatScope>();
  const ended = async (
    scope: TestChatScope,
    messageId: string,
  ): Promise<void> => {
    for (let tries = 0; tries < 250; tries += 1) {
      if ((await attempts?.running(scope))?.length === 0) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`The turn of ${messageId} did not end`);
  };
  return {
    repository,
    intercept: (handler) => {
      before = handler;
    },
    codexCommands: (scope, chats) => {
      codexCommands.bindDaemonChatCodexBackgroundWork({
        inScope: ({ workspaceId, worktreeId }) =>
          workspaceId === scope.projectId && worktreeId === scope.worktreeId
            ? chats
            : [],
        endChat: () => Promise.resolve(),
        endScope: () => Promise.resolve(),
      });
    },
    createChat: async (scope, chatId) => {
      await repository.transact(
        scope,
        [
          {
            type: 'tab.created',
            tab: {
              id: chatId,
              title: 'Daemon chat',
              createdAt: new Date().toISOString(),
              messages: [],
              providerType: 'codex',
            },
          },
        ],
        { source: 'automation', mutationId: `create-${chatId}` },
      );
    },
    send: async (scope, chatId, messageId, { taken } = { taken: true }) => {
      if (!taken) notTaken.add(messageId);
      const checkout = checkoutOf(scope);
      roots.set('root', checkout);
      const sending = routeChatSendToDaemon(
        {
          ...scope,
          chatId,
          userMessageId: messageId,
          text: `Prompt ${messageId}`,
          providerType: 'codex',
        },
        {
          caller: () => ({
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:7',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.chat.read', 'core.chat.write'],
          }),
          send: async (params, { caller, metadata }) =>
            (await messagingRoute['core.chat.message.send'](params, {
              requestId: `send-${messageId}`,
              caller,
              metadata,
              signal,
            })) as never,
          findWorkerRoot: () => Promise.resolve({ id: 'root' }),
          resolveCwd: () => checkout,
          approvalRevision: () => 0,
          route: () => 'daemon',
          writes: {
            launch: async (params, attempt, _signal, metadata) => {
              attempt.markDispatched();
              return (await handlerOf('instructions', 'core.chat.turn.launch')(
                params,
                peerContext(metadata?.idempotencyKey ?? params.launchRequestId),
              )) as never;
            },
          },
        },
      );
      if (!taken) {
        await expect(sending).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            code: 'core.chat.turn.launch.refused',
            details: { reason: 'harness_unavailable' },
          },
        });
        expect(runIds.has(messageId)).toBe(true);
        await ended(scope, messageId);
        return;
      }
      if ((await sending) === undefined)
        throw new Error('The send stayed in process');
      scopes.set(messageId, scope);
    },
    finish: async (messageId) => {
      const scope = scopes.get(messageId);
      const end = ends.get(messageId);
      if (!scope || !end || !attempts) throw new Error(`No turn ${messageId}`);
      end('completed');
      await ended(scope, messageId);
    },
    running: (messageId) => ends.has(messageId) && !stopped.has(messageId),
    splitLocked: (locked) => {
      releaseSplitLock();
      releaseSplitLock = splitLock.registerDaemonChatSplitLock(
        dataRoot,
        locked,
      );
    },
    disconnect: (
      failure = new Error('The daemon is not running.'),
      clientInstanceId,
    ) => {
      down = {
        failure,
        ...(clientInstanceId !== undefined && { clientInstanceId }),
      };
    },
    stopped: (messageId) => stopped.has(messageId),
    stop: async () => {
      up = false;
      releaseSplitLock();
      await host.service.stop?.[5]?.(signal);
      operations.close();
      releaseRows();
      for (const spy of spies) spy.mockRestore();
      await rm(ledgerRoot, { recursive: true, force: true });
    },
  };
}

export async function ageFiles(directory: string, at: Date): Promise<void> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []);
  for (const entry of entries)
    if (entry.isFile())
      await utimes(join(entry.parentPath, entry.name), at, at);
}
