import type * as InMemoryApprovalDaemonModule from '../../__tests__/helpers/in-memory-approval-daemon';
import type * as ChatIngestRouteModule from '../../canopy-runtime/daemon-chat-ingest-route';
import {
  registerApprovalSecretConsumer,
  resetPendingApprovalsForTests,
  resolveApprovalSecretInput,
  resolveApproval,
  resolveApprovalFromMain,
  pendingApprovalRequests,
} from '../../approvals/pending-approvals';
import { requestApprovalDecision } from '../../approvals/prompt-bridge';
import { getApprovalAuthorityRevision } from '../../approvals/rule-revisions';
import { sharedApprovalDaemon } from '../../__tests__/helpers/in-memory-approval-daemon';
import { windowAgentInterfacePort } from '../../agent-host-adapters/window-agent-interface-port';
import {
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import { modelGatewayAccountFields } from '@canopy/desktop-shared/lib/org-enforced-parsing';
import {
  resolveModelGatewayIndex,
  gatewayRequirementForOwner,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import { createDesktopTranscriptReadPort } from '../desktop-transcript-read-port';
import { registerSharedRunCommentRouteSuite } from './shared-run-comment-route-suite';
// Runs the shared agent action conformance suite against the desktop host:
// the real desktop surface, environment port, and dispatcher, over in-memory
// chat state, workspace reads, renderer bridge, and watcher service.

interface MockWatcher {
  id: string;
  trigger: string;
  status: 'active';
  label: string;
  target: Record<string, unknown> & { kind: string; chatId?: string };
  destination: { projectId: string; worktreeId: string; chatId: string };
  createdByToolUseId?: string;
}

const mockWatcherState: {
  watchers: MockWatcher[];
  /** Fired watchers stay findable by the key that armed them. */
  fired: MockWatcher[];
  isIdle: (target: MockWatcher['target']) => boolean;
  /** Whether a chat's turn finished; null names the chat's first turn. */
  turnFinished: (
    target: MockWatcher['target'],
    turnUserMessageId: string | null,
  ) => boolean;
  next: number;
  /** Rejects the next watcher setup, as a service failure would. */
  failNextSetup: boolean;
} = {
  failNextSetup: false,
  watchers: [],
  fired: [],
  isIdle: () => false,
  turnFinished: () => false,
  next: 0,
};

let mockChatPort: unknown = null;

/** Runs as a message to another chat commits, before its admission check. */
let beforeSendAdmission: (() => void) | undefined;

// The production core-daemon approval module behind main's route, in-process:
// only the transport is replaced (CAN-9909).
jest.mock(
  '../../canopy-runtime/daemon-approval-pending-route',
  (): unknown =>
    jest
      .requireActual<
        typeof InMemoryApprovalDaemonModule
      >('../../__tests__/helpers/in-memory-approval-daemon')
      .sharedApprovalDaemon().route,
);

/** Ends every open approval, as a daemon restart would. */
function resetApprovals(): void {
  resetPendingApprovalsForTests();
  sharedApprovalDaemon().disconnect();
}

jest.mock('../../lib/workspace-registry', () => ({
  ...jest.requireActual<object>('../../lib/workspace-registry'),
  isCoworkWorkspace: (): boolean => false,
}));

// CAN-9909 Z-ING-b: the compiled rows send an approval card's turn pause to
// core-daemon. This world keeps chats in process (pauseTurnsInProcess), so
// its pauses stay with main's chat state.
jest.mock('../../canopy-runtime/daemon-chat-ingest-route', () => {
  const actual = jest.requireActual<typeof ChatIngestRouteModule>(
    '../../canopy-runtime/daemon-chat-ingest-route',
  );
  return {
    ...actual,
    commitChatTurnPause: (
      ...[pause, inProcess]: Parameters<typeof actual.commitChatTurnPause>
    ): Promise<void> =>
      actual.commitChatTurnPause(pause, inProcess, {
        route: () => 'in_process',
      }),
  };
});

jest.mock('../../project-discovery/bots', () => ({
  isBotAccessAllowed: (): Promise<boolean> => Promise.resolve(false),
}));

jest.mock('../../ipc/chat-state', () => {
  const actual = jest.requireActual<object>('../../ipc/chat-state');
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(actual),
      getChatStateCommandPort: {
        value: (): unknown => mockChatPort,
        enumerable: true,
      },
    },
  );
});

jest.mock('../../app-advisor/watchers', () => {
  const sameDestination = (
    watcher: MockWatcher,
    destination: MockWatcher['destination'],
  ): boolean => watcher.destination.chatId === destination.chatId;
  const summary = (watcher: MockWatcher): Record<string, unknown> => ({
    ...watcher,
  });
  return {
    getAppAdvisorWatcherService: (): object => ({
      fireIfTurnSettled: (
        watcherId: string,
        destination: MockWatcher['destination'],
        turnUserMessageId: string | null,
      ): Promise<boolean> => {
        const watcher = mockWatcherState.watchers.find(
          (candidate) =>
            candidate.id === watcherId &&
            sameDestination(candidate, destination),
        );
        if (
          !watcher ||
          !mockWatcherState.turnFinished(watcher.target, turnUserMessageId)
        ) {
          return Promise.resolve(false);
        }
        mockWatcherState.watchers = mockWatcherState.watchers.filter(
          (candidate) => candidate !== watcher,
        );
        mockWatcherState.fired.push(watcher);
        return Promise.resolve(true);
      },
      search: (
        input: { includeActive?: boolean },
        destination: MockWatcher['destination'],
      ): Promise<object> =>
        Promise.resolve({
          catalog: [],
          activeWatchers:
            input.includeActive === false
              ? []
              : mockWatcherState.watchers
                  .filter((watcher) => sameDestination(watcher, destination))
                  .map(summary),
        }),
      // Chat watchers as SearchWatchers lists them: the canonical projection.
      projectCanonicalChatWatchers: (recipient: {
        destination: MockWatcher['destination'];
      }): Promise<object[]> =>
        Promise.resolve(
          mockWatcherState.watchers
            .filter((watcher) =>
              sameDestination(watcher, recipient.destination),
            )
            .map((watcher) => ({
              id: watcher.id,
              trigger: 'project_task_chat_completion',
              status: watcher.status,
              target: {
                projectId: watcher.target.projectId,
                taskId: watcher.target.worktreeId,
                chatId: watcher.target.chatId,
              },
            })),
        ),
      list: (destination: MockWatcher['destination']): Promise<object[]> =>
        Promise.resolve(
          mockWatcherState.watchers
            .filter((watcher) => sameDestination(watcher, destination))
            .map(summary),
        ),
      findWatcherCreatedBy: (
        toolUseId: string,
        destination: MockWatcher['destination'],
      ): Promise<object | null> => {
        const found = [
          ...mockWatcherState.watchers,
          ...mockWatcherState.fired,
        ].find(
          (watcher) =>
            watcher.createdByToolUseId === toolUseId &&
            sameDestination(watcher, destination),
        );
        return Promise.resolve(found ? summary(found) : null);
      },
      setup: (
        input: {
          watchers: {
            trigger: string;
            label?: string;
            target: MockWatcher['target'];
            armForNextCompletion?: boolean;
            allowDuplicate?: boolean;
          }[];
        },
        destination: MockWatcher['destination'],
        context?: { toolUseId?: string },
      ): Promise<object> => {
        if (mockWatcherState.failNextSetup) {
          mockWatcherState.failNextSetup = false;
          return Promise.resolve({
            ok: false,
            error: 'The watcher could not be saved.',
            rejectedIndex: 0,
          });
        }
        for (let index = 0; index < input.watchers.length; index += 1) {
          const entry = input.watchers[index];
          if (!entry) continue;
          if (entry.target.chatId === destination.chatId) {
            return Promise.resolve({
              ok: false,
              error: 'A chat watcher cannot watch itself.',
              rejectedIndex: index,
            });
          }
          if (
            entry.armForNextCompletion !== true &&
            mockWatcherState.isIdle(entry.target)
          ) {
            return Promise.resolve({
              ok: false,
              error: 'The target chat is idle.',
              rejectedIndex: index,
            });
          }
        }
        // Mirrors the service's dedupe key: trigger, target, and destination.
        const dedupeKey = (
          trigger: string,
          target: MockWatcher['target'],
        ): string => JSON.stringify({ trigger, target, destination });
        const results = input.watchers.map((entry): object => {
          const existing =
            entry.allowDuplicate === true
              ? undefined
              : mockWatcherState.watchers.find(
                  (watcher) =>
                    dedupeKey(watcher.trigger, watcher.target) ===
                    dedupeKey(entry.trigger, entry.target),
                );
          if (existing) {
            return { status: 'deduped', watcher: summary(existing) };
          }
          mockWatcherState.next += 1;
          const watcher: MockWatcher = {
            id: `watcher-${mockWatcherState.next}`,
            trigger: entry.trigger,
            status: 'active',
            label: entry.label ?? '',
            target: entry.target,
            destination,
            ...(context?.toolUseId
              ? { createdByToolUseId: context.toolUseId }
              : {}),
          };
          mockWatcherState.watchers.push(watcher);
          return { status: 'created', watcher: summary(watcher) };
        });
        return Promise.resolve({ ok: true, results });
      },
      deleteAgentWatchers: (
        input: { watcherIds: string[] },
        destination: MockWatcher['destination'],
      ): Promise<object> =>
        Promise.resolve({
          ok: true,
          results: input.watcherIds.map((watcherId) => {
            const index = mockWatcherState.watchers.findIndex(
              (watcher) =>
                watcher.id === watcherId &&
                sameDestination(watcher, destination),
            );
            if (index < 0) return { watcherId, status: 'not_found' };
            mockWatcherState.watchers.splice(index, 1);
            return { watcherId, status: 'deleted' };
          }),
        }),
    }),
  };
});

/**
 * While `active`, the installed-item port's owner, admission and writes are
 * stand-ins, so its approval runs alone; otherwise every call is real.
 */
const mockInstalledItems: {
  active: boolean;
  uninstall: jest.Mock;
  forceRemoval: jest.Mock;
} = {
  active: false,
  uninstall: jest.fn(),
  forceRemoval: jest.fn(),
};

/** `actual`'s exports, with `overrides` used instead while stand-ins are active. */
function mockWhileInstalledItemsActive(
  actual: object,
  overrides: Record<string, () => unknown>,
): object {
  const descriptors = Object.getOwnPropertyDescriptors(actual);
  for (const [name, standIn] of Object.entries(overrides)) {
    const real = descriptors[name];
    descriptors[name] = {
      enumerable: true,
      get: (): unknown =>
        mockInstalledItems.active
          ? standIn()
          : real?.get
            ? real.get.call(actual)
            : real?.value,
    };
  }
  return Object.defineProperties({}, descriptors);
}

jest.mock('../../lib/project-owner', () =>
  mockWhileInstalledItemsActive(
    jest.requireActual<object>('../../lib/project-owner'),
    {
      resolveProjectSavedOwner: () => (): Promise<{ kind: 'personal' }> =>
        Promise.resolve({ kind: 'personal' }),
    },
  ),
);

jest.mock('../../installed-items/installed-item-admission', () =>
  mockWhileInstalledItemsActive(
    jest.requireActual<object>(
      '../../installed-items/installed-item-admission',
    ),
    {
      installedItemMutationAdmission:
        () =>
        (context: unknown): Promise<object> =>
          Promise.resolve({
            requestedScope: context,
            validateCurrent: (): Promise<void> => Promise.resolve(),
          }),
    },
  ),
);

jest.mock('../../installed-items/installed-item-service', () =>
  mockWhileInstalledItemsActive(
    jest.requireActual<object>('../../installed-items/installed-item-service'),
    {
      canonicalUninstallTarget:
        () =>
        (target: unknown): Promise<unknown> =>
          Promise.resolve(target),
      installedItemService: () => ({
        uninstall: mockInstalledItems.uninstall,
      }),
    },
  ),
);

jest.mock('../../canopy-runtime/mcp-removal-dispatch', () =>
  mockWhileInstalledItemsActive(
    jest.requireActual<object>('../../canopy-runtime/mcp-removal-dispatch'),
    { forceMcpRemovalThroughCore: () => mockInstalledItems.forceRemoval },
  ),
);

