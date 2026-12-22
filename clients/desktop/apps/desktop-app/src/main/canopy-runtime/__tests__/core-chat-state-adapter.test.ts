import {
  initialChatTurnState,
  serializeChatTurnState,
} from '@canopy/agent-transcript/turn';
import { queryRemoteControlChatState } from '../../remote-projection/chat-state-query';
import type { RemoteControlAdapterContext } from '../../remote-projection/adapter-context';
import type {
  ChatStateCommandPort,
  ChatStateSnapshot,
  ChatSendMessageRequest,
  PersistedHostQueuedMessage,
} from '@canopy/desktop-shared/types';
import { createDesktopRuntime } from '../desktop-runtime';
import * as ipcRegistration from '../../ipc/register';
import { registerWindowChatState } from '../../ipc/register-window-chat-state';
import type { DaemonChatScopeWrite as Write } from '../daemon-chat-scope-route';
import type { DaemonChatScopeImportTabs } from '../daemon-chat-scope-import-tabs-route';
import type { ChatLiveTurnRouteOptions } from '../daemon-chat-live-turns-route';
import type * as TurnCancelRoute from '../core-chat-turn-adapter';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import { drainChatStateBeforeRuntimeShutdown } from '../chat-state-shutdown';
import {
  createChatStateDurableDrain,
  createInProcessDurableDrain,
  DURABLE_DRAIN_SAFETY_GRACE_MS,
  runDurableFirstShutdown,
  type DurableDrain,
  type DurableDrainResult,
  type ShutdownLogger,
  type ShutdownStageTiming,
  type ShutdownSummaryLog,
  type TrackedDurableDrain,
} from '../../lifecycle/durable-first-shutdown';

const snapshot: ChatStateSnapshot = {
  schemaVersion: 1,
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  revision: 7,
  tabsFile: {
    version: 1,
    activeTabId: 'chat-1',
    tabs: [
      {
        id: 'chat-1',
        title: 'First',
        createdAt: '2026-09-30T00:00:00.000Z',
        messages: [],
        unread: true,
        // CAN-10126: projected as counts and flags only.
        description: 'First description',
        staleSessionDetected: {
          droppedMessageText: 'dropped secret words',
          droppedFileReferences: [
            { displayPath: 'a.ts', absolutePath: '/private/worktree/a.ts' },
          ],
        },
        pluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [],
        },
        trackedPlanId: 'plan-1',
        trackedPlanImplementation: {
          planId: 'plan-1',
          revisionNumber: 2,
          userMessageId: 'implementation',
          startedAt: '2026-08-07T12:00:00.000Z',
          outcome: 'completed',
          endedAt: '2026-08-07T12:01:00.000Z',
        },
      },
      {
        id: 'file-1',
        title: 'Source',
        kind: 'file',
        filePath: '/private/worktree/source.ts',
        createdAt: '2026-09-30T01:00:00.000Z',
        messages: [],
      },
    ],
  },
  archives: [
    {
      chatId: 'archived-1',
      title: 'Archived',
      archivedAt: '2026-09-30T02:00:00.000Z',
      createdAt: '2026-09-29T02:00:00.000Z',
      turnCount: 1,
      unread: false,
      restorable: true,
    },
  ],
  runtimeByChatId: {
    'chat-1': {
      status: 'streaming',
      queuedMessageIds: ['queued-1'],
      activeTurn: { userMessageId: 'turn-1', startedAt: 1 },
    },
  },
  queue: [
    {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      queue: [
        {
          id: 'queued-1',
          text: 'private prompt',
          attachmentPaths: ['/private/worktree/attachment.png'],
          origin: 'desktop',
          enqueuedAtMs: 7,
        },
      ],
    },
  ],
};

const caller = {
  principalId: 'test-user',
  clientInstanceId: 'test-client',
  authorityId: 'local-desktop',
  interfaceKind: 'test' as const,
  grants: ['core.chat.read' as const],
};

/*
 * These suites project main's in-process chat state port. The compiled rows
 * route chat reads to core-daemon (CAN-6995), so each runtime pins the
 * in-process read route its projection runs on.
 */
const IN_PROCESS_CHAT_READS = {
  route: (): 'in_process' => 'in_process',
};

function createPort(): ChatStateCommandPort {
  return {
    getState: jest.fn().mockResolvedValue(snapshot),
    getTranscriptPage: jest.fn(),
    searchTranscript: jest.fn(),
    readVisual: jest.fn(),
    readToolOutput: jest.fn(),
    command: jest.fn(),
    subscribe: jest.fn().mockReturnValue(() => undefined),
  };
}

describe('core chat state read adapter', () => {
  it.each([false, true])(
    'keeps registered and Portal reads equivalent with durable turn present=%s',
    async (withTurn) => {
      const source = structuredClone(snapshot);
      if (withTurn)
        source.runtimeByChatId['chat-1'].turn = serializeChatTurnState(
          initialChatTurnState(),
        );
      const port = createPort();
      port.getState = jest.fn().mockResolvedValue(source);
      const runtime = createDesktopRuntime({
        chatStateReadRoute: IN_PROCESS_CHAT_READS,
        getChatStatePort: () => port,
      });
      const context: RemoteControlAdapterContext = {
        sessionId: 'turn-query-session',
        getWindow: () => null,
        enqueueEvent: jest.fn(),
        complete: jest.fn(),
        fail: jest.fn(),
      };
      try {
        const params = {
          scope: {
            workspaceId: source.projectId,
            worktreeId: source.worktreeId,
          },
        };
        const registered = await runtime.query(
          'core.chat.snapshot.get',
          params,
          { caller },
        );
        const legacy = await runtime.queryChatStateForLegacyIpc(params, {
          caller,
        });
        const portal = await queryRemoteControlChatState(context, {
          projectId: source.projectId,
          worktreeId: source.worktreeId,
        });
        expect(registered).toEqual(legacy.canonicalResult);
        expect(registered.tabs.items[0]?.trackedPlanImplementation).toEqual(
          source.tabsFile.tabs[0]?.trackedPlanImplementation,
        );
        expect(portal).toEqual(legacy.legacyResult);
        expect(portal).toBe(source);
        expect(registered.runtimeByChatId['chat-1']).toEqual({
          status: 'streaming',
          queuedMessageIds: ['queued-1'],
          queuedInputs: [],
          evidence: {
            hasError: false,
            interrupted: false,
            hasActiveTurn: true,
            canSteer: false,
          },
        });
        expect(portal.runtimeByChatId['chat-1'].turn).toEqual(
          source.runtimeByChatId['chat-1'].turn,
        );
      } finally {
        await runtime.shutdown();
      }
    },
  );

  it('projects custom names for live and archived chats without changing older title fallbacks', async () => {
    const port = createPort();
    jest.spyOn(port, 'getState').mockResolvedValue({
      ...snapshot,
      tabsFile: {
        ...snapshot.tabsFile,
        tabs: snapshot.tabsFile.tabs.map((tab) =>
          tab.id === 'chat-1' ? { ...tab, customTitle: 'My chat' } : tab,
        ),
      },
      archives: snapshot.archives.map((archive) => ({
        ...archive,
        customTitle: 'My archived chat',
      })),
    });
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });
    try {
      const result = await runtime.query(
        'core.chat.snapshot.get',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
        },
        { caller },
      );
      expect(result.tabs.items.map((tab) => tab.title)).toEqual([
        'My chat',
        'Source',
      ]);
      expect(result.archives[0]?.title).toBe('My archived chat');
      const list = await runtime.query(
        'core.chat.list',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
        },
        { caller },
      );
      expect(list.items.map((tab) => tab.title)).toEqual([
        'My chat',
        'My archived chat',
      ]);
    } finally {
      await runtime.shutdown();
    }
  });

  it('keeps dispatched legacy reads available while chat state drains on quit', async () => {
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: createPort,
    });
    let finishDrain: (() => void) | undefined;
    const drain = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finishDrain = resolve;
        }),
    );
    const shutdown = drainChatStateBeforeRuntimeShutdown(drain, () =>
      runtime.shutdown(),
    );
    await Promise.resolve();
    expect(drain).toHaveBeenCalledTimes(1);
    await expect(
      runtime.queryChatStateForLegacyIpc(
        { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
        { caller },
      ),
    ).resolves.toMatchObject({ canonicalResult: { revision: 7 } });
    finishDrain?.();
    await shutdown;
    await expect(
      runtime.queryChatStateForLegacyIpc(
        { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
        { caller },
      ),
    ).rejects.toThrow();
  });

  it('returns an exact legacy snapshot alongside a path-free canonical projection', async () => {
    const port = createPort();
    const getStateSpy = jest.spyOn(port, 'getState');
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });
    const result = await runtime.queryChatStateForLegacyIpc(
      { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
      { caller },
    );
    expect(result.legacyResult).toBe(snapshot);
    expect(result.canonicalResult).toMatchObject({
      revision: 7,
      tabs: {
        activeTabId: 'chat-1',
        items: [{ chatId: 'chat-1' }, { chatId: 'file-1' }],
      },
      queue: [{ chatId: 'chat-1', entries: [{ id: 'queued-1' }] }],
    });
    expect(JSON.stringify(result.canonicalResult)).not.toContain('/private/');
    // CAN-10126: chat row facts and runtime evidence, never the dropped text.
    // CAN-10128: and the stored message count agent creation reads.
    expect(result.canonicalResult.tabs.items.map((tab) => tab.facts)).toEqual([
      {
        messageCount: 0,
        turnOutcomes: [],
        // CAN-10128: no input ledger yet, so no watcher evidence.
        watcherInputs: { start: null, rows: [], truncated: false },
        description: 'First description',
        hasPluginSelections: false,
        staleSession: {
          droppedMessageLength: 20,
          droppedFileReferenceCount: 1,
        },
      },
      undefined,
    ]);
    expect(result.canonicalResult.runtimeByChatId['chat-1']?.evidence).toEqual({
      hasError: false,
      interrupted: false,
      hasActiveTurn: true,
      canSteer: false,
    });
    expect(JSON.stringify(result.canonicalResult)).not.toContain(
      'dropped secret',
    );
    // The web core's queued text, ids and state version (CAN-6509) are
    // optional: the desktop core leaves them out.
    expect(result.canonicalResult.queue).toEqual([
      {
        chatId: 'chat-1',
        entries: [
          { id: 'queued-1', origin: 'desktop', enqueuedAtMs: 7, revision: 1 },
        ],
      },
    ]);
    expect(getStateSpy).toHaveBeenCalledWith({
      projectId: 'project-1',
      worktreeId: 'worktree-1',
    });
    await runtime.shutdown();
  });

  it('filters the snapshot while keeping its revision envelope and pages the tab list', async () => {
    const port = createPort();
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });
    const filtered = await runtime.query(
      'core.chat.snapshot.get',
      {
        scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
        chatId: 'chat-1',
      },
      { caller },
    );
    expect(filtered.revision).toBe(7);
    expect(filtered.tabs.items.map((item) => item.chatId)).toEqual(['chat-1']);
    const first = await runtime.query(
      'core.chat.list',
      {
        scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
        pageSize: 1,
      },
      { caller },
    );
    expect(first.items[0]).toMatchObject({
      chatId: 'chat-1',
      state: 'running',
      revision: 7,
    });
    expect(first.items[0]).not.toHaveProperty('updatedAt');
    expect(first.nextCursor).toBe('7:1');
    const second = await runtime.query(
      'core.chat.list',
      {
        scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
        pageSize: 1,
        cursor: first.nextCursor ?? undefined,
      },
      { caller },
    );
    expect(second.items).toMatchObject([
      { chatId: 'archived-1', state: 'archived' },
    ]);
    expect(second.nextCursor).toBeNull();
    for (const cursor of ['7:', ':0', '7:1.5', '7:NaN', '07:1']) {
      await expect(
        runtime.query(
          'core.chat.list',
          {
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            cursor,
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    }
    await expect(
      runtime.query(
        'core.chat.list',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          cursor: '6:1',
        },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'conflict' },
    });
    await runtime.shutdown();
  });

  it('filters evidenced internal runtime ids from portable snapshots without mutating state', async () => {
    const sourceSnapshot = structuredClone(snapshot);
    const target = {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
    };
    const queuedMessage = (
      id: string,
      request: Pick<
        ChatSendMessageRequest,
        'internalRow' | 'managedDelegationDeliveryId'
      >,
    ): PersistedHostQueuedMessage => ({
      id,
      request: { ...target, userMessageId: id, text: id, ...request },
      origin: 'desktop',
      enqueuedAtMs: 1,
    });
    sourceSnapshot.runtimeByChatId['chat-1'] = {
      status: 'streaming',
      queuedMessageIds: [
        'internal-row',
        'legacy-row',
        'visible-row',
        'unknown-row',
      ],
      queuedMessages: [
        queuedMessage('internal-row', {
          managedDelegationDeliveryId: 'internal-row',
          internalRow: {
            kind: 'delegation-request',
            delegationId: 'delegate-1',
            displayLine: 'Waiting for parent input',
          },
        }),
        queuedMessage('legacy-row', {
          managedDelegationDeliveryId: 'legacy-delivery',
        }),
        queuedMessage('visible-row', {}),
      ],
    };
    const port = createPort();
    jest.spyOn(port, 'getState').mockResolvedValue(sourceSnapshot);
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });

    const projected = await runtime.query(
      'core.chat.snapshot.get',
      {
        scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
        chatId: 'chat-1',
      },
      { caller },
    );

    expect(projected.runtimeByChatId['chat-1']?.queuedMessageIds).toEqual([
      'visible-row',
      'unknown-row',
    ]);
    // CAN-10128: App Advisor chat watchers match queued inputs by user
    // message id, internal requests left out, as the daemon sends them.
    expect(projected.runtimeByChatId['chat-1']?.queuedInputs).toEqual([
      { queueId: 'visible-row', inputId: 'visible-row' },
    ]);
    expect(sourceSnapshot.runtimeByChatId['chat-1']?.queuedMessageIds).toEqual([
      'internal-row',
      'legacy-row',
      'visible-row',
      'unknown-row',
    ]);
    await runtime.shutdown();
  });

  it('keeps legacy-valid long titles and date-only timestamps readable', async () => {
    const legacy = structuredClone(snapshot);
    const longTitle = 'x'.repeat(513);
    legacy.tabsFile.tabs[0].title = longTitle;
    legacy.tabsFile.tabs[0].createdAt = '2026-09-05';
    legacy.archives[0].title = longTitle;
    legacy.archives[0].createdAt = '2026-09-04';
    legacy.archives[0].archivedAt = '2026-09-05';
    const port = createPort();
    port.getState = jest.fn().mockResolvedValue(legacy);
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });
    const read = await runtime.queryChatStateForLegacyIpc(
      { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
      { caller },
    );
    expect(read.legacyResult).toBe(legacy);
    expect(read.canonicalResult.tabs.items[0]).toMatchObject({
      title: longTitle,
      createdAt: '2026-09-05',
    });
    const list = await runtime.query(
      'core.chat.list',
      { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
      { caller },
    );
    expect(list.items.map((item) => item.title)).toEqual([
      longTitle,
      longTitle,
    ]);
    await runtime.shutdown();
  });

  it('refuses revision 2 of a snapshot before reading the local port (CAN-6509)', async () => {
    const port = createPort();
    const getStateSpy = jest.spyOn(port, 'getState');
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });
    await expect(
      runtime.query(
        'core.chat.snapshot.get',
        {
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          revision: 2,
        },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { unsupported: ['revision'], reason: 'unserved' },
      },
    });
    expect(getStateSpy).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  it('rejects an explicit foreign target before reading the local port', async () => {
    const port = createPort();
    const getStateSpy = jest.spyOn(port, 'getState');
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });
    await expect(
      runtime.query(
        'core.chat.snapshot.get',
        {
          scope: {
            workspaceId: 'project-1',
            worktreeId: 'worktree-1',
            targetId: 'remote-target',
          },
        },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    expect(getStateSpy).not.toHaveBeenCalled();
    await runtime.shutdown();
  });
});

describe('feature readers through core.chat.snapshot.get (CAN-9138)', () => {
  const featureSnapshot: ChatStateSnapshot = {
    ...snapshot,
    tabsFile: {
      ...snapshot.tabsFile,
      tabs: [
        {
          ...snapshot.tabsFile.tabs[0],
          customTitle: 'Renamed',
          readOnly: true,
        },
        snapshot.tabsFile.tabs[1],
      ],
    },
    archives: [
      {
        ...snapshot.archives[0],
        customTitle: 'Kept',
        description: 'Older work',
        providerType: 'ollama',
        model: 'local-model',
      },
      {
        ...snapshot.archives[0],
        chatId: 'archived-2',
        title: 'Second archived',
      },
    ],
  };

  let restore: Array<() => void> = [];

  afterEach(async () => {
    for (const undo of restore) undo();
    restore = [];
    const access = await import('../desktop-runtime-access');
    access.setDesktopCanopyRuntime(null);
  });

  async function installRuntime(
    port: ChatStateCommandPort,
  ): Promise<ReturnType<typeof createDesktopRuntime>> {
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });
    const access = await import('../desktop-runtime-access');
    access.setDesktopCanopyRuntime(runtime);
    return runtime;
  }

  async function chatStateServiceUnavailable(): Promise<jest.SpyInstance> {
    const service = await import('../../services/chat-state-service');
    const spy = jest
      .spyOn(service, 'getChatStateService')
      .mockImplementation(() => {
        throw new Error('No chat state service is composed.');
      });
    restore.push(() => spy.mockRestore());
    return spy;
  }

  it('projects stored titles, the read-only flag and archive details', async () => {
    const port = createPort();
    port.getState = jest.fn().mockResolvedValue(featureSnapshot);
    const runtime = createDesktopRuntime({
      chatStateReadRoute: IN_PROCESS_CHAT_READS,
      getChatStatePort: () => port,
    });
    const result = await runtime.query(
      'core.chat.snapshot.get',
      { scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' } },
      { caller },
    );
    expect(result.tabs.items[0]).toMatchObject({
      chatId: 'chat-1',
      title: 'Renamed',
      storedTitle: 'First',
      readOnly: true,
    });
    expect(result.tabs.items[1]).not.toHaveProperty('readOnly');
    expect(result.archives[0]).toMatchObject({
      title: 'Kept',
      storedTitle: 'Archived',
      customTitle: 'Kept',
      description: 'Older work',
      providerId: 'ollama',
      modelId: 'local-model',
    });
    expect(result.archives[1]).not.toHaveProperty('customTitle');
    await runtime.shutdown();
  });

  it('serves the advisor and auto-delete reads without the chat state service', async () => {
    const port = createPort();
    const getState = jest.fn().mockResolvedValue(featureSnapshot);
    port.getState = getState;
    const runtime = await installRuntime(port);
    const service = await chatStateServiceUnavailable();
    const { mainAdvisorChatReadHost } =
      await import('../../app-advisor/advisor-chat-read-host');
    const { mainAdvisorSharingActionHost } =
      await import('../../app-advisor/advisor-sharing-actions-host');
    const { desktopChatReader, readChatTabRow } =
      await import('../../lib/chat-snapshot-reader');

    const reads = mainAdvisorChatReadHost({
      chatId: 'advisor-chat',
      readUiState: () => Promise.resolve(null),
    });
    await expect(
      reads.listArchives('project-1', 'worktree-1'),
    ).resolves.toEqual([
      {
        chatId: 'archived-1',
        title: 'Archived',
        customTitle: 'Kept',
        description: 'Older work',
        providerType: 'ollama',
        model: 'local-model',
        turnCount: 1,
        archivedAt: '2026-09-30T02:00:00.000Z',
        createdAt: '2026-09-29T02:00:00.000Z',
        restorable: true,
        unread: false,
      },
      {
        chatId: 'archived-2',
        title: 'Second archived',
        turnCount: 1,
        archivedAt: '2026-09-30T02:00:00.000Z',
        createdAt: '2026-09-29T02:00:00.000Z',
        restorable: true,
        unread: false,
      },
    ]);

    const sharing = mainAdvisorSharingActionHost({
      chatId: 'advisor-chat',
      idempotencyKey: 'key-1',
      getWindow: () => null,
      readTabs: () => Promise.resolve(null),
      requestUserAnswers: jest.fn(),
    });
    const target = { projectId: 'project-1', worktreeId: 'worktree-1' };
    await expect(
      sharing.readChat({ ...target, chatId: 'archived-1' }),
    ).resolves.toEqual({ archived: true });

    await expect(
      readChatTabRow(target, 'chat-1', desktopChatReader('test-reader')),
    ).resolves.toEqual({
      tabs: [{ id: 'chat-1', title: 'First', readOnly: true }],
    });

    expect(service).not.toHaveBeenCalled();
    expect(getState).toHaveBeenCalled();
    await runtime.shutdown();
  });

  it('fails a feature read when the snapshot read fails, with no fallback to the chat state service', async () => {
    const port = createPort();
    port.getState = jest.fn().mockRejectedValue(new Error('storage offline'));
    const runtime = await installRuntime(port);
    const service = await chatStateServiceUnavailable();
    const { mainAdvisorChatReadHost } =
      await import('../../app-advisor/advisor-chat-read-host');
    const reads = mainAdvisorChatReadHost({
      chatId: 'advisor-chat',
      readUiState: () => Promise.resolve(null),
    });
    await expect(
      reads.listArchives('project-1', 'worktree-1'),
    ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    expect(service).not.toHaveBeenCalled();
    await runtime.shutdown();
  });
});

