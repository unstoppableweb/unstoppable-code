import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { createBotRegistryStore } from '@canopy/core-runtime/node/bots/registry-store';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import type {
  ChatCoreMutation,
  ChatRuntimeState,
  ChatStateChangedEvent,
  ChatTabMetadataPatch,
  PersistedChatMessage,
  WorktreeChatBadgesSummary,
} from '@canopy/desktop-shared/types';
import {
  WORKER_AGENT_TURN_FAILED_CODE,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import type { DaemonAgentWorker } from '../../../../../core-daemon/src/agent-host-worker';
import type { DaemonBotTurnPromptReader } from '../../../../../core-daemon/src/bots-turn-context';
import { browserHandoffs } from '../../browser/browser-handoffs';
import { readCommittedChatScope } from '../../lib/committed-chat-scope';
import {
  getWorkspaceType,
  listRegisteredWorkspaceIds,
  registerWorkspaceTypes,
} from '../../lib/workspace-registry';
import {
  createDaemonChatAfterCommitSteps,
  registerDaemonChatAfterCommitSteps,
  type DaemonChatAfterCommitOptions,
} from '../../services/daemon-chat-after-commit';
import {
  getActiveChatIdsOfAnyHost,
  resetDaemonChatScopeStatusForTests,
} from '../../services/daemon-chat-scope-status';
import { registerDaemonChatTurnEnds } from '../../services/daemon-chat-turn-ends';
import {
  foreignActivitySourceSnapshot,
  resetForeignActivitySources,
} from '../../services/foreign-activity-sources';
import { resetWorktreeRuntimeStatusServiceForTests } from '../../services/worktree-runtime-status-service';
import {
  createDaemonChatCommitListener,
  listDaemonChatScopes,
  setDaemonChatBotHomesForTests,
  type DaemonChatScope,
} from '../daemon-chat-commits';
import { createChatEventsRoute } from '../daemon-chat-events-route';
import {
  DaemonChatWorkUnavailableError,
  hasAnyDaemonChatTurn,
  setDaemonChatWorkSourceForTests,
} from '../daemon-chat-work';

export const SCOPE = {
  projectId: 'ws-after-commit',
  worktreeId: '00000000-0000-4000-8000-000000009905',
} as const;
export const CREATED_AT = '2026-12-21T00:00:00.000Z';
export const CHAT = 'chat-one';
export const QUIET_MS = 200;

interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

const lazily = <T>(load: () => Promise<T>): (() => Promise<T>) => load;
const importDaemon = lazily(async () => ({
  agents:
    await import('../../../../../core-daemon/src/agent-provider-turn-harness'),
  bots: await import('../../../../../core-daemon/src/bots'),
  botTurnEnds:
    await import('../../../../../core-daemon/src/bots-chat-turn-ends'),
  chatHost: await import('../../../../../core-daemon/src/chat-host'),
  frames: await import('../../../../../core-daemon/src/chat-turn-frame-writer'),
  handoff: await import('../../../../../core-daemon/src/chat-turn-handoff'),
  heldEnds: await import('../../../../../core-daemon/src/bots-held-turn-ends'),
  kept: await import('../../../../../core-daemon/src/agent-claude-kept-sessions'),
  launch: await import('../../../../../core-daemon/src/chat-turn-launch'),
  mainHosted:
    await import('../../../../../core-daemon/src/chat-turn-main-hosted'),
  messaging: await import('../../../../../core-daemon/src/chat-host-messaging'),
  monitors:
    await import('../../../../../core-daemon/src/bots-monitors-proposals'),
  operations: await import('@canopy/core-runtime/node/operations/daemon'),
  ownership: await import('../../../../../core-daemon/src/chat-turn-ownership'),
  ports: await import('../../../../../core-daemon/src/chat-host-ports'),
  reconcile: await import('../../../../../core-daemon/src/chat-host-reconcile'),
  rows: await import('../../../../../core-daemon/src/worktree-row-source'),
  splitLock:
    await import('../../../../../core-daemon/src/chat-turn-split-lock'),
  waits:
    await import('../../../../../core-daemon/src/chat-host-question-waits'),
}));
export type DaemonModules = Awaited<ReturnType<typeof importDaemon>>;

async function loadDaemon(): Promise<DaemonModules> {
  let loaded: DaemonModules | undefined;
  await jest.isolateModulesAsync(async () => {
    loaded = await importDaemon();
  });
  if (!loaded) throw new Error('Expected the daemon modules');
  return loaded;
}

let daemonModules: Promise<DaemonModules> | undefined;
export const daemonForTests = (): Promise<DaemonModules> =>
  (daemonModules ??= loadDaemon());

type ComposeHost = DaemonModules['chatHost']['composeDaemonChatHost'];
type ChatHost = ReturnType<ComposeHost>;
type HostSeams = NonNullable<Parameters<ComposeHost>[1]>;
type AttemptParts = Parameters<NonNullable<HostSeams['turnAttemptsFrom']>>[0];
type CreateAttempts = DaemonModules['launch']['createDaemonChatTurnAttempts'];
type Attempts = ReturnType<CreateAttempts>;
type AgentSendCheck = NonNullable<
  Parameters<CreateAttempts>[0]['agentSendCheck']
>;
export type DaemonChatRepository = NonNullable<
  ReturnType<ChatHost['repository']>
>;
type Handler = (...args: unknown[]) => Promise<unknown>;
export type RunStatus = Awaited<
  Awaited<ReturnType<DaemonAgentWorker['bindTurn']>>['result']
>['status'];

export interface TestDaemon {
  readonly daemon: DaemonModules;
  readonly host: ChatHost;
  readonly repository: DaemonChatRepository;
  readonly runs: Map<
    string,
    {
      readonly args: Parameters<DaemonAgentWorker['bindTurn']>;
      readonly end: (status: RunStatus) => void;
    }
  >;
  readonly serve: (
    kind: 'queries' | 'instructions' | 'streams',
    name: string,
  ) => Handler;
  readonly close: () => Promise<void>;
}

export async function seedWorkspace(
  dataRoot: string,
  { projectId, worktreeId }: ChatScope,
  type: 'single-repo' | 'cowork' = 'single-repo',
): Promise<void> {
  const workspace = join(dataRoot, 'workspaces', projectId);
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(workspace, 'workspace.json'),
    JSON.stringify({ version: 1, id: projectId, type }),
  );
  await writeFile(
    join(workspace, 'worktrees.json'),
    JSON.stringify({
      version: 2,
      worktrees: [
        {
          uuid: worktreeId,
          storageKey: `wt-${projectId}`,
          displayName: `wt-${projectId}`,
          branchName: 'main',
          createdAt: CREATED_AT,
        },
      ],
    }),
  );
}