import {
  AgentPortError,
  createSharedRunCommentsActionFamily,
  transcriptReadActionSchema,
  createInMemoryAgentActionLimits,
  createInMemoryAgentActionReceipts,
  type AgentActionCall,
  type AgentSharedRunCommentsPort,
  type AgentTranscriptReadOwner,
  type AgentExperimentWriteResult,
  type AgentInventorySyncState,
  type AgentModelList,
} from '@canopy/agent-actions';
import {
  createConformanceTranscriptStore,
  createLimitCommitFailures,
  createWriteHolds,
  loadConformanceWorld,
  runAgentActionConformance,
  type AgentConformanceWorldControl,
  type AgentConformanceWriteHold,
  type ConformanceWorld,
} from '@canopy/agent-actions/conformance';
import type {
  ChatCommandRequest,
  ChatCommandResult,
  ChatStateCommandPort,
  ChatStateSnapshot,
  PersistedChatMessage,
  PersistedChatTab,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import type { CanopyInjectedToolRuntime } from '../../canopy-tools/core';
import { createDesktopRuntime } from '../../canopy-runtime/desktop-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  createDesktopEnvironmentPort,
  desktopEnvironmentPortDeps,
} from '../desktop-environment-port';
import { DESKTOP_AGENT_ACTION_LIMITS } from '../desktop-limits-port';
import { chatSendAdmissionCheck } from '../../services/chat-send-admission';
import {
  markChatApprovalStateChanged,
  markWorkspaceApprovalRulesChanged,
} from '../../approvals/rule-revisions';
import {
  clearLiveApprovalMode,
  setLiveApprovalMode,
} from '../../approvals/live-approval-modes';
import * as chatTarget from '../../project-discovery/chat-target';
import * as senderContext from '../../agent-messaging/sender-context';
import { createDesktopSplitPort } from '../desktop-split-port';
import { createDesktopSettingsPort } from '../desktop-settings-port';
import { createDesktopRemoteControlDialogPort } from '../desktop-remote-control-dialog-port';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { createDesktopAgentActionSurface } from '../desktop-surface';
import { desktopAgentActionCapabilities } from '../desktop-surface';
import { desktopChatWatcherPort } from '../desktop-watcher-port';
import {
  seedEmptyApprovalRuleSources,
  seedWorkspaceApprovals,
} from '../../__tests__/helpers/approval-rule-sources';
import type { DesktopCanopyDispatcher } from '../../canopy-runtime/desktop-runtime';
import type {
  ApprovalMode,
  ApprovalRequestEvent,
  ApprovalRule,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  createApprovalSession,
  type ApprovalSessionHandle,
} from '../../approvals/approval-service';
import {
  reevaluatePendingApprovalsForChat,
  requestChatApproval,
} from '../../approvals/approval-session-registry';
import { createDesktopInstalledItemsPort } from '../desktop-installed-items-port';
import { createDesktopSharedRunCommentsPort } from '../desktop-shared-run-comments-port';
import { createDesktopSharedArtifactsPort } from '../desktop-shared-artifacts-port';
import { desktopAgentActionPorts } from '../desktop-host';
import { SharedArtifactHostedError } from '../../shared-artifacts/hosted-client';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  SharedRunCommentStateSchema,
  type SharedArtifact,
  type SharedRunCommentState,
} from '@canopy/protocol/canopy-core';
import {
  getChatStateService,
  resetChatStateServiceForTests,
} from '../../services/chat-state-service';
import { createChatStateServiceFixture } from '../../__tests__/helpers/chat-state-service-fixture';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import { CHAT_STORAGE_WRITER_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';

const inProcessRoute = (): AgentHostRoute => 'in_process';

/**
 * The compiled rows less the two chat writer rows, as a host that keeps chats
 * in process reads them: Electron main writes its own chats.
 */
const IN_PROCESS_CHAT_ROWS = STORAGE_OWNERSHIP.filter(
  ({ id }) =>
    !(CHAT_STORAGE_WRITER_NAMESPACES as readonly string[]).includes(id),
);

/**
 * CAN-6995: an approval card pauses its calling turn through main's chat
 * state, which the compiled rows refuse to build: core-daemon owns chats.
 * The boundaries below run main's chat state on a host that keeps chats in
 * process, and stub the pause itself (CAN-5827).
 */
function pauseTurnsInProcess(): { restore: () => Promise<void> } {
  const chats = createChatStateServiceFixture({
    ownershipRows: IN_PROCESS_CHAT_ROWS,
  });
  resetChatStateServiceForTests(chats.service);
  const pause = jest
    .spyOn(chats.service, 'commitTurnPause')
    .mockResolvedValue(undefined);
  return {
    restore: async (): Promise<void> => {
      pause.mockRestore();
      resetChatStateServiceForTests();
      await chats.dispose();
    },
  };
}

function sharedRunCommentsFake(): AgentSharedRunCommentsPort<CanopyInjectedToolRuntime> {
  let state = commentState([]).comments;
  return {
    list: () =>
      Promise.resolve({ comments: state, lastSeenCommentRevision: 0 }),
    write: (_chat, request) => {
      if (request.type === 'shared_run.comment.create') {
        const [started] = commentState([request.body]).comments.commentThreads;
        if (started)
          state = {
            ...state,
            commentThreads: [
              ...state.commentThreads,
              { ...started, id: `web:t${state.commentThreads.length}` },
            ],
          };
        return Promise.resolve({ comments: state });
      }
      const thread = state.commentThreads.find(
        (each) => each.id === request.threadId,
      );
      if (!thread)
        return Promise.reject(
          new AgentPortError('invalid_target', 'No such thread on this run.'),
        );
      const changed =
        request.type === 'shared_run.comment.reply'
          ? {
              ...thread,
              comments: [
                ...thread.comments,
                {
                  id: `c${thread.comments.length}`,
                  author: {
                    userId: 'u1',
                    displayName: '/dev',
                    image: '/avatar.png',
                  },
                  body: request.body,
                  createdAt: '2026-11-25T00:00:00.000Z',
                },
              ],
            }
          : { ...thread, status: request.status };
      state = {
        ...state,
        commentThreads: state.commentThreads.map((each) =>
          each.id === thread.id ? changed : each,
        ),
      };
      return Promise.resolve({ comments: state });
    },
  };
}

/**
 * A shared run's comment state, one thread per body, checked against the
 * operation's own schema so the fakes answer only what production could. A
 * thread on the whole run has no preview; one on a message previews it.
 */
function commentState(
  bodies: readonly string[],
  messageId?: string,
): { comments: SharedRunCommentState } {
  return {
    comments: SharedRunCommentStateSchema.parse({
      commentThreads: bodies.map((body, index) => ({
        id: `web:t${index}`,
        status: 'open',
        anchor:
          messageId === undefined
            ? { kind: 'run' }
            : { kind: 'message', messageId },
        anchorState: 'matched',
        anchorText: messageId === undefined ? null : body.slice(0, 256),
        createdAt: '2026-11-25T00:00:00.000Z',
        comments: [
          {
            id: `c${index}`,
            // People choose their names; a name may start with '/'.
            author: { userId: 'u1', displayName: '/dev', image: '/avatar.png' },
            body,
            createdAt: '2026-11-25T00:00:00.000Z',
          },
        ],
      })),
      commentRevision: bodies.length,
      viewerUserId: 'u1',
    }),
  };
}

const inventorySyncState: AgentInventorySyncState = {
  enabled: true,
  allowIncoming: true,
  signedIn: true,
  syncing: true,
  pausedReason: null,
  deleteStatus: 'idle',
};

const CREATED_AT = '2026-01-01T00:00:00.000Z';

interface ScopeState {
  revision: number;
  tabs: PersistedChatTab[];
  archives: ChatStateSnapshot['archives'];
  running: Set<string>;
  // Each chat's running turn and the turns queued behind it, by user message.
  turns: Map<string, string[]>;
}

function textMessage(
  id: string,
  role: 'user' | 'assistant',
  text: string,
): PersistedChatMessage {
  return { id, role, blocks: [{ type: 'text', text }], timestamp: 0 };
}

function makeDesktopHost(world: ConformanceWorld): {
  surface: ReturnType<typeof createDesktopAgentActionSurface>;
  runtime: CanopyInjectedToolRuntime;
  control: AgentConformanceWorldControl;
  /** Chats the host started that the world did not seed. */
  startedChatIds: () => string[];
  /** The text of each user message a chat holds, in order. */
  userMessages: (chatId: string) => string[];
} {
  const workspaceId = world.workspace.workspaceId;
  const scopes = new Map<string, ScopeState>();
  const scope = (projectId: string, worktreeId: string): ScopeState => {
    const key = `${projectId}/${worktreeId}`;
    let state = scopes.get(key);
    if (!state) {
      state = {
        revision: 0,
        tabs: [],
        archives: [],
        running: new Set(),
        turns: new Map(),
      };
      scopes.set(key, state);
    }
    return state;
  };
  for (const chat of world.chats) {
    const state = scope(workspaceId, chat.worktreeId);
    if (chat.state === 'archived') {
      state.archives.push({
        chatId: chat.chatId,
        title: chat.title,
        archivedAt: CREATED_AT,
        createdAt: CREATED_AT,
        turnCount: 1,
        unread: false,
        restorable: true,
      });
      continue;
    }
    state.tabs.push({
      id: chat.chatId,
      title: chat.title,
      createdAt: CREATED_AT,
      model: chat.modelId,
      messages: chat.lastResponse
        ? [
            textMessage(`${chat.chatId}-ask`, 'user', 'Review it.'),
            textMessage(`${chat.chatId}-reply`, 'assistant', chat.lastResponse),
          ]
        : [],
    });
    if (chat.state === 'running') {
      state.running.add(chat.chatId);
      state.turns.set(chat.chatId, [`${chat.chatId}-seeded-turn`]);
    }
  }
  scope(world.foreign.workspaceId, world.foreign.worktreeId).tabs.push({
    id: world.foreign.chatId,
    title: 'Foreign chat',
    createdAt: CREATED_AT,
    messages: [],
  });

  const worktrees = new Map<string, WorktreeData[]>([
    [
      workspaceId,
      // After the switch a row's ID is its UUID; this fake host keys chats
      // by the world's worktree IDs, so those stand in as the UUIDs.
      world.worktrees.map((worktree) => ({
        uuid: worktree.worktreeId,
        displayName: worktree.worktreeId,
        branchName: worktree.branch,
        label: worktree.name,
        createdAt: CREATED_AT,
        trackedBaseBranch: null,
      })),
    ],
    [
      world.foreign.workspaceId,
      [
        {
          uuid: world.foreign.worktreeId,
          displayName: world.foreign.worktreeId,
          branchName: 'foreign',
          createdAt: CREATED_AT,
          trackedBaseBranch: null,
        },
      ],
    ],
  ]);

  const submitTurn = (
    state: ScopeState,
    chatId: string,
    userMessageId: string,
  ): void => {
    state.running.add(chatId);
    state.turns.set(chatId, [
      ...(state.turns.get(chatId) ?? []),
      userMessageId,
    ]);
  };

  const findTab = (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): PersistedChatTab | undefined =>
    scope(projectId, worktreeId).tabs.find((tab) => tab.id === chatId);

  const result = (
    request: ChatCommandRequest,
    state: ScopeState,
    outcome: ChatCommandResult['outcome'],
  ): ChatCommandResult => ({
    commandId: request.commandId,
    revision: state.revision,
    outcome,
  });

  const transcripts = createConformanceTranscriptStore(world);
  const transcriptOwner = (request: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }): AgentTranscriptReadOwner => ({
    scope: {
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
    },
  });
  const port: ChatStateCommandPort = {
    getState: (request) => {
      const state = scope(request.projectId, request.worktreeId);
      const runtimeByChatId: ChatStateSnapshot['runtimeByChatId'] = {};
      state.running.forEach((chatId) => {
        runtimeByChatId[chatId] = { status: 'streaming', queuedMessageIds: [] };
      });
      return Promise.resolve({
        schemaVersion: 1,
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        revision: state.revision,
        tabsFile: {
          version: 1,
          activeTabId: state.tabs[0]?.id ?? '',
          tabs: state.tabs,
        },
        archives: state.archives,
        runtimeByChatId,
        queue: [],
      });
    },
    getTranscriptPage: (request): Promise<TranscriptPage> => {
      if (request.target?.kind === 'delegation') {
        try {
          const input = transcriptReadActionSchema.parse({
            type: 'chat.transcript.page',
            target: request.target,
            cursor: request.cursor,
          });
          if (input.type !== 'chat.transcript.page')
            throw new Error('Unexpected action.');
          return Promise.resolve(
            transcripts.page(input, transcriptOwner(request)),
          );
        } catch (error) {
          if (
            error instanceof AgentPortError &&
            error.code === 'invalid_target'
          )
            throw new Error('Invalid transcript page cursor');
          throw error;
        }
      }
      const tab = findTab(
        request.projectId,
        request.worktreeId,
        request.chatId,
      );
      const messages = tab?.messages ?? [];
      return Promise.resolve({
        messages,
        totalMessages: messages.length,
        transcriptRevision: 0,
      });
    },
    readTranscriptContent: (request) => {
      const input = transcriptReadActionSchema.parse({
        type: 'chat.content.read',
        target: request.target,
        messageId: request.messageId,
        blockOrdinal: request.blockOrdinal,
        field: request.field,
        fieldSource: request.fieldSource,
        offset: request.offset,
        limit: request.limit,
      });
      if (input.type !== 'chat.content.read')
        throw new Error('Unexpected action.');
      return Promise.resolve(
        transcripts.content(input, transcriptOwner(request)),
      );
    },
    getTranscriptBlocks: (request) => {
      const input = transcriptReadActionSchema.parse({
        type: 'chat.transcript.blocks.page',
        target: request.target,
        messageId: request.messageId,
        firstBlockOrdinal: request.firstBlockOrdinal,
        cursor: request.cursor,
        limit: request.limit,
      });
      if (input.type !== 'chat.transcript.blocks.page')
        throw new Error('Unexpected action.');
      try {
        return Promise.resolve(
          transcripts.rawBlocks(
            { ...input, projection: 'bounded-v1' },
            transcriptOwner(request),
          ),
        );
      } catch (error) {
        if (error instanceof AgentPortError && error.code === 'invalid_target')
          throw new Error('Stale transcript blocks cursor');
        throw error;
      }
    },
    searchTranscript: () => Promise.reject(new Error('unused')),
    readToolOutput: () => Promise.reject(new Error('unused')),
    readVisual: () => Promise.reject(new Error('unused')),
    subscribe: () => () => undefined,
    command: (request) => {
      const state = scope(request.projectId, request.worktreeId);
      const command = request.command;
      state.revision += 1;
      switch (command.type) {
        case 'chat.create_tab':
          state.tabs.push({
            id: command.tabId,
            title: command.title ?? 'New Chat',
            createdAt: CREATED_AT,
            messages: [],
            ...(command.model ? { model: command.model } : {}),
          });
          return Promise.resolve({
            ...result(request, state, 'applied'),
            entityId: command.tabId,
          });
        case 'chat.patch_tab_settings': {
          const tab = state.tabs.find((entry) => entry.id === command.tabId);
          if (!tab) return Promise.resolve(result(request, state, 'not_found'));
          if (command.patch.title) tab.title = command.patch.title;
          return Promise.resolve(result(request, state, 'applied'));
        }
        case 'chat.send_message': {
          const tab = state.tabs.find((entry) => entry.id === command.chatId);
          if (!tab) return Promise.resolve(result(request, state, 'not_found'));
          beforeSendAdmission?.();
          const refusal = chatSendAdmissionCheck({
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId: command.chatId,
            userMessageId: command.userMessageId,
          })?.(tab);
          if (refusal !== undefined) {
            return Promise.resolve({
              ...result(request, state, 'rejected'),
              reason: refusal,
            });
          }
          tab.messages.push(
            textMessage(command.userMessageId, 'user', command.text),
          );
          submitTurn(state, command.chatId, command.userMessageId);
          return Promise.resolve(result(request, state, 'applied'));
        }
        default:
          return Promise.resolve(result(request, state, 'rejected'));
      }
    },
  };
  mockChatPort = port;
  mockWatcherState.watchers = [];
  mockWatcherState.fired = [];
  mockWatcherState.failNextSetup = false;
  mockWatcherState.isIdle = (target): boolean => {
    const projectId =
      typeof target.projectId === 'string' ? target.projectId : '';
    const worktreeId =
      typeof target.worktreeId === 'string' ? target.worktreeId : '';
    return !scope(projectId, worktreeId).running.has(target.chatId ?? '');
  };
  mockWatcherState.turnFinished = (target, turnUserMessageId): boolean => {
    const projectId =
      typeof target.projectId === 'string' ? target.projectId : '';
    const worktreeId =
      typeof target.worktreeId === 'string' ? target.worktreeId : '';
    const chatId = target.chatId ?? '';
    const userMessageId =
      turnUserMessageId ??
      findTab(projectId, worktreeId, chatId)?.messages.find(
        (message) => message.role === 'user',
      )?.id;
    return (
      userMessageId !== undefined &&
      findTab(projectId, worktreeId, chatId)?.messages.some(
        (message) => message.id === userMessageId,
      ) === true &&
      !(scope(projectId, worktreeId).turns.get(chatId) ?? []).includes(
        userMessageId,
      )
    );
  };

  const dispatcher = createDesktopRuntime({
    workspaceServices: {
      readAllSidebarItems: jest
        .fn()
        .mockResolvedValue({ version: 1, items: [] }),
      readWorkspaceIndexEntry: jest.fn((id: string) =>
        Promise.resolve(
          worktrees.has(id)
            ? {
                id,
                name:
                  id === workspaceId
                    ? world.workspace.name
                    : 'Foreign workspace',
                type: 'multi-repo',
                color: '#000000',
                collapsed: false,
                order: 0,
              }
            : null,
        ),
      ),
      readWorkspaceConfig: jest
        .fn()
        .mockResolvedValue({ version: 1, type: 'multi-repo', repos: [] }),
      readEffectiveWorkspaceConfig: jest.fn().mockResolvedValue({
        repos: world.workspace.repositories.map((repository) => ({
          id: repository.repoId,
          manifestUrl: repository.remoteUrl,
        })),
      }),
      readWorkspaceWorktrees: jest.fn((id: string) =>
        Promise.resolve(worktrees.get(id) ?? []),
      ),
    },
    getChatStatePort: () => port,
    chatServices: { getPort: () => port },
    chatCommandPort: port,
    // CAN-6995: the compiled rows route chat reads to core-daemon. This
    // world's chats live in its in-process chat port, Electron main's
    // in-process read host, so the reads name that route.
    chatStateReadRoute: { route: inProcessRoute },
    chatContentReadRoute: { route: inProcessRoute },
    chatAttachmentPreviewRoute: { route: inProcessRoute },
  });

  const withdrawnModels = new Set<string>();
  const holds = createWriteHolds();
  const commitFailures = createLimitCommitFailures();
  let clock = Date.parse(CREATED_AT);
  const models = (): AgentModelList => ({
    models: world.models.map((model) => ({
      id: model.id,
      label: model.label,
      provider: model.provider,
      kind: 'model',
      available: !withdrawnModels.has(model.id),
      isDefault: model.id === world.defaultModelId,
      thinkingLevels: [...model.thinkingLevels],
    })),
    defaultModelId: world.defaultModelId,
  });
  const terminalChats = new Set<string>();
  const conformanceRoot = (chat: {
    workspaceId: string;
    worktreeId: string;
  }): string => `/conformance/${chat.workspaceId}/${chat.worktreeId}`;
  const environment = createDesktopEnvironmentPort({
    runtime: () => dispatcher,
    listModels: () => Promise.resolve(models()),
    listWorkEntries: () => Promise.resolve([]),
    chatApprovalPolicy: (chat) =>
      Promise.resolve({
        mode: 'full-access',
        sessionRules: [],
        root: conformanceRoot(chat),
      }),
    newChatApprovalMode: () => Promise.resolve('full-access'),
    liveApprovalMode: (chat, mode, use) =>
      desktopEnvironmentPortDeps().liveApprovalMode(chat, mode, use),
    callerSessionApprovalRules: (chat, rules) =>
      desktopEnvironmentPortDeps().callerSessionApprovalRules(chat, rules),
    approvalSettingsRevision: () =>
      desktopEnvironmentPortDeps().approvalSettingsRevision(),
    chatApprovalStateRevision: (chat) =>
      desktopEnvironmentPortDeps().chatApprovalStateRevision(chat),
    effectiveApprovalPolicy: (source, policyCall) =>
      desktopEnvironmentPortDeps().effectiveApprovalPolicy(source, policyCall),
    chatExecutionRoot: (chat) => Promise.resolve(conformanceRoot(chat)),
    terminalDrivenChatIds: (_scope, chatIds) =>
      Promise.resolve(chatIds.filter((chatId) => terminalChats.has(chatId))),
    terminalTurnStates: () => Promise.resolve(() => undefined),
  });

  const runtime: CanopyInjectedToolRuntime = {
    requestUserAnswers: () => Promise.resolve([]),
    loadScriptOutput: () => Promise.resolve({ found: false, lines: [] }),
    worktreeActionRuntime: {
      projectId: world.current.workspaceId,
      worktreeId: world.current.worktreeId,
      chatId: world.current.chatId,
      cwd: '/conformance/worktree',
      getWindow: () => null,
      interfacePort: windowAgentInterfacePort(() => null),
    },
    worktreeWatcherRuntime: {
      projectId: world.current.workspaceId,
      worktreeId: world.current.worktreeId,
      chatId: world.current.chatId,
      chatTurn: true,
    },
  };
  const openedSettings: unknown[] = [];
  const control: AgentConformanceWorldControl = {
    transcriptReadCount: (): number => transcripts.readCount(),
    setChatMessageable: (chatId, messageable): Promise<void> => {
      if (messageable) terminalChats.delete(chatId);
      else terminalChats.add(chatId);
      return Promise.resolve();
    },
    archiveChat: (chatId): Promise<void> => {
      scopes.forEach((state) => {
        const index = state.tabs.findIndex((tab) => tab.id === chatId);
        const tab = state.tabs[index];
        if (!tab) return;
        state.tabs.splice(index, 1);
        state.running.delete(chatId);
        state.revision += 1;
        state.archives.push({
          chatId,
          title: tab.title,
          archivedAt: CREATED_AT,
          createdAt: CREATED_AT,
          turnCount: 1,
          unread: false,
          restorable: true,
        });
      });
      return Promise.resolve();
    },
    withdrawModel: (modelId): Promise<void> => {
      withdrawnModels.add(modelId);
      return Promise.resolve();
    },
    advanceClock: (ms): Promise<void> => {
      clock += ms;
      return Promise.resolve();
    },
    holdNextChatStart: (): AgentConformanceWriteHold =>
      holds.holdNextChatStart(),
    holdNextMessagePost: (): AgentConformanceWriteHold =>
      holds.holdNextMessagePost(),
    failNextLimitCommit: (): Promise<void> => {
      commitFailures.failNextCommit();
      return Promise.resolve();
    },
    // A completion is stamped with its turn's user message id, so a watcher
    // bound to another turn of the chat stays armed.
    completeTurn: (chatId): Promise<readonly string[]> => {
      let finished: string | undefined;
      scopes.forEach((state) => {
        const queue = state.turns.get(chatId);
        if (finished !== undefined || !queue?.length) return;
        finished = queue.shift();
        if (queue.length === 0) state.running.delete(chatId);
      });
      if (finished === undefined) return Promise.resolve([]);
      const fired = mockWatcherState.watchers.filter(
        (watcher) =>
          watcher.target.chatId === chatId &&
          (watcher.target.turnUserMessageId === undefined ||
            watcher.target.turnUserMessageId === finished),
      );
      mockWatcherState.watchers = mockWatcherState.watchers.filter(
        (watcher) => !fired.includes(watcher),
      );
      mockWatcherState.fired.push(...fired);
      return Promise.resolve(fired.map((watcher) => watcher.id));
    },
    firedWatchers: (): Promise<readonly string[]> =>
      Promise.resolve(mockWatcherState.fired.map((watcher) => watcher.id)),
    openedSettings: (): Promise<readonly unknown[]> =>
      Promise.resolve([...openedSettings]),
  };
  // The calling chat's main window, recording the routes main asks it to open.
  const settingsWindow = {
    isDestroyed: (): boolean => false,
    webContents: {
      isDestroyed: (): boolean => false,
      isCrashed: (): boolean => false,
      mainFrame: { detached: false, isDestroyed: (): boolean => false },
      send: (channel: string, route: unknown): void => {
        if (channel === IPC_CHANNELS.accountOrganizationSettingsOpen)
          openedSettings.push(route);
        if (
          channel === IPC_CHANNELS.remoteControlDialogRequest &&
          !(
            typeof route === 'object' &&
            route !== null &&
            Object.keys(route).length === 1 &&
            'open' in route &&
            typeof route.open === 'boolean'
          )
        )
          throw new Error('Remote Control dialog request is not { open }');
      },
    },
  };
  const settings = createDesktopSettingsPort({
    readAccount: () =>
      Promise.resolve({
        status: 'signed_in',
        organizationIds: world.organizations.map(
          (organization) => organization.organizationId,
        ),
      }),
    getWindow: () => settingsWindow,
  });
  let forks = 0;
  const receipts =
    createInMemoryAgentActionReceipts<CanopyInjectedToolRuntime>();
  const split = createDesktopSplitPort({
    receipts,
    startSplitAgent: (_kind, _input, source) => {
      forks += 1;
      const chatId = `forked-chat-${forks}`;
      const state = scope(source.projectId, source.worktreeId);
      state.tabs.push({
        id: chatId,
        title: 'Forked chat',
        createdAt: CREATED_AT,
        messages: [],
      });
      submitTurn(state, chatId, `${chatId}-turn`);
      return Promise.resolve({
        ok: true,
        chatId,
        worktreeId: source.worktreeId,
        delivery: 'submitted',
        independent: true,
      });
    },
  });
  const seededChatIds = new Set([
    ...world.chats.map((chat) => chat.chatId),
    world.foreign.chatId,
  ]);
  return {
    runtime,
    control,
    userMessages: (chatId): string[] =>
      Array.from(scopes.values()).flatMap((state) =>
        (state.tabs.find((tab) => tab.id === chatId)?.messages ?? [])
          .filter((message) => message.role === 'user')
          .flatMap((message) =>
            message.blocks.flatMap((block) =>
              block.type === 'text' ? [block.text] : [],
            ),
          ),
      ),
    startedChatIds: (): string[] =>
      Array.from(scopes.values()).flatMap((state) =>
        state.tabs
          .map((tab) => tab.id)
          .filter((chatId) => !seededChatIds.has(chatId)),
      ),
    surface: createDesktopAgentActionSurface(runtime, {
      brand: world.brand,
      ports: {
        experiments: {
          getChoice: () =>
            Promise.resolve({ storedChoice: null, effectiveEnabled: false }),
          setEnabled: (request): Promise<AgentExperimentWriteResult> => {
            if (request.experimentId !== 'early-access')
              return Promise.reject(
                new AgentPortError('invalid_payload', 'Unknown experiment.'),
              );
            return Promise.resolve({
              experimentId: request.experimentId,
              storedChoice: request.enabled,
              effectiveEnabledAtCommit: request.enabled,
              listedAtCommit: true,
              generationAtCommit: 0,
              revisionAtCommit: 1,
            });
          },
        },
        // A signed-in computer syncing its lists; writing the current state
        // is a no-op. This stub does not model the real port's turn-off
        // prompt; it rejects any change.
        inventorySync: {
          getState: (): Promise<AgentInventorySyncState> =>
            Promise.resolve(inventorySyncState),
          setEnabled: (request) =>
            request.enabled === inventorySyncState.enabled
              ? Promise.resolve({
                  changed: false,
                  stateAtCommit: inventorySyncState,
                })
              : Promise.reject(
                  new AgentPortError(
                    'authorization_conflict',
                    'The person declined turning off syncing.',
                  ),
                ),
        },
        // The real port, sending to the calling chat's window above.
        remoteControlDialog: createDesktopRemoteControlDialogPort({
          getWindow: () => settingsWindow,
          service: () =>
            Promise.resolve({
              getState: () => Promise.resolve({ available: true }),
            }),
        }),
        settings,
        environment: holds.wrap(environment),
        transcriptRead: createDesktopTranscriptReadPort({
          runtime: () => dispatcher,
          listWorkEntries: () => Promise.resolve([]),
          resolveStandaloneOwner: () =>
            Promise.resolve({
              workspaceId: world.workspace.workspaceId,
              entryId: null,
              archivedInEntryId: null,
            }),
        }),
        limits: commitFailures.wrap(
          createInMemoryAgentActionLimits({
            limits: DESKTOP_AGENT_ACTION_LIMITS,
            now: () => clock,
          }),
        ),
        chatWatchers: desktopChatWatcherPort,
        split,
        receipts,
        // A shared run whose writes land: a create starts a thread, a reply
        // joins the thread it names, an update sets its status, and an
        // unknown thread is refused. The real port's approval and dispatcher
        // call are the shared run comments desktop boundaries below.
        sharedRunComments: sharedRunCommentsFake(),
      },
    }),
  };
}

