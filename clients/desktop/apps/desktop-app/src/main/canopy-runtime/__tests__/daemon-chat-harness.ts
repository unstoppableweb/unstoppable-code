import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { asTheAppReceives } from './as-the-app-receives';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import { createBotRegistryStore } from '@canopy/core-runtime/node/bots/registry-store';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type * as CoreRuntimeNodeModule from '@canopy/core-runtime/node';
import type * as DaemonOperationsModule from '@canopy/core-runtime/node/operations/daemon';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import type * as PlansModule from '@canopy/core-runtime/node/plans';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type {
  ChatCommand,
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateCommandPort,
  ChatStateSnapshot,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_PERSONAL_TURN_REVISION,
  CORE_CHAT_SCOPE_GRANTS,
  CORE_QUERY_DEFINITIONS,
  CoreChatLifecycleResultSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  BOT_PRIMARY_SCOPE_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import type * as DaemonTurnCapabilitiesModule from '../../../../../core-daemon/src/agent-turn-capabilities';
import type * as DaemonTurnMcpLeasesModule from '../../../../../core-daemon/src/agent-turn-mcp-leases';
import type * as DaemonChatHostModule from '../../../../../core-daemon/src/chat-host';
import type * as DaemonAgentSendCheckModule from '../../../../../core-daemon/src/chat-host-agent-send-check';
import type * as DaemonFileRootsModule from '../../../../../core-daemon/src/chat-host-file-roots';
import type * as DaemonMessagingModule from '../../../../../core-daemon/src/chat-host-messaging';
import type * as DaemonPairedCreateModule from '../../../../../core-daemon/src/chat-host-paired-create';
import type { DaemonChatLiveSessions } from '../../../../../core-daemon/src/chat-host-sessions';
import type * as DaemonPlanApprovalsModule from '../../../../../core-daemon/src/chat-plan-approvals';
import type * as DaemonHandoffModule from '../../../../../core-daemon/src/chat-turn-handoff';
import type * as DaemonLaunchModule from '../../../../../core-daemon/src/chat-turn-launch';
import type * as DaemonMainHostedModule from '../../../../../core-daemon/src/chat-turn-main-hosted';
import type * as DaemonOwnershipModule from '../../../../../core-daemon/src/chat-turn-ownership';
import type * as DaemonStarterModule from '../../../../../core-daemon/src/chat-turn-starter';
import type * as DaemonChatPluginsModule from '../../../../../core-daemon/src/chat-plugins';
import type * as DaemonCodexBuildModule from '../../../../../core-daemon/src/codex-compat-build';
import type * as DaemonRowsModule from '../../../../../core-daemon/src/worktree-row-source';
import * as chatStateIpc from '../../ipc/chat-state';
import type { HostedChatAttribution } from '../../remote-control/host/hosted-chat-dispatch';
import {
  createCoreChatSettingsHost,
  type ChatSettingsHostDependencies,
} from '../../services/chat-settings-host';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
  setChatLifecycleDaemonProbe,
  setCoreChatSettingsHost,
  type DispatchChatCommandOptions,
} from '../core-chat-command-adapter';
import { readHostedTurnSettings } from '../daemon-chat-hosted-turn-settings';
import { lifecycleClientOf } from '../daemon-chat-lifecycle-route';
import {
  createDesktopRuntime,
  getActiveDesktopRuntime,
} from '../desktop-runtime';
import { answerAgentSendCheckOwnerRequest } from '../agent-send-check-owner-responder';
import { answerPairedCreateOwnerRequest } from '../paired-create-owner-responder';

export interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

const CREATED = '2026-12-21T00:00:00.000Z';
export const REPO: ChatScope = {
  projectId: 'repo-daemon-chats',
  worktreeId: '00000000-0000-4000-8000-000000009908',
};
export const MULTI: ChatScope = {
  projectId: 'multi-daemon-chats',
  worktreeId: '00000000-0000-4000-8000-000000009909',
};
export const COWORK: ChatScope = {
  projectId: 'cowork-daemon-chats',
  worktreeId: 'task-cowork',
};
export const REVIEW: ChatScope = {
  projectId: CODE_REVIEW_CHAT_PROJECT_ID,
  worktreeId: 'review-1',
};
const BOT_TASK = 'task-bot';
export const CHAT = 'chat-1';
export const PRIMARY = 'primary-chat';
const WORKSPACE_TYPES = new Map([
  [REPO.projectId, 'single-repo' as const],
  [MULTI.projectId, 'multi-repo' as const],
  [COWORK.projectId, 'cowork' as const],
]);

