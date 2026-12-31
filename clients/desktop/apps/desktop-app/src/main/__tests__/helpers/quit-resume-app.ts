import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import {
  IPC_CHANNELS,
  type ChatSendMessageRequest,
  type ListUsageLimitedIdleSessionsResponse,
  type PersistedChatMessage,
  type ResumeUsageLimitedChatsResponse,
} from '@canopy/desktop-shared/types';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import {
  CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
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
import { SCOPE, type Service } from './quit-resume-service';

export type Sender = 'person' | 'agent' | 'schedule';

export interface App {
  createChat(chatId: string, mode: ApprovalMode): Promise<void>;
  send(sender: Sender, chatId: string, mode: ApprovalMode): Promise<void>;
  stop(chatId: string): Promise<void>;
  offers(): Promise<readonly string[]>;
  resume(chatId: string): Promise<ResumeUsageLimitedChatsResponse>;
  messages(chatId: string): Promise<readonly PersistedChatMessage[]>;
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

function answerService(
  request: WorkerAgentHostActionRequest,
): WorkerAgentHostResult {
  switch (request.kind) {
    case 'owner.turnCredential.attest':
      return {
        status: 'turnCredential.attested',
        attestation: {
          attestationId: randomUUID(),
          binding: request.binding,
          profile: 'default',
          claudeRouting: {
            route: 'native_subscription',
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

export async function runApp(
  service: Service,
  use: (app: App) => Promise<void>,
): Promise<void> {
  await jest.isolateModulesAsync(() => openApp(service, use));
}

async function openApp(
  service: Service,
  use: (app: App) => Promise<void>,
): Promise<void> {
  const { ipcMain } = await import('electron');
  const access = await import('../../canopy-runtime/electron-daemon-access');
  const { ELECTRON_DAEMON_DEFINITIONS } =
    await import('../../canopy-runtime/electron-daemon-host');
  const { ELECTRON_DAEMON_OWNER_DEFINITIONS } =
    await import('../../canopy-runtime/electron-daemon-owner');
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
        return client;
      },
      onLeaseActive: () => {
        for (const listener of Array.from(leaseListeners)) listener();
      },
    });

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
              { requestId, result: answerService(request) },
              { metadata: {} },
            )
            .catch(() => undefined);
        },
      },
    );
  };

  const handlers = new Map<string, unknown>();
  const spies = [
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
  const runtime = createDesktopRuntime({ getChatStatePort: () => null });
  setDesktopCanopyRuntime(runtime);
  registerChatHandlers(
    { getMainWindow: () => null, getAppAdvisorWindow: () => null } as never,
    { dispatcher: runtime, resolveCaller: () => WINDOW } as never,
  );
  registerUsageLimitedChatsHandlers(() => null);
  serveAgentSends(connectTrustedMainSends);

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
    agent: async (request) => {
      const message = {
        ...request,
        ...(await buildAgentSenderRequest(
          { ...SCOPE, chatId: 'person' },
          request.userMessageId,
          SCOPE.projectId,
          [],
        )),
      };
      await createAgentDaemonSend(
        message,
        withoutAgentSenderFacts(message),
        new AgentChatSendAttempt(request.userMessageId),
        { commandId: `send-${request.userMessageId}` },
      )();
    },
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
      createChat: async (chatId, approvalMode) => {
        const commandId = `create-${chatId}`;
        await runtime.instruction(
          'core.chat.create',
          {
            ...SCOPE,
            commandId,
            action: {
              type: 'chat.create_tab',
              tabId: chatId,
              title: chatId,
              providerType: 'claude',
              model: 'sonnet',
              approvalMode,
            },
            _meta: { idempotencyKey: commandId },
          },
          { caller: WINDOW, metadata: { idempotencyKey: commandId } },
        );
      },
      send: async (sender, chatId, approvalMode) => {
        await sends[sender]({
          ...SCOPE,
          chatId,
          userMessageId: `message-${chatId}`,
          text: `Question of ${chatId}`,
          providerType: 'claude',
          model: 'sonnet',
          approvalMode,
          deferredToolsAllowed: false,
        });
      },
      stop: async (chatId) => {
        await invoke(IPC_CHANNELS.chatCancel, { ...SCOPE, chatId });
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
          targets: [{ ...SCOPE, chatId }],
        })) as ResumeUsageLimitedChatsResponse,
      messages: (chatId) => readMainHostedChatTail({ ...SCOPE, chatId }),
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
    for (const spy of spies) spy.mockRestore();
  }
}