beforeAll(async () => {
  const world = loadConformanceWorld();
  await seedEmptyApprovalRuleSources([
    world.workspace.workspaceId,
    world.foreign.workspaceId,
  ]);
});

describe('desktop agent action host', () => {
  runAgentActionConformance({ describe, it }, (world) => {
    const host = makeDesktopHost(world);
    return {
      surface: host.surface,
      capabilities: desktopAgentActionCapabilities(host.runtime),
      call: ({
        callingChatId,
        ...identity
      }): AgentActionCall<CanopyInjectedToolRuntime> => {
        const caller = world.chats.find(
          (chat) => chat.chatId === callingChatId,
        );
        return {
          host: host.runtime,
          scope: caller
            ? {
                workspaceId: world.workspace.workspaceId,
                worktreeId: caller.worktreeId,
                chatId: caller.chatId,
              }
            : { ...world.current },
          ...identity,
        };
      },
      control: host.control,
      limitValues: DESKTOP_AGENT_ACTION_LIMITS,
    };
  });

  // The web host stays off until CAN-7880; desktop chats must not skip the
  // shared run comments contract.
  it('offers the shared run comment actions', () => {
    const host = makeDesktopHost(loadConformanceWorld());
    expect(desktopAgentActionCapabilities(host.runtime).actionTypes).toEqual(
      expect.arrayContaining([
        'shared_run.comment.list',
        'shared_run.comment.create',
        'shared_run.comment.reply',
        'shared_run.comment.update',
      ]),
    );
  });
});