export const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
};

export const posix = process.platform === 'win32' ? describe.skip : describe;

function daemonRows(): readonly StorageOwnershipRow[] {
  const ids = new Set<string>([...AGENT_HOST_NAMESPACES, 'operation_ledger']);
  const present = new Set<string>(STORAGE_OWNERSHIP.map(({ id }) => id));
  return [
    ...STORAGE_OWNERSHIP.map((row): StorageOwnershipRow =>
      ids.has(row.id)
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row,
    ),
    ...AGENT_HOST_NAMESPACES.filter((id) => !present.has(id)).map(
      (id): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 1,
        backupPolicy: 'required_before_flip',
      }),
    ),
  ];
}

interface DaemonModules {
  readonly agentSendCheck: typeof DaemonAgentSendCheckModule;
  readonly capabilities: typeof DaemonTurnCapabilitiesModule;
  readonly chatHost: typeof DaemonChatHostModule;
  readonly codexBuild: typeof DaemonCodexBuildModule;
  readonly fileRoots: typeof DaemonFileRootsModule;
  readonly handoff: typeof DaemonHandoffModule;
  readonly launch: typeof DaemonLaunchModule;
  readonly mainHosted: typeof DaemonMainHostedModule;
  readonly mcpLeases: typeof DaemonTurnMcpLeasesModule;
  readonly messaging: typeof DaemonMessagingModule;
  readonly node: typeof CoreRuntimeNodeModule;
  readonly operations: typeof DaemonOperationsModule;
  readonly pairedCreate: typeof DaemonPairedCreateModule;
  readonly planApprovals: typeof DaemonPlanApprovalsModule;
  readonly plans: typeof PlansModule;
  readonly plugins: typeof DaemonChatPluginsModule;
  readonly rows: typeof DaemonRowsModule;
  readonly starter: typeof DaemonStarterModule;
  readonly turnOwnership: typeof DaemonOwnershipModule;
}

let daemonModules: DaemonModules | undefined;

async function loadDaemon(): Promise<DaemonModules> {
  if (daemonModules) return daemonModules;
  await jest.isolateModulesAsync(async () => {
    daemonModules = {
      agentSendCheck:
        await import('../../../../../core-daemon/src/chat-host-agent-send-check'),
      capabilities:
        await import('../../../../../core-daemon/src/agent-turn-capabilities'),
      chatHost: await import('../../../../../core-daemon/src/chat-host'),
      codexBuild:
        await import('../../../../../core-daemon/src/codex-compat-build'),
      fileRoots:
        await import('../../../../../core-daemon/src/chat-host-file-roots'),
      handoff: await import('../../../../../core-daemon/src/chat-turn-handoff'),
      launch: await import('../../../../../core-daemon/src/chat-turn-launch'),
      mainHosted:
        await import('../../../../../core-daemon/src/chat-turn-main-hosted'),
      mcpLeases:
        await import('../../../../../core-daemon/src/agent-turn-mcp-leases'),
      messaging:
        await import('../../../../../core-daemon/src/chat-host-messaging'),
      node: await import('@canopy/core-runtime/node'),
      operations: await import('@canopy/core-runtime/node/operations/daemon'),
      pairedCreate:
        await import('../../../../../core-daemon/src/chat-host-paired-create'),
      planApprovals:
        await import('../../../../../core-daemon/src/chat-plan-approvals'),
      plans: await import('@canopy/core-runtime/node/plans'),
      plugins: await import('../../../../../core-daemon/src/chat-plugins'),
      rows: await import('../../../../../core-daemon/src/worktree-row-source'),
      starter: await import('../../../../../core-daemon/src/chat-turn-starter'),
      turnOwnership:
        await import('../../../../../core-daemon/src/chat-turn-ownership'),
    };
  });
  if (!daemonModules) throw new Error('Expected the daemon modules');
  return daemonModules;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(value), 'utf8');
}