describe('durability-ordered shutdown (CAN-9870)', () => {
  interface CapturedLogEntry {
    level: 'info' | 'warn';
    message: string;
    context: unknown;
  }

  function createShutdownLogCapture(): {
    logger: ShutdownLogger;
    entries: CapturedLogEntry[];
  } {
    const entries: CapturedLogEntry[] = [];
    return {
      entries,
      logger: {
        info: (message: string, context?: unknown): void => {
          entries.push({ level: 'info', message, context });
        },
        warn: (message: string, context?: unknown): void => {
          entries.push({ level: 'warn', message, context });
        },
      },
    };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('drains durable chat commits and delta-journal checkpoints before any non-durable stage', async () => {
    const order: string[] = [];
    let releaseCommits: (() => void) | undefined;
    let releaseJournal: (() => void) | undefined;
    let markJournalStarted: (() => void) | undefined;
    const journalStarted = new Promise<void>((resolve) => {
      markJournalStarted = resolve;
    });

    const durableDrain = createChatStateDurableDrain({
      drainChatState: async (): Promise<void> => {
        order.push('chat-commits:start');
        await new Promise<void>((resolve) => {
          releaseCommits = resolve;
        });
        order.push('chat-commits:end');
      },
      checkpointDeltaJournals: async (): Promise<void> => {
        order.push('delta-journal:start');
        markJournalStarted?.();
        await new Promise<void>((resolve) => {
          releaseJournal = resolve;
        });
        order.push('delta-journal:end');
      },
      now: (): number => Date.now(),
    });

    const forceExit = jest.fn();
    const { logger, entries } = createShutdownLogCapture();

    const shutdownPromise = runDurableFirstShutdown({
      reason: 'app-quit',
      durableDrain,
      durableBudgetMs: 5_000,
      defaultStageDeadlineMs: 1_000,
      overallCapMs: 10_000,
      forceExit,
      logger,
      now: (): number => Date.now(),
      stages: [
        {
          name: 'watchers',
          run: (): void => {
            order.push('watchers');
          },
        },
        {
          name: 'mcp-bridges',
          run: (): Promise<void> => {
            order.push('mcp-bridges');
            return Promise.resolve();
          },
        },
      ],
    });

    await Promise.resolve();
    expect(order).toEqual(['chat-commits:start']);

    releaseCommits?.();
    await journalStarted;
    expect(order).toEqual([
      'chat-commits:start',
      'chat-commits:end',
      'delta-journal:start',
    ]);

    releaseJournal?.();
    const result = await shutdownPromise;

    expect(order).toEqual([
      'chat-commits:start',
      'chat-commits:end',
      'delta-journal:start',
      'delta-journal:end',
      'watchers',
      'mcp-bridges',
    ]);
    expect(result.durableResult).toEqual({ flushed: true, remaining: 0 });
    expect(result.durableBudgetExceeded).toBe(false);
    expect(result.hitOverallCap).toBe(false);
    expect(result.forceExited).toBe(false);
    expect(forceExit).not.toHaveBeenCalled();

    const timingLogs = entries
      .filter((entry) => entry.message === '[shutdown] stage completed')
      .map((entry) => entry.context as ShutdownStageTiming);
    expect(
      timingLogs.map((entry) => [entry.stage, entry.phase, entry.hitDeadline]),
    ).toEqual([
      ['durable-drain', 'durable', false],
      ['watchers', 'non-durable', false],
      ['mcp-bridges', 'non-durable', false],
    ]);
  });

  it('enforces per-stage deadlines, skips a slow stage, and logs stage timing', async () => {
    const started: string[] = [];
    let slowAborted = false;
    let rejectSlowLater: ((error: Error) => void) | undefined;
    const forceExit = jest.fn();
    const { logger, entries } = createShutdownLogCapture();

    const shutdownPromise = runDurableFirstShutdown({
      reason: 'app-quit',
      durableDrain: {
        drain: (): Promise<DurableDrainResult> =>
          Promise.resolve({ flushed: true, remaining: 0 }),
      },
      durableBudgetMs: 2_000,
      defaultStageDeadlineMs: 250,
      overallCapMs: 5_000,
      forceExit,
      logger,
      now: (): number => Date.now(),
      stages: [
        {
          name: 'slow-indexer',
          deadlineMs: 120,
          run: async (signal): Promise<void> => {
            started.push('slow-indexer');
            signal.addEventListener('abort', () => {
              slowAborted = true;
            });
            await new Promise<void>((_resolve, reject) => {
              rejectSlowLater = reject;
            });
          },
        },
        {
          name: 'failing-cache',
          run: (): Promise<void> => {
            started.push('failing-cache');
            return Promise.reject(new Error('cache close failed'));
          },
        },
        {
          name: 'fast-watchers',
          run: async (): Promise<void> => {
            started.push('fast-watchers');
            await new Promise<void>((resolve) => setTimeout(resolve, 25));
          },
        },
      ],
    });

    await jest.advanceTimersByTimeAsync(120);
    await jest.advanceTimersByTimeAsync(25);
    const result = await shutdownPromise;

    // A rejection settling after a stage already timed out must not escape unhandled.
    rejectSlowLater?.(new Error('late rejection after timeout'));
    await Promise.resolve();

    expect(started).toEqual(['slow-indexer', 'failing-cache', 'fast-watchers']);
    expect(slowAborted).toBe(true);
    expect(forceExit).not.toHaveBeenCalled();

    const byStage = new Map(
      result.timings.map((timing) => [timing.stage, timing]),
    );
    expect(byStage.get('slow-indexer')).toMatchObject({
      stage: 'slow-indexer',
      phase: 'non-durable',
      status: 'timed_out',
      deadlineMs: 120,
      hitDeadline: true,
    });
    expect(byStage.get('slow-indexer')?.durationMs).toBeGreaterThanOrEqual(120);
    expect(byStage.get('failing-cache')).toMatchObject({
      stage: 'failing-cache',
      phase: 'non-durable',
      status: 'failed',
      hitDeadline: false,
      errorMessage: 'cache close failed',
    });
    expect(byStage.get('fast-watchers')).toMatchObject({
      stage: 'fast-watchers',
      phase: 'non-durable',
      status: 'completed',
      deadlineMs: 250,
      hitDeadline: false,
      durationMs: 25,
    });

    const timeoutLog = entries.find(
      (entry) => entry.message === '[shutdown] stage hit deadline',
    );
    expect(timeoutLog?.level).toBe('warn');
    expect(timeoutLog?.context as ShutdownStageTiming).toMatchObject({
      stage: 'slow-indexer',
      hitDeadline: true,
      deadlineMs: 120,
    });
  });

  it('reports durable flush budget exceeded with remaining counts and never silently drops it', async () => {
    const onRunnerBudgetExceeded = jest.fn();
    const onAdapterBudgetExceeded = jest.fn();
    const { logger, entries } = createShutdownLogCapture();

    const durableDrain = createChatStateDurableDrain({
      drainChatState: (): Promise<void> =>
        new Promise<void>(() => {
          // Stalled durable write under heavy fleet I/O.
        }),
      checkpointDeltaJournals: (): Promise<void> => Promise.resolve(),
      getPendingCommits: (): number => 3,
      getPendingJournalRecords: (): number => 5,
      now: (): number => Date.now(),
      onBudgetExceeded: onAdapterBudgetExceeded,
    });

    const shutdownPromise = runDurableFirstShutdown({
      reason: 'app-quit',
      durableDrain,
      durableBudgetMs: 300,
      defaultStageDeadlineMs: 200,
      overallCapMs: 2_000,
      forceExit: jest.fn(),
      logger,
      onDurableBudgetExceeded: onRunnerBudgetExceeded,
      now: (): number => Date.now(),
      stages: [
        {
          name: 'watchers',
          run: (): void => undefined,
        },
      ],
    });

    await jest.advanceTimersByTimeAsync(2_000);
    const result = await shutdownPromise;

    expect(result.durableResult).toEqual({
      flushed: false,
      remaining: 8,
      timedOut: true,
    });
    expect(result.durableInFlight).toBe(true);
    expect(result.forceExited).toBe(true);
    expect(result.durableBudgetExceeded).toBe(true);
    expect(onAdapterBudgetExceeded).toHaveBeenCalledWith(
      expect.objectContaining({
        budgetMs: 300,
        remaining: 8,
        unfinishedTargets: ['chat-commits', 'chat-delta-journal'],
      }),
    );
    expect(onRunnerBudgetExceeded).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'app-quit',
        budgetMs: 300,
        result: { flushed: false, remaining: 8, timedOut: true },
      }),
    );

    const durableWarn = entries.find(
      (entry) => entry.message === '[shutdown] durable-drain budget exceeded',
    );
    expect(durableWarn?.level).toBe('warn');
    expect(durableWarn?.context as ShutdownStageTiming).toMatchObject({
      stage: 'durable-drain',
      phase: 'durable',
      status: 'timed_out',
      hitDeadline: true,
      durableResult: { flushed: false, remaining: 8 },
    });
  });

  it('bounds a misbehaving DurableDrain implementation and reports failures without dropping remaining targets', async () => {
    const hungDrain: DurableDrain = {
      drain: (): Promise<DurableDrainResult> =>
        new Promise<DurableDrainResult>(() => {
          // Ignores budgetMs completely.
        }),
    };
    const onHungBudgetExceeded = jest.fn();
    const { logger } = createShutdownLogCapture();

    const hungPromise = runDurableFirstShutdown({
      reason: 'app-quit',
      durableDrain: hungDrain,
      durableBudgetMs: 150,
      defaultStageDeadlineMs: 100,
      overallCapMs: 1_000,
      forceExit: jest.fn(),
      logger,
      onDurableBudgetExceeded: onHungBudgetExceeded,
      now: (): number => Date.now(),
      stages: [],
    });

    // The hung drain overruns budget + grace, then the runner waits for it
    // until the 1s cap.
    await jest.advanceTimersByTimeAsync(150 + DURABLE_DRAIN_SAFETY_GRACE_MS);
    expect(onHungBudgetExceeded).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1_000);
    const hungResult = await hungPromise;
    expect(hungResult.durableResult).toEqual({
      flushed: false,
      remaining: 1,
      timedOut: true,
    });
    expect(hungResult.durableInFlight).toBe(true);
    expect(hungResult.durableBudgetExceeded).toBe(true);
    expect(onHungBudgetExceeded).toHaveBeenCalledTimes(1);

    const secondTargetDrained = jest.fn((): Promise<void> => Promise.resolve());
    const onTargetError = jest.fn();
    const partialDrain = createInProcessDurableDrain({
      targets: [
        {
          name: 'chat-commits',
          drain: (): Promise<void> => Promise.reject(new Error('ENOSPC')),
          getPendingCount: (): number => 2,
        },
        {
          name: 'chat-delta-journal',
          drain: secondTargetDrained,
        },
      ],
      now: (): number => Date.now(),
      onTargetError,
    });

    const partialResult = await partialDrain.drain(500);
    expect(secondTargetDrained).toHaveBeenCalledTimes(1);
    expect(onTargetError).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'chat-commits' }),
    );
    expect(partialResult).toEqual({
      flushed: false,
      remaining: 2,
      timedOut: false,
    });

    const fastFailEntries = createShutdownLogCapture();
    const fastFail = await runDurableFirstShutdown({
      durableDrain: partialDrain,
      durableBudgetMs: 500,
      overallCapMs: 1_000,
      forceExit: jest.fn(),
      logger: fastFailEntries.logger,
      now: (): number => Date.now(),
      stages: [],
    });
    expect(fastFail.timings[0]).toMatchObject({
      stage: 'durable-drain',
      status: 'failed',
      hitDeadline: false,
    });
    // A fast failure is a failed drain, not a budget overrun.
    expect(fastFail.durableBudgetExceeded).toBe(false);
    expect(fastFail.durableDrainFailed).toBe(true);
    expect(fastFail.durableFailedTargets).toEqual(['chat-commits']);
    expect(fastFail.durableUnsafe).toBe(true);

    // A journal checkpoint never runs after the commits it protects failed.
    const checkpointDeltaJournals = jest.fn(
      (): Promise<void> => Promise.resolve(),
    );
    const guardedDrain = createChatStateDurableDrain({
      drainChatState: (): Promise<void> =>
        Promise.reject(new Error('disk full')),
      checkpointDeltaJournals,
      now: (): number => Date.now(),
    });
    const guarded = await runDurableFirstShutdown({
      durableDrain: guardedDrain,
      durableBudgetMs: 500,
      overallCapMs: 1_000,
      forceExit: jest.fn(),
      now: (): number => Date.now(),
      stages: [],
    });
    expect(checkpointDeltaJournals).not.toHaveBeenCalled();
    expect(guarded.durableFailedTargets).toEqual(['chat-commits']);
    expect(guarded.durableAbandonedTargets).toEqual(['chat-delta-journal']);
    expect(
      fastFailEntries.entries.some(
        (entry) => entry.message === '[shutdown] durable-drain failed',
      ),
    ).toBe(true);

    const malformedDrain: DurableDrain = {
      drain: (): Promise<DurableDrainResult> =>
        Promise.resolve(JSON.parse('null')),
    };
    const malformed = await runDurableFirstShutdown({
      durableDrain: malformedDrain,
      durableBudgetMs: 500,
      overallCapMs: 1_000,
      forceExit: jest.fn(),
      now: (): number => Date.now(),
      stages: [],
    });
    expect(malformed.durableResult).toEqual({ flushed: false, remaining: 1 });
    expect(malformed.durableUnsafe).toBe(true);

    const rejectingTrackedDrain: TrackedDurableDrain = {
      drain: (): Promise<DurableDrainResult> =>
        Promise.reject(new Error('transport not connected')),
      isSettled: (): boolean => true,
      whenSettled: (): Promise<void> => Promise.resolve(),
      getFailedTargets: (): readonly string[] => [],
      getAbandonedTargets: (): readonly string[] => [],
    };
    const rejectingTracked = await runDurableFirstShutdown({
      durableDrain: rejectingTrackedDrain,
      durableBudgetMs: 500,
      overallCapMs: 1_000,
      forceExit: jest.fn(),
      now: (): number => Date.now(),
      stages: [],
    });
    expect(rejectingTracked.durableUnsafe).toBe(true);
    expect(rejectingTracked.durableResult).toEqual({
      flushed: false,
      remaining: 1,
    });
    expect(malformed.timings[0]).toMatchObject({
      status: 'failed',
      errorMessage: 'Durable drain returned a malformed result',
    });
  });

  it('treats a late timed-out result from a tracked drain as recoverable, not failed', async () => {
    let answer: ((value: DurableDrainResult) => void) | undefined;
    let settled = false;
    const lateTracked: TrackedDurableDrain = {
      drain: (): Promise<DurableDrainResult> =>
        new Promise<DurableDrainResult>((resolve) => {
          answer = resolve;
        }),
      isSettled: (): boolean => settled,
      whenSettled: (): Promise<void> => Promise.resolve(),
      getFailedTargets: (): readonly string[] => [],
      getAbandonedTargets: (): readonly string[] => [],
    };
    const shutdownPromise = runDurableFirstShutdown({
      durableDrain: lateTracked,
      durableBudgetMs: 100,
      overallCapMs: 2_000,
      forceExit: jest.fn(),
      now: (): number => Date.now(),
      stages: [],
    });
    // The safety timer fires at budget + grace; the RPC answers after it.
    await jest.advanceTimersByTimeAsync(100 + DURABLE_DRAIN_SAFETY_GRACE_MS);
    answer?.({ flushed: false, remaining: 3, timedOut: true });
    settled = true;
    const result = await shutdownPromise;
    expect(result.durableDrainFailed).toBe(false);
    expect(result.durableUnsafe).toBe(false);
    expect(result.durableResult).toEqual({ flushed: true, remaining: 0 });
  });

  it('reports a durable drain still in flight when the overall cap force-exits', async () => {
    const forceExit = jest.fn();
    const { logger, entries } = createShutdownLogCapture();
    let lateResult: ((value: DurableDrainResult) => void) | undefined;
    const result = runDurableFirstShutdown({
      durableDrain: {
        drain: (): Promise<DurableDrainResult> =>
          new Promise<DurableDrainResult>((resolve) => {
            // Still writing when the cap fires.
            lateResult = resolve;
          }),
      },
      durableBudgetMs: 100,
      overallCapMs: 100,
      forceExit,
      logger,
      now: (): number => Date.now(),
      stages: [{ name: 'watchers', run: (): void => undefined }],
    });

    // The safety timer never runs past the overall cap.
    await jest.advanceTimersByTimeAsync(100);
    const settled = await result;
    expect(settled.forceExited).toBe(true);
    expect(settled.durableInFlight).toBe(true);
    expect(forceExit).toHaveBeenCalledTimes(1);
    // Exiting with durable work in flight is not a clean exit.
    expect(forceExit).toHaveBeenCalledWith(1);
    expect(
      entries.some((entry) =>
        entry.message.includes('durable drain still in flight'),
      ),
    ).toBe(true);
    expect(
      entries.some(
        (entry) =>
          entry.message ===
          '[shutdown] durable budget leaves no time under the overall cap',
      ),
    ).toBe(true);

    // A late unflushed result is still logged with its real count.
    lateResult?.({ flushed: false, remaining: 12 });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      entries.find(
        (entry) =>
          entry.message === '[shutdown] durable drain failed after its budget',
      )?.context,
    ).toMatchObject({
      errorMessage:
        'Durable drain reported 12 unflushed item(s) after its budget',
    });
  });

  it('waits under the cap for an overrun chat write, then runs held storage stages', async () => {
    let releaseCommit: (() => void) | undefined;
    const drainChatState = jest.fn(
      (): Promise<void> =>
        new Promise<void>((resolve) => {
          releaseCommit = resolve;
        }),
    );
    const order: string[] = [];
    const { logger, entries } = createShutdownLogCapture();
    const durableDrain = createChatStateDurableDrain({
      drainChatState,
      checkpointDeltaJournals: (): Promise<void> => {
        order.push('delta-journal');
        return Promise.resolve();
      },
      now: (): number => Date.now(),
    });

    const shutdownPromise = runDurableFirstShutdown({
      durableDrain,
      durableBudgetMs: 200,
      overallCapMs: 5_000,
      forceExit: jest.fn(),
      logger,
      now: (): number => Date.now(),
      stages: [
        {
          name: 'renderer-windows',
          run: (): void => {
            order.push('renderer-windows');
          },
        },
        {
          name: 'chat-storage',
          requiresDurableSettled: true,
          run: (): void => {
            order.push('chat-storage');
          },
        },
        {
          name: 'watchers',
          run: (): void => {
            order.push('watchers');
          },
        },
      ],
    });

    await jest.advanceTimersByTimeAsync(200);
    // Budget overrun: unmarked stages proceed; only the marked storage stage
    // waits. The journal checkpoint the budget cut off has not started yet.
    expect(order).toEqual(['renderer-windows', 'watchers']);
    expect(durableDrain.isSettled()).toBe(false);

    // A repeated quit joins the active shutdown, and a second adapter drain
    // reuses the write already running.
    const joined = runDurableFirstShutdown({
      durableDrain,
      reason: 'fatal-exit',
      logger,
      stages: [],
    });
    // A fatal joiner gets its own fatal-exit result from the same run.
    // A late quit for the same drain joins as well, even with no other options.
    expect(runDurableFirstShutdown({ durableDrain, stages: [] })).toBe(
      shutdownPromise,
    );
    const secondDrain = durableDrain.drain(50);
    expect(drainChatState).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(300);
    releaseCommit?.();
    const result = await shutdownPromise;
    await secondDrain;

    // The journal checkpoint finishes under the cap before storage closes.
    expect(order).toEqual([
      'renderer-windows',
      'watchers',
      'delta-journal',
      'chat-storage',
    ]);
    expect(durableDrain.isSettled()).toBe(true);
    // The joining fatal-exit escalated the run's reason.
    expect(result.reason).toBe('fatal-exit');
    await expect(joined).resolves.toMatchObject({ reason: 'fatal-exit' });
    // Once finished, a re-fired before-quit does not tear down again.
    await expect(
      runDurableFirstShutdown({ durableDrain, stages: [] }),
    ).resolves.toMatchObject({ reason: 'fatal-exit', forceExited: false });
    expect(order).toEqual([
      'renderer-windows',
      'watchers',
      'delta-journal',
      'chat-storage',
    ]);
    expect(result.durableAbandonedTargets).toEqual([]);
    // The overrun recovered under the cap: nothing unsafe remains, and the
    // final durable result says so.
    expect(result.durableUnsafe).toBe(false);
    expect(result.durableResult).toEqual({ flushed: true, remaining: 0 });
    expect(result.timings[0]).toMatchObject({
      stage: 'durable-drain',
      status: 'timed_out',
      hitDeadline: true,
    });
    expect(result.durableInFlight).toBe(false);
    expect(result.forceExited).toBe(false);
    expect(result.summary).toMatchObject({
      stageCount: 3,
      completedStages: 3,
      skippedStages: 0,
    });
    expect(
      entries.some(
        (entry) =>
          entry.message ===
          '[shutdown] already running; joining the active shutdown',
      ),
    ).toBe(true);
    expect(
      entries.some((entry) =>
        entry.message.includes('durable drain still in flight'),
      ),
    ).toBe(false);
  });

  it('abandons a cut-off journal checkpoint too slow to fit, without holding storage', async () => {
    const storageClosed = jest.fn();
    const checkpointDeltaJournals = jest.fn(
      (): Promise<void> => Promise.resolve(),
    );
    const { logger, entries } = createShutdownLogCapture();
    const durableDrain = createChatStateDurableDrain({
      // Slow under load: finishes at 700ms, 300ms before the 1s cap.
      drainChatState: (): Promise<void> =>
        new Promise<void>((resolve) => setTimeout(resolve, 700)),
      checkpointDeltaJournals,
      now: (): number => Date.now(),
    });

    const shutdownPromise = runDurableFirstShutdown({
      durableDrain,
      durableBudgetMs: 100,
      overallCapMs: 1_000,
      forceExit: jest.fn(),
      logger,
      now: (): number => Date.now(),
      stages: [
        {
          name: 'chat-storage',
          requiresDurableSettled: true,
          run: storageClosed,
        },
      ],
    });

    await jest.advanceTimersByTimeAsync(700);
    const result = await shutdownPromise;
    // 300ms left is under the 500ms minimum start window: not started.
    expect(checkpointDeltaJournals).not.toHaveBeenCalled();
    expect(storageClosed).toHaveBeenCalledTimes(1);
    expect(result.durableInFlight).toBe(false);
    expect(result.durableAbandonedTargets).toEqual(['chat-delta-journal']);
    expect(result.durableUnsafe).toBe(true);
    expect(result.forceExited).toBe(false);
    expect(
      entries.some(
        (entry) =>
          entry.message ===
          '[shutdown] durable work abandoned: too little time left under the cap',
      ),
    ).toBe(true);
  });

  it('skips held storage stages as a cap skip when the cap arrives before the durable write', async () => {
    const storageClosed = jest.fn();
    const onTargetError = jest.fn();
    let failCommit: ((error: Error) => void) | undefined;
    const { logger, entries } = createShutdownLogCapture();

    const shutdownPromise = runDurableFirstShutdown({
      durableDrain: createChatStateDurableDrain({
        drainChatState: (): Promise<void> =>
          new Promise<void>((_resolve, reject) => {
            failCommit = reject;
          }),
        onTargetError,
        now: (): number => Date.now(),
      }),
      durableBudgetMs: 100,
      overallCapMs: 400,
      forceExit: jest.fn(),
      logger,
      now: (): number => Date.now(),
      stages: [
        {
          name: 'chat-storage',
          requiresDurableSettled: true,
          run: storageClosed,
        },
      ],
    });

    await jest.advanceTimersByTimeAsync(400);
    const result = await shutdownPromise;
    expect(storageClosed).not.toHaveBeenCalled();
    // The cap, not the durable write, ended shutdown, and the record says so.
    expect(result.timings[1]).toMatchObject({
      stage: 'chat-storage',
      status: 'skipped',
      hitDeadline: true,
    });
    expect(result.timings[1].errorMessage).toBeUndefined();
    expect(
      entries.some(
        (entry) =>
          entry.message === '[shutdown] stage skipped after overall cap',
      ),
    ).toBe(true);
    expect(result.forceExited).toBe(true);
    expect(result.durableInFlight).toBe(true);

    // A write that fails after the budget is still reported.
    failCommit?.(new Error('ENOSPC'));
    await Promise.resolve();
    await Promise.resolve();
    expect(onTargetError).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'chat-commits', afterBudget: true }),
    );
  });

  it('treats sub-millisecond durations as one millisecond, not as the default', async () => {
    const drained = jest.fn((): Promise<void> => Promise.resolve());
    const result = await runDurableFirstShutdown({
      durableDrain: createInProcessDurableDrain({
        targets: [{ name: 'chat-commits', drain: drained }],
      }),
      durableBudgetMs: 0.5,
      overallCapMs: 0.5,
      forceExit: jest.fn(),
      stages: [],
    });
    expect(drained).toHaveBeenCalledTimes(1);
    expect(result.durableBudgetMs).toBe(1);
    expect(result.overallCapMs).toBe(1);
    expect(result.durableResult).toEqual({ flushed: true, remaining: 0 });

    // Huge or infinite timings mean "no practical limit", not 1ms or default.
    const huge = await runDurableFirstShutdown({
      durableDrain: createInProcessDurableDrain({
        targets: [{ name: 'chat-commits', drain: drained }],
      }),
      durableBudgetMs: Number.POSITIVE_INFINITY,
      overallCapMs: Number.MAX_SAFE_INTEGER,
      forceExit: jest.fn(),
      stages: [{ name: 'watchers', run: (): void => undefined }],
    });
    expect(huge.overallCapMs).toBe(2_147_483_647);
    expect(huge.forceExited).toBe(false);
    expect(huge.summary.completedStages).toBe(1);
    expect(drained).toHaveBeenCalledTimes(2);

    // An unbounded budget still drains instead of timing out at once.
    const unbounded = createInProcessDurableDrain({
      targets: [{ name: 'chat-commits', drain: drained }],
    });
    await expect(unbounded.drain(Number.POSITIVE_INFINITY)).resolves.toEqual({
      flushed: true,
      remaining: 0,
    });
    expect(drained).toHaveBeenCalledTimes(3);
  });

  it('reports a cut-off target as abandoned, not in flight, when the cap leaves no time', async () => {
    const checkpointDeltaJournals = jest.fn(
      (): Promise<void> => Promise.resolve(),
    );
    const shutdownPromise = runDurableFirstShutdown({
      durableDrain: createChatStateDurableDrain({
        // Finishes just after the budget, which equals the cap.
        drainChatState: (): Promise<void> =>
          new Promise<void>((resolve) => setTimeout(resolve, 150)),
        checkpointDeltaJournals,
        now: (): number => Date.now(),
      }),
      durableBudgetMs: 100,
      overallCapMs: 100,
      forceExit: jest.fn(),
      now: (): number => Date.now(),
      stages: [],
    });
    await jest.advanceTimersByTimeAsync(150);
    const result = await shutdownPromise;
    expect(checkpointDeltaJournals).not.toHaveBeenCalled();
    expect(result.forceExited).toBe(true);
    expect(result.durableAbandonedTargets).toEqual(['chat-delta-journal']);
  });

  it('force-exits once when overall hard cap is reached after durable data has flushed', async () => {
    const forceExit = jest.fn();
    const started: string[] = [];
    const { logger, entries } = createShutdownLogCapture();

    const durableDrain = createInProcessDurableDrain({
      targets: [
        {
          name: 'chat-commits',
          drain: async (): Promise<void> => {
            await new Promise<void>((resolve) => setTimeout(resolve, 40));
          },
        },
      ],
      now: (): number => Date.now(),
    });

    const shutdownPromise = runDurableFirstShutdown({
      reason: 'app-quit',
      durableDrain,
      durableBudgetMs: 200,
      defaultStageDeadlineMs: 500,
      overallCapMs: 250,
      forceExit,
      logger,
      now: (): number => Date.now(),
      stages: [
        {
          name: 'hung-mcp-bridge',
          run: async (): Promise<void> => {
            started.push('hung-mcp-bridge');
            await new Promise<void>(() => {
              // Blocks until overall cap fires.
            });
          },
        },
        {
          name: 'unreached-watchers',
          run: (): Promise<void> => {
            started.push('unreached-watchers');
            return Promise.resolve();
          },
        },
      ],
    });

    await jest.advanceTimersByTimeAsync(250);
    const result = await shutdownPromise;

    expect(result.durableResult).toEqual({ flushed: true, remaining: 0 });
    expect(started).toEqual(['hung-mcp-bridge']);
    expect(result.hitOverallCap).toBe(true);
    expect(result.forceExited).toBe(true);
    expect(forceExit).toHaveBeenCalledTimes(1);
    expect(forceExit).toHaveBeenCalledWith(0);

    const skippedStage = result.timings.find(
      (timing) => timing.stage === 'unreached-watchers',
    );
    expect(skippedStage).toMatchObject({
      stage: 'unreached-watchers',
      phase: 'non-durable',
      status: 'skipped',
      durationMs: 0,
      hitDeadline: true,
    });

    const summaryEntry = entries.find(
      (entry) => entry.message === '[shutdown] summary',
    );
    expect(summaryEntry?.level).toBe('warn');
    expect(summaryEntry?.context as ShutdownSummaryLog).toMatchObject({
      reason: 'app-quit',
      hitOverallCap: true,
      forceExited: true,
      durableResult: { flushed: true, remaining: 0 },
      durableInFlight: false,
      stageCount: 2,
      completedStages: 0,
      timedOutStages: 1,
      skippedStages: 1,
      failedStages: 0,
    });
  });
});