// CAN-10315: with many chats, an "always allow" saved in another project can
// land while a message to another chat is checked. The send reads the
// approvals again and admits it once against them, instead of refusing it
// as stale; approvals that keep changing still refuse it, with nothing sent.
describe('a message to another chat while approvals change', () => {
  const MESSAGE = 'Review the open pull request.';
  const spies: jest.SpyInstance[] = [];
  // Resolving the target and the sender is project discovery's work, out of
  // scope here: the target is the world's idle chat c2, and the sender is
  // the calling chat.
  beforeEach(() => {
    spies.length = 0;
    spies.push(
      jest
        .spyOn(chatTarget, 'resolveAuthorizedChatTarget')
        .mockImplementation((address) =>
          Promise.resolve({
            address: { ...address },
            projectType: 'code',
            scope: {
              workspaceId: address.projectId,
              worktreeId: address.taskId,
              chatId: address.chatId,
            },
            title: 'Idle chat',
            acceptsInput: true,
          }),
        ),
      jest
        .spyOn(senderContext, 'sendingTurnBotModeOrigins')
        .mockResolvedValue([]),
      jest
        .spyOn(senderContext, 'buildAgentSenderRequest')
        .mockImplementation((source, acceptedInputId) =>
          Promise.resolve({
            agentSenderProvenance: {
              version: 1,
              sender: {
                kind: 'project',
                projectType: 'code',
                projectId: source.projectId,
                taskId: source.worktreeId,
                chatId: source.chatId,
              },
              owner: { kind: 'personal' },
              capturedAt: CREATED_AT,
              acceptedInputId,
            },
          }),
        ),
      jest
        .spyOn(senderContext, 'revalidateAgentSenderRequest')
        .mockResolvedValue(undefined),
    );
  });
  afterEach(() => {
    beforeSendAdmission = undefined;
    for (const spy of spies) spy.mockRestore();
  });

  async function send(
    host: ReturnType<typeof makeDesktopHost>,
    world: ConformanceWorld,
    toolUseId: string,
  ): Promise<unknown> {
    const result = await host.surface.execute(
      'dispatch_action',
      {
        action: {
          type: 'projects.send_message',
          projectId: world.workspace.workspaceId,
          taskId: 't1',
          chatId: 'c2',
          text: MESSAGE,
        },
      },
      {
        host: host.runtime,
        scope: { ...world.current },
        turnKey: `turn-${toolUseId}`,
        toolUseId,
        actorKey: 'conformance-actor',
      },
    );
    return JSON.parse(result.text);
  }

  it('reads the approvals again and sends the message once', async () => {
    const world = loadConformanceWorld();
    const host = makeDesktopHost(world);
    let commits = 0;
    beforeSendAdmission = (): void => {
      commits += 1;
      if (commits === 1)
        markWorkspaceApprovalRulesChanged(world.foreign.workspaceId);
    };
    const json = await send(host, world, 'recheck-once');
    expect(json).toMatchObject({
      ok: true,
      result: { disposition: 'started' },
    });
    // One refused commit-time check, then one admitted.
    expect(commits).toBe(2);
    expect(
      host.userMessages('c2').filter((text) => text === MESSAGE),
    ).toHaveLength(1);
  });

  it('refuses it, with nothing sent, when the calling chat switched to Ask while it was checked', async () => {
    const world = loadConformanceWorld();
    const host = makeDesktopHost(world);
    const caller = {
      projectId: world.current.workspaceId,
      worktreeId: world.current.worktreeId,
      chatId: world.current.chatId,
    };
    let switched = false;
    beforeSendAdmission = (): void => {
      if (switched) return;
      switched = true;
      setLiveApprovalMode(
        caller.projectId,
        caller.worktreeId,
        caller.chatId,
        'ask',
      );
      markChatApprovalStateChanged(caller);
    };
    try {
      const json = await send(host, world, 'recheck-stricter');
      expect(json).toMatchObject({
        ok: false,
        error: { code: 'authorization_conflict' },
      });
      expect(host.userMessages('c2')).not.toContain(MESSAGE);
    } finally {
      clearLiveApprovalMode(caller.projectId, caller.worktreeId, caller.chatId);
    }
  });

  it('still refuses after three checks, with nothing sent, while the approvals keep changing', async () => {
    const world = loadConformanceWorld();
    const host = makeDesktopHost(world);
    let commits = 0;
    beforeSendAdmission = (): void => {
      commits += 1;
      markWorkspaceApprovalRulesChanged(world.foreign.workspaceId);
    };
    const json = await send(host, world, 'recheck-churn');
    expect(json).toMatchObject({
      ok: false,
      error: { code: 'stale_ui_state' },
    });
    // Each attempt reached the commit-time check.
    expect(commits).toBe(3);
    expect(host.userMessages('c2')).not.toContain(MESSAGE);
  });
});