async function seedWorkspaces(dataRoot: string): Promise<string> {
  for (const [id, type] of WORKSPACE_TYPES)
    await writeJson(join(dataRoot, 'workspaces', id, 'workspace.json'), {
      version: 1,
      id,
      type,
      ...(type === 'multi-repo' && {
        repos: ['repo-web', 'repo-api'].map((repo) => ({
          id: repo,
          name: repo,
          repoPath: join(dataRoot, 'sources', repo),
        })),
      }),
    });
  await writeJson(join(dataRoot, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [REPO, MULTI].map(({ projectId }) => ({
      id: projectId,
      name: projectId,
      type: WORKSPACE_TYPES.get(projectId),
      color: '#fff',
    })),
  });
  for (const { projectId, worktreeId } of [REPO, MULTI])
    await writeJson(join(dataRoot, 'workspaces', projectId, 'worktrees.json'), {
      version: 2,
      worktrees: [
        {
          uuid: worktreeId,
          storageKey: `${projectId}-main`,
          displayName: 'main',
          branchName: 'main',
          createdAt: CREATED,
        },
      ],
    });
  await writeJson(
    join(
      dataRoot,
      'app-workspaces',
      REVIEW.projectId,
      'chats',
      'registry.json',
    ),
    {
      version: 1,
      targets: {
        [REVIEW.worktreeId]: { projectId: 'project-1', worktreeId: 'wt-1' },
      },
    },
  );
  const bots = createBotRegistryStore({
    filePath: join(dataRoot, 'bots.json'),
    now: () => new Date(CREATED),
    isEnabled: () => true,
    projectExists: () => Promise.resolve(true),
    log: () => undefined,
  });
  const bot = await bots.create({ name: 'Harness Bot' });
  await bots.setPrimary(bot.botId, bot.primaryRevision, PRIMARY);
  const projectId = projectIdForBotId(bot.botId);
  await mkdir(join(dataRoot, 'app-workspaces', projectId, 'home'), {
    recursive: true,
  });
  await writeJson(
    join(dataRoot, 'app-workspaces', projectId, 'work-entries.json'),
    { version: 1, entries: [{ id: BOT_TASK, createdAt: CREATED }] },
  );
  return projectId;
}

type Mutations = Parameters<ChatStateV2Repository['transact']>[1];
type Handler = (params: unknown, context: unknown) => Promise<unknown>;
type Action = Record<string, unknown>;
type ChangeModel = ChatSettingsHostDependencies['changeModel'];

export interface DispatchExtras extends Partial<DispatchChatCommandOptions> {
  readonly origin?: ChatCommandRequest['origin'];
}

export interface DaemonChats {
  readonly dataRoot: string;
  readonly savedSchedules: Map<string, unknown>;
  readonly bot: ChatScope;
  readonly botHome: ChatScope;
  readonly setBots: (enabled: boolean) => Promise<void>;
  readonly runtime: ReturnType<typeof createDesktopRuntime>;
  readonly dispatch: (
    scope: ChatScope,
    commandId: string,
    command: ChatCommand,
    extras?: DispatchExtras,
  ) => Promise<ChatCommandResult>;
  readonly direct: (
    scope: ChatScope,
    commandId: string,
    action: Action,
    caller?: CanopyCallerDescriptor,
    operation?: string,
  ) => Promise<unknown>;
  readonly daemon: (
    operation: string,
    params: unknown,
    clientInstanceId?: string,
  ) => Promise<unknown>;
  readonly seed: (
    scope?: ChatScope,
    fields?: Partial<PersistedChatTab>,
  ) => Promise<void>;
  readonly patch: (
    fields: Partial<PersistedChatTab>,
    scope?: ChatScope,
  ) => Promise<void>;
  readonly commit: (
    scope: ChatScope,
    mutations: Mutations,
    source?: 'provider' | 'renderer-command',
  ) => Promise<void>;
  readonly tab: (
    scope?: ChatScope,
    chatId?: string,
  ) => Promise<PersistedChatTab | undefined>;
  readonly state: (scope?: ChatScope) => Promise<{
    readonly active: string;
    readonly ids: readonly string[];
    readonly archived: readonly string[];
    readonly revision: number;
  }>;
  readonly atLastCheck: jest.Mock<void, []>;
  readonly sent: jest.Mock<
    void,
    [{ operation: string; client: string; action: Action }]
  >;
  readonly mainCommand: jest.Mock;
  readonly changeModel: jest.Mock<
    ReturnType<ChangeModel>,
    Parameters<ChangeModel>
  >;
  readonly hooks: Readonly<
    Record<
      | 'prepareClose'
      | 'revokeClosedChatSecrets'
      | 'teardownClosedChat'
      | 'recordChatArchived',
      jest.Mock
    >
  >;
  readonly loseAnswers: (count: number) => void;
  readonly loseRequests: (count: number) => void;
  readonly storedSettings: typeof readHostedTurnSettings;
  readonly failStoredSettings: (fails: boolean) => void;
  readonly plans: ReturnType<typeof PlansModule.createPlanEngine>;
  readonly restart: () => Promise<void>;
}