export async function openTestDaemon(
  dataRoot: string,
  options: {
    readonly seams?: Partial<HostSeams>;
    readonly modelPolicy?: () => 'allowed' | 'blocked';
    readonly modelDefault?: Parameters<CreateAttempts>[0]['modelDefault'];
    readonly policyRevision?: number;
    readonly botPrompt?: () => { readonly refusal: string } | undefined;
    readonly deviceStartLimitMs?: number;
    readonly takesFiles?: true;
    readonly startFailure?: () => string | undefined;
    readonly agentSendCheck?: AgentSendCheck;
    readonly onRun?: (
      run: Parameters<DaemonAgentWorker['bindTurn']>[0],
    ) => void;
    readonly mainHosted?: (
      daemon: DaemonModules,
      parts: AttemptParts,
      handoffs: ReturnType<
        DaemonModules['handoff']['createDaemonChatTurnHandoffs']
      >,
      settleRun: Attempts['settleRun'],
    ) => Parameters<CreateAttempts>[0]['mainHosted'];
  } = {},
): Promise<TestDaemon> {
  const daemon = await daemonForTests();
  const runs: TestDaemon['runs'] = new Map();
  const fileRoots = {
    resolveFileRoot: (_scope: unknown, id: string): string | null =>
      id === 'root-a' ? dataRoot : null,
    resolveAttachmentsRoot: (): Promise<string> =>
      Promise.resolve(join(dataRoot, 'attachments')),
  };
  const handoffs = daemon.handoff.createDaemonChatTurnHandoffs({
    worker: () => ({
      bindTurn: (...args): ReturnType<DaemonAgentWorker['bindTurn']> => {
        const [{ turnId, turnRunId }] = args;
        const startFailure = options.startFailure?.();
        if (startFailure !== undefined)
          return Promise.resolve({
            consume: () => Promise.resolve('not_accepted' as const),
            revoke: () => ({ consumed: true }),
            result: Promise.resolve({
              turnRunId,
              eventCount: 0,
              status: 'failed' as const,
              error: {
                code: WORKER_AGENT_TURN_FAILED_CODE,
                message: startFailure,
              },
            }),
          });
        options.onRun?.(args[0]);
        return Promise.resolve({
          consume: () => Promise.resolve('accepted' as const),
          revoke: () => {
            runs.get(turnId)?.end('cancelled');
            return { consumed: true };
          },
          result: new Promise((resolve) => {
            runs.set(turnId, {
              args,
              end: (status) => {
                const ended = { turnRunId, eventCount: 2 };
                resolve(
                  status === 'failed'
                    ? {
                        ...ended,
                        status,
                        error: {
                          code: WORKER_AGENT_TURN_FAILED_CODE,
                          message: 'The run failed.',
                        },
                      }
                    : { ...ended, status },
                );
              },
            });
          }),
        });
      },
    }),
    chatStateRevision: () => options.policyRevision ?? 0,
    ...(options.botPrompt && {
      claudeSetup: {
        instructions: (): Promise<undefined> => Promise.resolve(undefined),
        memory: (): Promise<undefined> => Promise.resolve(undefined),
        bot: (): ReturnType<DaemonBotTurnPromptReader> =>
          Promise.resolve(
            options.botPrompt?.() ?? {
              systemPromptAppend: 'You are a Bot.',
              globalInstructionsBlock: null,
              opening: [],
              memory: null,
            },
          ),
      },
    }),
    ...(options.takesFiles && { fileRoots }),
  });
  const releaseRows = daemon.rows.installDaemonWorktreeRowSource(dataRoot);
  const operations = daemon.operations.createDaemonOperationService({
    dataRoot,
    ownership: STORAGE_OWNERSHIP,
  });
  const host = daemon.chatHost.composeDaemonChatHost(
    { canonicalDataRoot: dataRoot, ownership: STORAGE_OWNERSHIP, operations },
    {
      ...daemon.chatHost.DAEMON_CHAT_HOST_SEAMS,
      archive: { revokeClosedChatSecrets: () => Promise.resolve() },
      ...(options.takesFiles && { fileRoots }),
      ...(options.agentSendCheck && {
        desktopOwner: {
          subscribed: (): boolean => true,
          onSubscribed: () => (): void => undefined,
        },
      }),
      ...options.seams,
      turnAttemptsFrom: (parts): Attempts => {
        const { getRepository, ownership, getTurns, trackRun } = parts;
        const attempts: Attempts = daemon.launch.createDaemonChatTurnAttempts({
          getRepository,
          chatScopeWithoutWorktreeRows: parts.chatScopeWithoutWorktreeRows,
          ...daemon.ownership.daemonChatTurnParking(ownership),
          ...(options.mainHosted && {
            mainHosted: options.mainHosted(
              daemon,
              parts,
              handoffs,
              (...settled) => attempts.settleRun(...settled),
            ),
          }),
          modelPolicy: () =>
            Promise.resolve(options.modelPolicy?.() ?? 'allowed'),
          modelDefault:
            options.modelDefault ??
            ((): Promise<string> => Promise.resolve('main-default-model')),
          endTurn: daemon.messaging.createDaemonChatTurnEnd(),
          toolsOnPorts: {
            capabilities: () =>
              Promise.resolve({ skills: [], plugins: [], unprepared: [] }),
            ...(options.agentSendCheck && {
              canCheckTools: () => true,
              canLimitWholeTurn: () => true,
            }),
          },
          ...(options.agentSendCheck && {
            agentSendCheck: options.agentSendCheck,
            wakeQueue: parts.wakeQueue,
          }),
          facts: {
            ...(options.agentSendCheck && {
              turnPayer: () => Promise.resolve('native' as const),
              payingOwner: () => Promise.resolve('personal'),
            }),
            paysOnlyInApp: () => Promise.resolve(false),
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
            credential: ({ attemptRef }, { billing }) =>
              Promise.resolve({
                attemptRef,
                defaultProfile: true,
                equivalentCredentials: true,
                ...(billing?.from === 'composer' &&
                  billing.choice.kind === 'ai_credits' && {
                    attestedBilling: {
                      route: 'aiCredits' as const,
                      choice: billing.choice,
                      holds: () => Promise.resolve('holds' as const),
                      discard: (): void => undefined,
                    },
                  }),
              }),
          },
          fileRoots,
          ...(options.deviceStartLimitMs !== undefined && {
            deviceStartLimitMs: options.deviceStartLimitMs,
          }),
          foregroundBlocker: handoffs.foreground(ownership).blocker,
          providerStop: {
            held: (turnRunId) => handoffs.holdsRun(turnRunId),
            revoke: (turnRunId): void => {
              handoffs.stopRun(turnRunId);
            },
          },
          handoff: handoffs.handoff({
            getRepository,
            ownership,
            getTurns,
            trackRun,
            settleRun: (settled, outcome) =>
              attempts.settleRun(settled, outcome),
          }),
        });
        return attempts;
      },
    },
  );
  const { signal } = new AbortController();
  await host.service.start?.(signal);
  const repository = host.repository();
  if (!repository) throw new Error('Expected a repository');
  return {
    daemon,
    host,
    repository,
    runs,
    serve: (kind, name) => {
      for (const { handlers } of host.modules ?? []) {
        const found = (
          handlers[kind] as unknown as Record<string, Handler | undefined>
        )[name];
        if (found) return found;
      }
      throw new Error(`No handler for ${name}`);
    },
    close: async () => {
      for (const { end } of runs.values()) end('completed');
      await host.service.stop?.[5]?.(signal);
      operations.close();
      releaseRows();
    },
  };
}