// CAN-8019: a chat automation's own turn holds its artifact's republish grant
// on the worktree or cowork chat surface it runs on, so both list and
// dispatch `shared_artifact.republish`. The grant comes only from the
// runtime's host-set automationRun: without it the real port answers
// grantRequired before reading the automation, the source or the network.
// The port's own checks are the artifact republish binding goldens'.
describe('shared artifact republish on chat surfaces', () => {
  const ARTIFACT = '6f1c2a3e-4b5d-4e6f-8a7b-9c0d1e2f3a4b';
  const ORGANIZATION = '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
  const automation: ScheduledActivity = {
    version: 1,
    id: 'automation-1',
    name: 'Weekly report',
    enabled: true,
    schedule: { kind: 'cron', expression: '0 9 * * 1', timezone: 'local' },
    action: {
      type: 'standalone_prompt',
      chatProjectId: 'cowork-project',
      prompt: 'Refresh the weekly report.',
    },
    artifactRepublish: {
      version: 1,
      accountId: 'account-1',
      artifactId: ARTIFACT,
      grantId: 'grant-1',
      artifactTitle: 'Weekly report',
    },
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    failureCount: 0,
  };
  const republishAction = {
    action: {
      type: 'shared_artifact.republish',
      source: { type: 'file', path: 'reports/weekly.html' },
    },
  };

  function chatSurface(
    executionScope: 'worktree' | 'directory' | 'orchestrator',
    automationRun?: { readonly automationId: string },
    drivenRemotely = false,
  ): {
    execute: (
      key: 'search_actions' | 'dispatch_action',
      args: object,
    ) => Promise<unknown>;
    capabilities: () => readonly string[];
    calls: string[];
  } {
    const calls: string[] = [];
    // An Orchestrator, Bot or Slack turn has no worktree runtime: main sets
    // the source scope from its own chat or a task it named.
    const runtime: CanopyInjectedToolRuntime =
      executionScope === 'orchestrator'
        ? {
            requestUserAnswers: () => Promise.resolve([]),
            loadScriptOutput: () =>
              Promise.resolve({ found: false, lines: [] }),
            sharedArtifactSourceScope: {
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              chatId: 'advisor-chat',
              cwd: '/conformance/worktree',
            },
          }
        : {
            requestUserAnswers: () => Promise.resolve([]),
            loadScriptOutput: () =>
              Promise.resolve({ found: false, lines: [] }),
            worktreeActionRuntime: {
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              chatId: 'chat-1',
              cwd: '/conformance/worktree',
              getWindow: () => null,
              interfacePort: windowAgentInterfacePort(() => null),
              executionScope,
              ...(automationRun ? { automationRun } : {}),
            },
          };
    const published = (scope: string, isPublic: boolean): SharedArtifact =>
      ({
        id: ARTIFACT,
        title: 'Weekly report',
        shareScope: scope,
        owner: {
          type: 'organization',
          organizationId: ORGANIZATION,
          name: 'Acme',
        },
        public: { enabled: isPublic },
        publicSharingAllowed: true,
        takedown: null,
        latestRevision: { revisionNumber: 1 },
      }) as unknown as SharedArtifact;
    const sharedArtifacts = createDesktopSharedArtifactsPort({
      findActivity: (id) => {
        calls.push(`find:${id}`);
        return Promise.resolve(id === automation.id ? automation : undefined);
      },
      pipelineRun: () => Promise.resolve(undefined),
      signedInAccount: () => Promise.resolve('account-1'),
      drivenRemotely: () => drivenRemotely,
      resolveSource: (source, scope) => {
        calls.push(`resolve:${source.type}:${scope.chatId}`);
        return Promise.resolve({
          ok: true,
          source: {
            type: 'workspaceFile',
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            fileRootLocalId: 'repo-1',
            relativePath: 'reports/weekly.html',
          },
          title: 'weekly.html',
        });
      },
      // Production publication is off (P8), as a run there answers.
      publisher: () => ({
        republish: (input): Promise<never> => {
          calls.push(`publish:${input.automationId}:${input.grantId}`);
          return Promise.reject(
            new SharedArtifactHostedError({
              kind: 'failed_precondition',
              code: SHARED_ARTIFACT_ERROR_CODES.publicationDisabled,
            }),
          );
        },
      }),
      markRefused: () => Promise.resolve(),
      recordPublished: () => Promise.resolve(),
      // CAN-10634: a bound run hears every outcome, so a refusal fails it.
      recordRunRepublish: (id, executionId, notPublished) => {
        calls.push(
          `run:${id}:${executionId ?? 'turn'}:${notPublished ?? 'updated'}`,
        );
        return Promise.resolve();
      },
      publishDeps: () => ({
        publisher: {
          findBySource: (): Promise<null> => Promise.resolve(null),
          create: (input): Promise<SharedArtifact> => {
            calls.push(
              `create:${input.title}:${input.audience.scope}:${String(input.public)}`,
            );
            return Promise.resolve(
              published(input.audience.scope, input.public === true),
            );
          },
          revise: (): Promise<never> =>
            Promise.reject(new Error('no existing artifact')),
        },
        updateAudience: (): Promise<never> =>
          Promise.reject(new Error('not called')),
        setPublic: (): Promise<never> =>
          Promise.reject(new Error('not called')),
        origin: (): Promise<string> =>
          Promise.resolve('https://canopy.example'),
      }),
      audiences: () =>
        Promise.resolve({
          options: [{ scope: 'organization', id: ORGANIZATION, name: 'Acme' }],
          truncated: false,
        }),
    });
    const surface = createDesktopAgentActionSurface(runtime, {
      ports: { ...desktopAgentActionPorts(), sharedArtifacts },
    });
    let next = 0;
    return {
      calls,
      capabilities: () => desktopAgentActionCapabilities(runtime).actionTypes,
      execute: async (key, args) => {
        next += 1;
        const result = await surface.execute(key, args, {
          host: runtime,
          toolUseId: `toolu_${next}`,
          scope: {
            workspaceId: 'project-1',
            worktreeId: 'worktree-1',
            chatId: 'chat-1',
          },
        });
        const parsed: unknown = JSON.parse(result.text);
        return parsed;
      },
    };
  }

  it.each(['worktree', 'directory'] as const)(
    'a %s chat lists it, and answers grantRequired outside an automation run',
    async (executionScope) => {
      const chat = chatSurface(executionScope);
      expect(chat.capabilities()).toContain('shared_artifact.republish');
      await expect(
        chat.execute('search_actions', {
          category: 'sharing',
          actionType: 'shared_artifact.republish',
        }),
      ).resolves.toMatchObject({
        actions: [{ type: 'shared_artifact.republish', category: 'sharing' }],
      });
      await expect(
        chat.execute('dispatch_action', republishAction),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: 'authorization_conflict' },
        result: { status: 'refused', reason: 'grantRequired' },
      });
      expect(chat.calls).toEqual([]);
    },
  );

  it.each(['worktree', 'directory'] as const)(
    "a %s chat automation's own turn reaches the publisher with its binding's grant",
    async (executionScope) => {
      const chat = chatSurface(executionScope, {
        automationId: automation.id,
      });
      await expect(
        chat.execute('dispatch_action', republishAction),
      ).resolves.toMatchObject({
        ok: false,
        result: { status: 'refused', reason: 'publicationDisabled' },
      });
      expect(chat.calls).toEqual([
        'find:automation-1',
        'resolve:file:chat-1',
        'publish:automation-1:grant-1',
        "run:automation-1:turn:The shared artifact wasn't updated: publishing is turned off on the server right now.",
      ]);
    },
  );

  // Headless publish (2026-12-11): any chat publishes with the audience the
  // person chose, with no dialog, and gets the link back. A chat driven from
  // another computer and a windowless Orchestrator or Slack turn publish too.
  it.each([
    ['worktree', false, 'chat-1'],
    ['directory', true, 'chat-1'],
    ['orchestrator', false, 'advisor-chat'],
  ] as const)(
    'a %s chat (driven remotely: %s) publishes for the chosen audience and answers the link',
    async (executionScope, remote, chatId) => {
      const chat = chatSurface(executionScope, undefined, remote);
      expect(chat.capabilities()).toEqual(
        expect.arrayContaining([
          'shared_artifact.publish',
          'shared_artifact.list_audiences',
        ]),
      );
      await expect(
        chat.execute('dispatch_action', {
          action: { type: 'shared_artifact.list_audiences' },
        }),
      ).resolves.toMatchObject({
        ok: true,
        result: {
          audiences: [{ scope: 'organization', id: ORGANIZATION }],
        },
      });
      await expect(
        chat.execute('dispatch_action', {
          action: {
            type: 'shared_artifact.publish',
            source: { type: 'file', path: 'reports/weekly.html' },
            audience: { scope: 'organization', organizationId: ORGANIZATION },
            public: true,
          },
        }),
      ).resolves.toMatchObject({
        ok: true,
        result: {
          status: 'created',
          artifactId: ARTIFACT,
          url: `https://canopy.example/share/artifacts/${ARTIFACT}`,
          access: { audience: 'public' },
        },
      });
      expect(chat.calls).toEqual([
        `resolve:file:${chatId}`,
        'create:weekly.html:organization:true',
      ]);
    },
  );

  it('asks for an audience before creating a new artifact, publishing nothing', async () => {
    const chat = chatSurface('worktree');
    await expect(
      chat.execute('dispatch_action', {
        action: {
          type: 'shared_artifact.publish',
          source: { type: 'visual', visualId: 'vis_1' },
        },
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'validation_failed' },
      result: { status: 'refused', reason: 'audienceRequired' },
    });
    expect(chat.calls).toEqual(['resolve:visual:chat-1']);
  });
});

