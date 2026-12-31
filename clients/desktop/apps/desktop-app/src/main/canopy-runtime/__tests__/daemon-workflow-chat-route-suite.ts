import { randomBytes, randomUUID } from 'node:crypto';
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toCanopyClientError } from '@canopy/core-client';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import type * as FileCodecModule from '@canopy/core-runtime/node/chat/storage/chat-scope-file-codec';
import type * as DaemonOperationsModule from '@canopy/core-runtime/node/operations/daemon';
import type { WorkflowRecordSealer } from '@canopy/core-runtime/node/workflow/sealed-records';
import type * as SealedRecordsModule from '@canopy/core-runtime/node/workflow/sealed-records';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  IPC_CHANNELS,
  type ChatCommand,
  type ChatCommandResult,
  type ChatSendMessageRequest,
  type ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_HOSTED_TURN_BILLING_REVISION,
  CORE_CHAT_MESSAGE_SEND_LAUNCHED_BOTS_REVISION,
  CORE_CHAT_TURN_LAUNCH_REVISION,
  CoreChatMessageSendParamsSchema,
  type CanopyQueryResult,
  type CoreChatStoredAttachmentsGetResult,
} from '@canopy/protocol/canopy-core';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
  WORKFLOW_ASSISTANT_HOMES_DIR_NAME,
} from '@canopy/protocol/chat-targets';
import {
  isSameWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type * as DaemonChatHostModule from '../../../../../core-daemon/src/chat-host';
import type * as DaemonFileRootsModule from '../../../../../core-daemon/src/chat-host-file-roots';
import type * as DaemonMessagingModule from '../../../../../core-daemon/src/chat-host-messaging';
import type * as DaemonHandoffModule from '../../../../../core-daemon/src/chat-turn-handoff';
import type * as DaemonLaunchModule from '../../../../../core-daemon/src/chat-turn-launch';
import type * as DaemonHostedModule from '../../../../../core-daemon/src/chat-turn-main-hosted';
import type * as DaemonOwnershipModule from '../../../../../core-daemon/src/chat-turn-ownership';
import type * as DaemonScopesModule from '../../../../../core-daemon/src/chat-host-workflow-scopes';
import type * as DaemonRowsModule from '../../../../../core-daemon/src/worktree-row-source';
import type * as HostedSettingsModule from '../daemon-chat-hosted-turn-settings';
import type * as ChatSendLaunchModule from '../daemon-chat-send-launch';
import type * as DesktopRuntimeModule from '../desktop-runtime';
import type { SecretSafeView } from '../../agent-secrets/secret-safe-view';

interface Scope {
  readonly projectId: string;
  readonly worktreeId: string;
}

const WORKFLOW: Scope = {
  projectId: PIPELINE_EDITOR_PROJECT_ID,
  worktreeId: 'wf-01234567-89ab-4def-8123-456789abcdef',
};
const ARCHIVE: Scope = {
  projectId: PIPELINE_EDITOR_PROJECT_ID,
  worktreeId: 'wf-legacy-01234567-89ab-4def-8123-456789abcdef',
};
const PERSON: WorkspaceContext = { kind: 'personal' };
const PERSON_CONTEXT = serializeWorkspaceContext(PERSON);
const ORGANIZATION: WorkspaceContext = {
  kind: 'organization',
  organizationId: 'org-1',
};
const SECRET = 'Rotate the deploy key';
const READ_ONLY = 'Archived workflow assistant chats are read-only.';

const WINDOW = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop' as const,
  grants: ['core.chat.read' as const, 'core.chat.write' as const],
};
const BRIDGE = {
  ...WINDOW,
  principalId: 'remote-device:phone-1',
  clientInstanceId: 'remote-bridge:3',
};
const PEER_GRANTS = [
  'core.chat.read',
  'core.chat.write',
  'core.chat.host',
] as const;
const OTHER_GRANTS = ['core.chat.read', 'core.chat.write'] as const;

const TURN_TEST_MS = 120_000;
const MAIN_LEASE = 'lease-electron-main';

const ROWS: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP.map(
  (row): StorageOwnershipRow =>
    row.id === 'operation_ledger'
      ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
      : row,
);

async function isolated<T>(load: () => Promise<T>): Promise<T> {
  let loaded: { readonly value: T } | undefined;
  await jest.isolateModulesAsync(async () => {
    loaded = { value: await load() };
  });
  if (!loaded) throw new Error('Expected the isolated modules');
  return loaded.value;
}

interface DaemonTurnModules {
  readonly launch: typeof DaemonLaunchModule;
  readonly hosted: typeof DaemonHostedModule;
  readonly ownership: typeof DaemonOwnershipModule;
  readonly handoff: typeof DaemonHandoffModule;
  readonly roots: typeof DaemonFileRootsModule;
  readonly messaging: typeof DaemonMessagingModule;
}

interface DaemonModules {
  readonly turns: DaemonTurnModules;
  readonly chatHost: typeof DaemonChatHostModule;
  readonly scopes: typeof DaemonScopesModule;
  readonly rows: typeof DaemonRowsModule;
  readonly operations: typeof DaemonOperationsModule;
  readonly codec: typeof FileCodecModule;
  readonly sealed: typeof SealedRecordsModule;
}

let daemonModules: Promise<DaemonModules> | undefined;

const loadDaemon = (): Promise<DaemonModules> =>
  (daemonModules ??= isolated(async () => ({
    chatHost: await import('../../../../../core-daemon/src/chat-host'),
    scopes:
      await import('../../../../../core-daemon/src/chat-host-workflow-scopes'),
    rows: await import('../../../../../core-daemon/src/worktree-row-source'),
    operations: await import('@canopy/core-runtime/node/operations/daemon'),
    codec:
      await import('@canopy/core-runtime/node/chat/storage/chat-scope-file-codec'),
    sealed: await import('@canopy/core-runtime/node/workflow/sealed-records'),
    turns: {
      launch: await import('../../../../../core-daemon/src/chat-turn-launch'),
      hosted:
        await import('../../../../../core-daemon/src/chat-turn-main-hosted'),
      ownership:
        await import('../../../../../core-daemon/src/chat-turn-ownership'),
      handoff: await import('../../../../../core-daemon/src/chat-turn-handoff'),
      roots:
        await import('../../../../../core-daemon/src/chat-host-file-roots'),
      messaging:
        await import('../../../../../core-daemon/src/chat-host-messaging'),
    },
  })));

type Handler = (params: unknown, context: unknown) => Promise<unknown>;

interface DaemonRuns {
  readonly messages: string[];
  check?: () => Promise<string | undefined>;
}

