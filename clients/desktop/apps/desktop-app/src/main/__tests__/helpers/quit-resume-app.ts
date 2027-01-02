import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import {
  IPC_CHANNELS,
  type ChatSendMessageRequest,
  type ChatCancelResult,
  type ChatSendMessageResult,
  type ListUsageLimitedIdleSessionsResponse,
  type PersistedChatMessage,
  type ResumeUsageLimitedChatsResponse,
} from '@canopy/desktop-shared/types';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import {
  CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
  CORE_WORKTREE_CREATE_SCHEMA_REVISION,
  isWorkerAgentHostWithdrawal,
  isWorkerPipelineHostWithdrawal,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type CanopyCallerDescriptor,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type * as ResumeQueueModule from '../../canopy-runtime/daemon-resume-queue-route';
import type * as UsageRecordsModule from '../../canopy-runtime/daemon-usage-limited-chats-route';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import {
  SCOPE,
  type Service,
  type WaitingMessage,
} from './quit-resume-service';

export type Sender = 'person' | 'window' | 'agent' | 'schedule';

const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

export class SendGivenBackError extends Error {
  override readonly name = 'SendGivenBackError';
}

export interface App {
  createChat(
    chatId: string,
    mode: ApprovalMode,
    agent?: Pick<
      ChatSendMessageRequest,
      'providerType' | 'model' | 'subscriptionBillingOverride'
    >,
  ): Promise<void>;
  send(
    sender: Sender,
    chatId: string,
    mode: ApprovalMode,
    message?: Partial<ChatSendMessageRequest>,
  ): Promise<void>;
  waiting(chatId: string): Promise<readonly WaitingMessage[]>;
  remove(chatId: string, message: WaitingMessage): Promise<void>;
  stop(chatId: string): Promise<void>;
  stopNamed(
    chatId: string,
    messageId: string,
    options?: { readonly paired?: boolean },
  ): Promise<ChatCancelResult>;
  offers(): Promise<readonly string[]>;
  resume(chatId: string): Promise<ResumeUsageLimitedChatsResponse>;
  messages(chatId: string): Promise<readonly PersistedChatMessage[]>;
  readonly payer: Payer;
  payWithCredits(chatId: string): Promise<void>;
  createWorktree(): Promise<string>;
  openWorktree(worktreeId: string): void;
  repairWorktree(): Promise<void>;
  archiveWorktree(options?: { readonly gitRunsApart?: true }): Promise<void>;
  restoreWorktree(archivedId: string): Promise<string>;
  archive(): Promise<void>;
  restore(chatIds: readonly string[]): Promise<void>;
  reconnect(): Promise<void>;
  quit(): Promise<void>;
  vanish(): Promise<void>;
}

const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

type Route = 'native_subscription' | 'model_gateway';

interface Payer {
  route: Route;
  readonly asked: ('subscription' | 'credits' | 'default')[];
}

function answerService(
  request: WorkerAgentHostActionRequest,
  payer: Payer,
): WorkerAgentHostResult {
  switch (request.kind) {
    case 'owner.turnCredential.attest':
      payer.asked.push(
        request.subscriptionBillingOverride
          ? 'subscription'
          : request.chatRouting
            ? 'credits'
            : 'default',
      );
      return {
        status: 'turnCredential.attested',
        attestation: {
          attestationId: randomUUID(),
          binding: request.binding,
          profile: 'default',
          claudeRouting: {
            route: payer.route,
            quota: 'clear',
            userCredential: false,
            nativeAccountChangedAtMs: null,
            modAdmission: false,
            modSurface: false,
          },
        },
      };
    case 'owner.turnCredential.release':
      return { status: 'turnCredential.released' };
    case 'owner.turn.capabilities':
      return {
        status: 'turn.capabilities',
        capabilities: { plugins: [], skills: [], unprepared: [] },
      };
    case 'owner.turn.shellVariables':
      return {
        status: 'turn.shellVariables',
        shellVariables: { variables: {}, forMcpServers: {}, unusable: [] },
      };
    case 'helper.policy.check':
      return { status: 'policy', blocked: false };
    default:
      return { status: 'failure', message: 'Not served by this stand-in.' };
  }
}

function causesOf(error: unknown): object[] {
  const causes: object[] = [];
  let next = error;
  while (next !== undefined && next !== null && causes.length < 10) {
    const field = (name: string): unknown => Reflect.get(Object(next), name);
    const payload: unknown = field('payload');
    const from = (name: string): unknown =>
      Reflect.get(Object(payload), name) ?? field(name);
    const details = from('details');
    const reason: unknown = Reflect.get(Object(details), 'reason');
    causes.push({
      name: field('name'),
      message: field('message') ?? typeof next,
      kind: from('kind'),
      code: from('code'),
      reason: reason ?? field('reason'),
      details,
      retry: from('retry'),
      stack: String(field('stack')).split('\n').slice(1, 6),
    });
    next = field('cause') ?? field('runtimeCause');
  }
  return causes;
}

export interface AppOptions {
  readonly servedLaunchRevision?: number;
}

export async function runApp(
  service: Service,
  use: (app: App) => Promise<void>,
  options: AppOptions = {},
): Promise<void> {
  await jest.isolateModulesAsync(() => openApp(service, use, options));
}

async function openApp(
  service: Service,
  use: (app: App) => Promise<void>,
  { servedLaunchRevision }: AppOptions,
): Promise<void> {
  const { ipcMain } = await import('electron');
  const access = await import('../../canopy-runtime/electron-daemon-access');
  const { ELECTRON_DAEMON_DEFINITIONS } =
    await import('../../canopy-runtime/electron-daemon-host');
  const owners = await import('../../canopy-runtime/electron-daemon-owner');
  const { ELECTRON_DAEMON_OWNER_DEFINITIONS } = owners;
  const { createElectronDaemonConnectionService } =
    await import('../../canopy-runtime/electron-daemon-connection');
  const { createDesktopRuntime } =
    await import('../../canopy-runtime/desktop-runtime');
  const { setDesktopCanopyRuntime } =
    await import('../../canopy-runtime/desktop-runtime-access');
  const { routeChatSendToDaemon, withoutAgentSenderFacts } =
    await import('../../canopy-runtime/daemon-chat-send-launch');
  const { sendAutomationRunThroughDaemon } =
    await import('../../canopy-runtime/daemon-automation-run-send');
  const { AgentChatSendAttempt } =
    await import('../../canopy-runtime/agent-chat-send-attempt');
  const { connectTrustedMainSends } =
    await import('../../canopy-runtime/daemon-trusted-host-connection');
  const { buildAgentSenderRequest } =
    await import('../../agent-messaging/sender-context');
  const { createAgentDaemonSend, serveAgentSends } =
    await import('../../services/agent-chat-daemon-send');
  const { readMainHostedChatTail } =
    await import('../../services/main-hosted-host-chat');
  const { findWorkerRoot } = await import('../../agent-runs/turn-runs');
  const { chatTurnApprovalRevision } =
    await import('../../agent-runs/turn-approval-revision');
  const { installDesktopWorktreeRowSource } = await import('../../lib/paths');
  const { resolveWorktreeCwd } = await import('../../lib/resolve-worktree');
  const { registerWorkspaceTypes } =
    await import('../../lib/workspace-registry');
  const { registerChatHandlers } = await import('../../ipc/chat');
  const { workspaceMainSession } =
    await import('../../canopy-runtime/electron-daemon-workspace-metadata-access');
  const { registerDesktopDaemonWorktreeRepairRoute, repairWorktreeOnDaemon } =
    await import('../../canopy-runtime/electron-daemon-worktree-repair-access');
  const { registerDesktopDaemonOperationListRoute } =
    await import('../../canopy-runtime/electron-daemon-operation-access');
  const bridges = await import('../../remote-control/host/bridge-window');
  const { leaseElectronW5RecordPort } =
    await import('../../canopy-runtime/electron-w5-record-port');
  const { createW5DaemonRecordStore, installW5DaemonRecordStoreForTests } =
    await import('../../lib/w5-daemon-record-store');
  const { withArchiveCaptureReservation } =
    await import('../../lib/chat-delta-journal/writer-lock');
  const { __setLinuxWriterInspectorForTests } =
    await import('../../lib/worktree-process-cleanup');
  const { inspectLinuxWritersSync } =
    await import('../../lib/linux-writer-inspection');
  const { archiveWorktree } = await import('../../lib/worktree-archive');
  const { restoreArchivedContainer } =
    await import('../../lib/archived-container-restore');
  const hosting = await import('../../services/chat-state-construction-gate');
  const { getWorkspaceContextService } =
    await import('../../lib/workspace-context-service');
  const { createChatScopeRoute } =
    await import('../../canopy-runtime/daemon-chat-scope-route');
  const { registerUsageLimitedChatsHandlers } =
    await import('../../ipc/usage-limited-chats');
  const { destroyAllSessions } =
    await import('@canopy/desktop-shared/node/agent/session/session-manager');
  const records =
    await import('../../canopy-runtime/daemon-usage-limited-chats-route');
  const queue = await import('../../canopy-runtime/daemon-resume-queue-route');

  const { authorityId, dataRoot, dataRootHash, ownerSecret } = service;
  const open = new Set<{ close(): Promise<void> }>();
  const endpoint = async (): Promise<
    Parameters<typeof connectCanopyClient>[0]['endpoint']
  > => {
    const { path, tokenRef } = service.endpoint();
    const secret = await readFile(tokenRef, 'utf8');
    return { kind: 'socket', path, auth: { secret, dataRootHash } };
  };
  const leaseListeners = new Set<() => void>();
  const connections =
    createElectronDaemonConnectionService<ElectronDaemonClient>({
      enabled: true,
      authorityId,
      attach: async () => {
        const client = await connectCanopyClient({
          endpoint: await endpoint(),
          clientName: 'quit-resume-app',
          clientVersion: '0',
          definitions: ELECTRON_DAEMON_DEFINITIONS,
          desktopPeerProof: (connectionId) =>
            createCanopyDesktopPeerProof(
              ownerSecret,
              connectionId,
              dataRootHash,
            ),
        });
        open.add(client);
        if (servedLaunchRevision !== undefined)
          Object.defineProperty(client, 'manifest', {
            value: Object.create(client.manifest, {
              schemaRevisions: {
                value: new Map(client.manifest.schemaRevisions).set(
                  'core.chat.turn.launch',
                  servedLaunchRevision,
                ),
              },
            }) as typeof client.manifest,
          });
        return client;
      },
      onLeaseActive: () => {
        for (const listener of Array.from(leaseListeners)) listener();
      },
    });

  const payer: Payer = { route: 'native_subscription', asked: [] };
  const checkedTool = 'owner.bots.turnToolCheck';
  let fenceEpoch = 0;
  const own = async (): Promise<void> => {
    const owner = await connectCanopyClient({
      endpoint: await endpoint(),
      clientName: 'quit-resume-owner',
      clientVersion: '0',
      definitions: ELECTRON_DAEMON_OWNER_DEFINITIONS,
      ownerProof: (connectionId) =>
        createCanopyOwnerProof(ownerSecret, connectionId, dataRootHash),
    });
    open.add(owner);
    await owner.instruction('core.client.lease.acquire', {
      clientInstanceId: 'electron-main:owner',
      interfaceKind: 'desktop',
      label: 'Quit and resume',
      interactive: false,
      foreground: false,
      renewalIntervalMs: 15_000,
      _meta: { idempotencyKey: randomUUID() },
    });
    await owner.openStream(
      'core.mutationFence.activity',
      {},
      { onFrame: () => undefined },
    );
    fenceEpoch += 1;
    await owner.instruction('core.mutationFence.publish', {
      kind: 'snapshot',
      epoch: fenceEpoch,
      fenced: [],
      revision: CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
    });
    await owner.openStream(
      'worker.pipeline.hostRequests',
      {
        serves: [
          {
            kind: checkedTool,
            revision: WORKER_PIPELINE_OWNER_SERVED_REVISIONS[checkedTool],
          },
        ],
      },
      {
        onFrame: (frame) => {
          if (
            frame.kind !== 'item' ||
            isWorkerPipelineHostWithdrawal(frame.item) ||
            !('action' in frame.item.request) ||
            frame.item.request.action !== checkedTool
          )
            return;
          const { executionId, requestId } = frame.item;
          void owner
            .instruction(
              'worker.pipeline.hostRequest.respond',
              {
                executionId,
                requestId,
                result: {
                  status: 'owner',
                  value: { kind: 'bots.turnToolCheck', refusal: null },
                },
              },
              { metadata: {} },
            )
            .catch(() => undefined);
        },
      },
    );
    await owner.openStream(
      'worker.agent.hostRequests',
      {
        turnCredentialAttestations: true,
        turnBilling: true,
        turnCapabilities: true,
        turnShellVariables: true,
      },
      {
        onFrame: (frame) => {
          if (frame.kind !== 'item' || isWorkerAgentHostWithdrawal(frame.item))
            return;
          const { requestId, request } = frame.item;
          void owner
            .instruction(
              'worker.agent.hostRequest.respond',
              { requestId, result: answerService(request, payer) },
              { metadata: {} },
            )
            .catch(() => undefined);
        },
      },
    );
  };

  const handlers = new Map<string, unknown>();
  const spies = [
    jest.spyOn(owners, 'unservedTurnBilling').mockResolvedValue(undefined),
    jest
      .spyOn(hosting, 'isChatStateConstructionAdmitted')
      .mockReturnValue(false),
    jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    }),
    jest
      .spyOn(access, 'getElectronDaemonConnections')
      .mockReturnValue(connections),
    jest
      .spyOn(access, 'getElectronDaemonFilesContext')
      .mockResolvedValue({ authorityId, canonicalDataRoot: dataRoot }),
    jest
      .spyOn(access, 'onElectronDaemonLeaseActive')
      .mockImplementation((listener) => {
        leaseListeners.add(listener);
        return (): void => {
          leaseListeners.delete(listener);
        };
      }),
    jest
      .spyOn(records, 'sendUsageLimitedChatsCall')
      .mockImplementation(
        jest.requireActual<typeof UsageRecordsModule>(
          '../../canopy-runtime/daemon-usage-limited-chats-route',
        ).sendUsageLimitedChatsCall,
      ),
    jest
      .spyOn(queue, 'sendResumeQueueCall')
      .mockImplementation(
        jest.requireActual<typeof ResumeQueueModule>(
          '../../canopy-runtime/daemon-resume-queue-route',
        ).sendResumeQueueCall,
      ),
  ];
  registerWorkspaceTypes(new Map([[SCOPE.projectId, 'single-repo']]));
  const releaseRows = installDesktopWorktreeRowSource();
  const releaseOperations = registerDesktopDaemonOperationListRoute();
  const runtime = createDesktopRuntime({ getChatStatePort: () => null });
  setDesktopCanopyRuntime(runtime);
  registerChatHandlers(
    { getMainWindow: () => null, getAppAdvisorWindow: () => null } as never,
    { dispatcher: runtime, resolveCaller: () => WINDOW } as never,
  );
  registerUsageLimitedChatsHandlers(() => null);
  serveAgentSends(connectTrustedMainSends);

  let scope: typeof SCOPE = SCOPE;
  const invoke = async (channel: string, request: object): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (typeof handler !== 'function')
      throw new Error(`${channel} is not registered`);
    const answer: unknown = await Reflect.apply(handler, undefined, [
      { sender: { id: 1 }, senderFrame: null },
      request,
    ]);
    return answer;
  };
  const vanish = async (): Promise<void> => {
    const clients = Array.from(open);
    open.clear();
    await Promise.all(clients.map((client) => client.close()));
  };
  const withWorktreeRecords = async <T>(work: () => Promise<T>): Promise<T> => {
    const lease = leaseElectronW5RecordPort();
    const release = installW5DaemonRecordStoreForTests(
      createW5DaemonRecordStore({ transport: lease.transport }),
    );
    try {
      return await work();
    } finally {
      release();
      lease.close();
    }
  };
  const sendAsAgent = async (
    request: ChatSendMessageRequest,
  ): Promise<void> => {
    const message = {
      ...request,
      ...(await buildAgentSenderRequest(
        { ...scope, chatId: 'person' },
        request.userMessageId,
        scope.projectId,
        [],
      )),
    };
    await createAgentDaemonSend(
      message,
      withoutAgentSenderFacts(message),
      new AgentChatSendAttempt(request.userMessageId),
      { commandId: `send-${request.userMessageId}` },
    )();
  };
  const sends: Record<
    Sender,
    (request: ChatSendMessageRequest) => Promise<unknown>
  > = {
    person: (request) =>
      routeChatSendToDaemon(
        { ...request, initiationSource: 'user' },
        {
          caller: () => WINDOW,
          send: (params, options) =>
            runtime.instruction('core.chat.message.send', params, options),
          findWorkerRoot,
          resolveCwd: resolveWorktreeCwd,
          approvalRevision: chatTurnApprovalRevision,
        },
      ),
    window: async (request) => {
      const answer = (await invoke(IPC_CHANNELS.chatSendMessage, {
        ...request,
        composerOwner: getWorkspaceContextService().identityGeneration(),
      })) as ChatSendMessageResult;
      if (answer.refusedSend && !answer.refusedSend.saved)
        throw new SendGivenBackError(answer.refusedSend.message);
      if (!answer.disposition)
        throw new Error(`The window's send ended as ${JSON.stringify(answer)}`);
    },
    agent: sendAsAgent,
    schedule: (request) =>
      sendAutomationRunThroughDaemon({
        request: { ...request, initiationSource: 'automation' },
        run: {
          scheduleId: 'schedule-1',
          automationName: 'Morning report',
          executionContext: 'personal',
        },
        savedApprovalMode: request.approvalMode ?? 'ask',
      }),
  };

  try {
    await own();
    await use({
      createChat: async (
        chatId,
        approvalMode,
        agent = { providerType: 'claude', model: 'sonnet' },
      ) => {
        const commandId = `create-${chatId}`;
        await runtime.instruction(
          'core.chat.create',
          {
            ...scope,
            commandId,
            action: {
              type: 'chat.create_tab',
              tabId: chatId,
              title: chatId,
              ...agent,
              approvalMode,
            },
            _meta: { idempotencyKey: commandId },
          },
          { caller: WINDOW, metadata: { idempotencyKey: commandId } },
        );
      },
      send: async (sender, chatId, approvalMode, message) => {
        await sends[sender]({
          ...scope,
          chatId,
          userMessageId: `message-${chatId}`,
          text: `Question of ${chatId}`,
          providerType: 'claude',
          model: 'sonnet',
          approvalMode,
          deferredToolsAllowed: false,
          ...message,
        }).catch(async (error: unknown) => {
          const saved = await readMainHostedChatTail({ ...scope, chatId }).then(
            (messages) =>
              JSON.stringify(messages).includes(`Question of ${chatId}`),
            (unread: unknown) => `not read: ${String(unread)}`,
          );
          process.stderr.write(
            `[send failed] ${JSON.stringify({ sender, chatId, textInChat: saved, causes: causesOf(error) })}\n`,
          );
          throw error;
        });
      },
      waiting: async (chatId) => {
        const { snapshots } = await runtime.query(
          'core.chat.queue.snapshot.get',
          {
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
          },
          { caller: WINDOW },
        );
        return snapshots
          .filter((snapshot) => snapshot.chatId === chatId)
          .flatMap(({ queue: rows }) =>
            rows.map((row) => ({
              id: row.id,
              messageId: stringOf(row.supersedesUserMessageId) ?? '',
              text: row.text,
              reason: stringOf(row.waitingReason),
              files: (row.attachmentPaths ?? []).filter(
                (path) => typeof path === 'string',
              ),
            })),
          );
      },
      remove: async (chatId, { id }) => {
        await invoke(IPC_CHANNELS.chatQueueCancel, {
          ...scope,
          chatId,
          entryId: id,
        });
      },
      stop: async (chatId) => {
        await invoke(IPC_CHANNELS.chatCancel, { ...scope, chatId });
      },
      stopNamed: async (chatId, expectedUserMessageId, { paired } = {}) => {
        const sender = paired
          ? [
              jest
                .spyOn(bridges, 'remoteBridgeIsOneWindow')
                .mockReturnValue(true),
              jest
                .spyOn(bridges, 'remoteBridgeCommitGuard')
                .mockReturnValue(() => true),
            ]
          : [];
        try {
          return (await invoke(IPC_CHANNELS.chatCancel, {
            ...scope,
            chatId,
            expectedUserMessageId,
          })) as ChatCancelResult;
        } finally {
          for (const spy of sender) spy.mockRestore();
        }
      },
      offers: async () => {
        const groups = (await invoke(
          IPC_CHANNELS.listUsageLimitedIdleSessions,
          {},
        )) as ListUsageLimitedIdleSessionsResponse;
        return groups.flatMap(({ sessions }) =>
          sessions.flatMap((session) =>
            session.kind === 'chat' ? [session.chatId] : [],
          ),
        );
      },
      resume: async (chatId) =>
        (await invoke(IPC_CHANNELS.resumeUsageLimitedChats, {
          targets: [{ ...scope, chatId }],
        })) as ResumeUsageLimitedChatsResponse,
      messages: (chatId) => readMainHostedChatTail({ ...scope, chatId }),
      payer,
      payWithCredits: async (chatId) => {
        const commandId = `pay-${chatId}`;
        await runtime.instruction(
          'core.chat.update',
          {
            ...scope,
            commandId,
            action: {
              type: 'chat.patch_tab_settings',
              tabId: chatId,
              patch: {
                subscriptionBillingOverride: false,
                aiCreditsRouting: {
                  active: true,
                  scope: 'persistent',
                  activatedAt: Date.now(),
                },
              },
            },
            _meta: { idempotencyKey: commandId },
          },
          { caller: WINDOW, metadata: { idempotencyKey: commandId } },
        );
      },
      createWorktree: async () => {
        const client = await workspaceMainSession(
          'electron-main:worktree-create',
          ['core.worktree.write'],
        )();
        const { worktreeId, setupPhase } = await client.instruction(
          'core.worktree.create',
          {
            workspaceId: SCOPE.projectId,
            revision: CORE_WORKTREE_CREATE_SCHEMA_REVISION,
            setup: 'deferred',
            _meta: { idempotencyKey: randomUUID() },
          },
        );
        if (worktreeId === undefined || setupPhase !== 'git-pending')
          throw new Error('The worktree was not left to be set up');
        scope = { ...SCOPE, worktreeId };
        return worktreeId;
      },
      openWorktree: (worktreeId) => {
        scope = { ...SCOPE, worktreeId };
      },
      repairWorktree: async () => {
        const release = registerDesktopDaemonWorktreeRepairRoute(
          () => undefined,
        );
        try {
          const { branchName } = await service.worktree(scope.worktreeId);
          await repairWorktreeOnDaemon({
            workspaceId: scope.projectId,
            worktreeId: scope.worktreeId,
            branchName,
          });
        } finally {
          release();
        }
      },
      archiveWorktree: async ({ gitRunsApart } = {}) => {
        __setLinuxWriterInspectorForTests((input) =>
          Promise.resolve(
            gitRunsApart
              ? { ok: true, writers: [], owners: [] }
              : inspectLinuxWritersSync(input, {
                  readFile: (path) => readFileSync(path, 'utf8'),
                  readlink: (path) => readlinkSync(path),
                  readdir: (path) => readdirSync(path),
                }),
          ),
        );
        try {
          await withWorktreeRecords(() =>
            archiveWorktree({
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
              source: 'single_repo',
              expectedKind: 'single-repo',
              lockAfterArchive: true,
            }),
          );
        } finally {
          __setLinuxWriterInspectorForTests(undefined);
        }
      },
      restoreWorktree: async (archivedId) => {
        const { restoredWorktreeId } = await withWorktreeRecords(() =>
          restoreArchivedContainer(SCOPE.projectId, archivedId),
        );
        if (restoredWorktreeId === undefined)
          throw new Error('No worktree was restored');
        scope = { ...SCOPE, worktreeId: restoredWorktreeId };
        return restoredWorktreeId;
      },
      archive: async () => {
        const folder = join(
          dataRoot,
          'workspaces',
          scope.projectId,
          'archived-containers',
          scope.worktreeId,
        );
        await mkdir(folder, { recursive: true });
        await createChatScopeRoute().withFence(
          scope,
          'service',
          async (hold) => {
            const key = randomUUID();
            await withArchiveCaptureReservation(folder, key, () =>
              hold.captureArchivedContainer(
                scope.projectId,
                scope.worktreeId,
                key,
              ),
            );
          },
        );
        await createChatScopeRoute().wipe(scope);
        await writeFile(
          join(folder, 'container.json'),
          JSON.stringify({
            version: 3,
            id: scope.worktreeId,
            projectId: scope.projectId,
            kind: 'worktree',
            expiresAt: '2099-01-01T00:00:00.000Z',
          }),
        );
      },
      restore: (chatIds) =>
        createChatScopeRoute().importArchivedContainer(
          scope,
          scope.worktreeId,
          { chats: chatIds.map((chatId) => ({ chatId })), archives: [] },
        ),
      reconnect: own,
      quit: async () => {
        await destroyAllSessions({ recordInterrupted: true });
        await connections.dispose();
        await vanish();
      },
      vanish,
    });
  } finally {
    serveAgentSends(undefined);
    setDesktopCanopyRuntime(null);
    await runtime.shutdown();
    await connections.dispose();
    await vanish();
    releaseRows();
    releaseOperations();
    for (const spy of spies) spy.mockRestore();
  }
}