// These boundary contracts are part of the desktop settings action host: a replayable
// approval must never acquire a secret, and Personal policy must never govern team work.
// The desktop port on the real approval broker: each write's check goes
// through the calling chat's own approval session (its mode, saved and
// session rules, then a prompt in its window), the call's signal, and the
// result bounds. The dispatcher is a fake; the
// operations behind it are the shared run comments goldens' (CAN-4169).
describe('shared run comments desktop boundaries', () => {
  const world = loadConformanceWorld();
  const chat = {
    projectId: world.workspace.workspaceId,
    worktreeId: 'comments-worktree',
    chatId: 'comments-chat',
  };
  const SAVED_ALLOW_PROJECT = 'comments-saved-allow';
  const sender = {
    isCrashed: (): boolean => false,
    isDestroyed: (): boolean => false,
    send: jest.fn(),
    mainFrame: { detached: false, isDestroyed: (): boolean => false },
  };
  const chatWindow = { isDestroyed: (): boolean => false, webContents: sender };
  const responder = { id: 'webcontents:comments', owners: [sender] };
  const create = {
    type: 'shared_run.comment.create',
    body: '/retry this step',
  };

  interface Outcome {
    ok: boolean;
    result?: {
      comments: {
        commentThreads: { id: string; comments: { id: string }[] }[];
      } | null;
      omittedThreads?: { id: string; status: string; commentCount: number }[];
      omittedCommentCount?: number;
      omittedThreadCount?: number;
    };
    error?: { code: string; retryable?: boolean; message?: string };
  }

  function setup(
    options: {
      projectId?: string;
      windowOpen?: boolean;
      turnKnown?: false;
      turn?: string;
      // A transport stand-in for the tool-use id (no provider id on the call).
      standIn?: true;
      // The calling chat's own approval session, as its provider holds it.
      mode?: ApprovalMode;
      sessionRules?: ApprovalRule[];
      liveSession?: false;
      // A route that gives its calls no turn signal.
      noSignal?: true;
      // The turn a managed Claude terminal is running for this chat.
      terminalTurn?: string;
    } = {},
  ): {
    dispatcher: { query: jest.Mock; instruction: jest.Mock };
    sendWrite: jest.Mock<
      Promise<ReturnType<typeof commentState>>,
      [unknown, { idempotencyKey: string; signal?: AbortSignal }]
    >;
    terminal: { interruptTurn: jest.Mock };
    controller: AbortController;
    session: ApprovalSessionHandle | undefined;
    dispatch: (action: object) => Promise<Outcome>;
  } {
    const projectId = options.projectId ?? chat.projectId;
    const getWindow = (): typeof chatWindow | null =>
      options.windowOpen === false ? null : chatWindow;
    const session =
      options.liveSession === false
        ? undefined
        : createApprovalSession({
            sessionKey: `comments-provider-${sessions.length}`,
            projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
            chatTurn: true,
            provider: 'claude',
            workspaceRoot: process.cwd(),
            mode: options.mode ?? 'ask',
            sessionRules: options.sessionRules ?? [],
            getWindow,
          });
    if (session) sessions.push(session);
    const dispatcher = {
      query: jest.fn(() =>
        Promise.resolve({ comments: null, lastSeenCommentRevision: 0 }),
      ),
      instruction: jest.fn(() => Promise.resolve(undefined)),
    };
    const sendWrite = jest.fn<
      Promise<ReturnType<typeof commentState>>,
      [unknown, { idempotencyKey: string; signal?: AbortSignal }]
    >(() => Promise.resolve(commentState(['/retry this step'])));
    const terminal = {
      runningTurnUserMessageId: jest.fn(() => options.terminalTurn),
      interruptTurn: jest.fn(() => Promise.resolve()),
    };
    const controller = new AbortController();
    const call: AgentActionCall<CanopyInjectedToolRuntime> = {
      host: {
        worktreeActionRuntime: {
          projectId,
          worktreeId: chat.worktreeId,
          chatId: chat.chatId,
          cwd: process.cwd(),
          getWindow,
        },
      } as unknown as CanopyInjectedToolRuntime,
      scope: {
        workspaceId: projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
      },
      toolUseId: 'toolu_comment',
      ...(options.standIn ? {} : { toolUseIdStable: true }),
      // As the desktop surface resolves it for a keyed write.
      ...(options.turnKnown === false
        ? {}
        : { turnKey: `${chat.chatId}:${options.turn ?? 'turn-message-1'}` }),
      ...(options.noSignal ? {} : { signal: controller.signal }),
    };
    const family = createSharedRunCommentsActionFamily({
      port: createDesktopSharedRunCommentsPort({
        runtime: () => dispatcher as unknown as DesktopCanopyDispatcher,
        terminal: () => terminal,
        sendWrite,
      }),
    });
    return {
      dispatcher,
      sendWrite,
      terminal,
      controller,
      session,
      dispatch: async (action) => {
        const parsed = family.parse(action);
        if (!parsed?.ok) throw new Error('the action did not parse');
        return (await parsed.dispatch(call)) as unknown as Outcome;
      },
    };
  }

  const sessions: ApprovalSessionHandle[] = [];

  function cards(): ApprovalRequestEvent[] {
    return sender.send.mock.calls
      .filter(([channel]) => channel === 'approval:request')
      .map(([, payload]) => payload as ApprovalRequestEvent);
  }

  async function card(): Promise<ApprovalRequestEvent> {
    for (let i = 0; i < 200 && cards().length === 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const [first] = cards();
    if (!first) throw new Error('no approval card');
    return first;
  }

  async function answer(
    event: ApprovalRequestEvent,
    behavior: 'allow' | 'deny',
    stopTurn?: true,
  ): Promise<void> {
    await expect(
      resolveApproval(
        event.requestId,
        { behavior, scope: 'once', ...(stopTurn ? { stopTurn } : {}) },
        responder,
        chat,
        event.policyRevision,
      ),
    ).resolves.toBe(true);
  }

  beforeAll(async () => {
    await seedWorkspaceApprovals(SAVED_ALLOW_PROJECT, {
      version: 1,
      rules: [
        {
          id: 'comments-saved-allow',
          behavior: 'allow',
          target: { kind: 'tool', toolName: 'shared_run.comment.create' },
          createdAt: CREATED_AT,
          origin: 'settings',
        },
        {
          id: 'comments-saved-allow-reply',
          behavior: 'allow',
          target: { kind: 'tool', toolName: 'shared_run.comment.reply' },
          createdAt: CREATED_AT,
          origin: 'settings',
        },
      ],
    });
  });

  // The calling chat isn't in this world's chat state; pausing its turn
  // while a card stands is chat state's own concern (CAN-5827).
  let inProcessChats: ReturnType<typeof pauseTurnsInProcess>;
  beforeEach(() => {
    sender.send.mockClear();
    resetApprovals();
    inProcessChats = pauseTurnsInProcess();
    setDesktopChatWaitPresence({
      getMainWindow: () => chatWindow,
      remoteControllerAttached: () => false,
    });
  });
  afterEach(async () => {
    for (const session of sessions.splice(0)) session.dispose();
    await inProcessChats.restore();
    setDesktopChatWaitPresence(null);
  });

  // Resolves with what the promise settled to, or 'still waiting'.
  const within = <T>(promise: Promise<T>): Promise<T | 'still waiting'> =>
    Promise.race([
      promise,
      new Promise<'still waiting'>((resolve) =>
        setTimeout(() => resolve('still waiting'), 1_000),
      ),
    ]);

  it('lists with read grants and no prompt', async () => {
    const { dispatcher, controller, dispatch } = setup();
    await expect(
      dispatch({ type: 'shared_run.comment.list' }),
    ).resolves.toMatchObject({ ok: true, result: { comments: null } });
    expect(dispatcher.query).toHaveBeenCalledWith(
      'core.publication.comment.list',
      chat,
      expect.objectContaining({
        caller: expect.objectContaining({
          grants: ['core.publication.read', 'core.workspace.read'],
        }) as unknown,
        signal: controller.signal,
      }),
    );
    expect(cards()).toEqual([]);
  });

  it('asks in the chat window, then sends the write keyed, with the signal, and answers a body that starts with /', async () => {
    const { sendWrite, controller, dispatch } = setup();
    const written = dispatch(create);
    const asked = await card();
    expect(asked.details).toMatchObject({
      kind: 'tool',
      toolName: 'shared_run.comment.create',
    });
    expect(sendWrite).not.toHaveBeenCalled();
    await answer(asked, 'allow');
    const outcome = await written;
    expect(outcome.ok).toBe(true);
    expect(outcome.result?.comments?.commentThreads).toHaveLength(1);
    expect(sendWrite).toHaveBeenCalledTimes(1);
    expect(sendWrite).toHaveBeenCalledWith(
      {
        name: 'core.publication.comment.create',
        params: { ...chat, body: '/retry this step' },
      },
      expect.objectContaining({
        idempotencyKey: expect.stringContaining('toolu_comment') as unknown,
        signal: controller.signal,
      }),
    );
  });

  it('sends nothing when the person declines, and stops no turn', async () => {
    const { dispatcher, sendWrite, dispatch } = setup();
    const written = dispatch(create);
    await answer(await card(), 'deny');
    const declined = await written;
    expect(declined).toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(declined.error?.message).toContain(
      'an earlier attempt of this call may already have posted',
    );
    expect(sendWrite).not.toHaveBeenCalled();
    expect(dispatcher.instruction).not.toHaveBeenCalled();
  });

  it('stops the calling turn, and only it, on Deny and stop, and sends nothing', async () => {
    const { dispatcher, dispatch } = setup();
    const written = dispatch(create);
    await answer(await card(), 'deny', true);
    await expect(written).resolves.toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(dispatcher.instruction).toHaveBeenCalledTimes(1);
    expect(dispatcher.instruction).toHaveBeenCalledWith(
      'core.chat.turn.cancel',
      { chatId: chat.chatId, turnId: 'turn-message-1', reason: 'user' },
      expect.objectContaining({
        caller: expect.objectContaining({
          grants: ['core.chat.write'],
        }) as unknown,
      }),
    );

    // With no known calling turn there is nothing to name: refused, no Stop.
    sender.send.mockClear();
    resetApprovals();
    const unknown = setup({ turnKnown: false });
    const refused = unknown.dispatch(create);
    await answer(await card(), 'deny', true);
    await expect(refused).resolves.toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(unknown.dispatcher.instruction).not.toHaveBeenCalled();
  });

  it('stops a Claude terminal turn on Deny and stop through its terminal, and only that turn', async () => {
    const { dispatcher, terminal, dispatch } = setup({
      terminalTurn: 'turn-message-1',
    });
    const written = dispatch(create);
    await answer(await card(), 'deny', true);
    await expect(written).resolves.toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(terminal.interruptTurn).toHaveBeenCalledWith({
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
      userMessageId: 'turn-message-1',
    });
    expect(dispatcher.instruction).not.toHaveBeenCalled();

    // The terminal running another turn: the native exact-turn Stop as before.
    sender.send.mockClear();
    resetApprovals();
    const other = setup({ terminalTurn: 'turn-message-2' });
    const refused = other.dispatch(create);
    await answer(await card(), 'deny', true);
    await expect(refused).resolves.toMatchObject({ ok: false });
    expect(other.terminal.interruptTurn).not.toHaveBeenCalled();
    expect(other.dispatcher.instruction).toHaveBeenCalledWith(
      'core.chat.turn.cancel',
      { chatId: chat.chatId, turnId: 'turn-message-1', reason: 'user' },
      expect.anything(),
    );
  });

  it('sends nothing after a Stop, whether it lands while asking or right after the allow', async () => {
    const asking = setup();
    const stopped = asking.dispatch(create);
    await card();
    asking.controller.abort();
    await expect(stopped).resolves.toMatchObject({ ok: false });
    expect(asking.sendWrite).not.toHaveBeenCalled();

    sender.send.mockClear();
    resetApprovals();
    const approved = setup();
    const written = approved.dispatch(create);
    await answer(await card(), 'allow');
    approved.controller.abort();
    await expect(written).resolves.toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(approved.sendWrite).not.toHaveBeenCalled();
  });

  it('keys a write by its tool call, not its turn, so a retry after the turn ends replays the same key', async () => {
    const first = setup({ projectId: SAVED_ALLOW_PROJECT, windowOpen: false });
    const retry = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
      turn: 'turn-message-2',
    });
    await expect(first.dispatch(create)).resolves.toMatchObject({ ok: true });
    await expect(retry.dispatch(create)).resolves.toMatchObject({ ok: true });
    const keyOf = (
      sendWrite: jest.Mock<
        Promise<ReturnType<typeof commentState>>,
        [unknown, { idempotencyKey: string; signal?: AbortSignal }]
      >,
    ): string | undefined => sendWrite.mock.calls[0]?.[1].idempotencyKey;
    expect(keyOf(retry.sendWrite)).toEqual(keyOf(first.sendWrite));
  });

  it('keys a transport stand-in id by its turn too, so the same request id in a later turn posts again', async () => {
    const first = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
      standIn: true,
    });
    const later = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
      standIn: true,
      turn: 'turn-message-2',
    });
    await expect(first.dispatch(create)).resolves.toMatchObject({ ok: true });
    await expect(later.dispatch(create)).resolves.toMatchObject({ ok: true });
    const keyOf = (
      sendWrite: jest.Mock<
        Promise<ReturnType<typeof commentState>>,
        [unknown, { idempotencyKey: string; signal?: AbortSignal }]
      >,
    ): string | undefined => sendWrite.mock.calls[0]?.[1].idempotencyKey;
    expect(keyOf(later.sendWrite)).not.toEqual(keyOf(first.sendWrite));
  });

  it('opens no card for a Stop that lands while the approval is loading', async () => {
    const { sendWrite, controller, dispatch } = setup();
    const written = dispatch(create);
    controller.abort();
    const outcome = await Promise.race([
      written,
      new Promise<'still waiting'>((resolve) =>
        setTimeout(() => resolve('still waiting'), 1_000),
      ),
    ]);
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(cards()).toEqual([]);
    expect(sendWrite).not.toHaveBeenCalled();
  });

  it('lets a saved allow rule send with no chat window open', async () => {
    const saved = setup({ projectId: SAVED_ALLOW_PROJECT, windowOpen: false });
    await expect(saved.dispatch(create)).resolves.toMatchObject({ ok: true });
    expect(saved.sendWrite).toHaveBeenCalledTimes(1);
    expect(cards()).toEqual([]);
  });

  it("withdraws the card when the chat's turn stops, and sends nothing", async () => {
    const { sendWrite, session, dispatch } = setup();
    const written = dispatch(create);
    await card();
    session?.invalidatePending?.();
    expect(await within(written)).toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(sendWrite).not.toHaveBeenCalled();
  });

  it("leaves the chat's other approvals to the chat's own session while a card stands", async () => {
    const other = { kind: 'tool', toolName: 'comments_other_tool' } as const;
    const { dispatch } = setup({
      sessionRules: [
        {
          id: 'chat-allows-other',
          behavior: 'allow',
          target: other,
          createdAt: CREATED_AT,
          origin: 'prompt',
        },
      ],
    });
    const written = dispatch(create);
    const asked = await card();
    const outcome = await within(
      requestChatApproval(chat.projectId, chat.worktreeId, chat.chatId, other, {
        title: 'Other',
        details: { kind: 'tool', toolName: other.toolName, inputSummary: '{}' },
      }),
    );
    expect(outcome).toMatchObject({ decision: 'allow' });
    expect(cards()).toHaveLength(1);
    await answer(asked, 'deny');
    await written;
  });

  it("keeps one attempt's card when another attempt of the same tool call settles", async () => {
    const { sendWrite, dispatch } = setup();
    const first = dispatch(create);
    const firstCard = await card();
    const second = dispatch(create);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await answer(firstCard, 'allow');
    await expect(first).resolves.toMatchObject({ ok: true });
    // The chat's session asks one card at a time: the second attempt's is next.
    for (let i = 0; i < 200 && cards().length < 2; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const [, secondCard] = cards();
    if (!secondCard) throw new Error('the second attempt was not asked');
    await answer(secondCard, 'allow');
    expect(await within(second)).toMatchObject({ ok: true });
    expect(sendWrite).toHaveBeenCalledTimes(2);
  });

  it("applies the chat's session deny rule over a saved allow rule", async () => {
    const { sendWrite, dispatch } = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
      sessionRules: [
        {
          id: 'chat-denies-comments',
          behavior: 'deny',
          target: { kind: 'tool', toolName: 'shared_run.comment.create' },
          createdAt: CREATED_AT,
          origin: 'prompt',
        },
      ],
    });
    expect(await within(dispatch(create))).toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(sendWrite).not.toHaveBeenCalled();
    expect(cards()).toEqual([]);
  });

  it('refuses a write from a route its Stop cannot reach, before asking, and still lists', async () => {
    const { sendWrite, dispatch } = setup({
      mode: 'full-access',
      noSignal: true,
    });
    const refused = await within(dispatch(create));
    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'surface_unavailable' },
    });
    expect(cards()).toEqual([]);
    expect(sendWrite).not.toHaveBeenCalled();
    await expect(
      dispatch({ type: 'shared_run.comment.list' }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("follows the chat's mode: Full Access sends without a card, and a chat with no live session sends nothing", async () => {
    const full = setup({ mode: 'full-access' });
    expect(await within(full.dispatch(create))).toMatchObject({ ok: true });
    expect(cards()).toEqual([]);
    for (const session of sessions.splice(0)) session.dispose();

    const none = setup({ liveSession: false });
    expect(await within(none.dispatch(create))).toMatchObject({
      ok: false,
      error: { code: 'authorization_conflict' },
    });
    expect(none.sendWrite).not.toHaveBeenCalled();
  });

  // Twenty threads of the same size, each about a sixth of the budget.
  const twentyBigThreads = commentState(
    Array.from({ length: 20 }, (_, index) => `${index % 10}`.repeat(16_000)),
  );
  const ids = (outcome: Outcome): string[] =>
    (outcome.result?.comments?.commentThreads ?? []).map((thread) => thread.id);

  it('fills the result budget newest first, in order, and names each thread it left out so it can be read by id', async () => {
    const { dispatcher, dispatch } = setup();
    dispatcher.query.mockResolvedValue({
      ...twentyBigThreads,
      lastSeenCommentRevision: 3,
    });
    const outcome = await dispatch({ type: 'shared_run.comment.list' });
    const kept = ids(outcome);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(20);
    const all = Array.from({ length: 20 }, (_, index) => `web:t${index}`);
    expect(kept).toEqual(all.slice(20 - kept.length));
    const omitted = outcome.result?.omittedThreads ?? [];
    expect(omitted).toEqual(
      all
        .slice(0, 20 - kept.length)
        .map((id) => ({ id, status: 'open', commentCount: 1 })),
    );
    const [first] = omitted;
    if (!first) throw new Error('nothing was left out');
    const read = await dispatch({
      type: 'shared_run.comment.list',
      threadId: first.id,
    });
    expect(ids(read)).toEqual([first.id]);
  });

  it("answers a write's own thread even when older and newer threads fill the budget", async () => {
    const { sendWrite, dispatch } = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
    });
    sendWrite.mockResolvedValue(twentyBigThreads);
    const created = await dispatch(create);
    expect(ids(created)).toContain('web:t19');
    const replied = await dispatch({
      type: 'shared_run.comment.reply',
      threadId: 'web:t10',
      body: 'Done.',
    });
    expect(ids(replied)).toContain('web:t10');
  });

  it('answers a comment anchored to a message whose id starts with /, on its create and on a list', async () => {
    const { dispatcher, sendWrite, dispatch } = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
    });
    const anchored = commentState(['/look at this step'], '/message-1');
    sendWrite.mockResolvedValue(anchored);
    dispatcher.query.mockResolvedValue({
      ...anchored,
      lastSeenCommentRevision: 1,
    });
    await expect(
      dispatch({
        type: 'shared_run.comment.create',
        body: '/look at this step',
        anchor: { kind: 'message', messageId: '/message-1' },
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      dispatch({ type: 'shared_run.comment.list' }),
    ).resolves.toMatchObject({ ok: true });
  });

  it('offers to save a rule for the comment write on its card, as for any tool', async () => {
    const { dispatch } = setup();
    const written = dispatch(create);
    const asked = await card();
    expect(asked.suggestedTarget).toEqual({
      kind: 'tool',
      toolName: 'shared_run.comment.create',
    });
    await answer(asked, 'deny');
    await written;
  });

  it("keeps a reply's own thread, trimmed to its newest comments, when it alone passes the budget", async () => {
    const { sendWrite, dispatch } = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
    });
    const state = commentState(['a', 'b', 'c']);
    const [, big] = state.comments.commentThreads;
    const [author] = big?.comments ?? [];
    if (!big || !author) throw new Error('no second thread');
    big.comments = Array.from({ length: 10 }, (_, index) => ({
      ...author,
      id: `big${index}`,
      body: `${index}`.repeat(16_000),
    }));
    sendWrite.mockResolvedValue(state);
    const replied = await dispatch({
      type: 'shared_run.comment.reply',
      threadId: 'web:t1',
      body: 'Done.',
    });
    const thread = replied.result?.comments?.commentThreads.find(
      (each) => each.id === 'web:t1',
    );
    const kept = thread?.comments.map((comment) => comment.id) ?? [];
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(
      Array.from({ length: 10 }, (_, index) => `big${index}`).slice(
        10 - kept.length,
      ),
    );
    expect(replied.result?.omittedCommentCount).toBe(10 - kept.length);
    expect(JSON.stringify(thread).length).toBeLessThanOrEqual(100_000);
  });

  it("keeps a create's own thread when a replay finds newer threads filling the budget", async () => {
    const { sendWrite, dispatch } = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
    });
    const body = `/retry ${'r'.repeat(8_000)}`;
    sendWrite.mockResolvedValue(
      commentState([
        body,
        ...Array.from({ length: 19 }, (_, index) =>
          `${index % 10}`.repeat(16_000),
        ),
      ]),
    );
    const created = await dispatch({ type: 'shared_run.comment.create', body });
    expect(ids(created)).toContain('web:t0');
  });

  it("keeps a create's new comment when the left-out threads' summaries alone would fill the budget", async () => {
    const { sendWrite, dispatch } = setup({
      projectId: SAVED_ALLOW_PROJECT,
      windowOpen: false,
    });
    // 999 resolved threads with long hosted ids, then the one just created.
    const state = commentState([...Array<string>(999).fill('x'), create.body]);
    const longId = 'h'.repeat(120);
    sendWrite.mockResolvedValue({
      comments: SharedRunCommentStateSchema.parse({
        ...state.comments,
        commentThreads: state.comments.commentThreads.map((thread, index) =>
          index < 999
            ? { ...thread, id: `web:${longId}${index}`, status: 'resolved' }
            : thread,
        ),
      }),
    });
    const created = await dispatch(create);
    const own = created.result?.comments?.commentThreads.find(
      (thread) => thread.id === 'web:t999',
    );
    expect(own?.comments.map((comment) => comment.id)).toEqual(['c999']);
    expect(created.result?.omittedCommentCount).toBeUndefined();
    expect(created.result?.omittedThreadCount).toBeGreaterThan(0);
    expect(
      JSON.stringify(created.result?.comments?.commentThreads ?? []).length +
        JSON.stringify(created.result?.omittedThreads ?? []).length,
    ).toBeLessThanOrEqual(100_000);
  });

  it('reads one thread by id, keeping its newest comments within the budget', async () => {
    const { dispatcher, dispatch } = setup();
    const state = commentState(['a', 'b', 'c']);
    const [, big] = state.comments.commentThreads;
    if (!big) throw new Error('no second thread');
    const [author] = big.comments;
    if (!author) throw new Error('no comment');
    big.comments = Array.from({ length: 10 }, (_, index) => ({
      ...author,
      id: `big${index}`,
      body: `${index}`.repeat(16_000),
    }));
    dispatcher.query.mockResolvedValue({
      ...state,
      lastSeenCommentRevision: 3,
    });
    const outcome = await dispatch({
      type: 'shared_run.comment.list',
      threadId: 'web:t1',
    });
    const threads = outcome.result?.comments?.commentThreads ?? [];
    expect(threads.map((thread) => thread.id)).toEqual(['web:t1']);
    const kept = threads[0]?.comments.map((comment) => comment.id) ?? [];
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(10);
    expect(kept).toEqual(
      Array.from({ length: 10 }, (_, index) => `big${index}`).slice(
        10 - kept.length,
      ),
    );
    expect(outcome.result?.omittedCommentCount).toBe(10 - kept.length);
    expect(outcome.result?.omittedThreads).toBeUndefined();
    expect(JSON.stringify(threads[0]).length).toBeLessThanOrEqual(100_000);
    await expect(
      dispatch({ type: 'shared_run.comment.list', threadId: 'web:none' }),
    ).resolves.toMatchObject({
      ok: true,
      result: { comments: { commentThreads: [] } },
    });
  });
});