export type DaemonTurnWorker = NonNullable<
  ReturnType<
    Parameters<
      typeof DaemonHandoffModule.createDaemonChatTurnHandoffs
    >[0]['worker']
  >
>;

type LaunchOptions = Parameters<
  typeof DaemonLaunchModule.createDaemonChatTurnAttempts
>[0];

type LaunchFacts = NonNullable<LaunchOptions['facts']>;

type TurnServers = ReturnType<
  ReturnType<
    typeof DaemonTurnCapabilitiesModule.createDaemonTurnCapabilities
  >['mcpServers']
>;

export interface AppTurnPicks {
  readonly capabilities: NonNullable<
    NonNullable<LaunchOptions['toolsOnPorts']>['capabilities']
  >;
  readonly release: (leaseId: string) => void;
  readonly started: (messageId: string, servers: TurnServers) => void;
}

const PROVEN_TURN: Pick<LaunchOptions, 'facts' | 'modelPolicy'> = {
  modelPolicy: () => Promise.resolve('allowed'),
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
    turnPayer: () => Promise.resolve('native'),
    payingOwner: () => Promise.resolve('personal'),
  },
};

let closed: Promise<void> = Promise.resolve();

export function daemonChatHooks(): void {
  jest.setTimeout(60_000);
  beforeAll(async () => {
    await loadDaemon();
  }, 120_000);
  afterEach(() => closed);
}

export function withDaemonChats(
  ...args: Parameters<typeof runWithDaemonChats>
): Promise<void> {
  const running = runWithDaemonChats(...args);
  closed = running.catch(() => undefined);
  return running;
}