const PUSH_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-chat-push',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read'],
};
const contextOf = (
  extra: Partial<CanopyCallerDescriptor> = {},
  idempotencyKey?: string,
): CanopyHandlerContext => ({
  requestId: `after-commit:${idempotencyKey ?? 'read'}`,
  caller: { ...PUSH_CALLER, ...extra },
  metadata: idempotencyKey === undefined ? {} : { idempotencyKey },
  signal: new AbortController().signal,
});

export const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function eventually(
  check: () => void | Promise<void>,
): Promise<void> {
  for (let tries = 0; ; tries += 1)
    try {
      await check();
      return;
    } catch (error) {
      if (tries >= 500) throw error;
      await pause(20);
    }
}

export const tab = (
  id: string,
  extra: Record<string, unknown> = {},
): ChatCoreMutation => ({
  type: 'tab.created',
  tab: {
    id,
    title: `Title of ${id}`,
    createdAt: CREATED_AT,
    messages: [],
    providerType: 'claude',
    ...extra,
  },
});

export const patch = (
  value: ChatTabMetadataPatch,
  tabId = CHAT,
): ChatCoreMutation => ({ type: 'tab.metadata_patched', tabId, patch: value });

export const runtime = (
  status: ChatRuntimeState['status'],
  turnId?: string,
): Extract<ChatCoreMutation, { type: 'runtime.patched' }> => ({
  type: 'runtime.patched',
  chatId: CHAT,
  runtime: {
    status,
    queuedMessageIds: [],
    lastActivityAt: Date.now(),
    ...(turnId === undefined
      ? {}
      : { activeTurn: { userMessageId: turnId, startedAt: Date.now() } }),
  },
});