// Both removals ask in the calling chat's own approval session, and always
// ask, whatever the chat's mode (CAN-10224, D-4).
describe('installed item removal approvals in the calling chat', () => {
  const chat = {
    projectId: 'removals-project',
    worktreeId: 'removals-worktree',
    chatId: 'removals-chat',
  };
  const SAVED_ALLOW_PROJECT = 'removals-saved-allow';
  const sender = {
    isCrashed: (): boolean => false,
    isDestroyed: (): boolean => false,
    send: jest.fn(),
    mainFrame: { detached: false, isDestroyed: (): boolean => false },
  };
  const chatWindow = { isDestroyed: (): boolean => false, webContents: sender };
  const responder = { id: 'webcontents:removals', owners: [sender] };
  type Port = ReturnType<typeof createDesktopInstalledItemsPort>;
  const removals = [
    {
      toolName: 'installed_items.uninstall',
      write: (): jest.Mock => mockInstalledItems.uninstall,
      run: (
        port: Port,
        call: AgentActionCall<CanopyInjectedToolRuntime>,
      ): Promise<unknown> =>
        port.uninstall(
          { target: { kind: 'mcp-server', serverId: 'removals-server' } },
          call,
        ),
    },
    {
      toolName: 'installed_items.force_mcp_removal',
      write: (): jest.Mock => mockInstalledItems.forceRemoval,
      run: (
        port: Port,
        call: AgentActionCall<CanopyInjectedToolRuntime>,
      ): Promise<unknown> => {
        const force = port.forceMcpRemoval;
        if (!force) throw new Error('the desktop port has no forced removal');
        return force(
          {
            serverId: 'removals-server',
            mode: 'preserve-evidence',
            inspectedState: '00000000-0000-4000-8000-000000000001',
          },
          call,
        );
      },
    },
  ] as const;

  type Outcome = { ok: true } | { ok: false; code: string };
  const settle = (promise: Promise<unknown>): Promise<Outcome> =>
    promise.then(
      (): Outcome => ({ ok: true }),
      (error: unknown): Outcome => ({
        ok: false,
        code: error instanceof AgentPortError ? error.code : String(error),
      }),
    );
  // Resolves with what the promise settled to, or 'still waiting'.
  const within = <T>(promise: Promise<T>): Promise<T | 'still waiting'> =>
    Promise.race([
      promise,
      new Promise<'still waiting'>((resolve) =>
        setTimeout(() => resolve('still waiting'), 1_000),
      ),
    ]);

  const sessions: ApprovalSessionHandle[] = [];
  const controllers: AbortController[] = [];

  function cards(): ApprovalRequestEvent[] {
    return sender.send.mock.calls
      .filter(([channel]) => channel === 'approval:request')
      .map(([, payload]) => payload as ApprovalRequestEvent);
  }

  async function card(count = 1): Promise<ApprovalRequestEvent> {
    for (let i = 0; i < 200 && cards().length < count; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    const asked = cards()[count - 1];
    if (!asked) throw new Error(`no approval card ${count}`);
    return asked;
  }

  async function answer(
    event: ApprovalRequestEvent,
    behavior: 'allow' | 'deny',
    stopTurn?: true,
  ): Promise<void> {
    await expect(
      resolveApproval(
        event.requestId,
        { behavior, scope: 'once', ...(stopTurn ? { stopTurn } : {}) },
        responder,
        {
          projectId: event.projectId,
          worktreeId: chat.worktreeId,
          chatId: chat.chatId,
        },
        event.policyRevision,
      ),
    ).resolves.toBe(true);
  }

  const other = { kind: 'tool', toolName: 'removals_other_tool' } as const;
  const otherDisplay = {
    title: 'Other',
    details: { kind: 'tool', toolName: other.toolName, inputSummary: '{}' },
  } as const;

  // A widening releases cards only once its transcript receipt commits.
  function acceptWideningReceipts(): jest.SpyInstance {
    return jest
      .spyOn(getChatStateService(), 'updateCompatibilityTab')
      .mockResolvedValue({
        updated: true,
        tabsFile: { version: 1, tabs: [], activeTabId: chat.chatId },
      });
  }

  function widenToFullAccess(): Promise<void> {
    return reevaluatePendingApprovalsForChat(
      chat.projectId,
      chat.worktreeId,
      chat.chatId,
      'full-access',
      'ask',
    );
  }

  function setup(
    removal: (typeof removals)[number],
    options: {
      projectId?: string;
      windowOpen?: false;
      mode?: ApprovalMode;
      sessionRules?: ApprovalRule[];
      liveSession?: false;
      turnKnown?: false;
      // The turn a managed Claude terminal is running for this chat.
      terminalTurn?: string;
    } = {},
  ): {
    session: ApprovalSessionHandle | undefined;
    controller: AbortController;
    dispatcher: { instruction: jest.Mock };
    terminal: { interruptTurn: jest.Mock };
    remove: () => Promise<Outcome>;
  } {
    const projectId = options.projectId ?? chat.projectId;
    const getWindow = (): typeof chatWindow | null =>
      options.windowOpen === false ? null : chatWindow;
    const session =
      options.liveSession === false
        ? undefined
        : createApprovalSession({
            sessionKey: `removals-provider-${sessions.length}`,
            projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
            chatTurn: true,
            provider: 'claude',
            workspaceRoot: process.cwd(),
            mode: options.mode ?? 'ask',
            sessionRules: options.sessionRules ?? [],
            getWindow,
          });
    if (session) sessions.push(session);
    const controller = new AbortController();
    controllers.push(controller);
    const call: AgentActionCall<CanopyInjectedToolRuntime> = {
      host: {
        worktreeActionRuntime: {
          projectId,
          worktreeId: chat.worktreeId,
          chatId: chat.chatId,
          cwd: process.cwd(),
          getWindow,
        },
      } as unknown as CanopyInjectedToolRuntime,
      scope: {
        workspaceId: projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
      },
      toolUseId: 'toolu_removal',
      toolUseIdStable: true,
      // As the desktop surface resolves it for these removals.
      ...(options.turnKnown === false
        ? {}
        : { turnKey: `${chat.chatId}:removal-turn-1` }),
      signal: controller.signal,
    };
    const dispatcher = { instruction: jest.fn(() => Promise.resolve({})) };
    const terminal = {
      runningTurnUserMessageId: jest.fn(() => options.terminalTurn),
      interruptTurn: jest.fn(() => Promise.resolve()),
    };
    const port = createDesktopInstalledItemsPort({
      runtime: () => dispatcher as unknown as DesktopCanopyDispatcher,
      terminal: () => terminal,
    });
    return {
      session,
      controller,
      dispatcher,
      terminal,
      remove: () => settle(removal.run(port, call)),
    };
  }

  beforeAll(async () => {
    await seedWorkspaceApprovals(SAVED_ALLOW_PROJECT, {
      version: 1,
      rules: removals.map(({ toolName }) => ({
        id: `removals-saved-allow-${toolName}`,
        behavior: 'allow' as const,
        target: { kind: 'tool' as const, toolName },
        createdAt: CREATED_AT,
        origin: 'settings' as const,
      })),
    });
  });

  // The calling chat isn't in this world's chat state; pausing its turn
  // while a card stands is chat state's own concern (CAN-5827).
  let inProcessChats: ReturnType<typeof pauseTurnsInProcess>;
  beforeEach(() => {
    sender.send.mockClear();
    resetApprovals();
    mockInstalledItems.active = true;
    mockInstalledItems.uninstall
      .mockReset()
      .mockResolvedValue({ success: true, removed: [], errors: [] });
    mockInstalledItems.forceRemoval
      .mockReset()
      .mockResolvedValue({ serverId: 'removals-server', status: 'complete' });
    inProcessChats = pauseTurnsInProcess();
    setDesktopChatWaitPresence({
      getMainWindow: () => chatWindow,
      remoteControllerAttached: () => false,
    });
  });
  afterEach(async () => {
    for (const controller of controllers.splice(0)) controller.abort();
    for (const session of sessions.splice(0)) session.dispose();
    resetApprovals();
    mockInstalledItems.active = false;
    await inProcessChats.restore();
    setDesktopChatWaitPresence(null);
  });

  describe.each(removals)('$toolName', (removal) => {
    it('asks in the chat window, then removes on allow', async () => {
      const { remove } = setup(removal);
      const removed = remove();
      const asked = await card();
      expect(asked.details).toMatchObject({
        kind: 'tool',
        toolName: removal.toolName,
      });
      // An always-asked removal offers no "always allow".
      expect(asked.suggestedTarget).toBeUndefined();
      expect(removal.write()).not.toHaveBeenCalled();
      await answer(asked, 'allow');
      expect(await within(removed)).toEqual({ ok: true });
      expect(removal.write()).toHaveBeenCalledTimes(1);
    });

    it('removes nothing when the person declines, and stops no turn', async () => {
      const { dispatcher, terminal, remove } = setup(removal);
      const removed = remove();
      await answer(await card(), 'deny');
      expect(await within(removed)).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(removal.write()).not.toHaveBeenCalled();
      expect(dispatcher.instruction).not.toHaveBeenCalled();
      expect(terminal.interruptTurn).not.toHaveBeenCalled();
    });

    it('stops the calling turn, and only it, on Deny and stop, and removes nothing', async () => {
      const { dispatcher, remove } = setup(removal);
      const removed = remove();
      await answer(await card(), 'deny', true);
      expect(await within(removed)).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(removal.write()).not.toHaveBeenCalled();
      expect(dispatcher.instruction).toHaveBeenCalledTimes(1);
      expect(dispatcher.instruction).toHaveBeenCalledWith(
        'core.chat.turn.cancel',
        { chatId: chat.chatId, turnId: 'removal-turn-1', reason: 'user' },
        expect.objectContaining({
          caller: expect.objectContaining({
            grants: ['core.chat.write'],
          }) as unknown,
        }),
      );

      // With no known calling turn there is nothing to name: refused, no Stop.
      sender.send.mockClear();
      resetApprovals();
      const unknown = setup(removal, { turnKnown: false });
      const refused = unknown.remove();
      await answer(await card(), 'deny', true);
      expect(await within(refused)).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(unknown.dispatcher.instruction).not.toHaveBeenCalled();
      expect(removal.write()).not.toHaveBeenCalled();
    });

    it('stops a Claude terminal turn on Deny and stop through its terminal, and only that turn', async () => {
      const { dispatcher, terminal, remove } = setup(removal, {
        terminalTurn: 'removal-turn-1',
      });
      const removed = remove();
      await answer(await card(), 'deny', true);
      expect(await within(removed)).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(terminal.interruptTurn).toHaveBeenCalledWith({
        projectId: chat.projectId,
        worktreeId: chat.worktreeId,
        chatId: chat.chatId,
        userMessageId: 'removal-turn-1',
      });
      expect(dispatcher.instruction).not.toHaveBeenCalled();
      expect(removal.write()).not.toHaveBeenCalled();

      // The terminal running another turn: the native exact-turn Stop as before.
      sender.send.mockClear();
      resetApprovals();
      const other = setup(removal, { terminalTurn: 'removal-turn-2' });
      const refused = other.remove();
      await answer(await card(), 'deny', true);
      expect(await within(refused)).toMatchObject({ ok: false });
      expect(other.terminal.interruptTurn).not.toHaveBeenCalled();
      expect(other.dispatcher.instruction).toHaveBeenCalledWith(
        'core.chat.turn.cancel',
        { chatId: chat.chatId, turnId: 'removal-turn-1', reason: 'user' },
        expect.anything(),
      );
      expect(removal.write()).not.toHaveBeenCalled();
    });

    it("withdraws the card when the chat's turn stops, and removes nothing", async () => {
      const { session, remove } = setup(removal);
      const removed = remove();
      await card();
      session?.invalidatePending?.();
      expect(await within(removed)).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(removal.write()).not.toHaveBeenCalled();
    });

    it("leaves the chat's other approvals to the chat's own session while a card stands", async () => {
      const { remove } = setup(removal, {
        sessionRules: [
          {
            id: 'chat-allows-other',
            behavior: 'allow',
            target: other,
            createdAt: CREATED_AT,
            origin: 'prompt',
          },
        ],
      });
      const removed = remove();
      const asked = await card();
      const outcome = await within(
        requestChatApproval(
          chat.projectId,
          chat.worktreeId,
          chat.chatId,
          other,
          otherDisplay,
        ),
      );
      expect(outcome).toMatchObject({ decision: 'allow' });
      expect(cards()).toHaveLength(1);
      await answer(asked, 'deny');
      expect(await within(removed)).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
    });

    it("keeps one attempt's card when another attempt of the same tool call settles", async () => {
      const { remove } = setup(removal);
      const first = remove();
      const firstCard = await card();
      const second = remove();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await answer(firstCard, 'allow');
      expect(await within(first)).toEqual({ ok: true });
      // The chat's session asks one card at a time: the second attempt's is next.
      await answer(await card(2), 'allow');
      expect(await within(second)).toEqual({ ok: true });
      expect(removal.write()).toHaveBeenCalledTimes(2);
    });

    it("applies the chat's session deny rule over a saved allow rule", async () => {
      const { remove } = setup(removal, {
        projectId: SAVED_ALLOW_PROJECT,
        windowOpen: false,
        sessionRules: [
          {
            id: 'chat-denies-removal',
            behavior: 'deny',
            target: { kind: 'tool', toolName: removal.toolName },
            createdAt: CREATED_AT,
            origin: 'prompt',
          },
        ],
      });
      expect(await within(remove())).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(removal.write()).not.toHaveBeenCalled();
      expect(cards()).toEqual([]);
    });

    it("asks whatever the chat's mode: Full Access still shows the card", async () => {
      const { remove } = setup(removal, { mode: 'full-access' });
      const removed = remove();
      const asked = await card();
      expect(removal.write()).not.toHaveBeenCalled();
      await answer(asked, 'deny');
      expect(await within(removed)).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(removal.write()).not.toHaveBeenCalled();
    });

    it('keeps the card standing when the chat widens to Full Access while it is up', async () => {
      const receipt = acceptWideningReceipts();
      try {
        // An older session of the chat holds an ordinary card, which the
        // widening must release: proof the release really ran.
        const older = setup(removal).session;
        const { session, remove } = setup(removal);
        if (!older || !session) throw new Error('no chat sessions');
        const released = within(older.check(other, otherDisplay));
        await card();
        const removed = remove();
        const asked = await card(2);
        expect(asked.details).toMatchObject({ toolName: removal.toolName });
        older.setMode('full-access');
        session.setMode('full-access');
        await widenToFullAccess();
        expect(await released).toMatchObject({ decision: 'allow' });
        expect(await within(removed)).toBe('still waiting');
        expect(removal.write()).not.toHaveBeenCalled();
        await answer(asked, 'deny');
        expect(await within(removed)).toEqual({
          ok: false,
          code: 'authorization_conflict',
        });
        expect(removal.write()).not.toHaveBeenCalled();
      } finally {
        receipt.mockRestore();
      }
    });

    it('still asks when its turn in the queue comes after the chat widened to Full Access', async () => {
      const receipt = acceptWideningReceipts();
      try {
        const { session, remove } = setup(removal);
        if (!session) throw new Error('no chat session');
        const released = within(
          requestChatApproval(
            chat.projectId,
            chat.worktreeId,
            chat.chatId,
            other,
            otherDisplay,
          ),
        );
        await card();
        // Queued behind the ordinary card: the chat asks one card at a time.
        const removed = remove();
        session.setMode('full-access');
        await widenToFullAccess();
        expect(await released).toMatchObject({ decision: 'allow' });
        const asked = await card(2);
        expect(asked.details).toMatchObject({ toolName: removal.toolName });
        expect(removal.write()).not.toHaveBeenCalled();
        await answer(asked, 'deny');
        expect(await within(removed)).toEqual({
          ok: false,
          code: 'authorization_conflict',
        });
        expect(removal.write()).not.toHaveBeenCalled();
      } finally {
        receipt.mockRestore();
      }
    });

    it('removes nothing for a chat with no live approval session', async () => {
      const { remove } = setup(removal, { liveSession: false });
      expect(await within(remove())).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(removal.write()).not.toHaveBeenCalled();
      expect(cards()).toEqual([]);
    });

    it('removes nothing after a Stop, whether it lands while asking or right after the allow', async () => {
      const asking = setup(removal);
      const stopped = asking.remove();
      await card();
      asking.controller.abort();
      expect(await within(stopped)).toMatchObject({ ok: false });
      expect(removal.write()).not.toHaveBeenCalled();

      sender.send.mockClear();
      resetApprovals();
      const approved = setup(removal);
      const removed = approved.remove();
      await answer(await card(), 'allow');
      approved.controller.abort();
      expect(await within(removed)).toEqual({
        ok: false,
        code: 'authorization_conflict',
      });
      expect(removal.write()).not.toHaveBeenCalled();
    });
  });
});

describe('AI gateway desktop action boundaries', () => {
  const organizationId = '11111111-1111-4111-8111-111111111111';
  it('approval:secret-input is consumed once by its bound renderer, outside generic decisions and replay', async () => {
    const identity = {
      projectId: 'project',
      worktreeId: 'worktree',
      chatId: 'chat',
    };
    resetDesktopChatWaitsForTest({ noClientMode: 'wait' });
    resetApprovals();
    const sender = {
      isCrashed: (): boolean => false,
      isDestroyed: (): boolean => false,
      send: jest.fn(),
      mainFrame: { detached: false, isDestroyed: (): boolean => false },
    };
    const window = { isDestroyed: (): boolean => false, webContents: sender };
    const bindingId = '33333333-3333-4333-8333-333333333333';
    setDesktopChatWaitPresence({
      getMainWindow: () => window,
      remoteControllerAttached: () => false,
    });
    const consume = jest.fn<void, [string]>();
    let requestId = '';
    const decision = requestApprovalDecision({
      sessionKey: 'gateway-session',
      event: {
        ...identity,
        provider: 'claude',
        title: 'Connect AI gateway gateway.example?',
        details: { kind: 'tool', toolName: 'settings.ai_gateway.connect' },
        secretInput: { kind: 'secret-input', bindingId, label: 'API key' },
      },
      getWindow: () => window,
      revalidate: () => Promise.resolve('prompt'),
      onRegistered: (id) => {
        requestId = id;
        expect(registerApprovalSecretConsumer(id, consume)).toBe(true);
      },
    });
    for (
      let i = 0;
      i < 200 && pendingApprovalRequests([sender]).length === 0;
      i += 1
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    const responder = { id: 'webcontents:1', owners: [sender] };
    const [card] = pendingApprovalRequests([sender]);
    expect(card?.requestId).toBe(requestId);
    const request = {
      ...identity,
      requestId,
      bindingId,
      secret: 'secret-input-test-key',
      policyRevision: card?.policyRevision,
    };
    expect(JSON.stringify(pendingApprovalRequests([sender]))).not.toContain(
      request.secret,
    );
    await expect(
      resolveApproval(
        requestId,
        { behavior: 'allow', scope: 'once' },
        responder,
        identity,
        request.policyRevision,
      ),
    ).resolves.toBe(false);
    // The request is pending and reachable by host release, which the
    // daemon refuses for a secret card: it settles only with its secret.
    await expect(
      resolveApprovalFromMain(
        requestId,
        'gateway-session',
        { behavior: 'allow', scope: 'once' },
        getApprovalAuthorityRevision(),
      ),
    ).resolves.toBe(false);
    const daemon = sharedApprovalDaemon();
    await expect(
      (
        daemon.route.hostReleaseApprovalInDaemon as (
          params: unknown,
        ) => Promise<{ settled: boolean }>
      )({
        requestId,
        sessionKey: 'gateway-session',
        decision: { behavior: 'allow', scope: 'once' },
      }),
    ).resolves.toEqual({ settled: false });
    expect(pendingApprovalRequests([sender])).toHaveLength(1);
    await expect(
      resolveApprovalSecretInput(request, { id: 'other', owners: [{}] }),
    ).resolves.toBe(false);
    await expect(
      resolveApprovalSecretInput(
        { ...request, bindingId: requestId },
        responder,
      ),
    ).resolves.toBe(false);
    await expect(resolveApprovalSecretInput(request, responder)).resolves.toBe(
      true,
    );
    await expect(decision).resolves.toMatchObject({
      kind: 'decision',
      decision: { behavior: 'allow', scope: 'once' },
    });
    expect(consume).toHaveBeenCalledWith(request.secret);
    // The accepted secret crossed to the broker exactly once.
    expect(
      daemon.calls.filter(
        ({ op, params }) =>
          op === 'core.approval.pending.secretInput' &&
          typeof params === 'object' &&
          params !== null &&
          'requestId' in params &&
          params.requestId === requestId,
      ),
    ).toHaveLength(1);
    await expect(resolveApprovalSecretInput(request, responder)).resolves.toBe(
      false,
    );
    expect(pendingApprovalRequests([sender])).toEqual([]);
    setDesktopChatWaitPresence(null);
    resetApprovals();
  });
  it('settings:save-canopy-cloud-api-key retains separate Personal policy without adding it to team enforcement', () => {
    const fields = modelGatewayAccountFields({
      personalOrganizationId: organizationId,
      personalModelGateway: {
        organizationId,
        kind: 'model-gateway',
        baseUrl: 'https://gateway.example/v1',
        models: [],
        enforced: true,
        promptCachePassthrough: true,
        displayName: 'My gateway',
      },
    });
    const index = resolveModelGatewayIndex({
      personalOrganizationId: organizationId,
      ...fields,
    });
    expect(gatewayRequirementForOwner(index, { kind: 'personal' })).toEqual({
      kind: 'enforced',
      organizationIds: [organizationId],
    });
    expect(gatewayRequirementForOwner(index)).toEqual({ kind: 'unrestricted' });
    expect(
      gatewayRequirementForOwner(index, {
        kind: 'organization',
        organizationId: '44444444-4444-4444-8444-444444444444',
      }),
    ).toEqual({ kind: 'unrestricted' });
    expect(
      modelGatewayAccountFields({
        personalOrganizationId: organizationId,
        personalModelGateway: {
          organizationId,
          kind: 'model-gateway',
          baseUrl: 'http://unsafe',
          enforced: true,
        },
      }),
    ).toEqual({ personalModelGatewayEnforcementUnavailable: true });
    expect(modelGatewayAccountFields({})).toEqual({});
  });
});

// CAN-10301: the shared-run comment writes main sends to core-daemon.
registerSharedRunCommentRouteSuite();