describe('CAN-9199 S32a: core.chat.turn.cancel daemon route', () => {
  type RouteModule = typeof TurnCancelRoute;
  type TurnCancelHandler = ReturnType<RouteModule['routeChatTurnCancel']>;
  type TurnCancelParams = Parameters<TurnCancelHandler>[0];
  type TurnCancelContext = Parameters<TurnCancelHandler>[1];
  type TurnCancelResult = Awaited<ReturnType<TurnCancelHandler>>;
  type DaemonSide = NonNullable<
    NonNullable<Parameters<RouteModule['routeChatTurnCancel']>[1]>['daemon']
  >;

  const summary = (state: TurnCancelResult['state']): TurnCancelResult => ({
    chatId: 'chat-1',
    workspaceId: 'project-1',
    worktreeId: 'worktree-1',
    title: 'First',
    state,
    revision: 7,
    createdAt: '2026-09-30T00:00:00.000Z',
    updatedAt: '2026-09-30T00:00:00.000Z',
  });
  const params: TurnCancelParams = {
    chatId: 'chat-1',
    turnId: 'msg-1',
    reason: 'user',
  };
  const context: TurnCancelContext = {
    requestId: 'req-s32a',
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:7',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.chat.write'],
    },
    metadata: {
      idempotencyKey: 'ignored-key',
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    },
    signal: new AbortController().signal,
  };

  interface Harness {
    settle(
      sent?: TurnCancelParams,
    ): Promise<{ result?: TurnCancelResult; error?: unknown }>;
    inProcess: jest.Mock;
    runsInProcess: jest.Mock;
    daemonCalls: unknown[][];
  }

  async function harness(options: {
    route?: 'daemon' | 'in_process';
    platform?: 'darwin' | 'linux' | 'win32' | null;
    /** One answer for every check, or one per check in order (last repeats). */
    runsInProcess?: boolean | readonly boolean[];
    refusal?: { reached: boolean; payload: CanopyErrorPayload };
    caller?: TurnCancelContext['caller'];
  }): Promise<Harness> {
    const route = await import('../core-chat-turn-adapter');
    const { CanopyClientError } = await import('@canopy/core-client');
    const inProcess = jest.fn(() => Promise.resolve(summary('running')));
    const answers = options.runsInProcess;
    let check = 0;
    const runsInProcess = jest.fn(() => {
      const answer: boolean | undefined =
        typeof answers === 'object'
          ? answers[Math.min(check, answers.length - 1)]
          : answers;
      check += 1;
      return Promise.resolve(answer === true);
    });
    const daemonCalls: unknown[][] = [];
    const daemon: DaemonSide = (sent, attempt, signal, metadata) => {
      daemonCalls.push([sent, signal, metadata]);
      const refusal = options.refusal;
      if (refusal?.reached !== false) attempt.markReached();
      return refusal
        ? Promise.reject(new CanopyClientError(refusal.payload))
        : Promise.resolve(summary('idle'));
    };
    const handler = route.routeChatTurnCancel(inProcess, {
      route: () => options.route ?? 'daemon',
      platform: () =>
        options.platform === undefined ? 'darwin' : options.platform,
      runsInProcess,
      daemon,
    });
    const settle = async (
      sent: TurnCancelParams = params,
    ): Promise<{ result?: TurnCancelResult; error?: unknown }> => {
      try {
        return {
          result: await handler(
            sent,
            options.caller ? { ...context, caller: options.caller } : context,
          ),
        };
      } catch (error) {
        return { error };
      }
    };
    return { settle, inProcess, daemonCalls, runsInProcess };
  }

  it('enables every platform and stays in process under the compiled route', async () => {
    const route = await import('../core-chat-turn-adapter');
    expect(route.DAEMON_CHAT_TURN_CANCEL_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    for (const platform of ['darwin', 'linux', 'win32'] as const)
      expect(
        route.resolveChatTurnCancelRoute({
          route: () => 'daemon',
          platform: () => platform,
        })(),
      ).toBe('daemon');
    expect(
      route.resolveChatTurnCancelRoute({
        route: () => 'daemon',
        platform: () => null,
      })(),
    ).toBe('in_process');

    const inProcessRoute = await harness({ route: 'in_process' });
    expect(await inProcessRoute.settle()).toEqual({
      result: summary('running'),
    });
    expect(inProcessRoute.daemonCalls).toHaveLength(0);
    expect(inProcessRoute.runsInProcess).not.toHaveBeenCalled();

    const unknownPlatform = await harness({ platform: null });
    await unknownPlatform.settle();
    expect(unknownPlatform.daemonCalls).toHaveLength(0);
  });

  it('keeps a Stop of a turn Electron main runs, and fields neither core serves, in process', async () => {
    const running = await harness({ runsInProcess: true });
    expect(await running.settle()).toEqual({ result: summary('running') });
    expect(running.runsInProcess).toHaveBeenCalledWith('chat-1', 'msg-1');
    expect(running.daemonCalls).toHaveLength(0);

    const unserved = await harness({});
    await unserved.settle({ ...params, reason: 'superseded' });
    await unserved.settle({
      chatId: 'chat-1',
      firstMessage: 'stop',
      reason: 'user',
    });
    expect(unserved.inProcess).toHaveBeenCalledTimes(2);
    expect(unserved.daemonCalls).toHaveLength(0);
  });

  it('answers an idle Stop on the daemon with the caller trace and no idempotency key', async () => {
    const idle = await harness({});
    expect(await idle.settle()).toEqual({ result: summary('idle') });
    expect(idle.inProcess).not.toHaveBeenCalled();
    expect(idle.daemonCalls).toEqual([
      [
        params,
        context.signal,
        {
          deadlineAt: undefined,
          traceparent: context.metadata.traceparent,
          tracestate: undefined,
        },
      ],
    ]);
  });

  it('hands an action_unserved refusal back in process and keeps every other failure typed', async () => {
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    for (const requires of ['chat_scope', 'loaded_state', 'read_only_scope']) {
      const handedBack = await harness({
        refusal: {
          reached: true,
          payload: {
            kind: 'capability_unavailable',
            message: 'The daemon does not serve this chat turn cancel.',
            details: { reason: 'action_unserved', requires },
            retry: { kind: 'never' },
          },
        },
      });
      expect(await handedBack.settle()).toEqual({
        result: summary('running'),
      });
      expect(handedBack.inProcess).toHaveBeenCalledTimes(1);
    }

    const missing = await harness({
      refusal: {
        reached: true,
        payload: {
          kind: 'not_found',
          message: 'The chat was not found.',
          retry: { kind: 'never' },
        },
      },
    });
    const { error: missingError } = await missing.settle();
    expect(missingError).toBeInstanceOf(CanopyOperationError);
    expect(missingError).toMatchObject({ payload: { kind: 'not_found' } });
    expect(missing.inProcess).not.toHaveBeenCalled();

    // Another capability refusal (ownership) is not a hand-back.
    const unflipped = await harness({
      refusal: {
        reached: true,
        payload: {
          kind: 'capability_unavailable',
          message: 'Not owned.',
          details: { reason: 'ownership' },
          retry: { kind: 'never' },
        },
      },
    });
    expect((await unflipped.settle()).error).toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { reason: 'ownership' },
      },
    });
    expect(unflipped.inProcess).not.toHaveBeenCalled();

    // A daemon never reached throws typed, with no in-process retry.
    const unreachable = await harness({
      refusal: {
        reached: false,
        payload: {
          kind: 'unavailable',
          message: 'The daemon is unreachable.',
          retry: { kind: 'never' },
        },
      },
    });
    expect((await unreachable.settle()).error).toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(unreachable.inProcess).not.toHaveBeenCalled();
  });

  const providerStopRefusal = (
    liveRun: 'daemon' | 'durable',
  ): { reached: boolean; payload: CanopyErrorPayload } => ({
    reached: true,
    payload: {
      kind: 'capability_unavailable' as const,
      message: 'The daemon does not serve this chat turn cancel.',
      details: {
        reason: 'action_unserved',
        requires: 'provider_stop',
        liveRun,
      },
      retry: { kind: 'never' as const },
    },
  });

  it('refuses typed, never answering, when the daemon says the turn runs and main does not run it (D01)', async () => {
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    for (const liveRun of ['daemon', 'durable'] as const) {
      const daemonRuns = await harness({
        refusal: providerStopRefusal(liveRun),
      });
      const { result, error } = await daemonRuns.settle();
      expect(result).toBeUndefined();
      expect(error).toBeInstanceOf(CanopyOperationError);
      expect(error).toMatchObject({
        payload: {
          kind: 'capability_unavailable',
          details: {
            reason: 'provider_stop_unavailable',
            requires: 'provider_stop',
          },
          retry: { kind: 'never' },
        },
      });
      expect(daemonRuns.inProcess).not.toHaveBeenCalled();
      // Checked before the daemon call and again on the hand-back.
      expect(daemonRuns.runsInProcess).toHaveBeenCalledTimes(2);
    }

    // Main captured the turn after the first check: its Stop answers.
    const mainCaptured = await harness({
      refusal: providerStopRefusal('durable'),
      runsInProcess: [false, true],
    });
    expect(await mainCaptured.settle()).toEqual({
      result: summary('running'),
    });
    expect(mainCaptured.inProcess).toHaveBeenCalledTimes(1);
  });

  it('runs the in-process Stop when main captured the turn while the daemon answered idle (D07)', async () => {
    const captured = await harness({ runsInProcess: [false, true] });
    expect(await captured.settle()).toEqual({ result: summary('running') });
    expect(captured.daemonCalls).toHaveLength(1);
    expect(captured.inProcess).toHaveBeenCalledTimes(1);
    expect(captured.runsInProcess).toHaveBeenCalledTimes(2);

    // Nothing captured: the daemon's answer stands, nothing runs in process.
    const idle = await harness({ runsInProcess: false });
    expect(await idle.settle()).toEqual({ result: summary('idle') });
    expect(idle.inProcess).not.toHaveBeenCalled();
    expect(idle.runsInProcess).toHaveBeenCalledTimes(2);
  });

  it("routes only this computer's own callers to the daemon; Remote Control is refused typed and Portal stays in process (D02, CQ-2a Ruling 17:46)", async () => {
    const { remoteBridgeCaller } = await import('../desktop-ipc-caller');
    const bridge = await harness({
      caller: remoteBridgeCaller(
        { controllerDeviceId: 'device-1', bridgeId: 4 },
        ['core.chat.write'],
      ),
    });
    // CAN-9199 CQ-2a (Ruling 17:46 Q2): a remote device is refused typed
    // under the daemon route, never served by main's cancel.
    expect(await bridge.settle()).toMatchObject({
      error: {
        payload: {
          kind: 'capability_unavailable',
          details: { reason: 'remote_authorization_unbound' },
        },
      },
    });
    expect(bridge.daemonCalls).toHaveLength(0);
    expect(bridge.inProcess).not.toHaveBeenCalled();
    expect(bridge.runsInProcess).not.toHaveBeenCalled();

    const portal = await harness({
      caller: { ...context.caller, interfaceKind: 'portal' },
    });
    expect(await portal.settle()).toEqual({ result: summary('running') });
    expect(portal.daemonCalls).toHaveLength(0);

    // A remote device on the remote core session, another authority, an
    // unknown renderer surface, and a principal whose client instance its
    // own issuer did not mint (the shared CAN-8983 guard, M4).
    const remoteDevice = await harness({
      caller: { ...context.caller, principalId: 'remote-device:device-2' },
    });
    expect(await remoteDevice.settle()).toMatchObject({
      error: { payload: { kind: 'capability_unavailable' } },
    });
    expect(remoteDevice.daemonCalls).toHaveLength(0);
    expect(remoteDevice.inProcess).not.toHaveBeenCalled();
    for (const caller of [
      { ...context.caller, authorityId: 'remote-authority' },
      { ...context.caller, principalId: 'local-desktop-renderer:' },
      {
        ...context.caller,
        principalId: 'local-desktop-renderer:other',
        clientInstanceId: 'renderer-relay:s32a',
      },
      { ...context.caller, clientInstanceId: 'renderer-relay:s32a' },
      { ...context.caller, clientInstanceId: 's32a-mismatched' },
      {
        ...context.caller,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'electron-web-contents:7',
      },
    ]) {
      const other = await harness({ caller });
      await other.settle();
      expect(other.daemonCalls).toHaveLength(0);
      expect(other.inProcess).toHaveBeenCalledTimes(1);
    }

    // A legacy chat command (a Portal-origin or remote controller's) keeps
    // its in-process authorization even with this computer's caller.
    const { withLegacyChatMessageCommand } =
      await import('../core-chat-message-command-adapter');
    const legacy = await harness({});
    const settled = await withLegacyChatMessageCommand(
      {
        schemaVersion: 1,
        commandId: 'command-1',
        projectId: 'project-1',
        worktreeId: 'worktree-1',
        origin: 'portal',
        command: {
          type: 'chat.cancel_queued_message',
          chatId: 'chat-1',
          queuedMessageId: 'queue-1',
        },
      },
      () => legacy.settle(),
      undefined,
      { remoteController: true, canCommitSend: () => true },
    );
    expect(settled).toEqual({ result: summary('running') });
    expect(legacy.daemonCalls).toHaveLength(0);

    // The trusted renderer relay surface is this computer's own caller.
    const renderer = await harness({
      caller: {
        ...context.caller,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:s32a',
      },
    });
    expect(await renderer.settle()).toEqual({ result: summary('idle') });
    expect(renderer.daemonCalls).toHaveLength(1);
  });

  it('checks the real Stop captures and turn ownership for a turn main runs (D11)', async () => {
    const captureForChat = jest.fn(
      (): Array<{ turn?: { userMessageId: string } }> => [],
    );
    const captureWithTurn = jest.fn(
      (scope: { projectId: string }): { userMessageId?: string } =>
        scope.projectId === 'project-2' ? { userMessageId: 'msg-owned' } : {},
    );
    const scopesForChat = jest.fn(() => [
      { projectId: 'project-1', worktreeId: 'worktree-1', chatId: 'chat-1' },
      { projectId: 'project-2', worktreeId: 'worktree-2', chatId: 'chat-1' },
    ]);
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../lib/chat-turn-cancel', () => ({
        captureChatTurnStopsForChat: captureForChat,
      }));
      jest.doMock('../../lib/chat-turn-stop', () => ({
        captureChatTurnStopWithTurn: captureWithTurn,
      }));
      jest.doMock('../../services/chat-turn-ownership', () => ({
        getChatTurnOwnership: (): {
          scopesForChat: typeof scopesForChat;
        } => ({ scopesForChat }),
      }));
      const { electronMainRunsChatTurn } =
        await import('../core-chat-turn-adapter');
      // A turn owned in one scope of the chat.
      await expect(
        electronMainRunsChatTurn('chat-1', 'msg-owned'),
      ).resolves.toBe(true);
      expect(captureForChat).toHaveBeenCalledWith('chat-1');
      expect(scopesForChat).toHaveBeenCalledWith('chat-1');
      expect(captureWithTurn).toHaveBeenCalledTimes(2);
      // Another turn of the chat: main does not run it.
      await expect(
        electronMainRunsChatTurn('chat-1', 'msg-other'),
      ).resolves.toBe(false);
      // A live session's capture names the turn: true before any scope check.
      captureForChat.mockReturnValueOnce([
        {},
        { turn: { userMessageId: 'msg-session' } },
      ]);
      captureWithTurn.mockClear();
      await expect(
        electronMainRunsChatTurn('chat-1', 'msg-session'),
      ).resolves.toBe(true);
      expect(captureWithTurn).not.toHaveBeenCalled();
    });
  });

  it('sends through the production daemon sender with only the connection boundary mocked (D11)', async () => {
    const log: unknown[][] = [];
    let refuseWith: CanopyErrorPayload | undefined;
    let connectFailure: Error | undefined;
    const instruction = jest.fn(
      (method: string, sent: unknown, options: unknown) => {
        log.push(['instruction', method, sent, options]);
        if (refuseWith === undefined) return Promise.resolve(summary('idle'));
        return import('@canopy/core-client').then(({ CanopyClientError }) =>
          Promise.reject(
            new CanopyClientError(refuseWith as CanopyErrorPayload),
          ),
        );
      },
    );
    const get = jest.fn((caller: unknown, signal: unknown) => {
      log.push(['connect', caller, signal]);
      return connectFailure
        ? Promise.reject(connectFailure)
        : Promise.resolve({ client: { instruction } });
    });
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): { get: typeof get } => ({ get }),
        getElectronDaemonFilesContext: (): Promise<{
          authorityId: string;
          canonicalDataRoot: string;
        }> => {
          log.push(['context']);
          return Promise.resolve({
            authorityId: 'daemon-authority-s32a',
            canonicalDataRoot: '/unused',
          });
        },
      }));
      const route = await import('../core-chat-turn-adapter');
      const inProcess = jest.fn(() => Promise.resolve(summary('running')));
      const runsInProcess = jest.fn(() => Promise.resolve(false));
      // No `daemon` option: the production electronDaemonChatTurnCancel.
      const handler = route.routeChatTurnCancel(inProcess, {
        route: () => 'daemon',
        platform: () => 'win32',
        runsInProcess,
      });
      const signal = new AbortController().signal;
      const metadata = {
        deadlineAt: '2026-12-11T18:00:30.000Z',
        traceparent: context.metadata.traceparent,
        tracestate: 'vendor=s32a',
      };
      await expect(
        handler(params, {
          ...context,
          signal,
          metadata: { ...context.metadata, ...metadata },
        }),
      ).resolves.toEqual(summary('idle'));
      expect(inProcess).not.toHaveBeenCalled();
      expect(log).toHaveLength(3);
      expect(log[0]).toEqual(['context']);
      expect(log[1]?.[0]).toBe('connect');
      // Main's own proven-peer session caller, never the IPC caller.
      expect(log[1]?.[1]).toEqual({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:chat-turn-cancel',
        authorityId: 'daemon-authority-s32a',
        interfaceKind: 'desktop',
        grants: ['core.chat.write'],
      });
      expect(log[1]?.[2]).toBeInstanceOf(AbortSignal);
      expect(log[1]?.[2]).not.toBe(signal);
      // The caller's signal and trace, never its idempotency key.
      expect(log[2]).toEqual([
        'instruction',
        'core.chat.turn.cancel',
        params,
        { signal, metadata },
      ]);

      // markReached fires after the session is up and before the request.
      const order: string[] = [];
      instruction.mockImplementationOnce(() => {
        order.push('instruction');
        return Promise.resolve(summary('idle'));
      });
      await route.electronDaemonChatTurnCancel(params, {
        markReached: () => order.push('reached'),
      });
      expect(order).toEqual(['reached', 'instruction']);

      // A session that cannot connect is unreached: typed, never reached,
      // no request and no in-process Stop.
      connectFailure = new Error('spawn failed');
      const unreached: string[] = [];
      await expect(
        route.electronDaemonChatTurnCancel(params, {
          markReached: () => unreached.push('reached'),
        }),
      ).rejects.toThrow('spawn failed');
      expect(unreached).toEqual([]);
      log.length = 0;
      await expect(handler(params, context)).rejects.toBeDefined();
      expect(log.map(([kind]) => kind)).toEqual(['context', 'connect']);
      expect(inProcess).not.toHaveBeenCalled();
      connectFailure = undefined;

      // A reached daemon's hand-back runs the in-process Stop.
      refuseWith = {
        kind: 'capability_unavailable',
        message: 'The daemon does not serve this chat turn cancel.',
        details: { reason: 'action_unserved', requires: 'loaded_state' },
        retry: { kind: 'never' },
      };
      await expect(handler(params, context)).resolves.toEqual(
        summary('running'),
      );
      expect(inProcess).toHaveBeenCalledTimes(1);
    });
  });
});