interface Harness {
  readonly daemonRuns: DaemonRuns;
  readonly dataRoot: string;
  readonly storedMessage: (
    chatId: string,
    messageId: string,
  ) => Promise<unknown>;
  readonly runtime: ReturnType<
    (typeof DesktopRuntimeModule)['createDesktopRuntime']
  >;
  readonly daemon: (
    name: string,
    params: Record<string, unknown>,
    grants?: readonly string[],
  ) => Promise<unknown>;
  readonly peer: (
    name: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly load: (scope?: Scope) => Promise<ChatStateSnapshot>;
  readonly send: (
    commandId: string,
    command: ChatCommand,
    scope?: Scope,
  ) => Promise<ChatCommandResult>;
  readonly select: (owner: WorkspaceContext) => Promise<void>;
  readonly keys: { present: boolean };
  readonly attachmentKeys: { sealer?: WorkflowRecordSealer };
  readonly files: (root?: string) => Promise<ReadonlyMap<string, Buffer>>;
  readonly restart: () => Promise<void>;
  readonly seedArchived: (
    scope: Scope,
    chatId: string,
    attachmentPath?: string,
  ) => Promise<void>;
  readonly patchChat: (
    chatId: string,
    patch: Record<string, unknown>,
  ) => Promise<void>;
  readonly hooks: {
    readonly prepareClose: jest.Mock;
    readonly revokeClosedChatSecrets: jest.Mock;
    readonly teardownClosedChat: jest.Mock;
    readonly recordChatArchived: jest.Mock;
  };
  readonly onWrite: jest.Mock<void, [phase: 'start' | 'end']>;
}

function daemonTurns(
  { launch, hosted, ownership, handoff, roots, messaging }: DaemonTurnModules,
  dataRoot: string,
  runs: DaemonRuns,
  workflowOwner: () => Promise<string>,
): Pick<DaemonChatHostModule.DaemonChatHostSeams, 'turnAttemptsFrom'> {
  return {
    turnAttemptsFrom: (host): DaemonLaunchModule.DaemonChatTurnAttempts => {
      const { getRepository } = host;
      const attempts: DaemonLaunchModule.DaemonChatTurnAttempts =
        launch.createDaemonChatTurnAttempts({
          getRepository,
          mainHosted: hosted.createDaemonChatMainHosted({
            controls: {
              getTurns: host.getTurns,
              raise: () =>
                Promise.reject(new Error('Nothing here goes to the app.')),
            },
            ownership: host.ownership,
            getRepository,
            foreground: handoff
              .createDaemonChatTurnHandoffs({
                worker: () => undefined,
                chatStateRevision: () => 0,
              })
              .foreground(host.ownership),
            settleRun: (turn, outcome, reason) =>
              attempts.settleRun(turn, outcome, reason),
            checkRemotePairing: () => Promise.resolve(false),
            leaseActive: (lease) => lease === MAIN_LEASE,
            toolsNamespace: 'canopy',
          }),
          ...ownership.daemonChatTurnParking(host.ownership),
          chatScopeWithoutWorktreeRows: () => null,
          fileRoots: roots.daemonChatFileRoots(
            () => Promise.reject(new Error('No saved workspace')),
            { canonicalDataRoot: dataRoot },
          ),
          modelPolicy: (_model, owner) =>
            Promise.resolve(owner ? 'allowed' : 'blocked'),
          wakeQueue: host.wakeQueue,
          endTurn: messaging.createDaemonChatTurnEnd(),
          workflowOwner,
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
          handoff: async ({ key }) => {
            const unsent = await runs.check?.();
            if (unsent !== undefined) return { unsent };
            runs.messages.push(key.messageId);
            return 'accepted';
          },
        });
      return attempts;
    },
  };
}

interface TurnOptions {
  readonly launches?: boolean;
}

async function withWorkflowTurns(
  run: (harness: Harness) => Promise<void>,
  options: TurnOptions = {},
): Promise<void> {
  await loadDaemon();
  await jest.isolateModulesAsync(async () => {
    const { loadModelsFromPackageJson } =
      await import('../../lib/model-config');
    loadModelsFromPackageJson();
    await import('../../ipc/chat');
    await runWorkflowChats(run, options);
  });
}

async function runWorkflowChats(
  run: (harness: Harness) => Promise<void>,
  { launches = false }: TurnOptions,
): Promise<void> {
  const { toCanopyClientError: peerError } =
    await import('@canopy/core-client');
  const access = await import('../../pipeline-editor/workflow-scope-access');
  const commands = await import('../core-chat-command-adapter');
  const { restartOwedCancelsForTests } =
    await import('../daemon-chat-owed-cancels');
  const { peekObservabilityService } = await import('../../observability');
  const { createDesktopRuntime } = await import('../desktop-runtime');
  const daemonRuns: DaemonRuns = { messages: [] };

  const dataRoot = await realpath(
    await mkdtemp(join(tmpdir(), 'canopy-workflow-chats-')),
  );
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataRoot;
  const { chatHost, scopes, rows, operations, codec, sealed, turns } =
    await loadDaemon();

  const sealer = sealed.createWorkflowRecordSealer({
    transcript: randomBytes(32),
    attachment: randomBytes(32),
    metadata: randomBytes(32),
  });
  const attachmentKeys: Harness['attachmentKeys'] = {};
  const keys = { present: true };
  const withKeys = async <T>(use: () => T): Promise<T> => {
    await Promise.resolve();
    if (!keys.present)
      throw new sealed.WorkflowSealedStorageError('secure_storage_unavailable');
    return use();
  };
  codec.setChatScopeSealedStorageForTesting({
    seal: (purpose, aad, plaintext) =>
      withKeys(() => sealer.seal(purpose, aad, plaintext)),
    open: (purpose, aad, envelope) =>
      withKeys(() => sealer.open(purpose, aad, envelope)),
  });
  let selected: WorkspaceContext = PERSON;
  let revision = 1;
  let selection: Promise<unknown> = Promise.resolve();
  const underSelectionLock = <T>(use: () => Promise<T>): Promise<T> => {
    const next = selection.then(use);
    selection = next.catch(() => undefined);
    return next;
  };
  access.setWorkflowScopeOwnerSourcesForTesting({
    pinnedOwner: (scopeId) =>
      Promise.resolve(
        scopeId === WORKFLOW.worktreeId || scopeId === ARCHIVE.worktreeId
          ? PERSON
          : null,
      ),
    selectedOwner: async () => {
      await selection;
      return selected;
    },
  });
  access.setWorkflowScopeSelectedOwnerReader(
    () => selected,
    () => revision,
    underSelectionLock,
  );

  const releaseRows = rows.installDaemonWorktreeRowSource(dataRoot);
  const operationService = (): ReturnType<
    typeof operations.createDaemonOperationService
  > => operations.createDaemonOperationService({ dataRoot, ownership: ROWS });
  let ops = operationService();
  const hooks = {
    prepareClose: jest.fn(() => Promise.resolve(new Map())),
    revokeClosedChatSecrets: jest.fn(() => Promise.resolve()),
    teardownClosedChat: jest.fn(() => Promise.resolve()),
    recordChatArchived: jest.fn(() => Promise.resolve()),
  };
  const compose = (): ReturnType<typeof chatHost.composeDaemonChatHost> =>
    chatHost.composeDaemonChatHost(
      {
        canonicalDataRoot: dataRoot,
        ownership: ROWS,
        operations: ops,
        toolsNamespace: 'canopy',
      },
      {
        ...chatHost.DAEMON_CHAT_HOST_SEAMS,
        archive: { ...hooks, closeHooksAvailable: () => true },
        workflowAttachments: {
          sealer: () => Promise.resolve(attachmentKeys.sealer ?? sealer),
          workspaceContext: {
            get: () =>
              Promise.resolve({
                context: selected,
                revision,
                organizations: [],
                accountEpoch: 1,
              }),
          },
        },
        ...(launches &&
          daemonTurns(turns, dataRoot, daemonRuns, () =>
            isSameWorkspaceContext(selected, PERSON)
              ? Promise.resolve(PERSON_CONTEXT)
              : Promise.reject(new Error('Another owner is selected.')),
          )),
      },
    );
  let host = compose();
  const signal = new AbortController().signal;
  const handlerOf = (name: string): Handler => {
    const handler = host.modules
      ?.flatMap(({ handlers }) => [handlers.queries, handlers.instructions])
      .map(
        (handlers) => (handlers as Record<string, Handler | undefined>)[name],
      )
      .find((found) => found !== undefined);
    if (!handler) throw new Error(`Expected the daemon's ${name} handler`);
    return handler;
  };
  const keyOf = (params: Record<string, unknown>): string | undefined =>
    (params._meta as { idempotencyKey?: string } | undefined)?.idempotencyKey;
  const daemon: Harness['daemon'] = async (
    name,
    params,
    grants = PEER_GRANTS,
  ) => {
    const commandId =
      keyOf(params) ??
      (typeof params.commandId === 'string' ? params.commandId : name);
    return handlerOf(name)(params, {
      requestId: `daemon-${commandId}`,
      caller: { ...WINDOW, clientInstanceId: 'electron-main-peer', grants },
      metadata: { idempotencyKey: commandId },
      signal: new AbortController().signal,
    });
  };
  const peer: Harness['peer'] = async (name, params) => {
    const key = keyOf(params);
    try {
      return await handlerOf(name)(params, {
        requestId: `peer-${key ?? name}`,
        caller: {
          ...WINDOW,
          clientInstanceId: 'electron-main:chat-messaging',
          dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
          grants: [...PEER_GRANTS, 'core.chat.ingest', 'core.chat.agentSend'],
        },
        lease: { leaseId: MAIN_LEASE },
        metadata: key === undefined ? {} : { idempotencyKey: key },
        signal: new AbortController().signal,
      });
    } catch (error) {
      throw peerError(error);
    }
  };
  const onWrite = jest.fn<void, [phase: 'start' | 'end']>();
  const answer = async <T>(name: string, params: object): Promise<T> => {
    try {
      return (await daemon(name, { ...params })) as T;
    } catch (error) {
      throw toCanopyClientError(error);
    }
  };
  const route = (): 'daemon' => 'daemon';
  const runtime = createDesktopRuntime({
    chatServices: {
      screenAttachmentPreview: () => Promise.resolve('shown'),
    },
    chatAttachmentPreviewRoute: {
      route,
      daemon: async (params, attempt) => {
        attempt.markReached();
        return peer('core.chat.attachmentPreview.bytes', {
          ...params,
        }) as Promise<CanopyQueryResult<'core.chat.attachmentPreview.bytes'>>;
      },
    },
    chatStateReadRoute: {
      route,
      storedAttachments: (params) =>
        peer('core.chat.storedAttachments.get', {
          ...params,
        }) as Promise<CoreChatStoredAttachmentsGetResult>,
      daemon: {
        snapshot: (params) => answer('core.chat.snapshot.get', params),
        list: (params) => answer('core.chat.list', params),
        transcriptPage: (params) => answer('core.chat.transcript.page', params),
        transcriptBlocksPage: (params) =>
          answer('core.chat.transcript.blocks.page', params),
      },
    },
    chatLifecycleRoute: {
      route,
      platform: () => 'win32',
      onChatsChanged: () => undefined,
      daemon: {
        write: async (routed, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          onWrite('start');
          try {
            return await answer(routed.operation, routed.params);
          } finally {
            onWrite('end');
          }
        },
      },
    },
  });
  const port = runtime.daemonChatStatePort;
  if (!port) throw new Error("Expected main's daemon chat state port");
  const start = async (): Promise<void> => {
    await host.service.start?.(signal);
    if (!host.repository())
      throw new Error('Expected the daemon chat repository');
  };
  const useOwnSavedStops = (): Promise<void> =>
    restartOwedCancelsForTests(join(dataRoot, 'saved-stops.json'));
  try {
    await useOwnSavedStops();
    await start();
    await run({
      daemonRuns,
      dataRoot,
      storedMessage: (chatId, messageId) =>
        scopes.runWorkflowScopeHostWork([WORKFLOW], async () =>
          host
            .repository()
            ?.readStoredParentMessage(WORKFLOW, chatId, messageId),
        ),
      runtime,
      daemon,
      peer,
      load: (scope = WORKFLOW) => port.getState(scope),
      send: (commandId, command, scope = WORKFLOW) =>
        access.runWithWorkflowScopeAccess(scope, () =>
          commands.dispatchTrustedChatCommand(
            { schemaVersion: 1, commandId, ...scope, command },
            commands.createChatCommandDispatchOptions(port, runtime, WINDOW),
          ),
        ),
      select: (owner) =>
        underSelectionLock(() => {
          selected = owner;
          revision += 1;
          return Promise.resolve();
        }),
      keys,
      attachmentKeys,
      files: async (root = dataRoot) => {
        const found = new Map<string, Buffer>();
        const entries = await readdir(
          root === dataRoot ? dataRoot : join(dataRoot, root),
          { recursive: true, withFileTypes: true },
        );
        for (const entry of entries)
          if (entry.isFile()) {
            const path = join(entry.parentPath, entry.name);
            found.set(path, await readFile(path));
          }
        return found;
      },
      restart: async () => {
        await host.service.stop?.[5]?.(signal);
        ops.close();
        ops = operationService();
        host = compose();
        await start();
      },
      patchChat: async (chatId, patch) => {
        await scopes.runWorkflowScopeHostWork([WORKFLOW], () =>
          host
            .repository()
            ?.transact(
              WORKFLOW,
              [{ type: 'tab.metadata_patched', tabId: chatId, patch }],
              {
                source: 'renderer-command',
                mutationId: `patch-${randomUUID()}`,
              },
            ),
        );
      },
      seedArchived: async (scope, chatId, attachmentPath) => {
        const at = '2026-12-21T00:00:00.000Z';
        await scopes.runWorkflowScopeHostWork([scope], () =>
          host.repository()?.transact(
            scope,
            [
              {
                type: 'archive.upserted',
                entry: {
                  tab: {
                    id: chatId,
                    title: SECRET,
                    createdAt: at,
                    messages: attachmentPath
                      ? [
                          {
                            id: `${chatId}-0`,
                            role: 'user',
                            timestamp: 1_000,
                            blocks: [{ type: 'text', text: 'Follow this' }],
                            attachmentPaths: [attachmentPath],
                          },
                        ]
                      : [],
                  },
                  archivedAt: at,
                  turnCount: 0,
                },
              },
            ],
            { source: 'renderer-command', mutationId: `seed-${chatId}` },
          ),
        );
      },
      hooks,
      onWrite,
    });
  } finally {
    access.setWorkflowScopeSelectedOwnerReader(null);
    access.setWorkflowScopeOwnerSourcesForTesting(null);
    await runtime.shutdown();
    await peekObservabilityService()?.flush();
    await host.service.stop?.[5]?.(signal);
    ops.close();
    releaseRows();
    codec.setChatScopeSealedStorageForTesting(null);
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    await useOwnSavedStops();
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 10 });
  }
}

type Invoke = (channel: string, request: unknown) => Promise<unknown>;

const SENDER = {
  id: 1,
  mainFrame: {},
  isDestroyed: (): boolean => false,
  send: (): void => undefined,
};

async function handlersOf(register: () => void): Promise<Invoke> {
  const { ipcMain } = await import('electron');
  const handlers = new Map<string, Handler>();
  const handle = jest
    .spyOn(ipcMain, 'handle')
    .mockImplementation((name, handler) => {
      handlers.set(name, handler as Handler);
    });
  try {
    register();
  } finally {
    handle.mockRestore();
  }
  return (channel, request) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Expected main's ${channel} handler`);
    return handler({ sender: SENDER, senderFrame: SENDER.mainFrame }, request);
  };
}

async function registerChatHandlers({ runtime }: Harness): Promise<Invoke> {
  const chatIpc = await import('../../ipc/chat');
  return handlersOf(() =>
    chatIpc.registerChatHandlers(
      {
        getMainWindow: () => ({
          isDestroyed: () => false,
          webContents: SENDER,
        }),
        getAppAdvisorWindow: () => null,
      } as unknown as Parameters<typeof chatIpc.registerChatHandlers>[0],
      {
        dispatcher: runtime,
        resolveCaller: () => WINDOW,
        resolveRelaySurface: () => {
          throw new Error('No relay window sends here.');
        },
      },
    ),
  );
}

type SendModule = typeof ChatSendLaunchModule;
type Launch = Parameters<SendModule['routeChatSendToDaemon']>;

interface WindowSends {
  readonly invoke: Invoke;
  readonly launched: ChatSendMessageRequest[];
  readonly folders: string[];
  readonly setModel: jest.Mock;
  readonly agents: jest.SpyInstance;
  readonly variables: jest.SpyInstance;
  readonly unpaid: jest.SpyInstance;
  readonly send: (
    userMessageId: string,
    extra?: Partial<ChatSendMessageRequest>,
  ) => Promise<unknown>;
}

async function runOnDaemon(
  { peer }: Harness,
  launch: SendModule,
  [req, deps]: Launch,
): Promise<{ disposition: 'dispatched' | 'already_accepted' }> {
  const scope = { workspaceId: req.projectId, worktreeId: req.worktreeId };
  const intent = await launch.buildLaunchIntent(req, scope, {
    resolveCwd: deps.resolveCwd,
    findWorkerRoot: deps.findWorkerRoot,
    approvalRevision: () => 0,
  });
  const sent = (await peer('core.chat.message.send', {
    ...launch.sendParams(req, scope, intent),
  })) as { outcome: string; launchReceipt?: object };
  if (sent.outcome === 'already_applied')
    return { disposition: 'already_accepted' };
  expect(sent).toMatchObject({
    outcome: 'applied',
    launchReceipt: expect.any(Object) as unknown,
  });
  const launchRequestId = `press-${req.userMessageId}`;
  await peer('core.chat.turn.launch', {
    scope,
    chatId: req.chatId,
    messageId: req.userMessageId,
    receipt: sent.launchReceipt,
    launchRequestId,
    intent,
    revision: CORE_CHAT_TURN_LAUNCH_REVISION,
    _meta: { idempotencyKey: launchRequestId },
  });
  return { disposition: 'dispatched' };
}

