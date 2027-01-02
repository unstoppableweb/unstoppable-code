import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createCanopyClientLease } from '@canopy/core-client';
import { connectCanopyClient } from '@canopy/core-client/node';
import { canopyPermissionDeniedError } from '@canopy/core-runtime/runtime/errors';
import {
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
} from '@canopy/core-transport';
import {
  IPC_CHANNELS,
  type PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  CORE_MUTATION_FENCE_PUBLISH_SCHEMA_REVISION,
  isWorkerAgentHostWithdrawal,
  isWorkerPipelineHostWithdrawal,
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type CanopyCallerDescriptor,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import { SCOPE, type Daemon } from './queued-messages-daemon';

export interface App {
  createChat(chatId: string): Promise<void>;
  press(chatId: string, messageId: string, text: string): Promise<unknown>;
  handOver: (messageId: string, forward: () => unknown) => unknown;
  stop(chatId: string, messageId?: string): Promise<unknown>;
  stopFromPairedDevice(chatId: string, messageId: string): Promise<unknown>;
  pressFromUnknownSender(chatId: string, messageId: string): Promise<unknown>;
  closeWindow(): void;
  changeAccount(): () => void;
  messages(chatId: string): Promise<readonly PersistedChatMessage[]>;
  close(): Promise<void>;
}

const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

const PAIRED_DEVICE: CanopyCallerDescriptor = {
  principalId: 'remote-device:queued-messages-phone',
  clientInstanceId: 'remote-bridge:2',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};
const WINDOW_ID = 1;
const PAIRED_DEVICE_ID = 2;
const UNKNOWN_SENDER_ID = 3;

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

export async function openApp(daemon: Daemon): Promise<App> {
  const { ipcMain } = await import('electron');
  const { getWorkspaceContextService } =
    await import('../../lib/workspace-context-service');
  const access = await import('../../canopy-runtime/electron-daemon-access');
  const { ELECTRON_DAEMON_DEFINITIONS } =
    await import('../../canopy-runtime/electron-daemon-host');
  const { ELECTRON_DAEMON_OWNER_DEFINITIONS } =
    await import('../../canopy-runtime/electron-daemon-owner');
  const { createElectronDaemonConnectionService } =
    await import('../../canopy-runtime/electron-daemon-connection');
  const { createDesktopRuntime, installDesktopAgentSessionRuntime } =
    await import('../../canopy-runtime/desktop-runtime');
  const { setDesktopCanopyRuntime } =
    await import('../../canopy-runtime/desktop-runtime-access');
  const { readMainHostedChatTail } =
    await import('../../services/main-hosted-host-chat');
  const { installDesktopWorktreeRowSource } = await import('../../lib/paths');
  const { registerWorkspaceTypes } =
    await import('../../lib/workspace-registry');
  const bridges = await import('../../remote-control/host/bridge-window');
  const { registerChatHandlers } = await import('../../ipc/chat');
  const { authorityId, dataRoot, dataRootHash, ownerSecret } = daemon;
  const open = new Set<{ close(): Promise<void> }>();
  const endpoint = async (): Promise<
    Parameters<typeof connectCanopyClient>[0]['endpoint']
  > => {
    const { path, tokenRef } = daemon.endpoint();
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
          clientName: 'queued-messages-app',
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
  const own = async (): Promise<() => Promise<void>> => {
    const owner = await connectCanopyClient({
      endpoint: await endpoint(),
      clientName: 'queued-messages-owner',
      clientVersion: '0',
      definitions: ELECTRON_DAEMON_OWNER_DEFINITIONS,
      ownerProof: (connectionId) =>
        createCanopyOwnerProof(ownerSecret, connectionId, dataRootHash),
    });
    open.add(owner);
    const lease = createCanopyClientLease({
      client: owner,
      attach: () => Promise.reject(new Error('The stand-in app is gone.')),
      identity: {
        clientInstanceId: 'electron-main:owner',
        interfaceKind: 'desktop',
        label: 'Queued messages',
      },
      renewalIntervalMs: 15_000,
      presence: () => ({ interactive: false, foreground: false }),
    });
    await lease.acquire();
    await owner.openStream(
      'core.mutationFence.activity',
      {},
      { onFrame: () => undefined },
    );
    await owner.instruction('core.mutationFence.publish', {
      kind: 'snapshot',
      epoch: 1,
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
    return () => lease.release('normal_shutdown');
  };

  const handlers = new Map<string, unknown>();
  let windowClosed = false;
  const spies: { mockRestore(): void }[] = [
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
  ];
  spies.push(
    jest
      .spyOn(bridges, 'remoteBridgeCommitGuard')
      .mockImplementation(({ id }) =>
        id === PAIRED_DEVICE_ID ? (): boolean => true : undefined,
      ),
  );
  registerWorkspaceTypes(new Map([[SCOPE.projectId, 'single-repo']]));
  const releaseRows = installDesktopWorktreeRowSource();
  const runtime = createDesktopRuntime({ getChatStatePort: () => null });
  setDesktopCanopyRuntime(runtime);
  await installDesktopAgentSessionRuntime();
  const watched = new Proxy(runtime, {
    get(target, key): unknown {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...given: unknown[]): unknown => {
        const forward = (): unknown => Reflect.apply(value, target, given);
        return key === 'instruction' && given[0] === 'core.chat.message.send'
          ? app.handOver(
              String(Reflect.get(Object(given[1]), 'messageId')),
              forward,
            )
          : forward();
      };
    },
  });
  registerChatHandlers(
    { getMainWindow: () => null, getAppAdvisorWindow: () => null } as never,
    {
      dispatcher: watched,
      resolveCaller: ({ sender: { id } }: { sender: { id: number } }) => {
        if (id === PAIRED_DEVICE_ID) return PAIRED_DEVICE;
        if (id !== WINDOW_ID || windowClosed)
          throw canopyPermissionDeniedError('Untrusted desktop IPC sender.');
        return WINDOW;
      },
    } as never,
  );

  const invoke = async (
    channel: string,
    request: object,
    senderId = WINDOW_ID,
  ): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (typeof handler !== 'function')
      throw new Error(`${channel} is not registered`);
    const answer: unknown = await Reflect.apply(handler, undefined, [
      { sender: { id: senderId }, senderFrame: null },
      request,
    ]);
    return answer;
  };
  const send = (
    chatId: string,
    userMessageId: string,
    text: string,
    senderId: number,
  ): Promise<unknown> =>
    invoke(
      IPC_CHANNELS.chatSendMessage,
      {
        ...SCOPE,
        chatId,
        userMessageId,
        text,
        providerType: 'claude',
        model: 'sonnet',
        approvalMode: 'full-access',
        deferredToolsAllowed: true,
        initiationSource: 'user',
        composerOwner: getWorkspaceContextService().identityGeneration(),
      },
      senderId,
    );
  const disown = await own();
  const app: App = {
    handOver: (_id, forward) => forward(),
    createChat: async (chatId) => {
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
            approvalMode: 'full-access',
          },
          _meta: { idempotencyKey: commandId },
        },
        { caller: WINDOW, metadata: { idempotencyKey: commandId } },
      );
    },
    press: (chatId, userMessageId, text) =>
      send(chatId, userMessageId, text, WINDOW_ID),
    pressFromUnknownSender: (chatId, userMessageId) =>
      send(chatId, userMessageId, 'message unknown', UNKNOWN_SENDER_ID),
    closeWindow: () => {
      windowClosed = true;
    },
    changeAccount: () => {
      const context = getWorkspaceContextService();
      const next = context.identityGeneration() + 1;
      const changed = jest
        .spyOn(context, 'identityGeneration')
        .mockImplementation(() => next);
      return () => changed.mockRestore();
    },
    stop: (chatId, expectedUserMessageId) =>
      invoke(IPC_CHANNELS.chatCancel, {
        ...SCOPE,
        chatId,
        ...(expectedUserMessageId && { expectedUserMessageId }),
      }),
    stopFromPairedDevice: (chatId, expectedUserMessageId) =>
      invoke(
        IPC_CHANNELS.chatCancel,
        { ...SCOPE, chatId, expectedUserMessageId },
        PAIRED_DEVICE_ID,
      ),
    messages: (chatId) => readMainHostedChatTail({ ...SCOPE, chatId }),
    close: async () => {
      await disown();
      setDesktopCanopyRuntime(null);
      await runtime.shutdown();
      await connections.dispose();
      await Promise.all(Array.from(open, (client) => client.close()));
      releaseRows();
      for (const spy of spies) spy.mockRestore();
    },
  };
  return app;
}