describe('chat scope flush and deletion fence route (CAN-9199 S27a)', () => {
  const scope = { projectId: 'project-1', worktreeId: 'worktree-1' };
  const botScope = { projectId: 'bot--s27a', worktreeId: 'home' };
  const workflowScope = {
    projectId: 'pipeline-editor',
    worktreeId: 'wf-00000000-0000-4000-8000-000000000027',
  };

  // The served scope's workspace is registered single-repo, as the sidebar
  // read registers it in Electron main; the route allows only that kind.
  beforeEach(async () => {
    const { registerWorkspaceTypes } =
      await import('../../lib/workspace-registry');
    registerWorkspaceTypes(
      new Map([
        [scope.projectId, 'single-repo'],
        ['project-multi', 'multi-repo'],
        ['project-cowork', 'cowork'],
      ]),
    );
  });

  afterEach(async () => {
    const { registerWorkspaceTypes } =
      await import('../../lib/workspace-registry');
    registerWorkspaceTypes(new Map());
  });

  function recordingDaemon(
    answer: (operation: string, params: unknown) => unknown = () => ({}),
  ): { calls: [string, unknown][]; write: Write } {
    const calls: [string, unknown][] = [];
    const write = ((operation, params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      calls.push([operation, params]);
      if (operation === 'core.chat.scope.deletion.begin')
        return Promise.resolve({
          fenceId: `fence-${calls.length}`,
          expiresAt: 'x',
        });
      return Promise.resolve(answer(operation, params));
    }) as Write;
    return { calls, write };
  }

  /** A repository that records every member a caller touches. */
  function touchedRepository(): { touched: string[]; repository: never } {
    const touched: string[] = [];
    const repository = new Proxy(
      {},
      {
        get: (_target, name): unknown =>
          typeof name === 'symbol' || name === 'then'
            ? undefined
            : (...args: unknown[]): unknown => {
                touched.push(String(name));
                // A deletion runs its operation inside the repository fence.
                const operation = args[1];
                return name === 'runWithScopeDeletion' &&
                  typeof operation === 'function'
                  ? Promise.resolve((operation as () => unknown)())
                  : Promise.resolve();
              },
      },
    );
    return { touched, repository: repository as never };
  }

  it('enables every platform, uses the protocol cap as the fence lifetime, stays in process unless the daemon route is selected, and keeps Bot, workflow and pipeline editor scopes in process (D02)', async () => {
    const {
      createChatScopeRoute,
      daemonServesChatScope,
      DAEMON_CHAT_SCOPE_PLATFORMS,
      DAEMON_CHAT_SCOPE_ROUTE_TTL_MS,
    } = await import('../daemon-chat-scope-route');
    expect(DAEMON_CHAT_SCOPE_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(DAEMON_CHAT_SCOPE_ROUTE_TTL_MS).toBe(900_000);
    const { calls, write } = recordingDaemon();
    expect(
      createChatScopeRoute({
        route: () => 'in_process',
        daemon: write,
      }).isDaemon(scope),
    ).toBe(false);
    expect(
      createChatScopeRoute({
        route: () => 'daemon',
        platform: () => null,
        daemon: write,
      }).isDaemon(scope),
    ).toBe(false);
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const route = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => platform,
        daemon: write,
      });
      expect(route.isDaemon(scope)).toBe(true);
      for (const unserved of [
        botScope,
        workflowScope,
        { projectId: 'pipeline-editor', worktreeId: 'pipeline-editor' },
        { projectId: 'project-1', worktreeId: 'wf-legacy-quarantine-v1' },
        { projectId: 'App-Advisor', worktreeId: 'home' },
      ]) {
        expect(daemonServesChatScope(unserved)).toBe(false);
        expect(route.isDaemon(unserved)).toBe(false);
      }
    }
    expect(calls).toEqual([]);
  });

  it('completes a fence after the operation, aborts it and fails on a failed complete, keeps leaseExpired, and turns a Primary refusal into PrimaryChatProtectedError (D08)', async () => {
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const { PrimaryChatProtectedError } =
      await import('@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error');
    const { calls, write } = recordingDaemon((operation, params) => {
      if (operation === 'core.chat.scope.flush') return { flushed: true };
      if (operation === 'core.chat.scope.deletion.abort')
        return { released: true };
      const { wipe } = params as { wipe: boolean };
      return wipe
        ? { outcome: 'applied', removedChatIds: ['chat-1'] }
        : { outcome: 'applied', removedChatIds: [] };
    });
    const route = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      daemon: write,
    });
    await expect(
      route.withFence(scope, 'service', () =>
        route.withFence(scope, 'storage', async () => {
          await route.flush(scope);
          return 'done';
        }),
      ),
    ).resolves.toBe('done');
    expect(calls.map(([operation]) => operation)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.begin',
      'core.chat.scope.flush',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.complete',
    ]);
    expect(calls[0]?.[1]).toMatchObject({
      scope,
      fence: 'service',
      ttlMs: 900_000,
    });
    expect(calls[2]?.[1]).toEqual({ scope });
    expect(calls[3]?.[1]).toMatchObject({ fenceId: 'fence-2', wipe: false });
    expect(calls[4]?.[1]).toMatchObject({ fenceId: 'fence-1', wipe: false });

    calls.length = 0;
    const failure = new Error('cleanup failed');
    await expect(
      route.withFence(scope, 'storage', () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(calls.map(([operation]) => operation)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.abort',
    ]);

    calls.length = 0;
    await expect(route.wipe(scope)).resolves.toEqual(['chat-1']);
    expect(calls[1]?.[1]).toMatchObject({ wipe: true });

    // CAN-9199 CQ-2c-0: the daemon commits the scope's queue deletion only
    // on a complete it applied, so the route answers success only then. A
    // lost complete reply is retried once under the same key: the daemon
    // answers the first result if it ran it, and runs it once if not.
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const unreachable = new CanopyOutcomeUnknownError();
    let lost = 1;
    const reconciled = recordingDaemon((operation) => {
      if (operation === 'core.chat.scope.deletion.complete' && lost-- > 0)
        throw unreachable;
      return { outcome: 'applied', removedChatIds: [] };
    });
    await expect(
      createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: reconciled.write,
      }).withFence(scope, 'service', () => Promise.resolve('kept')),
    ).resolves.toBe('kept');
    expect(reconciled.calls.map(([operation]) => operation)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.complete',
    ]);
    expect(reconciled.calls[1]?.[1]).toEqual(reconciled.calls[2]?.[1]);
    // A complete that stays lost or is refused: the route aborts the fence
    // (the daemon rolls the queue deletion back) and the caller sees the
    // failure, never a success whose queued sends the daemon kept.
    const failingComplete = recordingDaemon((operation) => {
      if (operation === 'core.chat.scope.deletion.complete') throw unreachable;
      return { released: true };
    });
    await expect(
      createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: failingComplete.write,
      }).withFence(scope, 'service', () => Promise.resolve('lost')),
    ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    expect(failingComplete.calls.map(([operation]) => operation)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.abort',
    ]);
    const outage = new CanopyOperationError({
      kind: 'unavailable',
      message: 'The daemon chat host is not ready.',
      retry: { kind: 'same_request', delayMs: 1_000 },
    });
    const refusedComplete = recordingDaemon((operation) => {
      if (operation === 'core.chat.scope.deletion.complete') throw outage;
      return { released: true };
    });
    await expect(
      createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: refusedComplete.write,
      }).withFence(scope, 'service', () => Promise.resolve('refused')),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(refusedComplete.calls.map(([operation]) => operation)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.abort',
    ]);
    // A discard the daemon could not make durable is a definite failure by
    // its code: the route aborts and fails, never retrying as a lost reply.
    const notDiscarded = new CanopyOperationError({
      kind: 'internal',
      code: 'core.chat.scope.queueNotDiscarded',
      message: "The chat scope's queued messages were not discarded.",
      retry: { kind: 'never' },
    });
    const discardFailed = recordingDaemon((operation) => {
      if (operation === 'core.chat.scope.deletion.complete') throw notDiscarded;
      return { released: true };
    });
    const discardFailure = await createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      daemon: discardFailed.write,
    })
      .withFence(scope, 'service', () => Promise.resolve('kept'))
      .catch((error: unknown) => error);
    expect(discardFailure).not.toBeInstanceOf(CanopyOutcomeUnknownError);
    expect(discardFailure).toMatchObject({
      payload: { code: 'core.chat.scope.queueNotDiscarded' },
    });
    expect(discardFailed.calls.map(([operation]) => operation)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.abort',
    ]);
    // The first reply is lost and the same key answers the cached discard
    // failure: that definite failure reaches the caller, not the unknown
    // outcome of the lost reply, for a fenced operation and for a wipe.
    for (const call of ['withFence', 'wipe'] as const) {
      let lostOnce = 1;
      const replayed = recordingDaemon((operation) => {
        if (operation === 'core.chat.scope.deletion.complete') {
          if (lostOnce-- > 0) throw unreachable;
          throw notDiscarded;
        }
        return { released: true };
      });
      const replayRoute = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: replayed.write,
      });
      const replayFailure = await (
        call === 'wipe'
          ? replayRoute.wipe(scope)
          : replayRoute.withFence(scope, 'service', () =>
              Promise.resolve('kept'),
            )
      ).catch((error: unknown) => error);
      expect([call, replayFailure]).toMatchObject([
        call,
        { payload: { code: 'core.chat.scope.queueNotDiscarded' } },
      ]);
      expect(replayed.calls[1]?.[1]).toEqual(replayed.calls[2]?.[1]);
    }
    // A schema-valid `rejected` complete did not apply: the daemon kept the
    // scope's queued sends, so the route aborts the fence and fails.
    const rejectedComplete = recordingDaemon((operation) => {
      if (operation === 'core.chat.scope.deletion.complete')
        return {
          outcome: 'rejected',
          refusal: { code: 'primary_chat_protected', operation: 'delete' },
          removedChatIds: [],
        };
      return { released: true };
    });
    await expect(
      createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: rejectedComplete.write,
      }).withFence(scope, 'service', () => Promise.resolve('rejected')),
    ).rejects.toBeInstanceOf(PrimaryChatProtectedError);
    expect(rejectedComplete.calls.map(([operation]) => operation)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.abort',
    ]);
    // An abort that fails too leaves the caller the complete's failure.
    const stuck = recordingDaemon((operation) => {
      throw operation === 'core.chat.scope.deletion.complete'
        ? unreachable
        : new Error('abort lost');
    });
    await expect(
      createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: stuck.write,
      }).withFence(scope, 'service', () => Promise.resolve('lost')),
    ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    // An expired fence reopened the scope mid-operation: leaseExpired stays.
    const expired = recordingDaemon((operation) => {
      if (operation === 'core.chat.scope.deletion.complete')
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.chat.scope.leaseExpired',
          message: 'The deletion fence expired before this call.',
          retry: { kind: 'never' },
        });
      return { released: true };
    });
    await expect(
      createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: expired.write,
      }).withFence(scope, 'service', () => Promise.resolve('late')),
    ).rejects.toMatchObject({
      payload: { code: 'core.chat.scope.leaseExpired' },
    });
    expect(expired.calls.map(([operation]) => operation)).not.toContain(
      'core.chat.scope.deletion.abort',
    );

    const refused = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'darwin',
      daemon: recordingDaemon(() => ({
        outcome: 'rejected',
        refusal: { code: 'primary_chat_protected', operation: 'delete' },
        removedChatIds: [],
      })).write,
    });
    await expect(refused.wipe(scope)).rejects.toBeInstanceOf(
      PrimaryChatProtectedError,
    );
  });

  it('captures a resumed archive under its pre-UUID container ID, a saved reference of the fenced worktree, and refuses any other ID (CAN-9912 L6)', async () => {
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { runWithCapturedWorktreeKeys } =
      await import('@canopy/core-runtime/node/w5/worktree-storage-keys');
    // worktree-service.ts archiveContainerIdForRow: a build before UUID IDs
    // began this archive under the row's old name, its storage key.
    const legacy = 'worktree-legacy-name';
    const { calls, write } = recordingDaemon((operation, params) => {
      if (operation === 'core.chat.scope.capture') {
        const { destination } = params as {
          destination: { projectId: string; containerId: string };
        };
        return {
          location: { kind: 'archivedContainer', ...destination },
          capturedChatIds: ['chat-1'],
          capturedArchiveIds: [],
        };
      }
      return { outcome: 'applied', removedChatIds: [] };
    });
    const route = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      daemon: write,
    });
    await runWithCapturedWorktreeKeys(
      {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
        storageKey: legacy,
        checkoutName: legacy,
      },
      () =>
        route.withFence(scope, 'service', async (hold) => {
          await expect(
            hold.captureArchivedContainer(
              scope.projectId,
              'unrelated-name',
              'capture-unrelated',
            ),
          ).rejects.toMatchObject({
            payload: { kind: 'capability_unavailable' },
          });
          await expect(
            hold.captureArchivedContainer(
              scope.projectId,
              legacy,
              'capture-legacy',
            ),
          ).resolves.toMatchObject({
            location: {
              kind: 'archivedContainer',
              projectId: scope.projectId,
              containerId: legacy,
            },
          });
        }),
    );
    // The refused ID never reached the daemon; the checked one is captured
    // under the scope the fence holds.
    expect(
      calls.filter(([operation]) => operation === 'core.chat.scope.capture'),
    ).toEqual([
      [
        'core.chat.scope.capture',
        expect.objectContaining({
          scope,
          destination: {
            kind: 'archivedContainer',
            projectId: scope.projectId,
            containerId: legacy,
          },
        }),
      ],
    ]);
  });

  it('reconciles a lost wipe reply under the same key and keeps CanopyOutcomeUnknownError when it stays unknown (D06, D11)', async () => {
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const { CanopyClientError } = await import('@canopy/core-client');
    // The daemon ran the first complete; its reply was lost on the way back.
    let lost = 1;
    const reconciled = recordingDaemon((operation) => {
      if (operation === 'core.chat.scope.deletion.complete' && lost-- > 0)
        throw new CanopyOutcomeUnknownError();
      return { outcome: 'applied', removedChatIds: ['chat-1'] };
    });
    await expect(
      createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: reconciled.write,
      }).wipe(scope),
    ).resolves.toEqual(['chat-1']);
    const completes = reconciled.calls.filter(
      ([operation]) => operation === 'core.chat.scope.deletion.complete',
    );
    expect(completes).toHaveLength(2);
    expect(completes[0]?.[1]).toEqual(completes[1]?.[1]);

    const unknown = recordingDaemon((operation) => {
      if (operation === 'core.chat.scope.deletion.complete')
        throw new CanopyOutcomeUnknownError();
      return { released: true };
    });
    const failure = await createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      daemon: unknown.write,
    })
      .wipe(scope)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CanopyOutcomeUnknownError);
    expect(failure).toBeInstanceOf(CanopyClientError);
    expect(unknown.calls.map(([operation]) => operation)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.abort',
    ]);
  });

  it('never falls back in process: an unreachable daemon throws typed and a daemon refusal stays typed', async () => {
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const unreachable = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'win32',
      daemon: () => Promise.reject(new Error('no daemon')),
    });
    const operation = jest.fn();
    await expect(
      unreachable.withFence(scope, 'storage', operation),
    ).rejects.toBeInstanceOf(CanopyOperationError);
    expect(operation).not.toHaveBeenCalled();
    const deleting = new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.chat.scope.deleting',
      message: 'The chat scope is being deleted.',
      retry: { kind: 'never' },
    });
    const refusing = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      daemon: (_operation, _params, attempt) => {
        attempt.markReached();
        return Promise.reject(deleting);
      },
    });
    await expect(refusing.flush(scope)).rejects.toMatchObject({
      payload: { code: 'core.chat.scope.deleting' },
    });
  });

  it('answers the daemon storageUnresolved refusal as a plain typed refusal with its code, never CanopyOutcomeUnknownError (review run 3, Important)', async () => {
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const { CanopyClientError } = await import('@canopy/core-client');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const { CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS } =
      await import('@canopy/protocol/canopy-core');
    // The daemon's refusal (chatScopeStorageUnresolvedError): its storage
    // did not resolve, so nothing was admitted, fenced or counted.
    const refusal = {
      kind: 'unavailable',
      code: 'core.chat.scope.storageUnresolved',
      message: 'The chat scope storage could not be resolved.',
      retry: { kind: 'never' },
    } as const;
    const calls: string[] = [];
    // Dispatched, then answered as the client reads it: a payload the
    // operation's error schema does not declare arrives as an uncoded
    // internal error, as the dispatcher and client make of it.
    const write = ((operation, _params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      calls.push(operation);
      const declared =
        CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS[operation].error.safeParse(
          refusal,
        ).success;
      return Promise.reject(
        new CanopyClientError(
          declared
            ? refusal
            : {
                kind: 'internal',
                message: 'The operation returned an invalid error.',
                retry: { kind: 'never' },
              },
        ),
      );
    }) as Write;
    const route = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'darwin',
      daemon: write,
    });
    const operation = jest.fn();
    for (const failure of [
      await route.flush(scope).catch((error: unknown) => error),
      await route
        .withFence(scope, 'storage', operation)
        .catch((error: unknown) => error),
      await route.wipe(scope).catch((error: unknown) => error),
    ]) {
      expect(failure).not.toBeInstanceOf(CanopyOutcomeUnknownError);
      expect(failure).toBeInstanceOf(CanopyOperationError);
      expect(failure).toMatchObject({ payload: refusal });
    }
    // A refused begin opens no fence, so nothing runs and nothing is ended.
    expect(operation).not.toHaveBeenCalled();
    expect(calls).toEqual([
      'core.chat.scope.flush',
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.begin',
    ]);
  });

  it('routes ChatStateService flushScope and deleteScope through the daemon and refuses capture, import, copy and fenced cleanups typed before any fence or write (D03)', async () => {
    const { ChatStateService } =
      await import('../../services/chat-state-service');
    const { createChatScopeRoute, CHAT_SCOPE_WRITES_UNSERVED_REASON } =
      await import('../daemon-chat-scope-route');
    const { touched, repository } = touchedRepository();
    const { calls, write } = recordingDaemon((operation, params) => {
      if (operation === 'core.chat.scope.flush') return { flushed: true };
      const { wipe } = params as { wipe: boolean };
      return { outcome: 'applied', removedChatIds: wipe ? ['chat-1'] : [] };
    });
    const revoked: unknown[] = [];
    const service = new ChatStateService({
      repository,
      scopeRoute: createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: write,
      }),
      revokeScopeSecrets: (revokedScope): Promise<void> => {
        revoked.push(revokedScope);
        return Promise.resolve();
      },
    });
    touched.length = 0;
    await service.flushScope('project-1', 'worktree-1');
    expect(calls).toEqual([['core.chat.scope.flush', { scope }]]);

    calls.length = 0;
    const unserved = {
      payload: {
        kind: 'capability_unavailable',
        details: { reason: CHAT_SCOPE_WRITES_UNSERVED_REASON },
      },
    };
    const operation = jest.fn(() => Promise.resolve());
    await expect(
      service.runWithScopeDeletion(scope, operation),
    ).rejects.toMatchObject(unserved);
    await expect(
      service.runWithScopeDeletionLifecycle(scope, operation),
    ).rejects.toMatchObject(unserved);
    await expect(
      service.flushScopeForArchivedContainerCaptureDuringDeletion(
        'project-1',
        'worktree-1',
      ),
    ).rejects.toMatchObject(unserved);
    await expect(
      service.captureStorageScope(scope, {} as never, true),
    ).rejects.toMatchObject(unserved);
    await expect(
      service.importStorageScope(
        scope,
        {} as never,
        { tabs: [] } as never,
        { archived: [] } as never,
      ),
    ).rejects.toMatchObject(unserved);
    await expect(
      service.copyStorageChats(
        ...([botScope, scope] as unknown as Parameters<
          typeof service.copyStorageChats
        >),
      ),
    ).rejects.toMatchObject(unserved);
    await expect(
      service.rollbackUnstartedCoworkTab(scope, 'chat-1', [], true),
    ).rejects.toMatchObject(unserved);
    expect(operation).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(touched).toEqual([]);
    // Main's own admission never closed: a scope command is admitted.
    await expect(
      service.runWithScopeActivity(scope, () => Promise.resolve('admitted')),
    ).resolves.toBe('admitted');

    await service.deleteScope(scope);
    expect(calls.map(([name]) => name)).toEqual([
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.begin',
      'core.chat.scope.deletion.complete',
      'core.chat.scope.deletion.complete',
    ]);
    expect(revoked).toEqual([scope]);
    expect(touched).toEqual([]);

    // D02: a Bot scope stays on this process's own repository and fence.
    calls.length = 0;
    await service.flushScope(botScope.projectId, botScope.worktreeId);
    await expect(
      service.runWithScopeDeletion(botScope, () => Promise.resolve(7)),
    ).resolves.toBe(7);
    expect(calls).toEqual([]);
    expect(touched).toEqual(['flushScope', 'runWithScopeDeletion']);
  });

  it('revokes a deleted scope’s chat secrets once the daemon confirms the wipe, and answers the confirmed wipe even when ending the service fence then fails, never before (D06)', async () => {
    const { ChatStateService } =
      await import('../../services/chat-state-service');
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const { repository } = touchedRepository();
    const outage = new CanopyOutcomeUnknownError();
    const serviceWith = (
      answer: (operation: string, params: unknown) => unknown,
    ): {
      service: InstanceType<typeof ChatStateService>;
      revoked: unknown[];
    } => {
      const revoked: unknown[] = [];
      const service = new ChatStateService({
        repository,
        scopeRoute: createChatScopeRoute({
          route: () => 'daemon',
          platform: () => 'linux',
          daemon: recordingDaemon(answer).write,
        }),
        revokeScopeSecrets: (revokedScope): Promise<void> => {
          revoked.push(revokedScope);
          return Promise.resolve();
        },
      });
      return { service, revoked };
    };

    // The wipe committed; the service fence's complete and abort then fail,
    // lost or definitely. The confirmed wipe is the deletion's outcome: its
    // chats and secrets are gone, and the wipe already discarded their
    // queued sends (CAN-9199 CQ-2c-0 follow-up).
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    for (const failure of [
      outage,
      new CanopyOperationError({
        kind: 'internal',
        code: 'core.chat.scope.queueNotDiscarded',
        message: 'Not discarded.',
        retry: { kind: 'never' },
      }),
    ]) {
      const committed = serviceWith((operation, params) => {
        if (operation === 'core.chat.scope.deletion.abort') throw outage;
        if ((params as { wipe: boolean }).wipe)
          return { outcome: 'applied', removedChatIds: ['chat-1'] };
        throw failure;
      });
      await expect(
        committed.service.deleteScope(scope),
      ).resolves.toBeUndefined();
      expect(committed.revoked).toEqual([scope]);
    }

    // The wipe itself failed: nothing was removed, nothing is revoked.
    const failed = serviceWith((operation) => {
      if (operation === 'core.chat.scope.deletion.abort')
        return { released: true };
      throw outage;
    });
    await expect(failed.service.deleteScope(scope)).rejects.toBeInstanceOf(
      CanopyOutcomeUnknownError,
    );
    expect(failed.revoked).toEqual([]);
  });
  it('routes only the served scope kind, single-repo and multi-repo workspaces, and keeps plan explore, code review, cowork, standalone, app and unregistered scopes in process (review run 2, Important 2)', async () => {
    const { createChatScopeRoute, daemonServesChatScope } =
      await import('../daemon-chat-scope-route');
    const { CODE_REVIEW_CHAT_PROJECT_ID, PLAN_EXPLORE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const { calls, write } = recordingDaemon();
    // A complete registry has decided the unregistered workspace; a cold one
    // refuses it retryably (Run 4 I1).
    const route = createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      daemon: write,
      registryComplete: () => true,
    });
    for (const served of [
      scope,
      { projectId: 'project-multi', worktreeId: 'worktree-1' },
      // A cowork Work Entry is served from CAN-9909 8a-H SC-2.
      { projectId: 'project-cowork', worktreeId: 'entry-1' },
    ]) {
      expect(daemonServesChatScope(served)).toBe(true);
      expect(route.isDaemon(served)).toBe(true);
    }
    for (const unserved of [
      // plan-explore-cleanup.ts and code-review-cleanup.ts deleteScope these.
      { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: 'session-1' },
      { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: 'review-1' },
      { projectId: 'standalone-chat', worktreeId: 'home' },
      { projectId: 'shared-container-viewer', worktreeId: 'container-1' },
      { projectId: 'remote-preview', worktreeId: 'tab-1' },
      { projectId: 'project-unregistered', worktreeId: 'worktree-1' },
    ]) {
      expect(daemonServesChatScope(unserved)).toBe(false);
      expect(route.isDaemon(unserved)).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it("owns a plan explore scope on the daemon only for a plan id with a row in main's plan explore registry, exact, while plan-explore-chat is not indexed (CAN-9908 G7)", async () => {
    const { daemonOwnsChatScope, daemonServesChatScope } =
      await import('../daemon-chat-scope-owner');
    const { PLAN_EXPLORE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const rows = new Set(['plan-1']);
    const hasPlanExploreRow = (planId: string): boolean => rows.has(planId);
    const noCodeReviewRow = (): boolean => false;
    const unindexed = (): null => null;
    const plan = {
      projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
      worktreeId: 'plan-1',
    };
    // Platform-independent: main's registry decides on every OS.
    expect(
      daemonServesChatScope(
        plan,
        unindexed,
        noCodeReviewRow,
        hasPlanExploreRow,
      ),
    ).toBe(true);
    expect(
      daemonOwnsChatScope(
        plan,
        unindexed,
        () => false,
        noCodeReviewRow,
        hasPlanExploreRow,
      ),
    ).toBe(true);
    for (const unserved of [
      // No row in main's registry: the scope stays in process.
      { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: 'plan-2' },
      { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: 'PLAN-1' },
      // Another letter case of the sentinel names a second key.
      { projectId: 'PLAN-EXPLORE-CHAT', worktreeId: 'plan-1' },
      { projectId: 'Plan-Explore-Chat', worktreeId: 'plan-1' },
      // A workflow scope never is the daemon's.
      {
        projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
        worktreeId: 'wf-00000000-0000-4000-8000-000000000001',
      },
    ]) {
      expect(
        daemonServesChatScope(
          unserved,
          unindexed,
          noCodeReviewRow,
          (planId) => rows.has(planId) || planId.startsWith('wf-'),
        ),
      ).toBe(false);
      expect(
        daemonOwnsChatScope(
          unserved,
          unindexed,
          () => true,
          noCodeReviewRow,
          hasPlanExploreRow,
        ),
      ).toBe(false);
    }
    // main indexes plan-explore-chat as a user workspace: it stays in process.
    expect(
      daemonServesChatScope(
        plan,
        () => 'single-repo',
        noCodeReviewRow,
        hasPlanExploreRow,
      ),
    ).toBe(false);
  });

  it('routes a registered plan to the daemon only while the daemon fence admits its legacy files, by the same rule as the daemon gate (CAN-9908 G7 review run 1 I1)', async () => {
    const { planExploreServedByDaemonSync } =
      await import('../daemon-chat-scope-owner');
    const { mkdir, mkdtemp, realpath, rm, writeFile } =
      await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'chat-g7-plan-route-')),
    );
    const previous = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
    try {
      const plans = path.join(root, 'plan-explore-chats');
      const manifests = path.join(root, 'chat-storage-manifests');
      await mkdir(plans, { recursive: true });
      await mkdir(manifests, { recursive: true });
      const row = { projectId: 'project-1', worktreeId: 'wt-1' };
      await writeFile(
        path.join(plans, 'registry.json'),
        JSON.stringify({
          version: 1,
          targets: {
            'plan-ok': row,
            'plan-bak': row,
            'plan-legacy': row,
            'plan-journal': row,
          },
        }),
      );
      for (const planId of ['plan-ok', 'plan-bak', 'plan-journal'])
        await writeFile(
          path.join(manifests, `plan-explore-chats-${planId}.json`),
          '{}',
        );
      for (const planId of ['plan-ok', 'plan-bak', 'plan-legacy'])
        await writeFile(path.join(plans, `${planId}.json`), '{}');
      await writeFile(path.join(plans, 'plan-bak.json.bak'), '{}');
      await mkdir(path.join(root, 'chat-journals'), { recursive: true });
      await writeFile(
        path.join(root, 'chat-journals', 'plan-journal.jsonl'),
        '',
      );
      expect(planExploreServedByDaemonSync('plan-ok')).toBe(true);
      // The daemon would refuse these: they stay main's.
      for (const planId of [
        'plan-bak',
        'plan-legacy',
        'plan-journal',
        'plan-unregistered',
        'registry',
      ])
        expect(planExploreServedByDaemonSync(planId)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('decides a chat scope before the workspace registry is complete only when it can never be served (CAN-10128)', async () => {
    const { daemonChatScopeDecided } =
      await import('../daemon-chat-scope-route');
    const {
      APP_ADVISOR_PROJECT_ID,
      CODE_REVIEW_CHAT_PROJECT_ID,
      PIPELINE_EDITOR_PROJECT_ID,
      PLAN_EXPLORE_CHAT_PROJECT_ID,
      STANDALONE_CHAT_PROJECT_ID,
      projectIdForBotId,
    } = await import('@canopy/protocol/chat-targets');
    const types: Record<string, 'single-repo' | 'cowork'> = {
      'project-known': 'single-repo',
      'project-cowork': 'cowork',
    };
    const workspaceType = (
      projectId: string,
    ): 'single-repo' | 'cowork' | null => types[projectId] ?? null;
    const decided = (
      scope: { projectId: string; worktreeId: string },
      complete: boolean,
    ): boolean => daemonChatScopeDecided(scope, workspaceType, () => complete);
    // Never served: decided whatever the registry knows.
    for (const never of [
      {
        projectId: projectIdForBotId('bot_01jq3k5m7n9p1r3s5t7v9w1x3y'),
        worktreeId: 'task-1',
      },
      { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'task-1' },
      { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: 'home' },
      { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: 'session-1' },
      { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: 'review-1' },
      { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: 'pipeline-editor' },
      {
        projectId: 'project-unknown',
        worktreeId: 'wf-00000000-0000-4000-8000-000000000001',
      },
    ])
      expect(decided(never, false)).toBe(true);
    // A registered type decides it, served or not.
    expect(
      decided({ projectId: 'project-known', worktreeId: 'w' }, false),
    ).toBe(true);
    expect(
      decided({ projectId: 'project-cowork', worktreeId: 'w' }, false),
    ).toBe(true);
    // An unregistered user workspace waits for the complete index.
    const unknown = { projectId: 'project-unknown', worktreeId: 'w' };
    expect(decided(unknown, false)).toBe(false);
    expect(decided(unknown, true)).toBe(true);
  });

  it('keeps a lost wipe reply CanopyOutcomeUnknownError when reconciliation proves nothing: a retry that never reaches the daemon, or fenceNotFound from a daemon that lost the key (review run 2, Important 3)', async () => {
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    // The retry of the lost complete: one never reaches the daemon (a
    // reconnect that fails before dispatch), one reaches a daemon whose
    // restart lost the key's result and the fence (fenceNotFound).
    const reconcileFailures: [string, boolean, () => never][] = [
      [
        'unreachable',
        false,
        (): never => {
          throw new Error('connect ECONNREFUSED');
        },
      ],
      [
        'fenceNotFound',
        true,
        (): never => {
          throw new CanopyOperationError({
            kind: 'not_found',
            code: 'core.chat.scope.fenceNotFound',
            message: 'No such deletion fence is held.',
            retry: { kind: 'never' },
          });
        },
      ],
    ];
    for (const [label, reaches, reconcile] of reconcileFailures) {
      let completes = 0;
      const calls: string[] = [];
      const write = ((operation, _params, attempt) => {
        calls.push(operation);
        const retry =
          operation === 'core.chat.scope.deletion.complete' &&
          ++completes === 2;
        if (!retry || reaches) {
          attempt.markReached();
          attempt.markDispatched();
        }
        if (operation === 'core.chat.scope.deletion.begin')
          return Promise.resolve({ fenceId: 'fence-1', expiresAt: 'x' });
        if (operation === 'core.chat.scope.deletion.abort')
          return Promise.resolve({ released: true });
        if (!retry) return Promise.reject(new CanopyOutcomeUnknownError());
        return Promise.resolve().then(reconcile);
      }) as Write;
      const daemon = { calls, write };
      const failure = await createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: daemon.write,
      })
        .wipe(scope)
        .catch((error: unknown) => error);
      expect([label, failure]).toEqual([
        label,
        expect.any(CanopyOutcomeUnknownError),
      ]);
      expect(failure).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      expect(daemon.calls).toEqual([
        'core.chat.scope.deletion.begin',
        'core.chat.scope.deletion.complete',
        'core.chat.scope.deletion.complete',
        'core.chat.scope.deletion.abort',
      ]);
    }
  });
});