async function runWithDaemonChats(
  run: (chats: DaemonChats) => Promise<void>,
  liveSessions: DaemonChatLiveSessions = {},
  agentWorker?: DaemonTurnWorker,
  claimsForMain: boolean | 'paired' = false,
  noSecrets?: LaunchFacts['noSecrets'],
  appPicks?: AppTurnPicks,
): Promise<void> {
  const dataRoot = await realpath(
    await mkdtemp(join(tmpdir(), 'canopy-daemon-chats-')),
  );
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataRoot;
  const setBots = (enabled: boolean): Promise<void> =>
    writeJson(join(dataRoot, 'labs-experiments', 'bots-effective.json'), {
      version: 1,
      enabled,
    });
  await setBots(true);
  const botProject = await seedWorkspaces(dataRoot);
  const modules = await loadDaemon();
  const { chatHost, launch, messaging, node, plans, turnOwnership } = modules;
  const resolveScope = await node.createFilesystemScopeResolver({
    canonicalDataRoot: dataRoot,
    authorityId: 'local-desktop',
    targetId: 'local-worker',
    coworkManagedDirName: '.canopy',
    paths: { join, resolve, isAbsolute, sep, basename },
    rootIdentity: node.readNativeRootIdentity,
  });
  const ownership = daemonRows();
  const releaseRows = modules.rows.installDaemonWorktreeRowSource(dataRoot);
  const pairedHooks = modules.pairedCreate.createDaemonPairedCreateHooks({
    owner: {
      ownerSubscribed: () => true,
      broker: {
        servesOwner: () => true,
        raiseOwner: ({ request }: { readonly request: never }) =>
          answerPairedCreateOwnerRequest({ request }),
      },
    } as never,
  });
  const { broker } = createPipelineOwnerChannel();
  broker.servesOwner = (): boolean => true;
  broker.raiseOwner = (
    { request },
    signal,
  ): ReturnType<typeof answerAgentSendCheckOwnerRequest> =>
    answerAgentSendCheckOwnerRequest({ request }, signal);
  const checkAgentSend = modules.agentSendCheck.createDaemonAgentSendCheck({
    owner: { broker, ownerSubscribed: () => true },
  });
  const inOneRealm = (value: unknown): unknown =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const agentSendCheck: typeof checkAgentSend = (message) =>
    checkAgentSend({
      ...message,
      sender: {
        agentSent: inOneRealm(message.sender.agentSent),
        provenance: inOneRealm(message.sender.provenance),
        hiddenContext: inOneRealm(message.sender.hiddenContext),
        ...(message.sender.setup !== undefined && {
          setup: inOneRealm(message.sender.setup),
        }),
      },
    });
  const hooks: DaemonChats['hooks'] = {
    prepareClose: jest.fn(() => Promise.resolve(new Map())),
    revokeClosedChatSecrets: jest.fn(() => Promise.resolve()),
    teardownClosedChat: jest.fn(() => Promise.resolve()),
    recordChatArchived: jest.fn(() => Promise.resolve()),
  };
  const savedSchedules = new Map<string, unknown>();
  const { signal } = new AbortController();
  const start = async (): Promise<{
    readonly host: ReturnType<
      typeof DaemonChatHostModule.composeDaemonChatHost
    >;
    readonly stop: () => Promise<void>;
  }> => {
    const operations = modules.operations.createDaemonOperationService({
      dataRoot,
      ownership,
    });
    const host = chatHost.composeDaemonChatHost(
      {
        canonicalDataRoot: dataRoot,
        ownership,
        operations,
        toolsNamespace: 'canopy',
      },
      {
        ...chatHost.DAEMON_CHAT_HOST_SEAMS,
        fileRoots: modules.fileRoots.daemonChatFileRoots(resolveScope, {
          canonicalDataRoot: dataRoot,
        }),
        liveSessions: {
          syncSettings: () => Promise.resolve(),
          setLiveApprovalMode: () => Promise.resolve(),
          ...liveSessions,
        },
        savedSchedule: (id) => Promise.resolve(savedSchedules.get(id)),
        ...(agentWorker && {
          desktopOwner: {
            subscribed: (): boolean => true,
            onSubscribed: () => (): void => undefined,
          },
        }),
        planApprovals: modules.planApprovals.daemonChatPlanApprovals({
          dataRoot,
          dispatcher: () => {
            throw new Error('No plan is written by this harness.');
          },
          caller: WINDOW,
        }),
        turnAttemptsFrom: (composed) => {
          const {
            getRepository,
            chatScopeWithoutWorktreeRows,
            ownership: turns,
          } = composed;
          const fileRoots = {
            resolveFileRoot: (_scope: unknown, id: string): string | null =>
              agentWorker || (claimsForMain && id === 'root') ? dataRoot : null,
            resolveAttachmentsRoot: (): Promise<null> => Promise.resolve(null),
          };
          const turnCapabilities =
            appPicks &&
            modules.capabilities.createDaemonTurnCapabilities({
              dataRoot,
              repository: getRepository,
              store: () =>
                modules.plugins.createDaemonChatPluginBundle({
                  canonicalDataRoot: dataRoot,
                  os: 'linux',
                }).store,
              ask: appPicks.capabilities,
              buildCodex: modules.codexBuild.createCodexTurnBuilder(undefined),
              mcp: {
                leases: modules.mcpLeases.createDaemonTurnMcpLeases({
                  release: appPicks.release,
                }),
                resolveCwd: () => Promise.resolve(dataRoot),
                turnStarter:
                  modules.starter.createDaemonTurnStarterReader(getRepository),
              },
            });
          const worker: DaemonTurnWorker | undefined = agentWorker &&
            turnCapabilities && {
              ...agentWorker,
              bindTurn: async (...bound) => {
                const [params, , signal] = bound;
                await turnCapabilities.prepare(params, signal);
                appPicks.started(
                  params.turnId,
                  turnCapabilities.mcpServers(params.turnRunId),
                );
                return agentWorker.bindTurn(...bound);
              },
            };
          const handoffs = modules.handoff.createDaemonChatTurnHandoffs({
            worker: () => worker ?? agentWorker,
            chatStateRevision: () => 0,
            ...(agentWorker && {
              approvalDefault: (): Promise<'ask'> => Promise.resolve('ask'),
              fileRoots,
            }),
          });
          const foreground = handoffs.foreground(turns);
          const attempts: ReturnType<
            typeof launch.createDaemonChatTurnAttempts
          > = launch.createDaemonChatTurnAttempts({
            getRepository,
            chatScopeWithoutWorktreeRows,
            ...turnOwnership.daemonChatTurnParking(turns),
            endTurn: messaging.createDaemonChatTurnEnd(),
            fileRoots,
            ...(agentWorker && {
              ...PROVEN_TURN,
              agentSendCheck,
              wakeQueue: composed.wakeQueue,
              ...((noSecrets || appPicks) && {
                facts: {
                  ...PROVEN_TURN.facts,
                  ...(noSecrets && { noSecrets }),
                  ...(appPicks && {
                    paysOnlyInApp: () => Promise.resolve(false),
                  }),
                },
              }),
              providerStop: {
                held: (run: string): boolean => handoffs.holdsRun(run),
                unconfirmed: (run: string): boolean =>
                  handoffs.holdsUnconfirmed(run),
                finished: (run: string): boolean => handoffs.finishRun(run),
                ending: (run: string): boolean => handoffs.isEnding(run),
                revoke: (run, cause): void => {
                  handoffs.stopRun(run, cause);
                },
              },
              handoff: handoffs.handoff({
                ...composed,
                onReleased: (chat) => {
                  attempts.foregroundReleased(chat);
                },
              }),
            }),
            ...(turnCapabilities && {
              toolsOnPorts: {
                capabilities: appPicks.capabilities,
                trialMcpServers: turnCapabilities.trialMcpServers,
              },
            }),
            ...((claimsForMain || appPicks) && {
              foregroundBlocker: foreground.blocker,
              modelPolicy: () => Promise.resolve('allowed' as const),
              mainHosted: modules.mainHosted.createDaemonChatMainHosted({
                ownership: turns,
                getRepository,
                foreground,
                settleRun: (...ended) => attempts.settleRun(...ended),
                checkRemotePairing: () =>
                  Promise.resolve(claimsForMain === 'paired'),
                leaseActive: () => true,
                toolsNamespace: 'canopy',
              }),
            }),
          });
          return attempts;
        },
        archive: { ...hooks, closeHooksAvailable: () => true },
        pairedCreateHooks: pairedHooks,
        pairedSettingsCheck: pairedHooks,
        modelChangeHooks: {
          available: () => true,
          prepare: () =>
            Promise.resolve({
              kind: 'chat.modelChange.prepare',
              allowed: true,
              hasActiveTurn: false,
              currentHarness: 'codex',
              targetHarness: 'codex',
              savedTargetHarness: 'codex',
              supportsHarnessChoice: true,
              isNativeOpenCodeCurrent: false,
              isNativeOpenCodeNext: false,
            }),
          apply: () => Promise.resolve(true),
        },
      },
    );
    await host.service.start?.(signal);
    return {
      host,
      stop: async () => {
        await host.service.stop?.[5]?.(signal);
        operations.close();
      },
    };
  };
  let running = await start();
  const repository = (): ChatStateV2Repository => {
    const found = running.host.repository();
    if (!found) throw new Error('Expected the daemon chat repository');
    return found;
  };
  const daemon: DaemonChats['daemon'] = async (
    operation,
    params,
    clientInstanceId = 'electron-main-peer',
  ) => {
    const handler = running.host.modules
      ?.map(
        ({ handlers }) =>
          (
            { ...handlers.queries, ...handlers.instructions } as Record<
              string,
              Handler | undefined
            >
          )[operation],
      )
      .find((found) => found !== undefined);
    if (!handler) throw new Error(`Expected the daemon's ${operation} handler`);
    const idempotencyKey: unknown = Reflect.get(Object(params), 'commandId');
    try {
      return await handler(params, {
        requestId: `daemon-${operation}`,
        caller: {
          ...WINDOW,
          clientInstanceId,
          grants: [
            'core.chat.read',
            'core.chat.write',
            'core.chat.ingest',
            'core.chat.agentSend',
            ...(operation === 'core.chat.authorizationFacts.get'
              ? [CORE_CHAT_SCOPE_GRANTS.host]
              : []),
          ],
          dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
        },
        metadata: {
          idempotencyKey:
            idempotencyKey ??
            (Reflect.get(
              Object(Reflect.get(Object(params), '_meta')),
              'idempotencyKey',
            ) as unknown),
        },
        ...(claimsForMain && { lease: { leaseId: 'main-lease' } }),
        signal: new AbortController().signal,
      });
    } catch (error) {
      throw asTheAppReceives(operation, error);
    }
  };

  let settingsFail = false;
  const readStored = readHostedTurnSettings;
  const storedSettings: typeof readHostedTurnSettings = (target) =>
    readStored(target, {
      route: () => 'daemon',
      session: () =>
        settingsFail
          ? Promise.reject(new Error('The background service is gone.'))
          : Promise.resolve({
              manifest: {
                schemaRevisions: new Map([
                  [
                    'core.chat.hostedTurnSettings.get',
                    CORE_CHAT_PERSONAL_TURN_REVISION,
                  ],
                ]),
              },
              query: daemon,
            } as never),
    });
  const refusedAsDaemonOwned = (): Promise<never> =>
    Promise.reject(
      new StorageWriteRefusedError(
        'chat_storage_v2',
        'electron_main',
        'daemon_owned',
      ),
    );
  const mainCommand = jest.fn(refusedAsDaemonOwned);
  const port: ChatStateCommandPort = {
    command: mainCommand,
    getState: refusedAsDaemonOwned,
    getTranscriptPage: refusedAsDaemonOwned,
    readVisual: refusedAsDaemonOwned,
    readToolOutput: refusedAsDaemonOwned,
    searchTranscript: refusedAsDaemonOwned,
    subscribe: () => () => undefined,
  };
  chatStateIpc.setChatStateCommandPort(port);
  const getState = async ({
    projectId,
    worktreeId,
  }: ChatScope): Promise<ChatStateSnapshot> => {
    const { tabsFile } = await repository().getState({ projectId, worktreeId });
    return {
      schemaVersion: 1,
      projectId,
      worktreeId,
      revision: tabsFile.revision ?? 0,
      tabsFile,
      archives: [],
      runtimeByChatId: {},
      queue: [],
    };
  };
  let lostAnswers = 0;
  let lostRequests = 0;
  const atLastCheck: DaemonChats['atLastCheck'] = jest.fn<void, []>();
  const sent: DaemonChats['sent'] = jest.fn<
    void,
    Parameters<DaemonChats['sent']>
  >();
  const unread = (): Promise<never> =>
    Promise.reject(new Error('Unexpected read'));
  const runtime = createDesktopRuntime({
    chatCommandPort: port,
    chatQueueRoute: { route: () => 'daemon', platform: () => 'linux' },
    chatStateReadRoute: {
      route: () => 'daemon',
      storedSettings,
      daemon: {
        snapshot: async (params, attempt) => {
          attempt.markReached();
          return CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result.parse(
            await daemon('core.chat.snapshot.get', params),
          );
        },
        transcriptPage: async (params, attempt) => {
          attempt.markReached();
          return CORE_QUERY_DEFINITIONS[
            'core.chat.transcript.page'
          ].result.parse(await daemon('core.chat.transcript.page', params));
        },
        list: unread,
        transcriptBlocksPage: unread,
      },
    },
    chatLifecycleRoute: {
      route: () => 'daemon',
      platform: () => 'linux',
      workspaceType: (id) => WORKSPACE_TYPES.get(id) ?? null,
      onChatsChanged: () => undefined,
      pluginSupport: () => Promise.resolve(new Map()),
      chatState: () => ({ getState }),
      storedSettings,
      daemon: {
        write: async (routed, attempt) => {
          const client = lifecycleClientOf(routed);
          atLastCheck();
          attempt.markReached();
          attempt.markDispatched();
          sent({
            operation: routed.operation,
            client,
            action: { ...routed.params.action },
          });
          if (lostRequests > 0) {
            lostRequests -= 1;
            throw new CanopyOutcomeUnknownError();
          }
          const answer = CoreChatLifecycleResultSchema.parse(
            await daemon(routed.operation, routed.params, client),
          );
          if (lostAnswers > 0) {
            lostAnswers -= 1;
            throw new CanopyOutcomeUnknownError();
          }
          return answer;
        },
      },
    },
  });
  const tab: DaemonChats['tab'] = async (scope = REPO, chatId = CHAT) =>
    (
      await repository().getState(scope, {
        chatIds: [chatId],
        fullTranscript: true,
      })
    ).tabsFile.tabs.find(({ id }) => id === chatId);
  const changeModel: DaemonChats['changeModel'] = jest.fn(
    ({ commandId, target: { chatId, ...scope }, model }, commit) =>
      commit.command({
        schemaVersion: 1,
        commandId,
        ...scope,
        command: {
          type: 'chat.set_model',
          tabId: chatId,
          model,
          providerType: 'codex',
          settings: {
            thinkingLevel: 'low',
            modelConfig: {},
            codexFastModeEnabled: false,
            interfaceMode: null,
          },
        },
      }),
  );
  setCoreChatSettingsHost(
    createCoreChatSettingsHost({
      withChatSettingsLock: (_target, work) => work(),
      readTab: ({ chatId, projectId, worktreeId }) =>
        tab({ projectId, worktreeId }, chatId),
      effects: {
        planMode: () => Promise.resolve(),
        thinkingLevel: () => Promise.resolve(),
        speed: () => Promise.resolve(),
      },
      changeModel,
      applyModel: () => Promise.resolve(),
    }),
  );
  let commits = 0;
  const commit: DaemonChats['commit'] = async (
    scope,
    mutations,
    source = 'provider',
  ) => {
    commits += 1;
    await repository().transact(scope, mutations, {
      source,
      mutationId: `harness-${String(commits)}`,
    });
  };
  try {
    await run({
      dataRoot,
      savedSchedules,
      bot: { projectId: botProject, worktreeId: BOT_TASK },
      botHome: { projectId: botProject, worktreeId: BOT_PRIMARY_SCOPE_ID },
      setBots,
      runtime,
      dispatch: (
        { projectId, worktreeId },
        commandId,
        command,
        { origin, caller = WINDOW, ...options } = {},
      ) =>
        dispatchTrustedChatCommand(
          {
            schemaVersion: 1,
            commandId,
            projectId,
            worktreeId,
            ...(origin && { origin }),
            command,
          },
          {
            ...createChatCommandDispatchOptions(port, runtime, caller),
            daemonOnly: true,
            ...options,
          },
        ),
      direct: (
        scope,
        commandId,
        action,
        caller = WINDOW,
        operation = 'core.chat.update',
      ) =>
        runtime.instruction(
          operation as 'core.chat.update',
          {
            ...scope,
            commandId,
            action,
            _meta: { idempotencyKey: commandId },
          } as never,
          { caller, metadata: { idempotencyKey: commandId } },
        ),
      daemon,
      seed: (scope = REPO, fields = {}) =>
        commit(scope, [
          {
            type: 'tab.created',
            tab: {
              id: CHAT,
              title: 'Chat',
              createdAt: CREATED,
              messages: [],
              providerType: 'codex',
              model: 'gpt-5.3-codex',
              defaultStampModel: 'gpt-5.3-codex',
              approvalMode: 'ask',
              ...fields,
            },
          },
        ]),
      patch: (fields, scope = REPO) =>
        commit(scope, [
          {
            type: 'tab.metadata_patched',
            tabId: CHAT,
            patch: fields,
          },
        ]),
      commit,
      tab,
      state: async (scope = REPO) => {
        const { tabsFile, archivesFile } = await repository().getState(scope);
        return {
          active: tabsFile.activeTabId,
          ids: tabsFile.tabs.map(({ id }) => id),
          archived: archivesFile.archived.map(({ tab: { id } }) => id),
          revision: await repository().getRevision(scope),
        };
      },
      atLastCheck,
      sent,
      mainCommand,
      changeModel,
      hooks,
      loseAnswers: (count) => {
        lostAnswers = count;
      },
      loseRequests: (count) => {
        lostRequests = count;
      },
      storedSettings,
      failStoredSettings: (fails) => {
        settingsFail = fails;
      },
      plans: plans.createPlanEngine({
        statePath: ({ projectId, worktreeId }) =>
          plans.trackedPlansFileUnder(dataRoot, projectId, worktreeId),
      }),
      restart: async () => {
        await running.stop();
        running = await start();
      },
    });
  } finally {
    setCoreChatSettingsHost(null);
    chatStateIpc.setChatStateCommandPort(null);
    setChatLifecycleDaemonProbe(null);
    await runtime.shutdown();
    await running.stop();
    releaseRows();
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    await rm(dataRoot, { recursive: true, force: true });
  }
}