async function withWindowSends(
  harness: Harness,
  run: (sends: WindowSends) => Promise<void>,
): Promise<void> {
  const settings = await import('../daemon-chat-hosted-turn-settings');
  const chatReads = await import('../../services/session-chat-scope-reads');
  const agentStore = await import('../../agents/agent-model-store');
  const chatIpc = await import('../../ipc/chat');
  const launch = await import('../daemon-chat-send-launch');
  const gateway = await import('../../lib/model-gateway-turn');
  const settingsVariables = await import('../settings-agent-variables');
  const owner = await import('../electron-daemon-owner');
  const { getWorkspaceContextService } =
    await import('../../lib/workspace-context-service');
  const { desktopRunId } = await import('../../lib/workspace-startup');
  const readSettings = settings.readHostedTurnSettings;
  const settingsRoute: HostedSettingsModule.HostedTurnSettingsOptions = {
    route: () => 'daemon',
    session: () =>
      Promise.resolve({
        manifest: {
          schemaRevisions: new Map([
            [
              'core.chat.hostedTurnSettings.get',
              CORE_CHAT_HOSTED_TURN_BILLING_REVISION,
            ],
          ]),
        },
        query: harness.peer,
      } as never),
  };
  const launched: ChatSendMessageRequest[] = [];
  const folders: string[] = [];
  const setModel = jest.fn();
  const command = chatIpc.dispatchCanonicalChatCommand;
  const invoke = await registerChatHandlers(harness);
  const agents = jest
    .spyOn(agentStore, 'getAgentModel')
    .mockResolvedValue(null);
  const variables = jest
    .spyOn(settingsVariables, 'daemonTurnVariables')
    .mockResolvedValue('given');
  const unpaid = jest
    .spyOn(owner, 'unservedTurnBilling')
    .mockResolvedValue(undefined);
  const spies = [
    agents,
    variables,
    unpaid,
    jest
      .spyOn(settings, 'readHostedTurnSettings')
      .mockImplementation((target, options) =>
        readSettings(target, { ...options, ...settingsRoute }),
      ),
    jest
      .spyOn(chatReads, 'readSessionChatSettings')
      .mockImplementation(async (_project, _scope, id) =>
        (await harness.load()).tabsFile.tabs.find((tab) => tab.id === id),
      ),
    jest
      .spyOn(chatReads, 'readSessionChatScope')
      .mockImplementation(async () => ({
        tabsFile: (await harness.load()).tabsFile,
      })),
    jest
      .spyOn(chatIpc, 'dispatchCanonicalChatCommand')
      .mockImplementation(async (request, ...rest) => {
        if (request.command.type !== 'chat.set_model')
          return command(request, ...rest);
        const { tabId, model, providerType, executionHarness } =
          request.command;
        const answer: unknown = setModel(request.command, rest[0]);
        if (answer) return answer as ChatCommandResult;
        await harness.patchChat(tabId, {
          model,
          providerType,
          executionHarness: executionHarness ?? null,
        });
        return { outcome: 'applied' } as ChatCommandResult;
      }),
    jest
      .spyOn(gateway, 'assertTurnModelGatewayRoute')
      .mockResolvedValue(undefined),
    jest
      .spyOn(launch, 'routeChatSendToDaemon')
      .mockImplementation(async (...sent) => {
        const [req, deps] = sent;
        launched.push(req);
        folders.push(deps.resolveCwd(req.projectId, req.worktreeId));
        return runOnDaemon(harness, launch, sent);
      }),
  ];
  try {
    await run({
      invoke,
      launched,
      folders,
      setModel,
      agents,
      variables,
      unpaid,
      send: (userMessageId, extra) =>
        invoke(IPC_CHANNELS.chatSendMessage, {
          ...WORKFLOW,
          chatId: 'chat-1',
          userMessageId,
          text: 'Add a lint step',
          providerType: 'claude',
          model: 'claude-opus-4-6',
          composerOwner: getWorkspaceContextService().identityGeneration(),
          composerRunId: desktopRunId,
          ...extra,
        }),
    });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

const withDaemonWorkflow = (
  run: (harness: Harness, sends: WindowSends) => Promise<void>,
): Promise<void> =>
  withWorkflowTurns(
    (harness) => withWindowSends(harness, (sends) => run(harness, sends)),
    { launches: true },
  );

const DISPATCHED = { disposition: 'dispatched' };

const refusal = (message: string | RegExp): object => ({
  refusedSend: {
    code: 'workflow_chat_send_refused',
    message: (typeof message === 'string'
      ? message
      : expect.stringMatching(message)) as unknown,
  },
});

const PAYER_UNCHECKED =
  "This message wasn't sent, because the app couldn't check what would pay for it. Send it again in a moment. If it keeps happening, choose another model or restart the app.";

async function onFakeClock(run: () => Promise<void>): Promise<void> {
  jest.useFakeTimers({
    advanceTimers: true,
    doNotFake: [
      'Date',
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'setInterval',
    ],
  });
  try {
    await run();
  } finally {
    jest.useRealTimers();
  }
}

function checkOfWhoPays(
  unpaid: jest.SpyInstance,
  ms: number,
  end: (answer: PromiseWithResolvers<undefined>) => void,
): Promise<void> {
  const asked = Promise.withResolvers<void>();
  unpaid.mockImplementationOnce(
    (
      _provider: unknown,
      _chat: unknown,
      _model: unknown,
      until: AbortSignal,
    ) => {
      const answer = Promise.withResolvers<undefined>();
      setTimeout(() => end(answer), ms);
      until.addEventListener('abort', () => answer.reject(until.reason));
      asked.resolve();
      return answer.promise;
    },
  );
  return asked.promise;
}

const answersAfter = (unpaid: jest.SpyInstance, ms: number): Promise<void> =>
  checkOfWhoPays(unpaid, ms, ({ resolve }) => resolve(undefined));

const failsAfter = (unpaid: jest.SpyInstance, ms: number): Promise<void> =>
  checkOfWhoPays(unpaid, ms, ({ reject }) => reject(new Error('No answer.')));

const FILE = {
  name: 'agreed-steps.md',
  bytes: Buffer.from('The steps we agreed on'),
};
const PICTURE = {
  name: 'agreed-steps.png',
  bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
};
interface SealedFile {
  readonly path: string;
  readonly blobId: string;
}

async function withAttachments(
  harness: Pick<Harness, 'attachmentKeys' | 'dataRoot'>,
  run: (
    attach: (
      scope?: Scope,
      owner?: string,
      file?: typeof FILE,
    ) => Promise<SealedFile>,
  ) => Promise<void>,
): Promise<void> {
  const attachments =
    await import('../../pipeline-editor/workflow-attachments');
  const vault =
    await import('@canopy/core-runtime/node/chat/storage/chat-scope-file-codec');
  const sealed =
    await import('@canopy/core-runtime/node/workflow/sealed-records');
  const sealer = sealed.createWorkflowRecordSealer({
    transcript: randomBytes(32),
    attachment: randomBytes(32),
    metadata: randomBytes(32),
  });
  vault.setChatScopeSealedStorageForTesting({
    seal: (...record) => Promise.resolve(sealer.seal(...record)),
    open: (purpose, aad, envelope) =>
      new Promise((resolve) => {
        resolve(sealer.open(purpose, aad, envelope));
      }),
  });
  harness.attachmentKeys.sealer = sealer;
  await writeFile(
    join(harness.dataRoot, 'workflow-chat-registry-v1.cwfenc'),
    sealer.seal(
      'metadata',
      { purpose: 'workflow-chat-registry' },
      JSON.stringify({
        version: 1,
        scopes: {
          [WORKFLOW.worktreeId]: {
            scopeId: WORKFLOW.worktreeId,
            owner: PERSON_CONTEXT,
            locator: { kind: 'user', pipelineId: 'pipeline-1' },
            state: 'active',
          },
          [ARCHIVE.worktreeId]: {
            scopeId: ARCHIVE.worktreeId,
            owner: PERSON_CONTEXT,
            locator: null,
            state: 'active',
          },
        },
        scopeIdByLocatorKey: {},
        legacyArchiveScopeIdByOwner: { [PERSON_CONTEXT]: ARCHIVE.worktreeId },
      }),
    ),
  );
  let pinned: string = PERSON_CONTEXT;
  attachments.setWorkflowAttachmentOwnersForTesting(() =>
    Promise.resolve(pinned),
  );
  try {
    await run(async (scope = WORKFLOW, owner = PERSON_CONTEXT, file = FILE) => {
      const store = attachments.getWorkflowAttachmentStore();
      pinned = owner;
      const { name } = await store.importBytes(scope.worktreeId, {
        filename: file.name,
        bytes: file.bytes,
      });
      pinned = PERSON_CONTEXT;
      return {
        path: store.blobPath(scope.worktreeId, name),
        blobId: name.replace(/\.cwfblob$/, ''),
      };
    });
  } finally {
    attachments.setWorkflowAttachmentOwnersForTesting(null);
    vault.setChatScopeSealedStorageForTesting(null);
  }
}

const create = (tabId: string): ChatCommand => ({
  type: 'chat.create_tab',
  tabId,
  title: SECRET,
  providerType: 'claude',
  model: 'claude-opus-4-6',
  approvalMode: 'ask',
});
const rename = (tabId: string, customTitle: string): ChatCommand => ({
  type: 'chat.patch_tab_settings',
  tabId,
  patch: { customTitle },
});
const archive = (tabId: string): ChatCommand => ({
  type: 'chat.archive_tab',
  tabId,
});
const restore = (archiveEntryId: string): ChatCommand => ({
  type: 'chat.restore_archive',
  archiveEntryId,
});

const EVERY_COMMAND = [
  ['core.chat.create', create('chat-9')],
  ['core.chat.update', rename('chat-1', 'Renamed')],
  ['core.chat.update', { type: 'chat.mark_all_archives_read' }],
  ['core.chat.archive', archive('chat-1')],
  ['core.chat.archive', restore('chat-1')],
  [
    'core.chat.delete',
    { type: 'chat.close_tab', tabId: 'chat-1', mode: 'archive' },
  ],
  [
    'core.chat.fork',
    { type: 'chat.fork_tab', sourceTabId: 'chat-1', targetTabId: 'chat-9' },
  ],
] as const;

const lifecycleParams = (
  scope: Scope,
  action: object,
  commandId: string,
): Record<string, unknown> => ({
  ...scope,
  commandId,
  action,
  _meta: { idempotencyKey: commandId },
});
const readScope = (
  scope: Scope,
): { readonly scope: { workspaceId: string; worktreeId: string } } => ({
  scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
});
const openIds = ({ tabsFile }: ChatStateSnapshot): string[] =>
  tabsFile.tabs.map(({ id }) => id);
const archivedIds = ({ archives }: ChatStateSnapshot): string[] =>
  archives.map(({ chatId }) => chatId);

const queueChanges = (
  scope: Scope,
): (readonly [string, Record<string, unknown>])[] =>
  ['cancel', 'force', 'update'].map((action) => {
    const commandId = action + '-' + scope.worktreeId;
    return [
      'core.chat.queue.entry.' + action,
      {
        ...readScope(scope),
        chatId: 'chat-1',
        entryId: 'waiting',
        commandId,
        ...(action === 'update' && {
          mutation: { kind: 'edit', text: 'Changed' },
        }),
        _meta: { idempotencyKey: commandId },
      },
    ];
  });

const KEPT_COLLECTION = '00000000-0000-4000-8000-00000000aaaa';
const GONE_COLLECTION = '00000000-0000-4000-8000-00000000dead';
const NO_BUILT_IN_SKILL_HERE =
  "A skill from your defaults isn't installed on this computer. Install it again, or remove it in Plugins.";

async function untilTrue(
  holds: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await holds())) {
    if (Date.now() >= deadline) throw new Error('It never came to that.');
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

async function transcriptOf(
  harness: Harness,
): Promise<{ id: string; role: string; blocks: unknown }[]> {
  const page = (await harness.daemon('core.chat.transcript.page', {
    scope: { ...readScope(WORKFLOW).scope, chatId: 'chat-1' },
  })) as { messages: { id: string; role: string; blocks: unknown }[] };
  return page.messages;
}

async function savePicks(
  { peer }: Harness,
  { invoke }: WindowSends,
  pluginSelections: object,
): Promise<void> {
  const pluginSaves = await import('../daemon-chat-sessions-route');
  const settings = await import('../daemon-chat-hosted-turn-settings');
  const shown = await settings.readHostedTurnSettings({
    ...WORKFLOW,
    chatId: 'chat-1',
  });
  if (shown.status !== 'read') throw new Error('Expected the chat');
  const save = pluginSaves.updateDaemonChatPlugins;
  const connected = jest
    .spyOn(pluginSaves, 'updateDaemonChatPlugins')
    .mockImplementation((request, options) =>
      save(request, {
        ...options,
        route: () => 'daemon',
        platform: () => 'win32',
        session: () =>
          Promise.resolve({ instruction: peer, query: peer } as never),
        updateTerminal: () => Promise.resolve(),
      }),
    );
  try {
    await expect(
      invoke(IPC_CHANNELS.chatUpdatePlugins, {
        ...WORKFLOW,
        chatId: 'chat-1',
        basedOnChatPlugins: { pluginSelections: shown.stored.pluginSelections },
        pluginSelections,
      }),
    ).resolves.toMatchObject({ pluginSelections });
  } finally {
    connected.mockRestore();
  }
}

const posix = process.platform === 'win32' ? describe.skip : describe;

export function registerDaemonWorkflowChatRouteSuite(): void {
  posix('CAN-9910: workflow assistant chats on core-daemon', () => {
    const PROTOCOL = [
      '@canopy/protocol/canopy-core',
      '@canopy/protocol/canopy-core/core',
    ];
    beforeAll(() => {
      for (const name of PROTOCOL) {
        const loaded = jest.requireActual<object>(name);
        jest.doMock(name, () => loaded);
      }
    });
    afterAll(() => {
      daemonModules = undefined;
      for (const name of PROTOCOL) jest.dontMock(name);
    });

    it.each([
      ['unreadable', /couldn't be read/],
      ['withheld', /can't use/],
      ['older_service', /older version/],
    ] as const)(
      'saves nothing and gives the text back while the variables of the Settings are %s (CAN-9908)',
      async (state, why) => {
        await withDaemonWorkflow(
          async (harness, { send, launched, variables }) => {
            variables.mockResolvedValueOnce(state);
            await expect(send('message-1')).resolves.toMatchObject(
              refusal(why),
            );
            expect(variables).toHaveBeenCalledWith(
              PIPELINE_EDITOR_PROJECT_ID,
              'claude',
            );
            expect(openIds(await harness.load())).toEqual([]);
            expect(launched).toEqual([]);
            await expect(send('message-1')).resolves.toMatchObject(DISPATCHED);
            expect(harness.daemonRuns.messages).toEqual(['message-1']);
          },
        );
      },
      TURN_TEST_MS,
    );

    it.each([
      ['a sign-in token of the app', 'app_token', /has a sign-in token/],
      ['an own key it cannot use', 'own_key', /your own Claude key/],
      ['no AI Credits', 'credits_cannot_pay', /AI Credits can't pay/],
    ] as const)(
      'saves nothing and gives the text back while %s would pay (CAN-9908)',
      async (_payer, state, why) => {
        await withDaemonWorkflow(
          async (harness, { send, launched, unpaid }) => {
            const refused = async (
              id: string,
              extra?: Partial<ChatSendMessageRequest>,
            ): Promise<void> => {
              unpaid.mockResolvedValueOnce(state);
              await expect(send(id, extra)).resolves.toMatchObject(
                refusal(why),
              );
              expect(launched).toEqual([]);
            };
            await refused('message-1');
            expect(unpaid).toHaveBeenLastCalledWith(
              'claude',
              expect.objectContaining({ ...WORKFLOW, chatId: 'chat-1' }),
              'claude-opus-4-6',
              expect.anything(),
            );
            expect(openIds(await harness.load())).toEqual([]);

            await harness.send('create', create('chat-1'));
            await refused('message-1');
            await refused('message-1', { sendWhileRunning: 'steer' });
            expect(
              await harness.storedMessage('chat-1', 'message-1'),
            ).toBeUndefined();

            await expect(send('message-1')).resolves.toMatchObject(DISPATCHED);
            expect(harness.daemonRuns.messages).toEqual(['message-1']);

            const { beginComposerPress } =
              await import('../local-composer-press');
            const earlier = beginComposerPress(
              {
                ...WORKFLOW,
                chatId: 'chat-1',
                userMessageId: 'message-2',
                text: 'Add a lint step',
              },
              undefined,
            );
            const neverArrived = earlier.writing();
            earlier.finish();
            unpaid.mockResolvedValueOnce(state);
            await expect(send('message-2')).rejects.toThrow(
              "Couldn't confirm whether your message was sent.",
            );
            neverArrived();
          },
        );
      },
      TURN_TEST_MS,
    );

    it(
      'saves nothing and gives the text back when it cannot check who would pay (CAN-9908)',
      async () => {
        await withDaemonWorkflow(
          async (harness, { send, launched, unpaid }) => {
            const refused = async (
              extra?: Partial<ChatSendMessageRequest>,
            ): Promise<void> => {
              unpaid
                .mockRejectedValueOnce(new Error('No answer.'))
                .mockRejectedValueOnce(new Error('No answer.'));
              await expect(send('message-1', extra)).resolves.toMatchObject(
                refusal(PAYER_UNCHECKED),
              );
              expect(launched).toEqual([]);
            };
            await refused();
            expect(openIds(await harness.load())).toEqual([]);

            await harness.send('create', create('chat-1'));
            await refused();
            await refused({ sendWhileRunning: 'steer' });
            expect(
              await harness.storedMessage('chat-1', 'message-1'),
            ).toBeUndefined();

            await expect(send('message-1')).resolves.toMatchObject(DISPATCHED);
            expect(harness.daemonRuns.messages).toEqual(['message-1']);
          },
        );
      },
      TURN_TEST_MS,
    );

    it(
      "asks who pays by the chat's own choice (CAN-9908)",
      async () => {
        await withDaemonWorkflow(async (harness, { send, unpaid }) => {
          await harness.send('create', create('chat-1'));
          await harness.patchChat('chat-1', {
            subscriptionBillingOverride: true,
          });
          await expect(send('message-1')).resolves.toMatchObject(DISPATCHED);
          expect(unpaid).toHaveBeenCalledTimes(1);
          expect(unpaid).toHaveBeenLastCalledWith(
            'claude',
            expect.objectContaining({ subscriptionBillingOverride: true }),
            'claude-opus-4-6',
            expect.anything(),
          );
        });
      },
      TURN_TEST_MS,
    );

    it(
      'sends a message once when the check of who pays answers after 14 seconds (CAN-9908)',
      async () => {
        await withDaemonWorkflow(async (harness, { send, unpaid }) => {
          await harness.send('create', create('chat-1'));
          await onFakeClock(async () => {
            const asked = answersAfter(unpaid, 14_000);
            const sent = send('message-1');
            await asked;
            await jest.advanceTimersByTimeAsync(14_000);
            await expect(sent).resolves.toMatchObject(DISPATCHED);
          });
          expect(unpaid).toHaveBeenCalledTimes(1);
          expect(harness.daemonRuns.messages).toEqual(['message-1']);
        });
      },
      TURN_TEST_MS,
    );

    it(
      'asks once more who pays after a quick failure, and sends the message once (CAN-9908)',
      async () => {
        await withDaemonWorkflow(async (harness, { send, unpaid }) => {
          await harness.send('create', create('chat-1'));
          unpaid.mockRejectedValueOnce(new Error('No answer.'));
          await expect(send('message-1')).resolves.toMatchObject(DISPATCHED);
          expect(unpaid).toHaveBeenCalledTimes(2);
          expect(harness.daemonRuns.messages).toEqual(['message-1']);
        });
      },
      TURN_TEST_MS,
    );

    it(
      'refuses a message after 15 seconds for both tries when nothing says who pays, and saves nothing (CAN-9908)',
      async () => {
        await withDaemonWorkflow(
          async (harness, { send, launched, unpaid }) => {
            await onFakeClock(async () => {
              const failed = failsAfter(unpaid, 10_000);
              const again = answersAfter(unpaid, 60_000);
              const settled = jest.fn();
              const sent = send('message-1').finally(settled);
              await failed;
              await jest.advanceTimersByTimeAsync(10_000);
              await again;
              await jest.advanceTimersByTimeAsync(4_000);
              expect(settled).not.toHaveBeenCalled();
              await jest.advanceTimersByTimeAsync(1_000);
              await expect(sent).resolves.toMatchObject(
                refusal(PAYER_UNCHECKED),
              );
            });
            expect(unpaid).toHaveBeenCalledTimes(2);
            expect(launched).toEqual([]);
            expect(openIds(await harness.load())).toEqual([]);
          },
        );
      },
      TURN_TEST_MS,
    );

    it(
      "does not blame the person's key or ask again when the connection for the check stays closed (CAN-9908)",
      async () => {
        await withDaemonWorkflow(
          async (harness, { send, launched, unpaid }) => {
            const { DaemonOwnerNotConnectedError } =
              await import('../electron-daemon-owner');
            unpaid.mockRejectedValueOnce(new DaemonOwnerNotConnectedError());
            await expect(send('message-1')).resolves.toMatchObject(
              refusal(PAYER_UNCHECKED),
            );
            expect(unpaid).toHaveBeenCalledTimes(1);
            expect(launched).toEqual([]);
            expect(openIds(await harness.load())).toEqual([]);
          },
        );
      },
      TURN_TEST_MS,
    );

    it(
      'a Stop ends the check of who pays at once, and nothing is sent (CAN-9908)',
      async () => {
        await withDaemonWorkflow(
          async (harness, { send, launched, unpaid }) => {
            const { stopPreparingWorkflowSend } =
              await import('../../pipeline-editor/daemon-send');
            await harness.send('create', create('chat-1'));
            await onFakeClock(async () => {
              const asked = answersAfter(unpaid, 60_000);
              const sent = send('message-1');
              await asked;
              const stoppedAt = jest.now();
              expect(
                stopPreparingWorkflowSend(
                  { ...WORKFLOW, chatId: 'chat-1' },
                  'message-1',
                ),
              ).toBe(true);
              await expect(sent).resolves.toMatchObject(
                refusal('You stopped this message before it was sent.'),
              );
              expect(jest.now() - stoppedAt).toBeLessThan(5_000);
            });
            expect(unpaid).toHaveBeenCalledTimes(1);
            expect(launched).toEqual([]);
            expect(
              await harness.storedMessage('chat-1', 'message-1'),
            ).toBeUndefined();
          },
        );
      },
      TURN_TEST_MS,
    );

    it(
      'a message on a model whose harness a person chose waits until main has read that choice: Stop ends the wait and saves nothing, and the next one runs on the choice (CAN-10446)',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          const reads = await import('../../models/model-harness-read-state');
          const { initModelHarnessAssignments } =
            await import('@canopy/desktop-shared/types');
          const { stopPreparingWorkflowSend } =
            await import('../../pipeline-editor/daemon-send');
          const model = 'ollama-qwen3';
          const onOllama = {
            providerType: 'ollama',
            model,
            executionHarness: 'codex',
          } as const;
          const waits = async (sent: Promise<unknown>): Promise<void> => {
            const asked = Promise.withResolvers<string>();
            reads.setModelHarnessAssignmentsReader(() =>
              asked.resolve('waits'),
            );
            await expect(Promise.race([asked.promise, sent])).resolves.toBe(
              'waits',
            );
            expect(openIds(await harness.load())).toEqual([]);
            expect(launched).toEqual([]);
          };
          try {
            reads.markModelHarnessAssignmentsUnread();
            reads.setModelHarnessAssignmentsReader(() => undefined);
            const stopped = send('message-1', onOllama);
            await waits(stopped);
            const stoppedAt = performance.now();
            expect(
              stopPreparingWorkflowSend(
                { ...WORKFLOW, chatId: 'chat-1' },
                'message-1',
              ),
            ).toBe(true);
            await expect(stopped).resolves.toMatchObject(
              refusal('You stopped this message before it was sent.'),
            );
            expect(performance.now() - stoppedAt).toBeLessThan(4_000);
            expect(openIds(await harness.load())).toEqual([]);
            expect(launched).toEqual([]);

            const sent = send('message-2', onOllama);
            await waits(sent);
            initModelHarnessAssignments({
              revision: 1,
              assignments: [
                {
                  modelId: model,
                  source: 'ollama',
                  harness: 'claude',
                  defaultHarness: 'codex',
                  configurable: true,
                  overridden: true,
                  availableHarnesses: ['claude', 'codex'],
                  chatHarnesses: ['claude', 'codex'],
                },
              ],
            });
            reads.markModelHarnessAssignmentsRead();
            await expect(sent).resolves.toMatchObject(DISPATCHED);
            expect(launched).toMatchObject([
              { providerType: 'ollama', model, executionHarness: 'claude' },
            ]);
            expect((await harness.load()).tabsFile.tabs).toMatchObject([
              { providerType: 'ollama', model, executionHarness: 'claude' },
            ]);
            expect(harness.daemonRuns.messages).toEqual(['message-2']);
          } finally {
            reads.resetModelHarnessReadStateForTests();
            initModelHarnessAssignments({ revision: 0, assignments: [] });
          }
        });
      },
      TURN_TEST_MS,
    );

    it(
      'a second press of a message during the check of who pays does not send it twice (CAN-9908)',
      async () => {
        await withDaemonWorkflow(async (harness, { send, unpaid }) => {
          await harness.send('create', create('chat-1'));
          await onFakeClock(async () => {
            const asked = answersAfter(unpaid, 12_000);
            const first = send('message-1');
            await asked;
            const second = send('message-1');
            await jest.advanceTimersByTimeAsync(12_000);
            await expect(first).resolves.toMatchObject(DISPATCHED);
            await expect(second).resolves.toMatchObject({
              disposition: 'already_accepted',
            });
          });
          expect(harness.daemonRuns.messages).toEqual(['message-1']);
        });
      },
      TURN_TEST_MS,
    );

    it(
      'refuses a message, saves nothing and gives the text back while the chat cannot be read or another owner is selected',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          const { prepareWorkflowAssistantSend } =
            await import('../../pipeline-editor/daemon-send');
          const settings = await import('../daemon-chat-hosted-turn-settings');
          await harness.send('create', create('chat-1'));
          const message = {
            ...WORKFLOW,
            chatId: 'chat-1',
            userMessageId: 'message-1',
            text: 'Add a lint step',
          };
          const read = jest.mocked(settings.readHostedTurnSettings);
          const readChat = read.getMockImplementation();
          if (!readChat) throw new Error('Expected the routed read');
          const unread =
            'This chat could not be read just now, so nothing was sent. Try again.';
          read.mockResolvedValue({ status: 'unread' });
          await expect(prepareWorkflowAssistantSend(message)).rejects.toThrow(
            unread,
          );
          read.mockImplementation(async (...args) => {
            const shown = await readChat(...args);
            return shown.status === 'read'
              ? { ...shown, unreadable: ['pluginSelections'] }
              : shown;
          });
          await expect(prepareWorkflowAssistantSend(message)).rejects.toThrow(
            unread,
          );
          read.mockImplementation(readChat);

          const service =
            await import('../../agent-runs/background-service-refusal');
          jest
            .spyOn(service, 'assertBackgroundServiceReachable')
            .mockRejectedValueOnce(
              new service.BackgroundServiceRefusedBeforeSaveError(undefined),
            );
          await expect(send('message-0')).resolves.toMatchObject({
            refusedSend: { code: 'background_service_unavailable' },
          });

          await harness.select(ORGANIZATION);
          await expect(send('message-2')).resolves.toMatchObject(
            refusal('This workflow assistant chat is not available.'),
          );
          await harness.select(PERSON);
          for (const id of ['message-0', 'message-1', 'message-2'])
            expect(await harness.storedMessage('chat-1', id)).toBeUndefined();
          expect(launched).toEqual([]);
          await expect(send('message-3')).resolves.toMatchObject(DISPATCHED);
          expect(harness.daemonRuns.messages).toEqual(['message-3']);
        });
      },
      TURN_TEST_MS,
    );

    it('creates, renames, archives and restores a workflow assistant chat, sealed on disk, and restores nothing while its secrets cannot be deleted', async () => {
      await withWorkflowTurns(async (harness) => {
        const { load, send, hooks, files } = harness;
        expect(openIds(await load())).toEqual([]);
        for (const [commandId, command] of [
          ['create-1', create('chat-1')],
          ['create-2', create('chat-2')],
          ['rename', rename('chat-1', SECRET)],
        ] as const)
          await expect(send(commandId, command)).resolves.toMatchObject({
            outcome: 'applied',
          });
        expect((await load()).tabsFile.tabs[0]).toMatchObject({
          id: 'chat-1',
          customTitle: SECRET,
        });

        const target = { ...WORKFLOW, chatId: 'chat-1' };
        await expect(send('archive', archive('chat-1'))).resolves.toMatchObject(
          { outcome: 'applied' },
        );
        expect(archivedIds(await load())).toEqual(['chat-1']);
        expect(hooks.revokeClosedChatSecrets.mock.calls).toEqual([[target]]);
        expect(
          hooks.revokeClosedChatSecrets.mock.invocationCallOrder[0],
        ).toBeLessThan(
          hooks.teardownClosedChat.mock.invocationCallOrder[0] ?? 0,
        );

        await harness.restart();
        hooks.revokeClosedChatSecrets.mockRejectedValueOnce(
          new Error('/Users/someone/vault'),
        );
        const failed = await send('restore-1', restore('chat-1'));
        expect(failed).toMatchObject({ outcome: 'rejected' });
        expect(JSON.stringify(failed)).not.toContain('vault');
        expect(archivedIds(await load())).toEqual(['chat-1']);

        await expect(send('restore', restore('chat-1'))).resolves.toMatchObject(
          { outcome: 'applied', entityId: 'chat-1' },
        );
        const restored = await load();
        expect(archivedIds(restored)).toEqual([]);
        expect(openIds(restored).sort()).toEqual(['chat-1', 'chat-2']);

        const sealed = [
          ...(await files(WORKFLOW_ASSISTANT_CHAT_ROOT_NAME)).values(),
        ];
        expect(sealed.some((bytes) => bytes.includes('CWF1'))).toBe(true);
        for (const [path, bytes] of await files())
          expect({ path, plain: bytes.includes(SECRET) }).toEqual({
            path,
            plain: false,
          });
      });
    }, 60_000);

    it('serves a workflow assistant chat to its pinned owner only', async () => {
      await withWorkflowTurns(async (harness) => {
        const { load, send, select, onWrite } = harness;
        await send('create', create('chat-1'));
        const before = await load();
        onWrite.mockClear();
        await select(ORGANIZATION);
        const refusal = 'This workflow assistant chat is not available.';
        await expect(load()).rejects.toThrow(refusal);
        for (const [index, [, action]] of EVERY_COMMAND.entries())
          await expect(send(`other-${String(index)}`, action)).rejects.toThrow(
            refusal,
          );
        expect(onWrite).not.toHaveBeenCalled();
        await select(PERSON);
        expect(await load()).toEqual(before);
      });
    }, 60_000);

    it('refuses every daemon caller but the desktop itself, and any scope not named exactly', async () => {
      await withWorkflowTurns(async ({ daemon, load, send }) => {
        await send('create', create('chat-1'));
        const before = await load();
        const denied = { payload: { kind: 'permission_denied' } };
        for (const [index, [name, action]] of EVERY_COMMAND.entries()) {
          const params = (scope: Scope): Record<string, unknown> =>
            lifecycleParams(scope, action, `direct-${String(index)}`);
          await expect(
            daemon(name, params(WORKFLOW), OTHER_GRANTS),
          ).rejects.toMatchObject(denied);
          for (const scope of [
            { ...WORKFLOW, worktreeId: WORKFLOW.worktreeId.toUpperCase() },
            { ...WORKFLOW, projectId: 'Pipeline-Editor' },
            { ...WORKFLOW, projectId: 'project-1' },
            { ...WORKFLOW, worktreeId: 'wf-legacy-quarantine-v1' },
            { ...WORKFLOW, worktreeId: 'editor-default' },
          ]) {
            const kind = await daemon(name, params(scope)).then(
              () => 'served',
              (error: unknown) => toCanopyClientError(error).payload.kind,
            );
            expect({
              scope,
              name,
              refused: [
                'permission_denied',
                'capability_unavailable',
                'invalid_argument',
              ].includes(kind),
            }).toEqual({ scope, name, refused: true });
          }
        }
        for (const [name, params] of [
          ['core.chat.snapshot.get', readScope(WORKFLOW)],
          ['core.chat.list', readScope(WORKFLOW)],
          ['core.chat.archives.list', { ...WORKFLOW }],
          ['core.chat.archive.get', { ...WORKFLOW, chatId: 'chat-1' }],
          ['core.chat.queue.snapshot.get', readScope(WORKFLOW)],
          ...queueChanges(WORKFLOW),
        ] as const)
          await expect(
            daemon(name, params, OTHER_GRANTS),
          ).rejects.toMatchObject(denied);
        expect(await load()).toEqual(before);
      });
    }, 60_000);

    it('shows an owner’s archived workflow assistant chats and changes nothing in them', async () => {
      await withWorkflowTurns(async ({ daemon, load, send, seedArchived }) => {
        await seedArchived(ARCHIVE, 'chat-1');
        const before = await load(ARCHIVE);
        expect(archivedIds(before)).toEqual(['chat-1']);
        for (const [index, [name, action]] of EVERY_COMMAND.entries()) {
          const commandId = `archive-${String(index)}`;
          await expect(
            daemon(name, lifecycleParams(ARCHIVE, action, commandId)),
          ).resolves.toMatchObject({ outcome: 'rejected', reason: READ_ONLY });
          await expect(send(commandId, action, ARCHIVE)).resolves.toMatchObject(
            { outcome: 'rejected' },
          );
        }
        for (const [name, params] of [
          ['core.chat.queue.snapshot.get', readScope(ARCHIVE)] as const,
          ...queueChanges(ARCHIVE),
        ])
          await expect(daemon(name, params)).rejects.toMatchObject({
            payload: { kind: 'permission_denied' },
          });
        expect(await load(ARCHIVE)).toEqual(before);
      });
    }, 60_000);

    it('without the keys refuses clearly, writes nothing in plain text and leaves the files alone, then works once they arrive', async () => {
      await withWorkflowTurns(async (harness) => {
        const { load, send, keys, files, restart } = harness;
        const missing = {
          payload: {
            kind: 'unavailable',
            details: { reason: 'secure_storage_unavailable' },
          },
        };
        const noPlainText = async (): Promise<void> => {
          for (const [path, bytes] of await files())
            expect({ path, plain: bytes.includes(SECRET) }).toEqual({
              path,
              plain: false,
            });
        };
        keys.present = false;
        await expect(send('create', create('chat-1'))).rejects.toMatchObject(
          missing,
        );
        await noPlainText();
        keys.present = true;
        await expect(send('create', create('chat-1'))).resolves.toMatchObject({
          outcome: 'applied',
        });

        keys.present = false;
        await restart();
        const stored = await files(WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
        expect(stored.size).toBeGreaterThan(0);
        await expect(load()).rejects.toMatchObject(missing);
        await expect(
          send('rename-1', rename('chat-1', SECRET)),
        ).rejects.toMatchObject(missing);
        const after = await files(WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
        for (const [path, bytes] of stored)
          expect({ path, same: after.get(path)?.equals(bytes) }).toEqual({
            path,
            same: true,
          });
        await noPlainText();

        keys.present = true;
        expect(openIds(await load())).toEqual(['chat-1']);
        await expect(
          send('rename-1', rename('chat-1', SECRET)),
        ).resolves.toMatchObject({ outcome: 'applied' });
      });
    }, 60_000);

    it(
      'saves a new chat with the first message, and runs it once in core-daemon, in the home folder of its own scope',
      async () => {
        await withDaemonWorkflow(async (harness, { send, folders }) => {
          await expect(send('message-1')).resolves.toMatchObject(DISPATCHED);
          expect(harness.daemonRuns.messages).toEqual(['message-1']);
          expect((await harness.load()).tabsFile.tabs).toMatchObject([
            {
              id: 'chat-1',
              providerType: 'claude',
              model: 'claude-opus-4-6',
            },
          ]);
          const home = join(
            harness.dataRoot,
            WORKFLOW_ASSISTANT_HOMES_DIR_NAME,
            WORKFLOW.worktreeId,
          );
          expect(folders).toEqual([home]);
          expect((await stat(home)).isDirectory()).toBe(true);
        });
      },
      TURN_TEST_MS,
    );

    const BOT = 'bot_00000000000000000000000001';
    const byBot: Partial<ChatSendMessageRequest> = {
      initiationSource: 'app_advisor',
      routedBotModeOrigins: [BOT],
    };

    async function withServiceAt(
      harness: Harness,
      revision: number,
      run: (service: {
        readonly saved: Record<string, unknown>[];
        readonly grants: (readonly string[])[];
      }) => Promise<void>,
    ): Promise<void> {
      const session = await import('../daemon-chat-session');
      const open = session.openDaemonChatSession;
      const saved: Record<string, unknown>[] = [];
      const grants: (readonly string[])[] = [];
      const opened = jest
        .spyOn(session, 'openDaemonChatSession')
        .mockImplementation((client, asked, ...rest) =>
          client === 'electron-main:chat-messaging'
            ? Promise.resolve({
                manifest: {
                  schemaRevisions: new Map([
                    ['core.chat.message.send', revision],
                  ]),
                },
                instruction: (
                  name: string,
                  params: Record<string, unknown>,
                ) => {
                  if (name !== 'core.chat.message.send')
                    return harness.peer(name, params);
                  const sent = CoreChatMessageSendParamsSchema.parse(params);
                  grants.push(asked);
                  saved.push(sent);
                  return harness.peer(name, sent);
                },
              } as never)
            : open(client, asked, ...rest),
        );
      try {
        await run({ saved, grants });
      } finally {
        opened.mockRestore();
      }
    }

    it.each<
      [string, 'free' | 'busy', Partial<ChatSendMessageRequest>, unknown]
    >([
      ['a person types', 'free', {}, undefined],
      ['a person types', 'busy', {}, undefined],
      ['the Orchestrator sends for a Bot', 'free', byBot, [BOT]],
      ['the Orchestrator sends for a Bot', 'busy', byBot, [BOT]],
      [
        'the Orchestrator sends without naming a Bot',
        'free',
        { initiationSource: 'app_advisor' },
        'floor',
      ],
    ])(
      'CAN-9909: a message %s to a %s chat runs in core-daemon, which learns whose it is',
      async (_who, chat, source, bots) => {
        await withDaemonWorkflow(async (harness, { send }) => {
          const launch = await import('../daemon-chat-send-launch');
          const { electronDaemonChatMessagingWrites } =
            await import('../daemon-chat-messaging-route');
          if (chat === 'busy') await send('message-0');
          jest.mocked(launch.routeChatSendToDaemon).mockRestore();
          const real = launch.routeChatSendToDaemon;
          const through = jest
            .spyOn(launch, 'routeChatSendToDaemon')
            .mockImplementation((request, deps) =>
              real(request, {
                ...deps,
                send: (params, { metadata }) =>
                  electronDaemonChatMessagingWrites.send(
                    params,
                    {
                      markReached: jest.fn(),
                      markDispatched: jest.fn(),
                    },
                    undefined,
                    metadata,
                  ),
                writes: {
                  launch: (params, write) => {
                    write.markReached();
                    write.markDispatched();
                    return harness.peer(
                      'core.chat.turn.launch',
                      params,
                    ) as never;
                  },
                },
              }),
            );
          try {
            await withServiceAt(
              harness,
              CORE_CHAT_MESSAGE_SEND_LAUNCHED_BOTS_REVISION,
              async ({ saved, grants }) => {
                await expect(send('message-1', source)).resolves.toMatchObject(
                  DISPATCHED,
                );
                expect(saved).toHaveLength(1);
                expect(saved[0]?.botModeOrigins).toEqual(bots);
                expect(grants).toEqual([
                  [
                    'core.chat.write',
                    ...(bots === undefined ? [] : ['core.chat.ingest']),
                  ],
                ]);
              },
            );
            if (chat === 'busy') return;
            expect(harness.daemonRuns.messages).toEqual(['message-1']);
            const stored: unknown = await harness.storedMessage(
              'chat-1',
              'message-1',
            );
            expect(Reflect.get(Object(stored), 'botModeOrigins')).toEqual(bots);
          } finally {
            through.mockRestore();
          }
        });
      },
      TURN_TEST_MS,
    );

    it(
      "CAN-9909: refuses a Bot's message before anything is saved while core-daemon is older",
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          await withServiceAt(
            harness,
            CORE_CHAT_MESSAGE_SEND_LAUNCHED_BOTS_REVISION - 1,
            async ({ saved }) => {
              await expect(send('message-1', byBot)).resolves.toMatchObject(
                refusal(/^The background service is older than the app/),
              );
              expect(saved).toEqual([]);
            },
          );
          expect(launched).toEqual([]);
          expect(openIds(await harness.load())).toEqual([]);
        });
      },
      TURN_TEST_MS,
    );

    it(
      'sends two messages pressed at the same moment in their order, and saves their new chat once',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          const launch = await import('../daemon-chat-send-launch');
          jest
            .mocked(launch.routeChatSendToDaemon)
            .mockImplementation((req) => {
              launched.push(req);
              return Promise.resolve({ disposition: 'dispatched' });
            });
          await expect(
            Promise.all([send('message-1'), send('message-2')]),
          ).resolves.toMatchObject([DISPATCHED, DISPATCHED]);
          expect(launched.map(({ userMessageId }) => userMessageId)).toEqual([
            'message-1',
            'message-2',
          ]);
          expect(openIds(await harness.load())).toEqual(['chat-1']);
        });
      },
      TURN_TEST_MS,
    );

    const handOvers = async (
      harness: Harness,
      launched: ChatSendMessageRequest[],
      first: () => Promise<{ disposition: 'dispatched' }>,
    ): Promise<{ readonly firstAsked: Promise<void> }> => {
      const launch = await import('../daemon-chat-send-launch');
      const asked = Promise.withResolvers<void>();
      jest
        .mocked(launch.routeChatSendToDaemon)
        .mockImplementation(async (...sent) => {
          const [req] = sent;
          if (req.userMessageId === 'message-1') {
            asked.resolve();
            await first();
          }
          launched.push(req);
          return runOnDaemon(harness, launch, sent);
        });
      return { firstAsked: asked.promise };
    };

    const orderIn = (
      launched: readonly ChatSendMessageRequest[],
      chatId: string,
    ): string[] =>
      launched
        .filter((sent) => sent.chatId === chatId)
        .map(({ userMessageId }) => userMessageId);

    it.each([
      [
        "the check of the chat's owner",
        async (hold: () => Promise<void>): Promise<void> => {
          const access =
            await import('../../pipeline-editor/workflow-scope-access');
          let first = true;
          access.setWorkflowScopeOwnerSourcesForTesting({
            pinnedOwner: async () => {
              const holds = first;
              first = false;
              if (holds) await hold();
              return PERSON;
            },
            selectedOwner: () => Promise.resolve(PERSON),
          });
        },
      ],
      [
        "the read of the chat's settings",
        async (hold: () => Promise<void>): Promise<void> => {
          const stored = await import('../../lib/stored-send-settings');
          const read = stored.withStoredSendSettings;
          jest
            .spyOn(stored, 'withStoredSendSettings')
            .mockImplementationOnce(async (...args) => {
              await hold();
              return read(...args);
            });
        },
      ],
      [
        'the check of the background service',
        async (hold: () => Promise<void>): Promise<void> => {
          const service =
            await import('../../agent-runs/background-service-refusal');
          jest
            .spyOn(service, 'assertBackgroundServiceReachable')
            .mockImplementationOnce(hold);
        },
      ],
    ] as const)(
      'keeps two messages in their order when %s takes longer for the first, and other chats do not wait (CAN-9908)',
      async (_what, holdFirst) => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          const asked = Promise.withResolvers<void>();
          const goesOn = Promise.withResolvers<void>();
          await holdFirst(() => {
            asked.resolve();
            return goesOn.promise;
          });
          const first = send('message-1');
          await asked.promise;
          const second = send('message-2');
          await expect(
            send('message-3', { chatId: 'chat-2' }),
          ).resolves.toMatchObject(DISPATCHED);
          goesOn.resolve();
          await expect(Promise.all([first, second])).resolves.toMatchObject([
            DISPATCHED,
            DISPATCHED,
          ]);
          expect(orderIn(launched, 'chat-1')).toEqual([
            'message-1',
            'message-2',
          ]);
          expect(harness.daemonRuns.messages).toEqual([
            'message-3',
            'message-1',
            'message-2',
          ]);
          expect(openIds(await harness.load()).sort()).toEqual([
            'chat-1',
            'chat-2',
          ]);
        });
      },
      TURN_TEST_MS,
    );

    it(
      'keeps two messages in their order when core-daemon takes longer to accept the first, and other chats do not wait (CAN-9908)',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          const goesOn = Promise.withResolvers<{ disposition: 'dispatched' }>();
          const { firstAsked } = await handOvers(
            harness,
            launched,
            () => goesOn.promise,
          );
          const first = send('message-1');
          await firstAsked;
          const second = send('message-2', {
            sendWhileRunning: 'steer',
            steerTurnId: 'message-1',
          });
          await expect(
            send('message-3', { chatId: 'chat-2' }),
          ).resolves.toMatchObject(DISPATCHED);
          expect(orderIn(launched, 'chat-1')).toEqual([]);
          goesOn.resolve({ disposition: 'dispatched' });
          await expect(Promise.all([first, second])).resolves.toMatchObject([
            DISPATCHED,
            DISPATCHED,
          ]);
          expect(launched).toMatchObject([
            { chatId: 'chat-2' },
            { userMessageId: 'message-1' },
            {
              userMessageId: 'message-2',
              sendWhileRunning: 'steer',
              steerTurnId: 'message-1',
            },
          ]);
        });
      },
      TURN_TEST_MS,
    );

    it(
      'sends the next message after one that core-daemon refused, and a message refused while it waits lets nobody pass the first (CAN-9908)',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          const service =
            await import('../../agent-runs/background-service-refusal');
          await harness.send('create', create('chat-1'));
          const goesOn = Promise.withResolvers<{ disposition: 'dispatched' }>();
          const { firstAsked } = await handOvers(
            harness,
            launched,
            () => goesOn.promise,
          );
          const first = send('message-1');
          await firstAsked;
          jest
            .spyOn(service, 'assertBackgroundServiceReachable')
            .mockRejectedValueOnce(
              new service.BackgroundServiceRefusedBeforeSaveError(undefined),
            );
          await expect(send('message-2')).resolves.toMatchObject({
            refusedSend: { code: 'background_service_unavailable' },
          });
          const third = send('message-3');
          await expect(
            send('message-4', { chatId: 'chat-2' }),
          ).resolves.toMatchObject(DISPATCHED);
          expect(orderIn(launched, 'chat-1')).toEqual([]);
          goesOn.reject(new Error('Not taken.'));
          await expect(first).rejects.toThrow('Not taken.');
          await expect(third).resolves.toMatchObject(DISPATCHED);
          expect(orderIn(launched, 'chat-1')).toEqual(['message-3']);
          for (const id of ['message-1', 'message-2'])
            expect(await harness.storedMessage('chat-1', id)).toBeUndefined();
        });
      },
      TURN_TEST_MS,
    );

    it(
      'a Stop ends a message that waits for the one before it at once, and does not claim the one core-daemon may have (CAN-9908)',
      async () => {
        await withDaemonWorkflow(
          async (harness, { invoke, send, launched }) => {
            const launch = await import('../daemon-chat-send-launch');
            await harness.send('create', create('chat-1'));
            jest.mocked(launch.routeChatSendToDaemon).mockRestore();
            const asked = Promise.withResolvers<void>();
            const goesOn = Promise.withResolvers<never>();
            const saves = jest
              .spyOn(harness.runtime, 'instruction')
              .mockImplementation(() => {
                asked.resolve();
                return goesOn.promise;
              });
            const stop = (expectedUserMessageId?: string): Promise<unknown> =>
              invoke(IPC_CHANNELS.chatCancel, {
                ...WORKFLOW,
                chatId: 'chat-1',
                ...(expectedUserMessageId && { expectedUserMessageId }),
              });
            const stopped = refusal(
              'You stopped this message before it was sent.',
            );
            const first = send('message-1');
            await asked.promise;
            const second = send('message-2');
            await expect(stop('message-2')).resolves.toEqual({
              outcome: 'stop_requested',
            });
            await expect(second).resolves.toMatchObject(stopped);
            const third = send('message-3');
            await expect(stop()).resolves.toEqual({
              outcome: 'turn_not_active',
            });
            await expect(third).resolves.toMatchObject(stopped);
            expect(saves).toHaveBeenCalledTimes(1);
            saves.mockRestore();
            goesOn.reject(new Error('Not taken.'));
            await expect(first).rejects.toThrow('Not taken.');
            expect(launched).toEqual([]);
            for (const id of ['message-1', 'message-2', 'message-3'])
              expect(await harness.storedMessage('chat-1', id)).toBeUndefined();
          },
        );
      },
      TURN_TEST_MS,
    );

    it(
      'a Stop during the last check of the owner, after the message was prepared, sends nothing (CAN-9908)',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          const { stopPreparingWorkflowSend } =
            await import('../../pipeline-editor/daemon-send');
          const access =
            await import('../../pipeline-editor/workflow-scope-access');
          const gateway = await import('../../lib/model-gateway-turn');
          await harness.send('create', create('chat-1'));
          const asked = Promise.withResolvers<void>();
          const goesOn = Promise.withResolvers<void>();
          let prepared = false;
          jest
            .mocked(gateway.assertTurnModelGatewayRoute)
            .mockImplementationOnce(() => {
              prepared = true;
              return Promise.resolve(undefined);
            });
          access.setWorkflowScopeOwnerSourcesForTesting({
            pinnedOwner: () => Promise.resolve(PERSON),
            selectedOwner: async () => {
              if (prepared) {
                asked.resolve();
                await goesOn.promise;
              }
              return PERSON;
            },
          });
          const sent = send('message-1');
          await asked.promise;
          expect(
            stopPreparingWorkflowSend(
              { ...WORKFLOW, chatId: 'chat-1' },
              'message-1',
            ),
          ).toBe(true);
          goesOn.resolve();
          await expect(sent).resolves.toMatchObject(
            refusal('You stopped this message before it was sent.'),
          );
          expect(launched).toEqual([]);
        });
      },
      TURN_TEST_MS,
    );

    it(
      'a Stop reaches a message that is still being prepared: nothing is sent and the text comes back',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          const { stopPreparingWorkflowSend } =
            await import('../../pipeline-editor/daemon-send');
          const chatReads =
            await import('../../services/session-chat-scope-reads');
          await harness.send('create', create('chat-1'));
          const chat = { ...WORKFLOW, chatId: 'chat-1' };
          const reached = Promise.withResolvers<void>();
          const goesOn = Promise.withResolvers<void>();
          jest
            .mocked(chatReads.readSessionChatSettings)
            .mockImplementationOnce(async () => {
              reached.resolve();
              await goesOn.promise;
              return (await harness.load()).tabsFile.tabs[0];
            });
          const sent = send('message-1');
          await reached.promise;
          expect(stopPreparingWorkflowSend(chat, 'message-0')).toBe(false);
          expect(stopPreparingWorkflowSend(chat, undefined)).toBe(true);
          expect(stopPreparingWorkflowSend(chat, undefined)).toBe(false);
          goesOn.resolve();
          await expect(sent).resolves.toMatchObject(
            refusal('You stopped this message before it was sent.'),
          );
          expect(launched).toEqual([]);
          expect(
            await harness.storedMessage('chat-1', 'message-1'),
          ).toBeUndefined();
          await expect(send('message-2')).resolves.toMatchObject(DISPATCHED);
          expect(harness.daemonRuns.messages).toEqual(['message-2']);
        });
      },
      TURN_TEST_MS,
    );

    it(
      'keeps tools off when the chat stores them off, whatever the window says, and never plans',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          await harness.send('create', create('chat-1'));
          await harness.patchChat('chat-1', { deferredToolsAllowed: false });
          await expect(
            send('message-1', { deferredToolsAllowed: true, planMode: true }),
          ).resolves.toMatchObject(DISPATCHED);
          expect(launched).toMatchObject([{ deferredToolsAllowed: false }]);
          expect(launched[0]).not.toHaveProperty('planMode');
        });
      },
      TURN_TEST_MS,
    );

    it(
      'refuses a file of another workflow, of another owner or outside the seal, saves nothing, and takes its own',
      async () => {
        await withDaemonWorkflow(async (harness, { send, launched }) => {
          await withAttachments(harness, async (attach) => {
            const other = await attach({
              ...WORKFLOW,
              worktreeId: 'wf-89abcdef-0123-4567-89ab-cdef01234567',
            });
            const someones = await attach(
              WORKFLOW,
              serializeWorkspaceContext(ORGANIZATION),
            );
            const { prepareWorkflowAssistantSend } =
              await import('../../pipeline-editor/daemon-send');
            for (const path of [
              other.path,
              someones.path,
              join(harness.dataRoot, 'notes.md'),
            ])
              await expect(
                prepareWorkflowAssistantSend({
                  ...WORKFLOW,
                  chatId: 'chat-1',
                  userMessageId: 'message-1',
                  text: 'Follow this',
                  attachmentPaths: [path],
                }),
              ).rejects.toThrow('not a sealed attachment');
            expect(openIds(await harness.load())).toEqual([]);

            const own = await attach();
            await expect(
              send('message-2', { attachmentPaths: [own.path] }),
            ).resolves.toMatchObject(DISPATCHED);
            expect(launched).toMatchObject([
              { attachmentPaths: [`${own.blobId}.cwfblob`] },
            ]);
            expect(harness.daemonRuns.messages).toEqual(['message-2']);
          });
        });
      },
      TURN_TEST_MS,
    );

    it("takes only the names of sealed files into a workflow chat, never a host path, and no paired computer's message", async () => {
      await withWorkflowTurns(async (harness) => {
        await harness.send('create', create('chat-1'));
        const expectRefused = async (
          id: string,
          extra: object,
          payload: object,
        ): Promise<void> => {
          await expect(
            harness.peer('core.chat.message.send', {
              ...readScope(WORKFLOW),
              chatId: 'chat-1',
              commandId: `send-${id}`,
              messageId: id,
              text: 'Follow this',
              _meta: { idempotencyKey: `send-${id}` },
              ...extra,
            }),
          ).rejects.toMatchObject({ payload });
          expect(await harness.storedMessage('chat-1', id)).toBeUndefined();
        };
        const name = '01234567-89ab-4cde-8f01-23456789abcd.cwfblob';
        for (const [index, hostAttachments] of [
          { attachmentPaths: [join(harness.dataRoot, name)] },
          { attachmentPaths: [`../${name}`] },
          { attachmentPaths: ['notes.md'] },
          ...[
            '/home/person/app.ts',
            'file:/home/person/app.ts',
            '\\Users\\person\\app.ts',
          ].flatMap((path) => [
            { fileReferences: [{ displayPath: path, absolutePath: 'app.ts' }] },
            { fileReferences: [{ displayPath: 'app.ts', absolutePath: path }] },
          ]),
        ].entries())
          await expectRefused(
            `file-${String(index)}`,
            { hostAttachments },
            {
              kind: 'invalid_argument',
              message: "A workflow assistant's files are named, never located.",
            },
          );
        await expectRefused(
          'paired',
          {
            pairedSender: {
              controllerDeviceId: 'controller-1',
              bridgeId: 7,
              ownerInstance: 'c0a8012e-7b1d-4c55-8f2e-9d3b6a417e20',
            },
            mainHosted: true,
          },
          {
            kind: 'permission_denied',
            message: 'Only the workflow editor sends to its assistant.',
          },
        );
      });
    }, 60_000);

    it('restores only for the owner selection the request started under', async () => {
      await withWorkflowTurns(
        async ({ load, send, select, onWrite, hooks }) => {
          await send('create', create('chat-1'));
          await send('archive', archive('chat-1'));
          onWrite.mockClear();
          hooks.revokeClosedChatSecrets.mockClear();

          const refused = send('restore-1', restore('chat-1'));
          await Promise.all([select(ORGANIZATION), select(PERSON)]);
          await expect(refused).resolves.toMatchObject({ outcome: 'rejected' });
          expect(onWrite).not.toHaveBeenCalled();
          expect(hooks.revokeClosedChatSecrets).not.toHaveBeenCalled();
          expect(archivedIds(await load())).toEqual(['chat-1']);

          const order: string[] = [];
          let switched: Promise<void> | undefined;
          onWrite.mockImplementation((phase) => {
            order.push(phase);
            if (phase === 'start')
              switched = select(ORGANIZATION).then(() => {
                order.push('switched');
              });
          });
          await expect(send('restore-2', restore('chat-1'))).rejects.toThrow(
            'This workflow assistant chat is not available.',
          );
          await switched;
          expect(order).toEqual(['start', 'end', 'switched']);
          onWrite.mockReset();
          await select(PERSON);
          expect(openIds(await load())).toEqual(['chat-1']);
        },
      );
    }, 60_000);

    it(
      "opens an archived workflow picture for this computer's window only, never for a paired device",
      async () => {
        await withWorkflowTurns(async (harness) => {
          await withAttachments(harness, async (attach) => {
            const { path } = await attach(ARCHIVE, PERSON_CONTEXT, PICTURE);
            await harness.seedArchived(ARCHIVE, 'chat-1', path);
            const { registerFilePreviewHandlers } =
              await import('../../ipc/file-preview');
            const bridge =
              await import('../../remote-control/host/bridge-window');
            const reads = await import('../daemon-chat-route');
            const screen = await import('../../agent-secrets/view-redaction');
            const invoke = await handlersOf(() =>
              registerFilePreviewHandlers(harness.runtime, () => WINDOW),
            );
            const download = (): Promise<unknown> =>
              invoke(IPC_CHANNELS.fileReadDocumentBytes, {
                absolutePath: path,
                workspaceTarget: ARCHIVE,
                workflowArchiveAttachment: {
                  chatId: 'chat-1',
                  messageId: 'chat-1-0',
                },
              });
            const preview = (caller: typeof WINDOW): Promise<unknown> =>
              harness.runtime.query(
                'core.chat.attachmentPreview.read',
                {
                  scope: { ...readScope(ARCHIVE).scope, chatId: 'chat-1' },
                  messageId: 'chat-1-0',
                  path,
                },
                { caller },
              );
            const spies: jest.SpyInstance[] = [
              jest
                .spyOn(reads, 'daemonSession')
                .mockResolvedValue({ query: harness.peer } as never),
              jest
                .spyOn(screen, 'secretSafeView')
                .mockImplementation((view) =>
                  Promise.resolve(view as SecretSafeView<typeof view>),
                ),
            ];
            try {
              await expect(download()).resolves.toMatchObject({
                status: 'ready',
                filename: PICTURE.name,
                bytes: Uint8Array.from(PICTURE.bytes),
              });
              await expect(preview(WINDOW)).resolves.toMatchObject({
                data: PICTURE.bytes.toString('base64'),
              });

              spies.push(
                jest
                  .spyOn(bridge, 'resolveRemoteBridgeSender')
                  .mockReturnValue('phone-1'),
              );
              await expect(download()).rejects.toThrow(
                'This workflow assistant chat is not available.',
              );
              spies.push(
                jest
                  .spyOn(bridge, 'isRemoteBridgeSender')
                  .mockReturnValue(true),
              );
              await expect(download()).rejects.toMatchObject({
                cause: { name: 'PairedChatRefusedError' },
              });
              await expect(preview(BRIDGE)).rejects.toMatchObject({
                payload: { code: 'core.chat.attachmentPreview.read.refused' },
              });
            } finally {
              for (const spy of spies) spy.mockRestore();
            }
          });
        });
      },
      TURN_TEST_MS,
    );

    const none = { collectionIds: [], skillRefs: [], pluginRefs: [] };
    const reviewer = {
      id: 'agent_model_reviewer',
      name: 'Reviewer',
      baseModel: 'claude-opus-4-6',
      instructions: 'Review it.',
      pluginSelections: none,
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    const LOCAL = { providerType: 'ollama', model: 'ollama-qwen3' } as const;
    const CODEX = { providerType: 'codex', model: 'gpt-5.5' } as const;
    const savedAgent = async (harness: Harness): Promise<unknown> => {
      const [tab] = (await harness.load()).tabsFile.tabs;
      return [tab?.providerType, tab?.executionHarness ?? null, tab?.model];
    };

    it.each([
      [
        'another agent than the chat has',
        {},
        CODEX,
        ['codex', null, CODEX.model],
        [{ expectedProviderType: 'claude' }],
      ],
      [
        'an agent in a chat that saved none',
        { providerType: null, model: null },
        CODEX,
        ['codex', null, CODEX.model],
        [undefined],
      ],
      [
        'a model alone in a chat that saved no agent',
        { providerType: null, model: null },
        { ...CODEX, providerType: undefined },
        ['codex', null, CODEX.model],
        [undefined],
      ],
      [
        'an Ollama model through the agent the person picked',
        {},
        { ...LOCAL, executionHarness: 'claude' },
        ['ollama', 'claude', LOCAL.model],
        [{ expectedProviderType: 'claude' }],
      ],
      [
        'an Ollama model through the agent the chat saved',
        { ...LOCAL, executionHarness: 'claude' },
        LOCAL,
        ['ollama', 'claude', LOCAL.model],
        [],
      ],
      [
        'an Ollama model, in Full access with a rule that denies a tool',
        {
          ...LOCAL,
          executionHarness: 'claude',
          approvalMode: 'full-access',
          sessionApprovalRules: [
            {
              id: 'rule-1',
              behavior: 'deny',
              target: { kind: 'command', pattern: 'rm *' },
              origin: 'prompt',
              createdAt: '2026-12-26T00:00:00.000Z',
            },
          ],
        },
        { ...LOCAL, approvalMode: 'full-access' },
        ['ollama', 'claude', LOCAL.model],
        [],
      ],
      [
        'a Codex model in a chat with a rule that allows a command',
        {
          ...CODEX,
          sessionApprovalRules: [
            {
              id: 'rule-1',
              behavior: 'allow',
              target: { kind: 'command', pattern: 'ls *' },
              origin: 'prompt',
              createdAt: '2026-12-26T00:00:00.000Z',
            },
          ],
        },
        CODEX,
        ['codex', null, CODEX.model],
        [],
      ],
    ] as const)(
      'runs a message that names %s in core-daemon, once, on the agent it saved first, whatever sign-in token Claude has',
      async (_what, saved, names, agent, moves) => {
        await withDaemonWorkflow(
          async (harness, { send, launched, setModel, unpaid }) => {
            unpaid.mockResolvedValue('app_token');
            await harness.send('create', create('chat-1'));
            await harness.patchChat('chat-1', { ...saved });
            await expect(
              send('message-1', names as Partial<ChatSendMessageRequest>),
            ).resolves.toMatchObject(DISPATCHED);
            expect(
              setModel.mock.calls.map(([, guard]: unknown[]) => guard),
            ).toEqual(moves);
            expect(await savedAgent(harness)).toEqual(agent);
            expect(launched).toMatchObject([{ providerType: agent[0] }]);
            expect(harness.daemonRuns.messages).toEqual(['message-1']);
          },
        );
      },
      TURN_TEST_MS,
    );

    it(
      'moves the chat to the next agent while a turn runs, and gives the text back when the chat cannot move',
      async () => {
        await withDaemonWorkflow(async (harness, { setModel, agents }) => {
          const { onSavedWorkflowAgent } =
            await import('../../pipeline-editor/send-agent');
          await harness.send('create', create('chat-1'));
          const settle = (
            extra: Partial<ChatSendMessageRequest> = {},
          ): Promise<ChatSendMessageRequest> =>
            onSavedWorkflowAgent(
              {
                ...WORKFLOW,
                chatId: 'chat-1',
                userMessageId: 'message-1',
                text: 'Add a lint step',
                ...CODEX,
                ...extra,
              },
              () => Promise.reject(new Error('The chat is saved.')),
              () => undefined,
              () => Promise.resolve(),
              () => Promise.resolve(),
            );
          const rejects = (reason: string): object => ({
            outcome: 'rejected',
            reason,
          });
          setModel.mockReturnValueOnce(
            rejects(
              'Wait for the current turn to finish before switching providers.',
            ),
          );
          await expect(settle()).resolves.toMatchObject(CODEX);
          expect(
            setModel.mock.calls.map(([, guard]: unknown[]) => guard),
          ).toEqual([{ expectedProviderType: 'claude' }, undefined]);
          setModel.mockClear();
          await harness.patchChat('chat-1', { providerType: 'claude' });
          const moved =
            'This chat moved to another provider meanwhile. Choose the model again.';
          setModel.mockReturnValueOnce(rejects(moved));
          await expect(settle()).rejects.toMatchObject({
            code: 'workflow_chat_send_refused',
            message: moved,
          });
          setModel.mockClear();
          await expect(
            settle({ sendWhileRunning: 'steer' }),
          ).resolves.toMatchObject({ providerType: 'claude' });
          agents.mockResolvedValue(reviewer);
          await expect(
            settle({ providerType: undefined, model: reviewer.id }),
          ).resolves.toMatchObject({
            providerType: 'claude',
            executionHarness: 'claude',
            model: reviewer.id,
          });
          expect(setModel).not.toHaveBeenCalled();
        });
      },
      TURN_TEST_MS,
    );

    it(
      'refuses only what cannot run, saves nothing for it, and says why',
      async () => {
        await withDaemonWorkflow(
          async (harness, { send, launched, setModel, agents }) => {
            const agentGate =
              await import('../../organization-capabilities/agent-gate');
            const { initAiGatewayModels } =
              await import('@canopy/execution-engine/model-catalog');
            const entry = {
              recommendedHarness: 'claude' as const,
              contextWindow: 200_000,
              supportsPromptCaching: true,
              supportedThinkingLevels: [],
              toolSchemaProfile: 'standard' as const,
            };
            const offer = (ids: readonly string[]): void =>
              initAiGatewayModels(
                ids.map((id) => ({ ...entry, id, label: id })),
                ids.map((id) => ({
                  ...entry,
                  modelId: id,
                  gatewayId: `vendor/${id}`,
                  family: 'custom',
                  gatewayOnly: true,
                })),
              );
            offer(['hosted-only', 'taken-away']);
            offer(['hosted-only']);
            const ONLY = /^Workflow Assistant runs on Claude and Codex models/;
            const agent = { providerType: undefined, model: reviewer.id };
            for (const [what, names, why, definition] of [
              [
                'copilot',
                { providerType: 'copilot', model: 'copilot:gpt' },
                ONLY,
                null,
              ],
              [
                'cursor',
                { providerType: 'cursor', model: 'cursor:auto' },
                ONLY,
                null,
              ],
              ['gone', { model: 'taken-away' }, /no longer available/, null],
              ['no such Agent', agent, /is not defined/, null],
              [
                'an Agent on the default model',
                agent,
                /uses the default model/,
                { ...reviewer, baseModel: 'default' },
              ],
            ] as const) {
              agents.mockResolvedValue(definition);
              expect([
                what,
                await send(
                  'message-1',
                  names as Partial<ChatSendMessageRequest>,
                ),
              ]).toMatchObject([what, refusal(why)]);
            }
            agents.mockResolvedValue(reviewer);
            agentGate.setOrganizationAgentGate(() => Promise.resolve(false));
            try {
              await expect(
                send('message-1', { model: reviewer.id }),
              ).resolves.toMatchObject(
                refusal(/isn't available in this project/),
              );
            } finally {
              agentGate.setOrganizationAgentGate(null);
            }
            expect(openIds(await harness.load())).toEqual([]);
            expect(setModel).not.toHaveBeenCalled();
            expect(launched).toEqual([]);

            await expect(
              send('message-2', {
                providerType: 'codex',
                executionHarness: 'codex',
                model: 'hosted-only',
              }),
            ).resolves.toMatchObject(DISPATCHED);
            expect(launched).toMatchObject([
              { providerType: 'codex', executionHarness: 'codex' },
            ]);
          },
        );
      },
      TURN_TEST_MS,
    );

    it('asks for the retries of workflow assistant chats only on behalf of this computer', async () => {
      const { routeChatSessionOperations } =
        await import('../daemon-chat-sessions-route');
      const opened: (readonly string[])[] = [];
      const { queries } = routeChatSessionOperations({
        route: () => 'daemon',
        openSession: (_client, grants) => {
          opened.push(grants);
          return Promise.resolve({
            query: () => Promise.resolve({ entries: [] }),
          } as never);
        },
      });
      const read: unknown = Reflect.get(
        queries,
        'core.chat.transientRetry.snapshot.get',
      );
      if (typeof read !== 'function') throw new Error('Expected the read');
      const { signal } = new AbortController();
      for (const caller of [WINDOW, BRIDGE]) {
        const answer: unknown = Reflect.apply(read, undefined, [
          {},
          { caller, signal },
        ]);
        await Promise.resolve(answer).catch(() => undefined);
      }
      expect(opened[0]).toContain('core.chat.host');
      expect(opened.slice(1).flat()).not.toContain('core.chat.host');
    });

    it.each([
      [
        'skill',
        'charts',
        { skillRefs: [{ sourceId: 'mine', skillName: 'charts' }] },
      ],
      [
        'plugin',
        'files',
        { pluginRefs: [{ marketplaceId: 'market', pluginName: 'files' }] },
      ],
      [
        'MCP server',
        'A deleted MCP server',
        { mcpServerRefs: [{ serverId: 'dd', configId: 'cfg' }] },
      ],
      [
        'collection',
        'A deleted collection',
        { collectionIds: [KEPT_COLLECTION, GONE_COLLECTION] },
      ],
    ] as const)(
      'keeps a workflow message whose %s was deleted, names it in the chat, and runs the next one once the person removes that pick',
      async (_what, named, gone) => {
        await withDaemonWorkflow(async (harness, sends) => {
          const capabilities = await import('../daemon-turn-capabilities');
          const settings = await import('../daemon-chat-hosted-turn-settings');
          const store = await import('../../collections/collection-store');
          const collections = jest
            .spyOn(store, 'readCollectionConfig')
            .mockImplementation((id) =>
              Promise.resolve(
                (id === KEPT_COLLECTION
                  ? {
                      collection: {
                        name: 'Team',
                        skills: [],
                        plugins: [],
                        mcpServers: [],
                      },
                    }
                  : null) as never,
              ),
            );
          const kept = {
            collectionIds: [KEPT_COLLECTION],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: [],
          };
          const picksOf = async (): Promise<unknown> => {
            const shown = await settings.readHostedTurnSettings({
              ...WORKFLOW,
              chatId: 'chat-1',
            });
            if (shown.status !== 'read') throw new Error('Expected the chat');
            return shown.stored.pluginSelections;
          };
          harness.daemonRuns.check = async (): Promise<string | undefined> => {
            const { unprepared } = await capabilities.capabilitiesForDaemonTurn(
              {
                kind: 'owner.turn.capabilities',
                ...WORKFLOW,
                chatId: 'chat-1',
                provider: 'claude',
                selections: (await picksOf()) as never,
                inheritsProjectDefaults: false,
              },
              new AbortController().signal,
            );
            const reasons = unprepared.filter(
              (reason) => reason !== NO_BUILT_IN_SKILL_HERE,
            );
            return reasons.length > 0
              ? `This message wasn't sent. ${reasons.join(' ')}`
              : undefined;
          };
          try {
            await harness.send('create', create('chat-1'));
            await harness.patchChat('chat-1', {
              pluginSelections: { ...kept, ...gone },
            });
            await sends.send('message-1').catch(() => undefined);
            const page = async (): Promise<string> =>
              JSON.stringify(await transcriptOf(harness));
            await untilTrue(async () =>
              (await page()).includes("This message wasn't sent."),
            );
            expect(await page()).toContain(named);
            expect(await page()).toContain('Add a lint step');
            expect(harness.daemonRuns.messages).toEqual([]);

            await savePicks(harness, sends, kept);
            expect(await picksOf()).toMatchObject(kept);
            await expect(sends.send('message-2')).resolves.toMatchObject(
              DISPATCHED,
            );
            expect(harness.daemonRuns.messages).toEqual(['message-2']);
            expect(await picksOf()).toMatchObject(kept);
          } finally {
            collections.mockRestore();
          }
        });
      },
      TURN_TEST_MS,
    );
  });
}