describe('Bot and App Advisor chat scopes under the daemon route (CAN-9909 8a-H SC-1)', () => {
  const BOT_ULID = '01jq3k5m7n9p1r3s5t7v9w1x3y';
  const customBot = `bot--${BOT_ULID}`;
  const entry = 'entry-sc1';

  it('routes the flush and deletion fences of a canonical Bot or App Advisor scope to the daemon, and keeps case aliases and workflow scopes in process', async () => {
    const { createChatScopeRoute, daemonServesChatScope } =
      await import('../daemon-chat-scope-route');
    const { APP_ADVISOR_PROJECT_ID, BOT_PRIMARY_SCOPE_ID } =
      await import('@canopy/protocol/chat-targets');
    const calls: [string, unknown][] = [];
    const write = ((operation, params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      calls.push([operation, params]);
      return Promise.resolve({ flushed: true });
    }) as Write;
    // No registered workspace type: a Bot is never in the workspace index.
    const workspaceType = (): null => null;
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const route = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => platform,
        daemon: write,
        workspaceType,
      });
      for (const served of [
        { projectId: customBot, worktreeId: entry },
        { projectId: customBot, worktreeId: BOT_PRIMARY_SCOPE_ID },
        { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: entry },
      ]) {
        expect(daemonServesChatScope(served, workspaceType)).toBe(true);
        expect(route.isDaemon(served)).toBe(true);
      }
      for (const unserved of [
        { projectId: 'APP-ADVISOR', worktreeId: entry },
        { projectId: 'App-Advisor', worktreeId: entry },
        { projectId: customBot.toUpperCase(), worktreeId: entry },
        { projectId: `Bot--${BOT_ULID}`, worktreeId: entry },
        { projectId: 'bot--not-a-ulid', worktreeId: entry },
        {
          projectId: customBot,
          worktreeId: 'wf-00000000-0000-4000-8000-000000000031',
        },
      ]) {
        expect(daemonServesChatScope(unserved, workspaceType)).toBe(false);
        expect(route.isDaemon(unserved)).toBe(false);
      }
    }
    expect(
      createChatScopeRoute({
        route: () => 'in_process',
        daemon: write,
        workspaceType,
      }).isDaemon({ projectId: customBot, worktreeId: entry }),
    ).toBe(false);
    await createChatScopeRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      daemon: write,
      workspaceType,
    }).flush({ projectId: APP_ADVISOR_PROJECT_ID, worktreeId: entry });
    expect(calls).toEqual([
      [
        'core.chat.scope.flush',
        expect.objectContaining({
          scope: { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: entry },
        }),
      ],
    ]);
  });

  it('serves the window chat-state port getState for a Bot and App Advisor scope from the daemon store, never Electron main, and refuses a case alias typed', async () => {
    await jest.isolateModulesAsync(async () => {
      const { installDaemonChatHostPorts } =
        await import('../../../../../core-daemon/src/chat-host-ports');
      const { installDaemonWorktreeRowSource } =
        await import('../../../../../core-daemon/src/worktree-row-source');
      const { createDaemonChatReadsModule } =
        await import('../../../../../core-daemon/src/chat-host-reads');
      const { ChatStateV2Repository } =
        await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
      const { createBotRegistryStore } =
        await import('@canopy/core-runtime/node/bots/registry-store');
      const { AGENT_HOST_NAMESPACES } =
        await import('@canopy/core-runtime/node/agent/hosting');
      const { STORAGE_OWNERSHIP } =
        await import('@canopy/core-runtime/storage');
      const { CORE_QUERY_DEFINITIONS } =
        await import('@canopy/protocol/canopy-core');
      const { APP_ADVISOR_PROJECT_ID, projectIdForBotId } =
        await import('@canopy/protocol/chat-targets');
      const { mkdir, mkdtemp, realpath, rm, writeFile } =
        await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const path = await import('node:path');
      const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');

      const namespaces = new Set<string>(AGENT_HOST_NAMESPACES);
      const ownership = [
        ...STORAGE_OWNERSHIP.filter((row) => !namespaces.has(row.id)),
        ...AGENT_HOST_NAMESPACES.map((id) => ({
          id,
          transitionOwner: 'daemon' as const,
          currentWriters: ['daemon' as const],
          schemaVersion: 1,
          backupPolicy: 'required_before_flip' as const,
        })),
      ];
      const dataRoot = await realpath(
        await mkdtemp(path.join(tmpdir(), 'chat-sc1-bots-')),
      );
      await mkdir(path.join(dataRoot, 'labs-experiments'), { recursive: true });
      await writeFile(
        path.join(dataRoot, 'labs-experiments', 'bots-effective.json'),
        JSON.stringify({ version: 1, enabled: true }),
      );
      const store = createBotRegistryStore({
        filePath: path.join(dataRoot, 'bots.json'),
        now: () => new Date('2026-12-13T00:00:00.000Z'),
        isEnabled: () => true,
        projectExists: () => Promise.resolve(true),
        log: () => undefined,
      });
      const bot = await store.create({ name: 'Window Bot' });
      const botProject = projectIdForBotId(bot.botId);
      for (const projectId of [botProject, APP_ADVISOR_PROJECT_ID])
        await mkdir(path.join(dataRoot, 'app-workspaces', projectId, 'home'), {
          recursive: true,
        });

      const releaseRows = installDaemonWorktreeRowSource(dataRoot);
      const releasePorts = installDaemonChatHostPorts({
        dataRoot,
        toolsNamespace: 'canopy',
      });
      const repository = new ChatStateV2Repository({
        writerPrincipal: 'daemon',
        ownershipRows: ownership,
        enableFormat4: true,
      });
      const reads = createDaemonChatReadsModule({
        getRepository: (): typeof repository => repository,
        dataRoot,
      }).handlers.queries;
      const local = {
        ...caller,
        principalId: 'local-desktop-user',
        interfaceKind: 'desktop' as const,
        clientInstanceId: 'electron-web-contents:42',
      };
      const main = jest.fn(() => {
        throw new Error('opened main state');
      });
      const dispatcher = createDesktopRuntime({
        getChatStatePort: main,
        chatServices: { getPort: main },
        chatStateReadRoute: {
          route: () => 'daemon',
          daemon: {
            snapshot: async (params, attempt) => {
              attempt.markReached();
              return CORE_QUERY_DEFINITIONS[
                'core.chat.snapshot.get'
              ].result.parse(
                await reads['core.chat.snapshot.get'](params, {
                  caller: local,
                  requestId: 'sc1-window',
                  metadata: {},
                  signal: new AbortController().signal,
                }),
              );
            },
            list: jest.fn(),
            transcriptPage: jest.fn(),
            transcriptSearch: jest.fn(),
            transcriptBlocksPage: jest.fn(),
          },
        },
        chatEventsRoute: {
          route: () => 'daemon',
          daemon: {
            open: (_params, _options, attempt) => {
              attempt.markReached();
              return Promise.resolve({ close: jest.fn() });
            },
          },
        },
      });
      const registration = jest
        .spyOn(ipcRegistration, 'registerIpcHandler')
        .mockImplementation(() => undefined);
      const sender = { id: 42, isDestroyed: (): boolean => false };
      const invoke = async (
        channel: string,
        value: unknown,
      ): Promise<unknown> => {
        const handler = registration.mock.calls.find(
          ([id]) => id === channel,
        )?.[1];
        if (!handler) throw new Error('Missing chat IPC handler');
        return await Reflect.apply(handler, undefined, [{ sender }, value]);
      };
      const unregister = registerWindowChatState(null, () => [], {
        dispatcher,
        resolveCaller: () => ({
          ...local,
          grants: ['core.chat.read', 'core.chat.write'],
        }),
        installScopePinProvider: jest.fn(),
      });
      try {
        for (const projectId of [botProject, APP_ADVISOR_PROJECT_ID]) {
          const scope = { projectId, worktreeId: entry };
          await repository.transact(
            scope,
            [
              {
                type: 'tab.created',
                tab: {
                  id: `chat-${projectId}`,
                  title: 'Bot chat',
                  createdAt: '2026-12-13T00:00:00.000Z',
                  messages: [],
                  providerType: 'claude',
                },
              },
            ],
            { source: 'renderer-command', mutationId: `sc1-${projectId}` },
          );
          const state = (await invoke(
            IPC_CHANNELS.chatGetState,
            scope,
          )) as ChatStateSnapshot;
          expect(state).toMatchObject({ projectId, worktreeId: entry });
          expect(state.tabsFile.tabs.map(({ id }) => id)).toEqual([
            `chat-${projectId}`,
          ]);
        }
        expect(main).not.toHaveBeenCalled();
        // The window refuses a Bot ID in another letter case before any
        // daemon call, so no second key reaches the daemon store.
        await expect(
          invoke(IPC_CHANNELS.chatGetState, {
            projectId: 'APP-ADVISOR',
            worktreeId: entry,
          }),
        ).rejects.toThrow('invalid projectId');
      } finally {
        unregister();
        registration.mockRestore();
        await dispatcher.shutdown();
        releasePorts();
        releaseRows();
        await rm(dataRoot, { recursive: true, force: true });
      }
    });
  }, 60_000);
});

describe('CAN-9909 8-C D4-Stop: the attempt-bound Stop on the desktop turn cancel route', () => {
  type RouteModule = typeof TurnCancelRoute;
  type TurnCancelHandler = ReturnType<RouteModule['routeChatTurnCancel']>;
  type TurnCancelContext = Parameters<TurnCancelHandler>[1];
  const attempt = {
    scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
    messageId: 'msg-1',
    eventNamespace: 'initial',
    attemptRef: 'attempt-1',
    admissionGeneration: 1,
    turnRunId: 'run-1',
    stopRequestId: 'stop-1',
  };
  const stopped = {
    chatId: 'chat-1',
    workspaceId: 'project-1',
    worktreeId: 'worktree-1',
    title: 'First',
    state: 'idle' as const,
    revision: 8,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    attemptStop: 'stopped' as const,
  };
  const context: TurnCancelContext = {
    requestId: 'req-d4stop',
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:7',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.chat.write'],
    },
    metadata: { idempotencyKey: 'ignored-key' },
    signal: new AbortController().signal,
  };

  it("refuses the attempt arm from every caller of main's runtime on either route, before the in-process Stop, the run check or the daemon", async () => {
    const route = await import('../core-chat-turn-adapter');
    for (const selected of ['daemon', 'in_process'] as const) {
      const inProcess = jest.fn();
      const daemon = jest.fn();
      const runsInProcess = jest.fn();
      const handler = route.routeChatTurnCancel(inProcess, {
        route: () => selected,
        platform: () => 'win32',
        daemon,
        runsInProcess,
      });
      await expect(
        handler({ chatId: 'chat-1', reason: 'user', attempt }, context),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          details: { reason: 'peer_required' },
        },
      });
      expect(inProcess).not.toHaveBeenCalled();
      expect(runsInProcess).not.toHaveBeenCalled();
      expect(daemon).not.toHaveBeenCalled();
    }
  });

  it('stopAdmittedTurn sends the attempt arm on the daemon route only (win32 too) and keeps a daemon refusal typed, with no in-process fallback', async () => {
    const route = await import('../core-chat-turn-adapter');
    const { CanopyClientError } = await import('@canopy/core-client');
    const stop = jest.fn(
      (_params: unknown, sent: { markDispatched(): void }) => {
        sent.markDispatched();
        return Promise.resolve(stopped);
      },
    );
    await expect(
      route.stopAdmittedTurn(
        { chatId: 'chat-1', attempt },
        { stop, route: () => 'daemon', platform: () => 'win32' },
      ),
    ).resolves.toEqual(stopped);
    expect(stop).toHaveBeenCalledWith(
      { chatId: 'chat-1', reason: 'user', attempt },
      expect.anything(),
    );

    const refused = jest.fn(
      (_params: unknown, sent: { markDispatched(): void }) => {
        sent.markDispatched();
        return Promise.reject(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: 'The turn runs.',
            details: { reason: 'action_unserved', requires: 'provider_stop' },
            retry: { kind: 'never' },
          }),
        );
      },
    );
    await expect(
      route.stopAdmittedTurn(
        { chatId: 'chat-1', attempt },
        { stop: refused, route: () => 'daemon', platform: () => 'linux' },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { requires: 'provider_stop' },
      },
    });

    const never = jest.fn();
    for (const options of [
      {
        route: (): 'in_process' => 'in_process',
        platform: (): 'darwin' => 'darwin',
      },
      { route: (): 'daemon' => 'daemon', platform: (): null => null },
    ])
      await expect(
        route.stopAdmittedTurn(
          { chatId: 'chat-1', attempt },
          { ...options, stop: never },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    expect(never).not.toHaveBeenCalled();
  });
});