export const hostedAttribution = (
  pairing: { readonly paired: boolean },
  firstPartyClient?: HostedChatAttribution['firstPartyClient'],
): HostedChatAttribution => ({
  sender: {
    kind: 'external_agent',
    connectionId: '00000000-0000-8000-8000-000000000303',
    clientName: 'Outside agent',
    verified: true,
    userId: '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
  },
  rootDeviceId: 'hosted-root',
  sessionDeviceId: 'hosted-session',
  ...(firstPartyClient !== undefined && { firstPartyClient }),
  canCommit: () => pairing.paired,
});

export function hostedSendsReachDaemon(): void {
  const port = getActiveDesktopRuntime().daemonChatStatePort;
  if (!port) throw new Error('Expected the daemon chat port');
  jest.spyOn(chatStateIpc, 'getChatStateCommandPort').mockReturnValue(port);
}

function inThisRealm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inThisRealm);
  if (typeof value !== 'object' || value === null) return value;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === null || Object.getPrototypeOf(prototype) !== null)
    return value;
  return Object.fromEntries(
    Object.entries(value).map(([field, entry]) => [field, inThisRealm(entry)]),
  );
}

export function cloneInThisRealm(): void {
  let clones: jest.SpyInstance;
  beforeEach(() => {
    const clone = globalThis.structuredClone;
    clones = jest
      .spyOn(globalThis, 'structuredClone')
      .mockImplementation((value: unknown, options) =>
        inThisRealm(clone(value, options)),
      );
  });
  afterEach(() => {
    clones.mockRestore();
  });
}