export const message = (
  chatId: string,
  id: string,
  role: 'user' | 'assistant',
  blocks: PersistedChatMessage['blocks'],
  extra: Partial<PersistedChatMessage> = {},
): ChatCoreMutation => ({
  type: 'message.upserted',
  chatId,
  message: { id, role, blocks, timestamp: Date.now(), ...extra },
});

export interface Harness extends TestDaemon {
  readonly dataRoot: string;
  readonly commit: (...mutations: ChatCoreMutation[]) => Promise<void>;
  readonly commitTo: (
    scope: ChatScope,
    ...mutations: ChatCoreMutation[]
  ) => Promise<void>;
  readonly openPush: () => Promise<void>;
  readonly losePush: () => void;
  readonly query: (
    name: string,
    params: unknown,
    options?: Partial<Pick<CanopyHandlerContext, 'signal' | 'metadata'>>,
  ) => Promise<unknown>;
  readonly instruct: (
    name: string,
    params: object,
    idempotencyKey: string,
  ) => Promise<unknown>;
}

export async function launchOnDaemon(
  instruct: Harness['instruct'],
  { projectId, worktreeId }: ChatScope,
  chatId: string,
  messageId: string,
  policyRevision = 0,
): Promise<void> {
  const scope = { workspaceId: projectId, worktreeId };
  const sent = (await instruct(
    'core.chat.message.send',
    {
      scope,
      commandId: `send-${messageId}`,
      chatId,
      messageId,
      text: `Prompt ${messageId}`,
    },
    `send-${messageId}`,
  )) as { readonly launchReceipt?: unknown };
  await expect(
    instruct(
      'core.chat.turn.launch',
      {
        scope,
        chatId,
        messageId,
        receipt: sent.launchReceipt,
        launchRequestId: `press-${messageId}`,
        intent: {
          cwdRootId: 'root-a',
          model: {
            selectedModelId: null,
            thinkingLevel: null,
            speed: null,
            contextWindow: null,
          },
          approval: { mode: 'ask', policyRevision },
          resume: false,
        },
        revision: 1,
      },
      `press-${messageId}`,
    ),
  ).resolves.toMatchObject({ disposition: 'accepted' });
}