describe('cowork and standalone chat scopes under the daemon route (CAN-9909 8a-H SC-2)', () => {
  const COWORK = 'cowork-sc2';
  const LEGACY = 'legacy-standalone-sc2';
  const entry = 'entry-sc2';

  /** Runs `run` with Electron main's cowork id-map holding LEGACY -> COWORK. */
  async function withCoworkMap(run: () => Promise<void>): Promise<void> {
    const coworkMap = await import('../../lib/cowork-migration-map');
    const paths = await import('../../lib/paths');
    const { mkdtemp, realpath, rm, writeFile } =
      await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const mapRoot = await realpath(
      await mkdtemp(path.join(tmpdir(), 'chat-sc2-map-')),
    );
    const mapFile = path.join(mapRoot, 'cowork-migration.json');
    await writeFile(
      mapFile,
      JSON.stringify({ version: 1, idMap: { [LEGACY]: COWORK } }),
    );
    const mapPath = jest
      .spyOn(paths, 'getCoworkMigrationMapFilePath')
      .mockReturnValue(mapFile);
    await coworkMap.loadCoworkMigrationMapCache();
    try {
      await run();
    } finally {
      mapPath.mockRestore();
      coworkMap.coworkMigrationMapTestExports.resetCache();
      await rm(mapRoot, { recursive: true, force: true });
    }
  }

  it('routes the flush and deletion fences of a cowork scope, and of a legacy standalone scope canonicalised to its cowork home scope, to the daemon on every platform; an unresolved or case-aliased standalone scope stays in process (Run 1 I1)', async () => {
    const { createChatScopeRoute, daemonServesChatScope } =
      await import('../daemon-chat-scope-route');
    const { COWORK_HOME_WORKTREE_ID, STANDALONE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const home = { projectId: COWORK, worktreeId: COWORK_HOME_WORKTREE_ID };
    const calls: [string, unknown][] = [];
    const write = ((operation, params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      calls.push([operation, params]);
      switch (operation) {
        case 'core.chat.scope.flush':
          return Promise.resolve({ flushed: true });
        case 'core.chat.scope.deletion.begin':
          return Promise.resolve({ fenceId: `fence-${calls.length}` });
        default:
          return Promise.resolve({
            outcome: 'applied',
            removedChatIds: [],
          });
      }
    }) as Write;
    const workspaceType = (projectId: string): 'cowork' | null =>
      projectId === COWORK ? 'cowork' : null;
    await withCoworkMap(async () => {
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const route = createChatScopeRoute({
          route: () => 'daemon',
          platform: () => platform,
          daemon: write,
          workspaceType,
          // The registry has decided: an untyped target is not cowork
          // (cold, it refuses retryably: Run 5 I1).
          registryComplete: () => true,
        });
        for (const served of [
          { projectId: COWORK, worktreeId: entry },
          home,
          // The legacy sentinel names the same cowork home store its reads
          // and commands address, so its fences pick the same owner.
          { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: LEGACY },
          { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: COWORK },
        ]) {
          expect(daemonServesChatScope(served, workspaceType)).toBe(true);
          expect(route.isDaemon(served)).toBe(true);
        }
        for (const unserved of [
          // No id-map entry and no cowork workspace of that id.
          {
            projectId: STANDALONE_CHAT_PROJECT_ID,
            worktreeId: 'legacy-unmapped',
          },
          // The daemon refuses a case alias; main keeps it.
          { projectId: 'Standalone-Chat', worktreeId: LEGACY },
          {
            projectId: COWORK,
            worktreeId: 'wf-00000000-0000-4000-8000-000000000032',
          },
        ]) {
          expect(daemonServesChatScope(unserved, workspaceType)).toBe(false);
          expect(route.isDaemon(unserved)).toBe(false);
        }
      }
      const route = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: write,
        workspaceType,
      });
      await route.flush({ projectId: COWORK, worktreeId: entry });
      const legacy = {
        projectId: STANDALONE_CHAT_PROJECT_ID,
        worktreeId: LEGACY,
      };
      await route.flush(legacy);
      await route.withFence(legacy, 'service', () => Promise.resolve());
      await route.wipe(legacy);
    });
    expect(calls).toEqual([
      [
        'core.chat.scope.flush',
        { scope: { projectId: COWORK, worktreeId: entry } },
      ],
      ['core.chat.scope.flush', { scope: home }],
      [
        'core.chat.scope.deletion.begin',
        expect.objectContaining({ scope: home, fence: 'service' }),
      ],
      [
        'core.chat.scope.deletion.complete',
        expect.objectContaining({ fenceId: 'fence-3', wipe: false }),
      ],
      [
        'core.chat.scope.deletion.begin',
        expect.objectContaining({ scope: home, fence: 'storage' }),
      ],
      [
        'core.chat.scope.deletion.complete',
        expect.objectContaining({ fenceId: 'fence-5', wipe: true }),
      ],
    ]);
  });

  it("picks the daemon for a mapped legacy standalone scope's lifecycle, reads and queue writes alike while main's workspace registry is cold, and never opens main's store (Run 2 I1)", async () => {
    const { ChatStateService } =
      await import('../../services/chat-state-service');
    const { createChatScopeRoute, daemonServesChatScope } =
      await import('../daemon-chat-scope-route');
    const { readChatOnDaemon } = await import('../daemon-chat-route');
    const { canonicalDaemonRoutedChatScope } =
      await import('../../lib/cowork-migration-map');
    const { COWORK_HOME_WORKTREE_ID, STANDALONE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const home = { projectId: COWORK, worktreeId: COWORK_HOME_WORKTREE_ID };
    const legacy = {
      projectId: STANDALONE_CHAT_PROJECT_ID,
      worktreeId: LEGACY,
    };
    const routed = {
      workspaceId: STANDALONE_CHAT_PROJECT_ID,
      worktreeId: LEGACY,
    };
    // Main's registry has not published the cowork workspace's type yet.
    const coldRegistry = (): null => null;
    const touched: string[] = [];
    const repository = new Proxy(
      {},
      {
        get: (_target, name): unknown =>
          typeof name === 'symbol' || name === 'then'
            ? undefined
            : (): Promise<void> => {
                touched.push(String(name));
                return Promise.resolve();
              },
      },
    );
    const lifecycle: [string, unknown][] = [];
    const write = ((operation, params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      lifecycle.push([operation, params]);
      switch (operation) {
        case 'core.chat.scope.flush':
          return Promise.resolve({ flushed: true });
        case 'core.chat.scope.deletion.begin':
          return Promise.resolve({ fenceId: `fence-${lifecycle.length}` });
        default:
          return Promise.resolve({
            outcome: 'applied',
            removedChatIds: [],
          });
      }
    }) as Write;
    const reads: unknown[] = [];
    await withCoworkMap(async () => {
      // Reads go to the daemon under the cowork home scope.
      await readChatOnDaemon(
        (_scope, run) => run(),
        'core.chat.list',
        { scope: routed },
        {
          caller,
          requestId: 'sc2-cold',
          metadata: {},
          signal: new AbortController().signal,
        },
        (params, attempt) => {
          attempt.markReached();
          reads.push(params.scope);
          return Promise.resolve({ items: [], nextCursor: null });
        },
      );
      // Queue writes send the same canonical scope (daemon-chat-queue-route.ts).
      const queueScope = canonicalDaemonRoutedChatScope(routed);

      // Lifecycle picks that same owner, with the registry still cold.
      expect(daemonServesChatScope(legacy, coldRegistry)).toBe(true);
      const scopeRoute = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: write,
        workspaceType: coldRegistry,
      });
      expect(scopeRoute.isDaemon(legacy)).toBe(true);
      const service = new ChatStateService({
        repository: repository as never,
        scopeRoute,
        revokeScopeSecrets: (): Promise<void> => Promise.resolve(),
      });
      touched.length = 0;
      await service.flushScope(legacy.projectId, legacy.worktreeId);
      await service.deleteScope(legacy);

      const daemonHome = { workspaceId: COWORK, worktreeId: home.worktreeId };
      expect(reads).toEqual([daemonHome]);
      expect(queueScope).toEqual(daemonHome);
    });
    expect(lifecycle).toEqual([
      ['core.chat.scope.flush', { scope: home }],
      [
        'core.chat.scope.deletion.begin',
        expect.objectContaining({ scope: home, fence: 'service' }),
      ],
      [
        'core.chat.scope.deletion.begin',
        expect.objectContaining({ scope: home, fence: 'storage' }),
      ],
      [
        'core.chat.scope.deletion.complete',
        expect.objectContaining({ wipe: true }),
      ],
      [
        'core.chat.scope.deletion.complete',
        expect.objectContaining({ wipe: false }),
      ],
    ]);
    // Main's repository was never opened for the scope.
    expect(touched).toEqual([]);
  });

  it("picks the daemon for a canonical cowork selector's lifecycle, (coworkId, home) and (standalone-chat, coworkId), with its reads and queue writes while main's workspace registry is cold, and never opens main's store (Run 3 I1)", async () => {
    const { ChatStateService } =
      await import('../../services/chat-state-service');
    const { createChatScopeRoute, daemonServesChatScope } =
      await import('../daemon-chat-scope-route');
    const { readChatOnDaemon } = await import('../daemon-chat-route');
    const { canonicalDaemonRoutedChatScope } =
      await import('../../lib/cowork-migration-map');
    const { COWORK_HOME_WORKTREE_ID, STANDALONE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const home = { projectId: COWORK, worktreeId: COWORK_HOME_WORKTREE_ID };
    const daemonHome = { workspaceId: COWORK, worktreeId: home.worktreeId };
    // Both canonical forms of the store the id-map records for LEGACY.
    const selectors = [
      home,
      { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: COWORK },
    ];
    // Main's registry has not published the cowork workspace's type yet.
    const coldRegistry = (): null => null;
    const touched: string[] = [];
    const repository = new Proxy(
      {},
      {
        get: (_target, name): unknown =>
          typeof name === 'symbol' || name === 'then'
            ? undefined
            : (): Promise<void> => {
                touched.push(String(name));
                return Promise.resolve();
              },
      },
    );
    const lifecycle: [string, unknown][] = [];
    const write = ((operation, params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      lifecycle.push([operation, params]);
      switch (operation) {
        case 'core.chat.scope.flush':
          return Promise.resolve({ flushed: true });
        case 'core.chat.scope.deletion.begin':
          return Promise.resolve({ fenceId: `fence-${lifecycle.length}` });
        default:
          return Promise.resolve({
            outcome: 'applied',
            removedChatIds: [],
          });
      }
    }) as Write;
    const reads: unknown[] = [];
    const queueScopes: unknown[] = [];
    await withCoworkMap(async () => {
      const scopeRoute = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: write,
        workspaceType: coldRegistry,
      });
      const service = new ChatStateService({
        repository: repository as never,
        scopeRoute,
        revokeScopeSecrets: (): Promise<void> => Promise.resolve(),
      });
      for (const selector of selectors) {
        const routed = {
          workspaceId: selector.projectId,
          worktreeId: selector.worktreeId,
        };
        // Reads go to the daemon under the cowork home scope.
        await readChatOnDaemon(
          (_scope, run) => run(),
          'core.chat.list',
          { scope: routed },
          {
            caller,
            requestId: 'sc2-cold-canonical',
            metadata: {},
            signal: new AbortController().signal,
          },
          (params, attempt) => {
            attempt.markReached();
            reads.push(params.scope);
            return Promise.resolve({ items: [], nextCursor: null });
          },
        );
        // Queue writes send the same canonical scope (daemon-chat-queue-route.ts).
        queueScopes.push(canonicalDaemonRoutedChatScope(routed));

        // Lifecycle picks that same owner, with the registry still cold.
        expect(daemonServesChatScope(selector, coldRegistry)).toBe(true);
        expect(scopeRoute.isDaemon(selector)).toBe(true);
        touched.length = 0;
        await service.flushScope(selector.projectId, selector.worktreeId);
        await service.deleteScope(selector);
        // Main's repository was never opened for the scope.
        expect(touched).toEqual([]);
      }
    });
    expect(reads).toEqual([daemonHome, daemonHome]);
    expect(queueScopes).toEqual([daemonHome, daemonHome]);
    const perSelector = [
      ['core.chat.scope.flush', { scope: home }],
      [
        'core.chat.scope.deletion.begin',
        expect.objectContaining({ scope: home, fence: 'service' }),
      ],
      [
        'core.chat.scope.deletion.begin',
        expect.objectContaining({ scope: home, fence: 'storage' }),
      ],
      [
        'core.chat.scope.deletion.complete',
        expect.objectContaining({ wipe: true }),
      ],
      [
        'core.chat.scope.deletion.complete',
        expect.objectContaining({ wipe: false }),
      ],
    ];
    expect(lifecycle).toEqual([...perSelector, ...perSelector]);
    expect(touched).toEqual([]);
  });

  it("keeps a cold, unmapped cowork workspace's lifecycle off main's store: its reads go to the daemon and its flush and deletion refuse retryably until the registry decides, then pick that same daemon scope; a standalone scope with no cowork target stays in process (Run 4 I1)", async () => {
    const { ChatStateService } =
      await import('../../services/chat-state-service');
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { readChatOnDaemon } = await import('../daemon-chat-route');
    const { COWORK_HOME_WORKTREE_ID, STANDALONE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    // A cowork workspace created without a legacy predecessor: no id-map row.
    const UNMAPPED = 'cowork-sc2-unmapped';
    const selectors = [
      { projectId: UNMAPPED, worktreeId: COWORK_HOME_WORKTREE_ID },
      { projectId: UNMAPPED, worktreeId: entry },
    ];
    const touched: string[] = [];
    const repository = new Proxy(
      {},
      {
        get: (_target, name): unknown =>
          typeof name === 'symbol' || name === 'then'
            ? undefined
            : (): Promise<void> => {
                touched.push(String(name));
                return Promise.resolve();
              },
      },
    );
    const lifecycle: [string, unknown][] = [];
    const write = ((operation, params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      lifecycle.push([operation, params]);
      switch (operation) {
        case 'core.chat.scope.flush':
          return Promise.resolve({ flushed: true });
        case 'core.chat.scope.deletion.begin':
          return Promise.resolve({ fenceId: `fence-${lifecycle.length}` });
        default:
          return Promise.resolve({
            outcome: 'applied',
            removedChatIds: [],
          });
      }
    }) as Write;
    const serviceFor = (
      workspaceType: (projectId: string) => 'cowork' | null,
    ): InstanceType<typeof ChatStateService> =>
      new ChatStateService({
        repository: repository as never,
        scopeRoute: createChatScopeRoute({
          route: () => 'daemon',
          platform: () => 'linux',
          daemon: write,
          workspaceType,
        }),
        revokeScopeSecrets: (): Promise<void> => Promise.resolve(),
      });
    const unresolved = {
      payload: {
        retry: { kind: 'same_request' },
        details: { reason: 'scope_owner_unresolved' },
      },
    };
    const reads: unknown[] = [];
    await withCoworkMap(async () => {
      // Main's registry has not published any workspace type yet.
      const cold = serviceFor(() => null);
      const warm = serviceFor((projectId) =>
        projectId === UNMAPPED ? 'cowork' : null,
      );
      for (const selector of selectors) {
        const routed = {
          workspaceId: selector.projectId,
          worktreeId: selector.worktreeId,
        };
        // Reads go to the daemon under the selector's own scope.
        await readChatOnDaemon(
          (_scope, run) => run(),
          'core.chat.list',
          { scope: routed },
          {
            caller,
            requestId: 'sc2-cold-unmapped',
            metadata: {},
            signal: new AbortController().signal,
          },
          (params, attempt) => {
            attempt.markReached();
            reads.push(params.scope);
            return Promise.resolve({ items: [], nextCursor: null });
          },
        );

        // Lifecycle never falls through to main's store while undecided.
        touched.length = 0;
        lifecycle.length = 0;
        await expect(
          cold.flushScope(selector.projectId, selector.worktreeId),
        ).rejects.toMatchObject(unresolved);
        await expect(cold.deleteScope(selector)).rejects.toMatchObject(
          unresolved,
        );
        expect(touched).toEqual([]);
        expect(lifecycle).toEqual([]);

        // Once the registry types it cowork, lifecycle picks the reads' owner.
        await warm.flushScope(selector.projectId, selector.worktreeId);
        expect(lifecycle).toEqual([
          ['core.chat.scope.flush', { scope: selector }],
        ]);
        expect(touched).toEqual([]);
      }

      // A standalone scope the registry confirms has no cowork target keeps
      // main's lifecycle (Run 5 I1: undecided while cold).
      const decided = new ChatStateService({
        repository: repository as never,
        scopeRoute: createChatScopeRoute({
          route: () => 'daemon',
          platform: () => 'linux',
          daemon: write,
          workspaceType: () => null,
          registryComplete: () => true,
        }),
        revokeScopeSecrets: (): Promise<void> => Promise.resolve(),
      });
      touched.length = 0;
      lifecycle.length = 0;
      await decided.flushScope(
        STANDALONE_CHAT_PROJECT_ID,
        'standalone-no-target',
      );
      expect(touched).toEqual(['flushScope']);
      expect(lifecycle).toEqual([]);
    });
    expect(reads).toEqual(
      selectors.map(({ projectId, worktreeId }) => ({
        workspaceId: projectId,
        worktreeId,
      })),
    );
  });

  it("keeps the standalone selector of a cold, unmapped cowork workspace off main's store: its reads go to the daemon under the cowork home scope and its flush and deletion refuse retryably until the registry decides, then pick that daemon scope; a standalone scope confirmed to have no cowork target, Bot aliases and app scopes stay in process (Run 5 I1)", async () => {
    const { ChatStateService } =
      await import('../../services/chat-state-service');
    const { createChatScopeRoute } = await import('../daemon-chat-scope-route');
    const { readChatOnDaemon } = await import('../daemon-chat-route');
    const { COWORK_HOME_WORKTREE_ID, STANDALONE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    // A cowork workspace created without a legacy predecessor: no id-map row.
    const UNMAPPED = 'cowork-sc2-unmapped-standalone';
    const selector = {
      projectId: STANDALONE_CHAT_PROJECT_ID,
      worktreeId: UNMAPPED,
    };
    const home = { projectId: UNMAPPED, worktreeId: COWORK_HOME_WORKTREE_ID };
    const touched: string[] = [];
    const repository = new Proxy(
      {},
      {
        get: (_target, name): unknown =>
          typeof name === 'symbol' || name === 'then'
            ? undefined
            : (): Promise<void> => {
                touched.push(String(name));
                return Promise.resolve();
              },
      },
    );
    const lifecycle: [string, unknown][] = [];
    const write = ((operation, params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      lifecycle.push([operation, params]);
      switch (operation) {
        case 'core.chat.scope.flush':
          return Promise.resolve({ flushed: true });
        case 'core.chat.scope.deletion.begin':
          return Promise.resolve({ fenceId: `fence-${lifecycle.length}` });
        default:
          return Promise.resolve({
            outcome: 'applied',
            removedChatIds: [],
          });
      }
    }) as Write;
    const serviceFor = (
      workspaceType: (projectId: string) => 'cowork' | null,
      registryComplete: () => boolean,
    ): InstanceType<typeof ChatStateService> =>
      new ChatStateService({
        repository: repository as never,
        scopeRoute: createChatScopeRoute({
          route: () => 'daemon',
          platform: () => 'linux',
          daemon: write,
          workspaceType,
          registryComplete,
        }),
        revokeScopeSecrets: (): Promise<void> => Promise.resolve(),
      });
    const unresolved = {
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_request' },
        details: { reason: 'scope_owner_unresolved' },
      },
    };
    const reads: unknown[] = [];
    await withCoworkMap(async () => {
      // Main's registry has not published any workspace type yet.
      const cold = serviceFor(
        () => null,
        () => false,
      );
      const warm = serviceFor(
        (projectId) => (projectId === UNMAPPED ? 'cowork' : null),
        () => false,
      );
      const decided = serviceFor(
        () => null,
        () => true,
      );
      touched.length = 0;

      // Reads go to the daemon under the cowork home scope.
      await readChatOnDaemon(
        (_scope, run) => run(),
        'core.chat.list',
        {
          scope: {
            workspaceId: selector.projectId,
            worktreeId: selector.worktreeId,
          },
        },
        {
          caller,
          requestId: 'sc2-cold-unmapped-standalone',
          metadata: {},
          signal: new AbortController().signal,
        },
        (params, attempt) => {
          attempt.markReached();
          reads.push(params.scope);
          return Promise.resolve({ items: [], nextCursor: null });
        },
      );

      // Lifecycle never falls through to main's store while undecided.
      await expect(
        cold.flushScope(selector.projectId, selector.worktreeId),
      ).rejects.toMatchObject(unresolved);
      await expect(cold.deleteScope(selector)).rejects.toMatchObject(
        unresolved,
      );
      expect(touched).toEqual([]);
      expect(lifecycle).toEqual([]);

      // Once the registry types it cowork, lifecycle picks the reads' owner.
      await warm.flushScope(selector.projectId, selector.worktreeId);
      expect(lifecycle).toEqual([['core.chat.scope.flush', { scope: home }]]);
      expect(touched).toEqual([]);

      // Confirmed to have no cowork target: main's lifecycle as before.
      lifecycle.length = 0;
      await decided.flushScope(selector.projectId, selector.worktreeId);
      expect(touched).toEqual(['flushScope']);
      expect(lifecycle).toEqual([]);

      // Bot aliases and app scopes stay in process while cold.
      touched.length = 0;
      await cold.flushScope(`Bot--${'0'.repeat(26)}`, COWORK_HOME_WORKTREE_ID);
      await cold.flushScope('remote-preview', 'main');
      await cold.flushScope(STANDALONE_CHAT_PROJECT_ID.toUpperCase(), UNMAPPED);
      expect(touched).toEqual(['flushScope', 'flushScope', 'flushScope']);
      expect(lifecycle).toEqual([]);
    });
    expect(reads).toEqual([
      { workspaceId: UNMAPPED, worktreeId: COWORK_HOME_WORKTREE_ID },
    ]);
  });

  it("answers a legacy standalone scope's chat list rows under the caller's scope, leaving other rows and the cursor as the daemon sent them (Run 1 minor)", async () => {
    const { readChatOnDaemon } = await import('../daemon-chat-route');
    const { STANDALONE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const row = {
      title: 'Chat',
      state: 'idle' as const,
      revision: 1,
      createdAt: '2026-12-13T00:00:00.000Z',
    };
    const sent: unknown[] = [];
    await withCoworkMap(async () => {
      const result = await readChatOnDaemon(
        (_scope, run) => run(),
        'core.chat.list',
        {
          scope: {
            workspaceId: STANDALONE_CHAT_PROJECT_ID,
            worktreeId: LEGACY,
          },
        },
        {
          caller,
          requestId: 'sc2-list',
          metadata: {},
          signal: new AbortController().signal,
        },
        (params, attempt) => {
          attempt.markReached();
          sent.push(params.scope);
          return Promise.resolve({
            items: [
              {
                ...row,
                chatId: 'home-chat',
                workspaceId: COWORK,
                worktreeId: 'home',
              },
              {
                ...row,
                chatId: 'other-chat',
                workspaceId: COWORK,
                worktreeId: entry,
              },
            ],
            nextCursor: 'cursor-2',
          });
        },
      );
      expect(sent).toEqual([{ workspaceId: COWORK, worktreeId: 'home' }]);
      expect(result).toEqual({
        items: [
          {
            ...row,
            chatId: 'home-chat',
            workspaceId: STANDALONE_CHAT_PROJECT_ID,
            worktreeId: LEGACY,
          },
          {
            ...row,
            chatId: 'other-chat',
            workspaceId: COWORK,
            worktreeId: entry,
          },
        ],
        nextCursor: 'cursor-2',
      });
    });
  });

  it('sends a queue force, input delivery and both queue snapshot reads on a legacy standalone scope to the daemon under its cowork home scope, and answers snapshot rows under the caller scope (Run 1 I2)', async () => {
    const live = await import('../daemon-chat-live-turns-route');
    const { STANDALONE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const legacy = {
      workspaceId: STANDALONE_CHAT_PROJECT_ID,
      worktreeId: LEGACY,
    };
    const canonical = { workspaceId: COWORK, worktreeId: 'home' };
    const sent: unknown[][] = [];
    type QueueRow = {
      projectId: string;
      worktreeId: string;
      chatId: string;
      queue: never[];
    };
    const queue = (worktreeId: string, chatId: string): QueueRow => ({
      projectId: COWORK,
      worktreeId,
      chatId,
      queue: [],
    });
    const client = {
      instruction: (
        name: string,
        params: { scope: unknown; commandId: string },
        options: { metadata?: { idempotencyKey?: string } },
      ): Promise<{ commandId: string; revision: number; outcome: string }> => {
        sent.push([name, params.scope, options.metadata?.idempotencyKey]);
        return Promise.resolve({
          commandId: params.commandId,
          revision: 2,
          outcome: 'applied',
        });
      },
      query: (
        name: string,
        params: { scope: unknown },
      ): Promise<{ snapshots: QueueRow[] }> => {
        sent.push([name, params.scope]);
        return Promise.resolve({
          snapshots: [queue('home', 'home-chat'), queue(entry, 'entry-chat')],
        });
      },
    };
    const options: ChatLiveTurnRouteOptions = {
      route: () => 'daemon',
      platform: () => 'linux',
      session: () => Promise.resolve(client as never),
    };
    const context = (
      idempotencyKey: string,
    ): {
      caller: typeof caller;
      requestId: string;
      metadata: { idempotencyKey: string };
      signal: AbortSignal;
    } => ({
      caller,
      requestId: idempotencyKey,
      metadata: { idempotencyKey },
      signal: new AbortController().signal,
    });
    await withCoworkMap(async () => {
      const routed = live.routeChatLiveTurnInstructions(
        {
          'core.chat.queue.entry.force': jest.fn(),
          'core.chat.inputDelivery.action': jest.fn(),
        },
        (_scope, run) => run(),
        options,
      );
      await routed['core.chat.queue.entry.force']?.(
        {
          scope: legacy,
          commandId: 'sc2-force',
          chatId: 'home-chat',
          entryId: 'queue-sc2',
          _meta: { idempotencyKey: 'sc2-force' },
        },
        context('sc2-force'),
      );
      await routed['core.chat.inputDelivery.action']?.(
        {
          scope: legacy,
          commandId: 'sc2-row',
          chatId: 'home-chat',
          rowId: 'row-sc2',
          rowRevision: 1,
          action: 'dismiss',
          _meta: { idempotencyKey: 'sc2-row' },
        },
        context('sc2-row'),
      );
      const callerRows = [
        {
          ...queue('home', 'home-chat'),
          projectId: STANDALONE_CHAT_PROJECT_ID,
          worktreeId: LEGACY,
        },
        queue(entry, 'entry-chat'),
      ];
      await expect(
        live.readDaemonChatQueueSnapshot(
          { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: LEGACY },
          options,
        ),
      ).resolves.toEqual(callerRows);
      await expect(
        live.routeChatQueueSnapshotQuery(options)(
          { scope: legacy },
          context('sc2-snapshot'),
        ),
      ).resolves.toEqual({ snapshots: callerRows });
    });
    expect(sent).toEqual([
      ['core.chat.queue.entry.force', canonical, 'sc2-force'],
      ['core.chat.inputDelivery.action', canonical, 'sc2-row'],
      ['core.chat.queue.snapshot.get', canonical],
      ['core.chat.queue.snapshot.get', canonical],
    ]);
  });

  it('sends a window queue edit and cancel on a legacy standalone scope to the daemon under its cowork home scope, keeping the command id as the idempotency key, never Electron main (Run 1 I2)', async () => {
    const { STANDALONE_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const sent: [string, unknown, unknown][] = [];
    const receipt = (
      commandId: string,
    ): {
      commandId: string;
      revision: number;
      outcome: 'applied';
      entityId: string;
    } => ({
      commandId,
      revision: 3,
      outcome: 'applied' as const,
      entityId: 'chat-sc2',
    });
    const main = jest.fn(() => {
      throw new Error('opened main state');
    });
    const local = {
      ...caller,
      principalId: 'local-desktop-user',
      interfaceKind: 'desktop' as const,
      clientInstanceId: 'electron-web-contents:42',
    };
    await withCoworkMap(async () => {
      const dispatcher = createDesktopRuntime({
        getChatStatePort: main,
        chatServices: { getPort: main },
        chatCommandPort: {
          command: main,
          getState: main,
          getTranscriptPage: main,
          searchTranscript: main,
          readVisual: main,
          readToolOutput: main,
          subscribe: main,
        },
        // The window's chat-state port is the daemon's only under its read
        // route (register-window-chat-state.ts).
        chatStateReadRoute: {
          route: () => 'daemon',
          daemon: {
            snapshot: jest.fn(),
            list: jest.fn(),
            transcriptPage: jest.fn(),
            transcriptSearch: jest.fn(),
            transcriptBlocksPage: jest.fn(),
          },
        },
        chatEventsRoute: {
          route: () => 'daemon',
          daemon: {
            open: (_params, _options, attempt) => {
              attempt.markReached();
              return Promise.resolve({ close: jest.fn() });
            },
          },
        },
        chatQueueRoute: {
          route: () => 'daemon',
          platform: () => 'linux',
          daemon: {
            cancel: (params, attempt, _signal, metadata) => {
              attempt.markReached();
              attempt.markDispatched();
              sent.push(['cancel', params.scope, metadata?.idempotencyKey]);
              return Promise.resolve(receipt(params.commandId));
            },
            update: (params, attempt, _signal, metadata) => {
              attempt.markReached();
              attempt.markDispatched();
              sent.push(['update', params.scope, metadata?.idempotencyKey]);
              return Promise.resolve(receipt(params.commandId));
            },
          },
        },
      });
      const registration = jest
        .spyOn(ipcRegistration, 'registerIpcHandler')
        .mockImplementation(() => undefined);
      const sender = { id: 42, isDestroyed: (): boolean => false };
      const invoke = async (
        channel: string,
        value: unknown,
      ): Promise<unknown> => {
        const handler = registration.mock.calls.find(
          ([id]) => id === channel,
        )?.[1];
        if (!handler) throw new Error('Missing chat IPC handler');
        return await Reflect.apply(handler, undefined, [{ sender }, value]);
      };
      const unregister = registerWindowChatState(null, () => [], {
        dispatcher,
        resolveCaller: () => ({
          ...local,
          grants: ['core.chat.read', 'core.chat.write'],
        }),
        installScopePinProvider: jest.fn(),
      });
      try {
        const legacy = {
          schemaVersion: 1 as const,
          projectId: STANDALONE_CHAT_PROJECT_ID,
          worktreeId: LEGACY,
        };
        await expect(
          invoke(IPC_CHANNELS.chatCommand, {
            ...legacy,
            commandId: 'sc2-edit',
            command: {
              type: 'chat.edit_queued_message',
              chatId: 'chat-sc2',
              queuedMessageId: 'queue-sc2',
              text: 'Edited',
            },
          }),
        ).resolves.toMatchObject({ commandId: 'sc2-edit', outcome: 'applied' });
        await expect(
          invoke(IPC_CHANNELS.chatCommand, {
            ...legacy,
            commandId: 'sc2-cancel',
            command: {
              type: 'chat.cancel_queued_message',
              chatId: 'chat-sc2',
              queuedMessageId: 'queue-sc2',
            },
          }),
        ).resolves.toMatchObject({
          commandId: 'sc2-cancel',
          outcome: 'applied',
        });
        const canonical = { workspaceId: COWORK, worktreeId: 'home' };
        expect(sent).toEqual([
          ['update', canonical, 'sc2-edit'],
          ['cancel', canonical, 'sc2-cancel'],
        ]);
        expect(main).not.toHaveBeenCalled();
      } finally {
        unregister();
        registration.mockRestore();
        await dispatcher.shutdown();
      }
    });
  }, 60_000);

  it('serves the window chat-state port getState for a cowork Work Entry and a legacy standalone scope from the daemon store, canonicalised to the cowork home scope, never Electron main; the daemon refuses the raw alias typed', async () => {
    const coworkMap = await import('../../lib/cowork-migration-map');
    const paths = await import('../../lib/paths');
    const { mkdir, mkdtemp, realpath, rm, writeFile } =
      await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const mapRoot = await realpath(
      await mkdtemp(path.join(tmpdir(), 'chat-sc2-map-')),
    );
    const mapFile = path.join(mapRoot, 'cowork-migration.json');
    await writeFile(
      mapFile,
      JSON.stringify({ version: 1, idMap: { [LEGACY]: COWORK } }),
    );
    const mapPath = jest
      .spyOn(paths, 'getCoworkMigrationMapFilePath')
      .mockReturnValue(mapFile);
    await coworkMap.loadCoworkMigrationMapCache();
    try {
      await jest.isolateModulesAsync(async () => {
        const { installDaemonChatHostPorts } =
          await import('../../../../../core-daemon/src/chat-host-ports');
        const { installDaemonWorktreeRowSource } =
          await import('../../../../../core-daemon/src/worktree-row-source');
        const { createDaemonChatReadsModule } =
          await import('../../../../../core-daemon/src/chat-host-reads');
        const { ChatStateV2Repository } =
          await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
        const { AGENT_HOST_NAMESPACES } =
          await import('@canopy/core-runtime/node/agent/hosting');
        const { STORAGE_OWNERSHIP } =
          await import('@canopy/core-runtime/storage');
        const { CORE_QUERY_DEFINITIONS } =
          await import('@canopy/protocol/canopy-core');
        const { COWORK_HOME_WORKTREE_ID, STANDALONE_CHAT_PROJECT_ID } =
          await import('@canopy/protocol/chat-targets');
        const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');

        const namespaces = new Set<string>(AGENT_HOST_NAMESPACES);
        const ownership = [
          ...STORAGE_OWNERSHIP.filter((row) => !namespaces.has(row.id)),
          ...AGENT_HOST_NAMESPACES.map((id) => ({
            id,
            transitionOwner: 'daemon' as const,
            currentWriters: ['daemon' as const],
            schemaVersion: 1,
            backupPolicy: 'required_before_flip' as const,
          })),
        ];
        const dataRoot = await realpath(
          await mkdtemp(path.join(tmpdir(), 'chat-sc2-cowork-')),
        );
        await mkdir(path.join(dataRoot, 'workspaces', COWORK), {
          recursive: true,
        });
        await writeFile(
          path.join(dataRoot, 'workspaces', COWORK, 'workspace.json'),
          JSON.stringify({ version: 1, id: COWORK, type: 'cowork' }),
        );

        const releaseRows = installDaemonWorktreeRowSource(dataRoot);
        const releasePorts = installDaemonChatHostPorts({
          dataRoot,
          toolsNamespace: 'canopy',
        });
        const repository = new ChatStateV2Repository({
          writerPrincipal: 'daemon',
          ownershipRows: ownership,
          enableFormat4: true,
        });
        const reads = createDaemonChatReadsModule({
          getRepository: (): typeof repository => repository,
          dataRoot,
        }).handlers.queries;
        const local = {
          ...caller,
          principalId: 'local-desktop-user',
          interfaceKind: 'desktop' as const,
          clientInstanceId: 'electron-web-contents:42',
        };
        const readContext = {
          caller: local,
          requestId: 'sc2-window',
          metadata: {},
          signal: new AbortController().signal,
        };
        const sent: unknown[] = [];
        const main = jest.fn(() => {
          throw new Error('opened main state');
        });
        const dispatcher = createDesktopRuntime({
          getChatStatePort: main,
          chatServices: { getPort: main },
          chatStateReadRoute: {
            route: () => 'daemon',
            daemon: {
              snapshot: async (params, attempt) => {
                attempt.markReached();
                sent.push(params.scope);
                return CORE_QUERY_DEFINITIONS[
                  'core.chat.snapshot.get'
                ].result.parse(
                  await reads['core.chat.snapshot.get'](params, readContext),
                );
              },
              list: jest.fn(),
              transcriptPage: jest.fn(),
              transcriptSearch: jest.fn(),
              transcriptBlocksPage: jest.fn(),
            },
          },
          chatEventsRoute: {
            route: () => 'daemon',
            daemon: {
              open: (_params, _options, attempt) => {
                attempt.markReached();
                return Promise.resolve({ close: jest.fn() });
              },
            },
          },
        });
        const registration = jest
          .spyOn(ipcRegistration, 'registerIpcHandler')
          .mockImplementation(() => undefined);
        const sender = { id: 42, isDestroyed: (): boolean => false };
        const invoke = async (
          channel: string,
          value: unknown,
        ): Promise<unknown> => {
          const handler = registration.mock.calls.find(
            ([id]) => id === channel,
          )?.[1];
          if (!handler) throw new Error('Missing chat IPC handler');
          return await Reflect.apply(handler, undefined, [{ sender }, value]);
        };
        const unregister = registerWindowChatState(null, () => [], {
          dispatcher,
          resolveCaller: () => ({
            ...local,
            grants: ['core.chat.read', 'core.chat.write'],
          }),
          installScopePinProvider: jest.fn(),
        });
        try {
          for (const worktreeId of [entry, COWORK_HOME_WORKTREE_ID])
            await repository.transact(
              { projectId: COWORK, worktreeId },
              [
                {
                  type: 'tab.created',
                  tab: {
                    id: `chat-${worktreeId}`,
                    title: 'Cowork chat',
                    createdAt: '2026-12-13T00:00:00.000Z',
                    messages: [],
                    providerType: 'claude',
                  },
                },
              ],
              { source: 'renderer-command', mutationId: `sc2-${worktreeId}` },
            );
          const workEntry = (await invoke(IPC_CHANNELS.chatGetState, {
            projectId: COWORK,
            worktreeId: entry,
          })) as ChatStateSnapshot;
          expect(workEntry).toMatchObject({
            projectId: COWORK,
            worktreeId: entry,
          });
          expect(workEntry.tabsFile.tabs.map(({ id }) => id)).toEqual([
            `chat-${entry}`,
          ]);
          // A legacy standalone scope reads its cowork home scope, under the
          // scope the window asked for.
          const legacy = (await invoke(IPC_CHANNELS.chatGetState, {
            projectId: STANDALONE_CHAT_PROJECT_ID,
            worktreeId: LEGACY,
          })) as ChatStateSnapshot;
          expect(legacy).toMatchObject({
            projectId: STANDALONE_CHAT_PROJECT_ID,
            worktreeId: LEGACY,
          });
          expect(legacy.tabsFile.tabs.map(({ id }) => id)).toEqual([
            `chat-${COWORK_HOME_WORKTREE_ID}`,
          ]);
          expect(sent).toEqual([
            { workspaceId: COWORK, worktreeId: entry },
            { workspaceId: COWORK, worktreeId: COWORK_HOME_WORKTREE_ID },
          ]);
          expect(main).not.toHaveBeenCalled();
          // The daemon never reads the id-map: the raw alias refuses typed.
          await expect(
            reads['core.chat.snapshot.get'](
              {
                scope: {
                  workspaceId: STANDALONE_CHAT_PROJECT_ID,
                  worktreeId: LEGACY,
                },
              },
              readContext,
            ),
          ).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              details: { reason: 'standalone_alias_uncanonical' },
            },
          });
        } finally {
          unregister();
          registration.mockRestore();
          await dispatcher.shutdown();
          releasePorts();
          releaseRows();
          await rm(dataRoot, { recursive: true, force: true });
        }
      });
    } finally {
      mapPath.mockRestore();
      coworkMap.coworkMigrationMapTestExports.resetCache();
      await rm(mapRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('code review chat scopes under the daemon route (CAN-9909 8a-H SC-5a)', () => {
  const KEY = 'cr2-1review-project-1wt-1';

  it('routes a registered review scope of the app-managed root to the daemon on every platform, and keeps unregistered keys, case aliases, an indexed review workspace and workflow scopes in process', async () => {
    const { createChatScopeRoute, daemonServesChatScope } =
      await import('../daemon-chat-scope-route');
    const { CODE_REVIEW_CHAT_PROJECT_ID } =
      await import('@canopy/protocol/chat-targets');
    const write = ((_operation, _params, attempt) => {
      attempt.markReached();
      attempt.markDispatched();
      return Promise.resolve({ flushed: true });
    }) as Write;
    // main's own registry: one row (any state), exact key lookup.
    const hasCodeReviewRow = (scopeKey: string): boolean => scopeKey === KEY;
    const notIndexed = (): null => null;
    const served = { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: KEY };
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const route = createChatScopeRoute({
        route: () => 'daemon',
        platform: () => platform,
        daemon: write,
        workspaceType: notIndexed,
        hasCodeReviewRow,
      });
      expect(daemonServesChatScope(served, notIndexed, hasCodeReviewRow)).toBe(
        true,
      );
      expect(route.isDaemon(served)).toBe(true);
      for (const unserved of [
        { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: 'cr2-1other' },
        {
          projectId: CODE_REVIEW_CHAT_PROJECT_ID,
          worktreeId: KEY.toUpperCase(),
        },
        { projectId: 'CODE-REVIEW-CHAT', worktreeId: KEY },
        { projectId: 'Code-Review-Chat', worktreeId: KEY },
        {
          projectId: CODE_REVIEW_CHAT_PROJECT_ID,
          worktreeId: 'wf-00000000-0000-4000-8000-000000000051',
        },
      ]) {
        expect(
          daemonServesChatScope(unserved, notIndexed, hasCodeReviewRow),
        ).toBe(false);
        expect(route.isDaemon(unserved)).toBe(false);
      }
      // Indexed as a user workspace, the review root is main's.
      expect(
        daemonServesChatScope(served, () => 'single-repo', hasCodeReviewRow),
      ).toBe(false);
    }
  });

  it("waits for main's code review namespace qualification before the window port sends a review scope to the daemon", async () => {
    await jest.isolateModulesAsync(async () => {
      const order: string[] = [];
      let release = (): void => undefined;
      jest.doMock('../../lib/code-review-storage-admission', () => ({
        ensureCodeReviewNamespaceQualification: (): Promise<undefined> =>
          new Promise<undefined>((resolve) => {
            order.push('qualify');
            release = (): void => resolve(undefined);
          }),
      }));
      const { createDaemonChatStatePort } =
        await import('../core-chat-state-adapter');
      const { CODE_REVIEW_CHAT_PROJECT_ID } =
        await import('@canopy/protocol/chat-targets');
      const query = jest.fn((name: string) => {
        order.push(name);
        return Promise.reject(new Error('stop'));
      });
      const port = createDaemonChatStatePort({ query } as never);
      const pending = port
        .getState({ projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: KEY })
        .catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
      expect(order).toEqual(['qualify']);
      release();
      await pending;
      expect(order).toEqual(['qualify', 'core.chat.snapshot.get']);
      // Any other scope never waits.
      order.length = 0;
      await port
        .getState({ projectId: 'project-1', worktreeId: 'worktree-1' })
        .catch(() => undefined);
      expect(order).toEqual(['core.chat.snapshot.get']);
    });
  });

  it("carries the daemon snapshot's unanswered questions into the tabs file a question settlement reads (CAN-6995)", async () => {
    const { createDaemonChatStatePort } =
      await import('../core-chat-state-adapter');
    const question = {
      requestId: 'request-1',
      chatId: 'chat-1',
      toolUseId: 'tool-use-1',
      questions: [{ id: 'q1', question: 'Ship it?', options: ['Yes', 'No'] }],
    };
    const snapshot = (pendingQuestions: unknown[]): unknown => ({
      workspaceId: 'project-1',
      worktreeId: 'worktree-1',
      revision: 3,
      tabs: { activeTabId: '', items: [] },
      archives: [],
      runtimeByChatId: {},
      queue: [],
      pendingQuestions,
    });
    let answer = snapshot([question]);
    const query = jest.fn(() => Promise.resolve(answer));
    const port = createDaemonChatStatePort({ query } as never);
    const scope = { projectId: 'project-1', worktreeId: 'worktree-1' };
    // Settlement finds the question by request id or its tool-use alias.
    expect((await port.getState(scope)).tabsFile.pendingQuestions).toEqual([
      question,
    ]);
    // A row the daemon sent that isn't a pending question refuses the read,
    // so no settlement proceeds as if the chat had no questions.
    answer = snapshot([{ ...question, questions: [{ options: [] }] }]);
    await expect(port.getState(scope)).rejects.toThrow();
    // CAN-7865: so does a chat the daemon names as having questions it
    // could not read, even beside readable ones.
    answer = {
      ...(snapshot([question]) as object),
      unreadQuestionChatIds: ['chat-2'],
    };
    await expect(port.getState(scope)).rejects.toThrow();
  });
});

describe('CAN-9908: prepared tabs through core.chat.scope.importTabs on the chat scope import tabs route', () => {
  const scope = { projectId: 'project-tabs', worktreeId: 'worktree-1' };
  const tab = {
    id: 'tab-1',
    title: 'Imported',
    createdAt: '2026-12-18T00:00:00.000Z',
    messages: [],
  };

  beforeEach(async () => {
    const { registerWorkspaceTypes } =
      await import('../../lib/workspace-registry');
    registerWorkspaceTypes(new Map([[scope.projectId, 'single-repo']]));
  });

  afterEach(async () => {
    const { registerWorkspaceTypes } =
      await import('../../lib/workspace-registry');
    registerWorkspaceTypes(new Map());
  });

  function recordingImport(answer: (call: number) => unknown): {
    calls: unknown[];
    importTabs: DaemonChatScopeImportTabs;
  } {
    const calls: unknown[] = [];
    return {
      calls,
      importTabs: (params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        const call = calls.push(params);
        // A thrown answer is the call's rejection.
        return Promise.resolve().then(
          () => answer(call) as Awaited<ReturnType<DaemonChatScopeImportTabs>>,
        );
      },
    };
  }

  it('refuses before any send unless the daemon route serves the scope, and sends the canonical scope, tabs, active tab and key once it does', async () => {
    const {
      createChatScopeImportTabsRoute,
      CHAT_SCOPE_IMPORT_UNSERVED_REASON,
    } = await import('../daemon-chat-scope-import-tabs-route');
    const applied = { outcome: 'applied', importedChatIds: ['tab-1'] };
    const { calls, importTabs } = recordingImport(() => applied);
    const unserved = {
      payload: {
        kind: 'capability_unavailable',
        details: { reason: CHAT_SCOPE_IMPORT_UNSERVED_REASON },
      },
    };
    await expect(
      createChatScopeImportTabsRoute({
        route: () => 'in_process',
        importTabs,
      }).importTabs(scope, [tab], { idempotencyKey: 'k' }),
    ).rejects.toMatchObject(unserved);
    const route = createChatScopeImportTabsRoute({
      route: () => 'daemon',
      platform: () => 'win32',
      importTabs,
    });
    await expect(
      route.importTabs({ projectId: 'bot--tabs', worktreeId: 'home' }, [tab], {
        idempotencyKey: 'k',
      }),
    ).rejects.toMatchObject(unserved);
    expect(calls).toEqual([]);
    await expect(
      route.importTabs(scope, [tab], {
        activeTabId: 'tab-1',
        idempotencyKey: 'k1',
      }),
    ).resolves.toEqual(applied);
    await expect(
      route.importTabs(scope, [tab], { idempotencyKey: 'k2' }),
    ).resolves.toEqual(applied);
    expect(calls).toEqual([
      {
        scope,
        tabs: [tab],
        activeTabId: 'tab-1',
        _meta: { idempotencyKey: 'k1' },
      },
      { scope, tabs: [tab], _meta: { idempotencyKey: 'k2' } },
    ]);
  });

  it('retries a lost reply once under the same key, keeps the outcome unknown when the retry proves nothing, and types a daemon refusal', async () => {
    const { createChatScopeImportTabsRoute } =
      await import('../daemon-chat-scope-import-tabs-route');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const { CanopyClientError } = await import('@canopy/core-client');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const options = {
      route: () => 'daemon' as const,
      platform: () => 'linux' as const,
    };
    const applied = { outcome: 'applied', importedChatIds: ['tab-1'] };

    const lostOnce = recordingImport((call) => {
      if (call === 1) throw new CanopyOutcomeUnknownError();
      return applied;
    });
    await expect(
      createChatScopeImportTabsRoute({
        ...options,
        importTabs: lostOnce.importTabs,
      }).importTabs(scope, [tab], { idempotencyKey: 'same' }),
    ).resolves.toEqual(applied);
    expect(lostOnce.calls).toHaveLength(2);
    expect(lostOnce.calls[1]).toEqual(lostOnce.calls[0]);

    // A retry that fails before the daemon answers (a restarted daemon
    // forgets the key) proves nothing, so the first unknown outcome stays.
    const lostTwice = recordingImport((call) => {
      if (call === 1) throw new CanopyOutcomeUnknownError();
      throw new Error('daemon restarted');
    });
    await expect(
      createChatScopeImportTabsRoute({
        ...options,
        importTabs: lostTwice.importTabs,
      }).importTabs(scope, [tab], { idempotencyKey: 'same' }),
    ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    expect(lostTwice.calls).toHaveLength(2);

    const refused = recordingImport(() => {
      throw new CanopyClientError({
        kind: 'already_exists',
        message: 'The chat scope already holds a chat the operation names.',
        details: { reason: 'chat_exists' },
        retry: { kind: 'never' },
      });
    });
    const error = await createChatScopeImportTabsRoute({
      ...options,
      importTabs: refused.importTabs,
    })
      .importTabs(scope, [tab], { idempotencyKey: 'k' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CanopyOperationError);
    expect(error).toMatchObject({ payload: { kind: 'already_exists' } });
    expect(refused.calls).toHaveLength(1);
  });
});

describe('createChatScopeSplitRoute (CAN-9908)', () => {
  const source = { projectId: 'ws-split-src', worktreeId: 'wt-src' };
  const dest = { projectId: 'ws-split-dst', worktreeId: 'wt-dst' };
  const recoveryLocation = {
    kind: 'splitRecovery' as const,
    projectId: source.projectId,
    recoveryId: 'rec-1',
  };

  it('refuses in-process or unserved scopes before sending, and serves win32/darwin/linux on daemon', async () => {
    const { createChatScopeSplitRoute, CHAT_SCOPE_SPLIT_UNSERVED_REASON } =
      await import('../daemon-chat-scope-split-route');
    const calls: unknown[] = [];
    const applied = {
      outcome: 'applied' as const,
      recoveryLocation,
      destinations: [],
      removedSourceChatIds: ['c1'],
      removedSourceArchiveIds: [],
    };
    const undoApplied = {
      outcome: 'applied' as const,
      restoredChatIds: ['c1'],
      restoredArchiveIds: [],
      prunedDestinations: [],
      preservedDestinations: [],
      discardedRecovery: true,
    };
    const splitMock = (
      params: unknown,
      attempt: { markReached: () => void; markDispatched: () => void },
    ): Promise<typeof applied> => {
      attempt.markReached();
      attempt.markDispatched();
      calls.push({ op: 'split', params });
      return Promise.resolve(applied);
    };
    const undoMock = (
      params: unknown,
      attempt: { markReached: () => void; markDispatched: () => void },
    ): Promise<typeof undoApplied> => {
      attempt.markReached();
      attempt.markDispatched();
      calls.push({ op: 'undo', params });
      return Promise.resolve(undoApplied);
    };
    const flushMock = (
      params: unknown,
      attempt: { markReached: () => void; markDispatched: () => void },
    ): Promise<{ flushed: true }> => {
      attempt.markReached();
      attempt.markDispatched();
      calls.push({ op: 'flush', params });
      return Promise.resolve({ flushed: true });
    };

    const inProcess = createChatScopeSplitRoute({
      route: () => 'in_process',
      platform: () => 'win32',
      workspaceType: () => 'single-repo',
      registryComplete: () => true,
      split: splitMock,
    });
    await expect(
      inProcess.split({
        source,
        targets: [{ destination: dest, chatIds: ['c1'] }],
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { reason: CHAT_SCOPE_SPLIT_UNSERVED_REASON },
      },
    });
    expect(calls).toEqual([]);

    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const route = createChatScopeSplitRoute({
        route: () => 'daemon',
        platform: () => platform,
        workspaceType: () => 'single-repo',
        registryComplete: () => true,
        split: splitMock,
        splitUndo: undoMock,
        flush: flushMock,
      });
      await expect(route.flush(source)).resolves.toBeUndefined();
      await expect(
        route.split({
          source,
          targets: [{ destination: dest, chatIds: ['c1'] }],
          idempotencyKey: `k-${platform}`,
        }),
      ).resolves.toEqual(applied);
      await expect(
        route.undo({
          source,
          recoveryLocation,
          mode: 'discard',
          idempotencyKey: `u-${platform}`,
        }),
      ).resolves.toEqual(undoApplied);
    }
    expect(calls).toHaveLength(9);
  });

  it('retries a lost reply once under the same key and translates daemon refusals', async () => {
    const { createChatScopeSplitRoute } =
      await import('../daemon-chat-scope-split-route');
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const { CanopyClientError } = await import('@canopy/core-client');
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const applied = {
      outcome: 'applied' as const,
      recoveryLocation,
      destinations: [],
      removedSourceChatIds: ['c1'],
      removedSourceArchiveIds: [],
    };
    const seenKeys: string[] = [];
    let attemptNum = 0;
    const retryRoute = createChatScopeSplitRoute({
      route: () => 'daemon',
      platform: () => 'win32',
      workspaceType: () => 'single-repo',
      registryComplete: () => true,
      split: (params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        seenKeys.push(params._meta.idempotencyKey);
        attemptNum += 1;
        if (attemptNum === 1) throw new CanopyOutcomeUnknownError();
        return Promise.resolve(applied);
      },
    });
    await expect(
      retryRoute.split({
        source,
        targets: [{ destination: dest, chatIds: ['c1'] }],
        idempotencyKey: 'same-split-key',
      }),
    ).resolves.toEqual(applied);
    expect(seenKeys).toEqual(['same-split-key', 'same-split-key']);

    const refusedRoute = createChatScopeSplitRoute({
      route: () => 'daemon',
      platform: () => 'darwin',
      workspaceType: () => 'single-repo',
      registryComplete: () => true,
      split: (_params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        throw new CanopyClientError({
          kind: 'not_found',
          code: 'core.chat.notFound',
          message: 'A chat the split names was not found.',
          retry: { kind: 'never' },
        });
      },
    });
    const caught = await refusedRoute
      .split({ source, targets: [{ destination: dest, chatIds: ['c1'] }] })
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(CanopyOperationError);
    expect(caught).toMatchObject({
      payload: { kind: 'not_found', code: 'core.chat.notFound' },
    });
  });
});

describe('split-temporary-workspace-items daemon and main branches (CAN-9908)', () => {
  it('routes chat-moving split, partial target undo, full undo, and finalize through daemon ops without touching main ChatStateService', async () => {
    const {
      migrateSplitChatsAndPlans,
      undoSplitChatsAndPlansTargetMigration,
      undoSplitChatsAndPlansMigration,
      finalizeSplitChatsAndPlansMigration,
      setSplitChatAdmissionForTests,
    } = await import('../../lib/split-temporary-workspace-items');
    const { setChatScopeSplitRouteForTests } =
      await import('../daemon-chat-scope-split-route');
    const splitCalls: unknown[] = [];
    const undoCalls: unknown[] = [];
    const sha = 'b'.repeat(64);
    const recoveryLocation = {
      kind: 'splitRecovery' as const,
      projectId: 'ws-split-daemon',
      recoveryId: 'rec-daemon-1',
    };
    const destA = { projectId: 'ws-dst-a', worktreeId: 'wt-dst-a' };
    const destB = { projectId: 'ws-dst-b', worktreeId: 'wt-dst-b' };

    setSplitChatAdmissionForTests(() => false);
    setChatScopeSplitRouteForTests({
      flush: () => Promise.resolve(),
      split: (params) => {
        splitCalls.push(params);
        return Promise.resolve({
          outcome: 'applied',
          recoveryLocation,
          destinations: [
            {
              destination: destA,
              migratedChatIds: ['chat-a'],
              migratedArchiveIds: ['arch-a'],
              chatBaselines: [
                { chatId: 'chat-a', tabSha256: sha, questionsSha256: sha },
              ],
            },
            {
              destination: destB,
              migratedChatIds: ['chat-b'],
              migratedArchiveIds: [],
              chatBaselines: [
                { chatId: 'chat-b', tabSha256: sha, questionsSha256: sha },
              ],
            },
          ],
          removedSourceChatIds: ['chat-a', 'chat-b', 'chat-del'],
          removedSourceArchiveIds: ['arch-a'],
        });
      },
      undo: (params) => {
        undoCalls.push(params);
        return Promise.resolve({
          outcome: 'applied',
          restoredChatIds: params.restoreChatIds ?? ['chat-b', 'chat-del'],
          restoredArchiveIds: params.restoreArchiveIds ?? [],
          prunedDestinations: [],
          preservedDestinations: [],
          discardedRecovery:
            params.mode === 'discard' || params.discardRecovery === true,
        });
      },
    });
    try {
      const makeTab = (
        id: string,
      ): {
        id: string;
        title: string;
        createdAt: string;
        messages: never[];
      } => ({
        id,
        title: id,
        createdAt: '2026-12-18T00:00:00.000Z',
        messages: [],
      });
      const emptyBucket = {
        chatTabs: [],
        fileTabs: [],
        archivedChats: [],
        executions: [],
        plans: [],
        attachmentNames: [],
      };
      const targetA = {
        repoId: 'repo-a',
        destinationWorkspaceId: destA.projectId,
        destinationWorktreeId: destA.worktreeId,
        oldCheckoutPath: '/tmp/old/repo-a',
        newCheckoutPath: '/tmp/new/repo-a',
      };
      const targetB = {
        repoId: 'repo-b',
        destinationWorkspaceId: destB.projectId,
        destinationWorktreeId: destB.worktreeId,
        oldCheckoutPath: '/tmp/old/repo-b',
        newCheckoutPath: '/tmp/new/repo-b',
      };
      const undo = await migrateSplitChatsAndPlans({
        workspaceId: 'ws-split-daemon',
        worktreeId: 'wt-src',
        analysis: {
          perRepo: new Map([
            [
              'repo-a',
              {
                ...emptyBucket,
                chatTabs: [makeTab('chat-a')],
                archivedChats: [
                  {
                    tab: makeTab('arch-a'),
                    archivedAt: '2026-12-18T00:00:00Z',
                    turnCount: 0,
                  },
                ],
              },
            ],
            ['repo-b', { ...emptyBucket, chatTabs: [makeTab('chat-b')] }],
            ['repo-del', { ...emptyBucket, chatTabs: [makeTab('chat-del')] }],
          ]),
          root: emptyBucket,
        },
        targets: [targetA, targetB],
        hardDeleteRepoIds: new Set(['repo-del']),
      });
      expect(splitCalls).toHaveLength(1);
      expect(splitCalls[0]).toMatchObject({
        source: { projectId: 'ws-split-daemon', worktreeId: 'wt-src' },
        hardDeleteChatIds: ['chat-del'],
      });
      expect(undo.daemonChatSplit?.recoveryLocation).toEqual(recoveryLocation);

      // Partial target undo keeps the recovery backup intact (discardRecovery: false).
      await undoSplitChatsAndPlansTargetMigration(undo, targetA);
      expect(undoCalls[0]).toMatchObject({
        recoveryLocation,
        restoreChatIds: ['chat-a'],
        restoreArchiveIds: ['arch-a'],
        discardRecovery: false,
      });

      // Full undo afterwards restores remaining items and discards backup.
      await undoSplitChatsAndPlansMigration(undo);
      expect(undoCalls[1]).toMatchObject({
        recoveryLocation,
        discardRecovery: true,
      });
      expect(undo.daemonChatSplit).toBeUndefined();

      // Finalize discard path calls mode: 'discard'.
      const undo2 = await migrateSplitChatsAndPlans({
        workspaceId: 'ws-split-daemon',
        worktreeId: 'wt-src',
        analysis: {
          perRepo: new Map([
            ['repo-a', { ...emptyBucket, chatTabs: [makeTab('chat-a')] }],
          ]),
          root: emptyBucket,
        },
        targets: [targetA],
      });
      await finalizeSplitChatsAndPlansMigration(undo2);
      expect(undoCalls[2]).toMatchObject({
        recoveryLocation,
        mode: 'discard',
      });

      // Minor (a): cleanup-pending discard keeps the recovery handle intact and
      // surfaces an error from finalize so split-temporary-workspace records a warning.
      const undo3 = await migrateSplitChatsAndPlans({
        workspaceId: 'ws-split-daemon',
        worktreeId: 'wt-src',
        analysis: {
          perRepo: new Map([
            ['repo-a', { ...emptyBucket, chatTabs: [makeTab('chat-a')] }],
          ]),
          root: emptyBucket,
        },
        targets: [targetA],
      });
      setChatScopeSplitRouteForTests({
        flush: () => Promise.resolve(),
        split: () => Promise.reject(new Error('unused')),
        undo: () =>
          Promise.resolve({
            outcome: 'applied',
            restoredChatIds: ['chat-a'],
            restoredArchiveIds: [],
            prunedDestinations: [],
            preservedDestinations: [],
            discardedRecovery: false,
            recoveryCleanupPending: true,
          }),
      });
      await expect(finalizeSplitChatsAndPlansMigration(undo3)).rejects.toThrow(
        /cleanup is pending/i,
      );
      expect(undo3.daemonChatSplit?.recoveryLocation).toEqual(recoveryLocation);
      await undoSplitChatsAndPlansMigration(undo3);
      expect(undo3.daemonChatSplit?.recoveryLocation).toEqual(recoveryLocation);

      // F1 defense-in-depth: target undo refuses silently skipping chat restore
      // when the daemon recovery handle is missing.
      undo3.daemonChatSplit = undefined;
      await expect(
        undoSplitChatsAndPlansTargetMigration(undo3, targetA),
      ).rejects.toThrow(/recovery handle is missing/i);
    } finally {
      setChatScopeSplitRouteForTests(undefined);
      setSplitChatAdmissionForTests(undefined);
    }
  }, 30_000);

  it('attributes canonical live and archived chat attachments without constructing ChatStateService (CAN-9908 C1)', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } =
      await import('node:fs');
    const { tmpdir } = await import('node:os');
    const nodePath = await import('node:path');
    const join = (...parts: string[]): string => nodePath.join(...parts);
    const { StorageWriteRefusedError } =
      await import('@canopy/core-runtime/storage');
    const chatStateModule = await import('../../services/chat-state-service');
    const { ChatStorageV2 } = await import('../../lib/chat-storage-v2');
    const { ChatStateV2Backend } =
      await import('../../services/chat-state-v2-backend');
    const {
      resolveChatArchivesFilePath,
      resolveChatJournalFilePath,
      resolveChatTabsFilePath,
    } = await import('../../lib/resolve-worktree');
    const { getWorktreeAttachmentsDir } = await import('../../lib/paths');
    const {
      analyzeSplitWorktreeItems,
      hasSplitWorktreeStoredItems,
      migrateSplitChatsAndPlans,
      setSplitChatAdmissionForTests,
    } = await import('../../lib/split-temporary-workspace-items');
    const { setChatScopeSplitRouteForTests } =
      await import('../daemon-chat-scope-split-route');

    const priorDataDir = process.env.CANOPY_DATA_DIR;
    const tempRoot = mkdtempSync(join(tmpdir(), 'split-c1-canon-'));
    process.env.CANOPY_DATA_DIR = tempRoot;
    const wsId = 'ws-c1-src';
    const wtId = 'wt-c1-src';
    const dstWs = 'ws-c1-dst';
    const dstWt = 'wt-c1-dst';
    const attDir = getWorktreeAttachmentsDir(wsId, wtId);
    mkdirSync(attDir, { recursive: true });
    writeFileSync(join(attDir, 'live-msg.png'), 'live-bytes');
    writeFileSync(join(attDir, 'revert-att.png'), 'revert-bytes');
    writeFileSync(join(attDir, 'arch-msg.png'), 'arch-bytes');

    // Seed real canonical format-4 storage with a live chat + archived chat + attachments.
    const store = ChatStorageV2.fromLegacyPaths({
      tabs: resolveChatTabsFilePath(wsId, wtId),
      archives: resolveChatArchivesFilePath(wsId, wtId),
      journal: resolveChatJournalFilePath(wsId, wtId),
    });
    await store.migrate(() =>
      Promise.resolve({
        revision: 0,
        index: { activeTabId: '', runtimeByChatId: {} },
        recovery: {
          receipts: [],
          mutationIds: [],
          removedTabIds: [],
          removedArchiveEntryIds: [],
          removedMessageIds: [],
        },
        chats: (async function* (): AsyncGenerator<never> {})(),
      }),
    );
    const backend = new ChatStateV2Backend(store, { enableFormat4: true });
    await backend.transact(
      () => [
        {
          type: 'tab.created',
          tab: {
            id: 'canon-live',
            title: 'Canonical Live',
            createdAt: '2026-12-18T00:00:00.000Z',
            selectedRepoId: 'repo-a',
            pendingRevertAttachmentPath: join(attDir, 'revert-att.png'),
            messages: [
              {
                id: 'm-live',
                role: 'user',
                timestamp: 1766016001000,
                attachmentPaths: [join(attDir, 'live-msg.png')],
                blocks: [],
              },
            ],
          },
        },
        {
          type: 'archive.upserted',
          entry: {
            archivedAt: '2026-12-18T00:01:00.000Z',
            turnCount: 1,
            unread: false,
            tab: {
              id: 'canon-arch',
              title: 'Canonical Archived',
              createdAt: '2026-12-18T00:00:00.000Z',
              selectedRepoId: 'repo-a',
              messages: [
                {
                  id: 'm-arch',
                  role: 'user',
                  timestamp: 1766016002000,
                  attachmentPromptContexts: [
                    {
                      attachmentPath: join(attDir, 'arch-msg.png'),
                      promptKind: 'in-app-browser-resource',
                    },
                  ],
                  blocks: [],
                },
              ],
            },
          },
        },
      ],
      { source: 'renderer-command', mutationId: 'seed-c1-canon' },
    );

    const flushCalls: unknown[] = [];
    const splitCalls: unknown[] = [];
    const getServiceSpy = jest
      .spyOn(chatStateModule, 'getChatStateService')
      .mockImplementation(() => {
        throw new StorageWriteRefusedError(
          'chat_storage_v2',
          'electron_main',
          'daemon_owned',
        );
      });
    setSplitChatAdmissionForTests(() => false);
    setChatScopeSplitRouteForTests({
      flush: (s) => {
        flushCalls.push(s);
        return Promise.resolve();
      },
      split: (params) => {
        splitCalls.push(params);
        return Promise.resolve({
          outcome: 'applied',
          recoveryLocation: {
            kind: 'splitRecovery',
            projectId: wsId,
            recoveryId: 'rec-c1',
          },
          destinations: [
            {
              destination: { projectId: dstWs, worktreeId: dstWt },
              migratedChatIds: ['canon-live'],
              migratedArchiveIds: ['canon-arch'],
              chatBaselines: [],
              archiveBaselines: [],
            },
          ],
          removedSourceChatIds: ['canon-live'],
          removedSourceArchiveIds: ['canon-arch'],
        });
      },
      undo: () => Promise.reject(new Error('unused')),
    });
    try {
      const analysis = await analyzeSplitWorktreeItems(wsId, wtId, [
        { id: 'repo-a', name: 'Repo A', repoPath: join(tempRoot, 'repo-a') },
      ]);
      expect(flushCalls).toEqual([{ projectId: wsId, worktreeId: wtId }]);
      expect(getServiceSpy).not.toHaveBeenCalled();
      const repoA = analysis.perRepo.get('repo-a');
      expect(repoA?.chatTabs.map((t) => t.id)).toEqual(['canon-live']);
      expect(repoA?.archivedChats.map((e) => e.tab.id)).toEqual(['canon-arch']);
      expect([...(repoA?.attachmentNames ?? [])].sort()).toEqual([
        'arch-msg.png',
        'live-msg.png',
        'revert-att.png',
      ]);
      await expect(hasSplitWorktreeStoredItems(wsId, wtId)).resolves.toBe(true);
      expect(getServiceSpy).not.toHaveBeenCalled();

      // Execute migration using the real analysis (not prebuilt).
      await migrateSplitChatsAndPlans({
        workspaceId: wsId,
        worktreeId: wtId,
        analysis,
        targets: [
          {
            repoId: 'repo-a',
            destinationWorkspaceId: dstWs,
            destinationWorktreeId: dstWt,
            oldCheckoutPath: join(tempRoot, 'old', 'repo-a'),
            newCheckoutPath: join(tempRoot, 'new', 'repo-a'),
          },
        ],
      });
      expect(getServiceSpy).not.toHaveBeenCalled();
      expect(splitCalls).toHaveLength(1);
      const dstAttDir = getWorktreeAttachmentsDir(dstWs, dstWt);
      expect(existsSync(join(dstAttDir, 'live-msg.png'))).toBe(true);
      expect(existsSync(join(dstAttDir, 'revert-att.png'))).toBe(true);
      expect(existsSync(join(dstAttDir, 'arch-msg.png'))).toBe(true);
    } finally {
      getServiceSpy.mockRestore();
      setChatScopeSplitRouteForTests(undefined);
      setSplitChatAdmissionForTests(undefined);
      if (priorDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = priorDataDir;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('preserves request key and destination data on unknown daemon split outcome when both replies are lost (CAN-9908 F2)', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } =
      await import('node:fs');
    const { tmpdir } = await import('node:os');
    const nodePath = await import('node:path');
    const join = (...parts: string[]): string => nodePath.join(...parts);
    const { CanopyOutcomeUnknownError } =
      await import('@canopy/core-client/outcome');
    const { getWorktreeAttachmentsDir } = await import('../../lib/paths');
    const {
      migrateSplitChatsAndPlans,
      setSplitChatAdmissionForTests,
      SplitItemsMigrationRollbackError,
    } = await import('../../lib/split-temporary-workspace-items');
    const { createChatScopeSplitRoute, setChatScopeSplitRouteForTests } =
      await import('../daemon-chat-scope-split-route');

    const priorDataDir = process.env.CANOPY_DATA_DIR;
    const tempRoot = mkdtempSync(join(tmpdir(), 'split-f2-unknown-'));
    process.env.CANOPY_DATA_DIR = tempRoot;
    const wsId = 'ws-f2-src';
    const wtId = 'wt-f2-src';
    const dstWs = 'ws-f2-dst';
    const dstWt = 'wt-f2-dst';
    const srcAttDir = getWorktreeAttachmentsDir(wsId, wtId);
    mkdirSync(srcAttDir, { recursive: true });
    writeFileSync(join(srcAttDir, 'keep-me.png'), 'attachment-bytes');

    const seenKeys: string[] = [];
    const undoCalls: unknown[] = [];
    const route = createChatScopeSplitRoute({
      route: () => 'daemon',
      platform: () => 'linux',
      workspaceType: () => 'single-repo',
      registryComplete: () => true,
      split: (params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        seenKeys.push(params._meta.idempotencyKey);
        // Simulate split committing on daemon while BOTH replies are lost.
        throw new CanopyOutcomeUnknownError();
      },
      splitUndo: (params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        undoCalls.push(params);
        return Promise.reject(new Error('undo must not run without handle'));
      },
    });

    setSplitChatAdmissionForTests(() => false);
    setChatScopeSplitRouteForTests(route);
    try {
      const emptyBucket = {
        chatTabs: [],
        fileTabs: [],
        archivedChats: [],
        executions: [],
        plans: [],
        attachmentNames: [],
      };
      const caught = await migrateSplitChatsAndPlans({
        workspaceId: wsId,
        worktreeId: wtId,
        analysis: {
          perRepo: new Map([
            [
              'repo-a',
              {
                ...emptyBucket,
                chatTabs: [
                  {
                    id: 'chat-a',
                    title: 'Chat A',
                    createdAt: '2026-12-18T00:00:00.000Z',
                    messages: [],
                  },
                ],
                attachmentNames: ['keep-me.png'],
              },
            ],
          ]),
          root: emptyBucket,
        },
        targets: [
          {
            repoId: 'repo-a',
            destinationWorkspaceId: dstWs,
            destinationWorktreeId: dstWt,
            oldCheckoutPath: join(tempRoot, 'old', 'repo-a'),
            newCheckoutPath: join(tempRoot, 'new', 'repo-a'),
          },
        ],
      }).catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(SplitItemsMigrationRollbackError);
      const rollbackErr = caught as InstanceType<
        typeof SplitItemsMigrationRollbackError
      >;
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]).toBe(seenKeys[1]);
      expect(rollbackErr.daemonSplitRequestKey).toBe(seenKeys[0]);
      // Undo must NOT run with no handle, and destination attachments must survive!
      expect(undoCalls).toEqual([]);
      expect(
        existsSync(
          join(getWorktreeAttachmentsDir(dstWs, dstWt), 'keep-me.png'),
        ),
      ).toBe(true);
    } finally {
      setChatScopeSplitRouteForTests(undefined);
      setSplitChatAdmissionForTests(undefined);
      if (priorDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = priorDataDir;
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);
});

// CAN-6995 / CAN-9909 Z-ING-b: Electron main's host turn pauses (approval
// waits) follow the agent host route: in process its own chat state service
// commits them; under the daemon route core.chat.turnPause.commit does, keyed
// by its params, one per chat at a time, and never falls back.
describe('core.chat.turnPause.commit desktop route (CAN-9909 Z-ING-b)', () => {
  const pause = {
    projectId: 'ws-pause',
    worktreeId: 'wt-pause',
    chatId: 'chat-pause',
    type: 'PauseOpened' as const,
    ownerKind: 'approval' as const,
    ownerId: 'approval-1',
  };

  it('commits in process under the in_process route and sends nothing to the daemon', async () => {
    const { commitChatTurnPause } = await import('../daemon-chat-ingest-route');
    const committed: unknown[] = [];
    const session = jest.fn();
    await commitChatTurnPause(
      pause,
      (inProcess) => {
        committed.push(inProcess);
        return Promise.resolve();
      },
      { route: () => 'in_process', platform: () => 'darwin', session },
    );
    expect(committed).toEqual([pause]);
    expect(session).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'sends core.chat.turnPause.commit with the key its params determine under the daemon route on %s, never in process',
    async (platform) => {
      const { commitChatTurnPause } =
        await import('../daemon-chat-ingest-route');
      const sent: Array<{ operation: string; params: unknown }> = [];
      const inProcess = jest.fn(() => Promise.resolve());
      await commitChatTurnPause(pause, inProcess, {
        route: () => 'daemon',
        platform: () => platform,
        session: () =>
          Promise.resolve({
            instruction: (operation: string, params: unknown) => {
              sent.push({ operation, params });
              return Promise.resolve({ committed: true });
            },
          } as never),
      });
      expect(inProcess).not.toHaveBeenCalled();
      expect(sent).toEqual([
        {
          operation: 'core.chat.turnPause.commit',
          params: {
            scope: { projectId: 'ws-pause', worktreeId: 'wt-pause' },
            chatId: 'chat-pause',
            type: 'PauseOpened',
            ownerKind: 'approval',
            ownerId: 'approval-1',
            _meta: {
              idempotencyKey:
                'pause:chat-pause::approval:PauseOpened:approval-1',
            },
          },
        },
      ]);
    },
  );

  it('keeps a daemon refusal typed and never commits in process instead', async () => {
    const { commitChatTurnPause } = await import('../daemon-chat-ingest-route');
    const { CanopyClientError } = await import('@canopy/core-client');
    const inProcess = jest.fn(() => Promise.resolve());
    const refusal: CanopyErrorPayload = {
      kind: 'not_found',
      code: 'core.chat.ingest.chatNotFound',
      message: 'The chat was not found in this scope.',
      retry: { kind: 'never' },
    };
    await expect(
      commitChatTurnPause(pause, inProcess, {
        route: () => 'daemon',
        platform: () => 'darwin',
        session: () =>
          Promise.resolve({
            instruction: () => Promise.reject(new CanopyClientError(refusal)),
          } as never),
      }),
    ).rejects.toMatchObject({ payload: refusal });
    expect(inProcess).not.toHaveBeenCalled();
  });

  it("sends one chat's pauses in the order main made them, one at a time", async () => {
    const { commitChatTurnPause } = await import('../daemon-chat-ingest-route');
    const order: string[] = [];
    let releaseOpen: (() => void) | undefined;
    const session = (): Promise<never> =>
      Promise.resolve({
        instruction: (_operation: string, params: { type: string }) => {
          order.push(`start:${params.type}`);
          if (params.type === 'PauseOpened')
            return new Promise((resolve) => {
              releaseOpen = (): void => {
                order.push('end:PauseOpened');
                resolve({ committed: true });
              };
            });
          order.push('end:PauseClosed');
          return Promise.resolve({ committed: true });
        },
      } as never);
    const options = {
      route: () => 'daemon' as const,
      platform: () => 'darwin' as const,
      session,
    };
    const opened = commitChatTurnPause(pause, () => Promise.resolve(), options);
    const closed = commitChatTurnPause(
      { ...pause, type: 'PauseClosed' },
      () => Promise.resolve(),
      options,
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['start:PauseOpened']);
    releaseOpen?.();
    await Promise.all([opened, closed]);
    expect(order).toEqual([
      'start:PauseOpened',
      'end:PauseOpened',
      'start:PauseClosed',
      'end:PauseClosed',
    ]);
  });
});