export interface HarnessOptions {
  readonly turnEnds?: Parameters<typeof registerDaemonChatTurnEnds>[0];
  readonly steps?: Partial<DaemonChatAfterCommitOptions>;
  readonly scopes?: readonly DaemonChatScope[];
  readonly agentSendCheck?: AgentSendCheck;
}

export async function withDaemonChats(
  run: (harness: Harness) => Promise<void>,
  { steps, turnEnds, scopes = [], agentSendCheck }: HarnessOptions = {},
): Promise<void> {
  const dataRoot = await realpath(
    await mkdtemp(join(tmpdir(), 'canopy-after-commit-')),
  );
  const dataDirBefore = process.env.CANOPY_DATA_DIR;
  const typesBefore = new Map(
    listRegisteredWorkspaceIds().flatMap((id) => {
      const type = getWorkspaceType(id);
      return type === null ? [] : [[id, type] as const];
    }),
  );
  const resetStatuses = (): void => {
    resetWorktreeRuntimeStatusServiceForTests();
    resetDaemonChatScopeStatusForTests();
    resetForeignActivitySources();
  };
  await seedWorkspace(dataRoot, SCOPE);
  process.env.CANOPY_DATA_DIR = dataRoot;
  registerWorkspaceTypes(
    new Map([...typesBefore, [SCOPE.projectId, 'single-repo']]),
  );
  resetStatuses();
  const own = { workspaceId: SCOPE.projectId, worktreeId: SCOPE.worktreeId };
  const listener = createDaemonChatCommitListener({
    listScopes: () => Promise.resolve([own, ...scopes]),
    warn: () => undefined,
  });
  const register = (
    step: Parameters<typeof listener.register>[0],
  ): (() => void) => listener.register(step);
  let nudges = 0;
  const removeSteps = registerDaemonChatAfterCommitSteps(
    {
      nudgeWorkEntries: () => void (nudges += 1),
      minIntervalMs: 10,
      retryDelayMs: () => 10,
      startedPauseMs: 0,
      turnFollowUps: {
        scheduleSummary: () => Promise.resolve(),
        noteReviewActivity: () => Promise.resolve(),
      },
      warn: () => undefined,
      ...steps,
    },
    register,
  );
  const removeTurnEnds = registerDaemonChatTurnEnds(
    { minIntervalMs: 10, ...turnEnds },
    register,
  );
  const { installRoutedW5GoldenStore } =
    await import('../../lib/__tests__/fixtures/w5-routed-golden-store');
  const closeW5 = await installRoutedW5GoldenStore();
  let opened: TestDaemon | undefined;
  let closePush: (() => void) | undefined;
  let sequence = 0;
  let commits = 0;
  try {
    const daemon = (opened = await openTestDaemon(dataRoot, {
      ...(agentSendCheck && { agentSendCheck }),
    }));
    const route = createChatEventsRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      commits: listener,
      queueRefresh: {
        read: () => Promise.resolve(null),
        send: () => undefined,
      },
      retryBanner: () => undefined,
      daemon: {
        open: async (params, { onFrame }, attempt) => {
          attempt.markReached();
          const emit = (
            item: unknown,
            assigned?: (cursor: object) => void,
          ): object => {
            const cursor = {
              daemonEpoch: 'after-commit',
              sequence: (sequence += 1),
            };
            assigned?.(cursor);
            onFrame({
              kind: 'item',
              cursor,
              item: JSON.parse(JSON.stringify(item)) as unknown,
            } as never);
            return cursor;
          };
          const close = (await daemon.serve('streams', 'core.chat.events')(
            params,
            contextOf({
              dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
            }),
            {
              emit,
              emitAt: () => null,
              end: () => undefined,
              endAt: () => undefined,
            },
          )) as () => void;
          return { close };
        },
      },
    });
    const commitTo: Harness['commitTo'] = async (scope, ...mutations) => {
      commits += 1;
      await daemon.repository.transact(scope, mutations, {
        source: 'automation',
        mutationId: `after-commit-${commits}`,
      });
    };
    await commitTo(SCOPE, tab(CHAT));
    await run({
      ...daemon,
      dataRoot,
      commitTo,
      commit: (...mutations) => commitTo(SCOPE, ...mutations),
      openPush: async () => {
        const before = nudges;
        closePush = await route.open(
          { scope: 'all' },
          contextOf(),
          {
            emit: () => null,
            emitAt: (cursor) => cursor,
            end: () => undefined,
            endAt: () => undefined,
          },
          () => undefined,
        );
        await eventually(() => expect(nudges).toBeGreaterThan(before));
        await pause(QUIET_MS);
      },
      losePush: () => {
        closePush?.();
        closePush = undefined;
      },
      query: (name, params, { signal, metadata } = {}) => {
        const context = contextOf();
        return daemon.serve('queries', name)(params, {
          ...context,
          signal: signal ?? context.signal,
          metadata: metadata ?? context.metadata,
        });
      },
      instruct: (name, params, idempotencyKey) =>
        daemon.serve('instructions', name)(
          { ...params, _meta: { idempotencyKey } },
          contextOf(
            {
              clientInstanceId: 'electron-main-peer',
              authorityId: 'daemon',
              grants: [
                'core.chat.write',
                'core.chat.agentSend',
                'core.chat.host',
              ],
            },
            idempotencyKey,
          ),
        ),
    });
  } finally {
    closePush?.();
    removeTurnEnds();
    removeSteps();
    await opened?.close();
    await closeW5();
    resetStatuses();
    registerWorkspaceTypes(typesBefore);
    if (dataDirBefore === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = dataDirBefore;
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 10 });
  }
}

export interface BotHomes {
  readonly labs: { ready: boolean };
  readonly home: { readonly workspaceId: string; readonly worktreeId: string };
  readonly restore: () => void;
}

export async function installBotHomes(dataRoot: string): Promise<BotHomes> {
  const labs = { ready: false };
  const openStore = (): ReturnType<typeof createBotRegistryStore> =>
    createBotRegistryStore({
      filePath: join(dataRoot, 'bots.json'),
      now: () => new Date(CREATED_AT),
      isEnabled: () => true,
      projectExists: () => Promise.resolve(true),
      log: () => undefined,
    });
  const { botId } = await openStore().create({ name: 'Plan Bot' });
  setDaemonChatBotHomesForTests({
    labs: () =>
      Promise.resolve({
        ready: labs.ready,
        experiments: [{ id: 'bots', enabled: true }],
      }),
    store: () => Promise.resolve(openStore()),
  });
  return {
    labs,
    home: {
      workspaceId: projectIdForBotId(botId),
      worktreeId: BOT_PRIMARY_SCOPE_ID,
    },
    restore: () => setDaemonChatBotHomesForTests(),
  };
}

const chatActivity = (): string[] =>
  foreignActivitySourceSnapshot().operations.flatMap(
    ({ source, chatId, operationId, active }) =>
      source === 'chat' && chatId === CHAT
        ? [`${operationId}:${active ? 'running' : 'ended'}`]
        : [],
  );

export function registerDaemonChatAfterCommitSuite(): void {
  describe("main's work after core-daemon commits a chat", () => {
    it('keeps the saved sidebar marks and the running mark current, also after commits it missed and reads that failed', async () => {
      let failures = 0;
      await withDaemonChats(
        async ({ commit, openPush, losePush, dataRoot }) => {
          const file = join(
            dataRoot,
            `workspaces/${SCOPE.projectId}/worktrees.json`,
          );
          const shown = async (): Promise<object> => {
            const { worktrees } = JSON.parse(await readFile(file, 'utf8')) as {
              worktrees: Array<{ chatBadges?: WorktreeChatBadgesSummary }>;
            };
            return {
              ...worktrees[0]?.chatBadges,
              running: getActiveChatIdsOfAnyHost(
                SCOPE.projectId,
                SCOPE.worktreeId,
              ),
            };
          };
          await openPush();
          await commit(
            patch({ customTitle: 'Fix the login', unread: true }),
            runtime('streaming', 'm-1'),
          );
          await eventually(async () =>
            expect(await shown()).toMatchObject({
              chatName: 'Fix the login',
              unreadChats: [{ chatId: CHAT }],
              approvalChats: [],
              running: [CHAT],
            }),
          );
          losePush();
          await commit(
            patch({ unread: null, pendingPlanExit: { plan: 'A plan' } }),
            runtime('completed'),
          );
          failures = 3;
          await openPush();
          await eventually(async () =>
            expect(await shown()).toMatchObject({
              unreadChats: [],
              approvalChats: [{ chatId: CHAT }],
              running: [],
            }),
          );
          expect(failures).toBeLessThanOrEqual(0);
        },
        {
          steps: {
            readScope: (scope) =>
              (failures -= 1) >= 0
                ? Promise.reject(new Error('The store is being replaced'))
                : readCommittedChatScope(scope),
          },
        },
      );
    });

    it("ends a chat's browser handoff on the person's next message, and on no other", async () => {
      await withDaemonChats(async ({ commit, openPush }) => {
        const origin = { ...SCOPE, chatTabId: CHAT };
        const released: string[] = [];
        const { handoffId, requestedAt } = browserHandoffs.request(
          { ...SCOPE, browserId: 'browser-1', runtimeGeneration: 1, origin },
          ({ type }) => released.push(type),
        );
        const say = (
          id: string,
          at: number,
          fields: Partial<PersistedChatMessage> = {},
        ): Promise<void> =>
          commit({
            type: 'message.upserted',
            chatId: CHAT,
            message: {
              id,
              role: 'user',
              blocks: [{ type: 'text', text: 'Hi' }],
              timestamp: at,
              userMessageSource: 'human',
              ...fields,
            },
          });
        const pending = (): string[] => browserHandoffs.captureOrigin(origin);
        await openPush();
        await say('asked-before', requestedAt - 1);
        await say('from-watcher', requestedAt + 1, {
          userMessageSource: 'watcher',
        });
        await say('from-paired-browser', requestedAt + 1, {
          scopedCaller: true,
        });
        await commit(runtime('streaming', 'asked-before'));
        await eventually(() =>
          expect(chatActivity()).toEqual(['asked-before:running']),
        );
        expect(pending()).toEqual([handoffId]);
        await say('reply', requestedAt + 2);
        await eventually(() => expect(pending()).toEqual([]));
        expect(released).toEqual(['handoff-requested', 'handoff-released']);
      });
    });

    it("never carries one account's chat activity to the next account", async () => {
      await withDaemonChats(async ({ commit, openPush, losePush }) => {
        await openPush();
        await commit(runtime('streaming', 'm-account-a'));
        await eventually(() =>
          expect(chatActivity()).toEqual(['m-account-a:running']),
        );
        await commit(
          patch({ unread: true }),
          runtime('awaiting_input', 'm-account-a'),
        );
        await pause(QUIET_MS);
        resetForeignActivitySources();
        losePush();
        await openPush();
        expect(chatActivity()).toEqual([]);
        await commit(runtime('streaming', 'm-account-b'));
        await eventually(() =>
          expect(chatActivity()).toEqual(['m-account-b:running']),
        );
      });
      let release = (): void => undefined;
      const created = createDaemonChatAfterCommitSteps({
        nudgeWorkEntries: () => undefined,
        readScope: () =>
          new Promise((resolve) => {
            release = (): void => resolve(null);
          }),
      });
      const change = runtime('streaming', 'm-account-a');
      try {
        const applied = Promise.resolve(
          created.steps
            .find(({ name }) => name === 'other account activity')
            ?.onCommit({
              workspaceId: SCOPE.projectId,
              worktreeId: SCOPE.worktreeId,
              chatIds: [CHAT],
              changeTypes: [change.type],
              event: { changes: [change] } as unknown as ChatStateChangedEvent,
            }),
        );
        await pause(5);
        resetForeignActivitySources();
        release();
        await applied;
        expect(chatActivity()).toEqual([]);
      } finally {
        created.stop();
        resetForeignActivitySources();
      }
    });

    it("never answers idle while a custom Bot's home is unknown or its file is unreadable, and finds its turn once known", async () => {
      await withDaemonChats(async ({ dataRoot }) => {
        const { labs, home, restore } = await installBotHomes(dataRoot);
        setDaemonChatWorkSourceForTests({
          hostsChats: () => true,
          committedAt: () => Promise.resolve(Date.now() - 10 * 60_000),
          runningWork: ({ projectId }) =>
            Promise.resolve({
              runningChatIds:
                projectId === home.workspaceId ? ['bot-chat'] : [],
              backgroundWorkChatIds: [],
            }),
        });
        try {
          await expect(hasAnyDaemonChatTurn()).rejects.toBeInstanceOf(
            DaemonChatWorkUnavailableError,
          );
          labs.ready = true;
          await expect(hasAnyDaemonChatTurn()).resolves.toBe(true);
          await writeFile(join(dataRoot, 'bots.json'), '{ not json');
          await expect(
            listDaemonChatScopes({ complete: true }),
          ).rejects.toThrow('custom Bots are not known');
        } finally {
          setDaemonChatWorkSourceForTests();
          restore();
        }
      });
    });
  });
}
