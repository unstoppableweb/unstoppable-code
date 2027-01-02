import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { coworkSettingsUnavailable } from '../lib/cowork-folder-guard';
import { hasChatContinuationSession } from '@canopy/desktop-shared/lib/chat-model-selection';
import { chatLastMessageRole } from '../lib/chat-last-message-role';
import { inputDeliveryViews } from '@canopy/desktop-shared/chat-input-delivery';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { queuedMessageWaitingFields } from './chat-queue-service';
import {
  getModelDisplayName,
  COWORK_HOME_WORKTREE_ID,
  DEFAULT_CHAT_PROJECT_ID,
  type ChatProjectData,
  type ChatQueueUpdatedEvent,
  type CoworkWorkEntryChatSummary,
  type ChatActiveSessionInfo,
  type PersistedChatTab,
  type PersistedPendingQuestion,
  type RemoteControlStandaloneChatSummary,
  type RemoteControlStandaloneWorkEntryFields,
  type RemoteControlSessionShellState,
} from '@canopy/desktop-shared/types';
import type { RemoteControlChatScheduledMessages } from '@canopy/protocol/remote-control/shell';
import { validateId } from '../lib/validation';
import { isErrnoException } from '../lib/type-guards';
import { isArchivedContainerExpired } from '@canopy/desktop-shared/lib/archive-retention';
import { listCoworkWorkspacesAsChatProjects } from '../lib/cowork-workspace-crud';
import {
  readAllSidebarItemsSnapshot,
  type SidebarItemsSnapshot,
} from '../lib/sidebar-items';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { getCoworkRootDecision } from '../lib/workspace-registry';
import {
  listWorkEntries,
  listWorkEntryChatSummaries,
  listWorkEntryIds,
  resolveWorkEntryForChat,
  workEntryHoldsChat,
  type WorkEntryChatSummaryListItem,
} from '../lib/cowork-work-entries';
import { peekRemoteControlProviderAvailability } from '../auth/provider-auth-state';
import {
  getActiveChatIds,
  getActiveSessionInfos,
  getSession,
} from '@canopy/core-runtime/node/agent/session';
import { projectRemoteControlQuestionStates } from '../lib/remote-control-question-states';
import { projectRemoteControlLastTurnEnd } from '../lib/remote-control-turn-end';
import { requestDesktopSessionSnapshotInvalidation } from './desktop-session-snapshot-invalidation';
import { listHistoryChatIds } from '../lib/standalone-history-index';
import { hasPendingApprovalForChat } from '../approvals/pending-approvals';
import {
  getAutomationsService,
  scheduledMessageChatKey,
} from '../automations/service';
import { notificationSpaceIdFor } from '../lib/space-notification-gate';
import {
  isSessionChatArchived,
  readDaemonChatTurns,
  readSessionChatScope,
  sessionChatBackgroundTasks,
  type SessionChatTurn,
} from './session-chat-scope-reads';
import { summaryTurnActive } from '@canopy/agent-transcript/lib/background-work';
import { runningHarnessOf } from '@canopy/agent-transcript/lib/leftover-harness';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  DAEMON_CHAT_LIVE_TURN_PLATFORMS,
  type ChatLiveTurnRouteOptions,
} from '../canopy-runtime/daemon-chat-live-turns-route';
import {
  daemonChatRouteSession,
  readerQueueSnapshots,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from '../canopy-runtime/daemon-chat-session';
import {
  daemonUnreachableReason,
  LATCHING_UNREACHABLE_REASONS,
} from '../canopy-runtime/electron-daemon-connection';
import { RemoteControlServiceError } from './remote-control-service-error';

export function standaloneTurnFields(
  session: ChatActiveSessionInfo | undefined,
  turnActive: boolean,
): Pick<
  RemoteControlStandaloneChatSummary,
  'turnActive' | 'settingApplication' | 'turnSettings'
> {
  return {
    turnActive,
    ...(session?.settingApplication
      ? { settingApplication: { ...session.settingApplication } }
      : {}),
    ...(turnActive && session?.turnActive && session.turnSettings
      ? { turnSettings: { ...session.turnSettings } }
      : {}),
  };
}

function validateStandaloneProjectId(value: string): string {
  validateId(value, 'projectId');
  return value;
}

async function readStandaloneProjects(
  strict = false,
  sidebarSnapshot?: SidebarItemsSnapshot,
): Promise<ChatProjectData[]> {
  try {
    return await listCoworkWorkspacesAsChatProjects(sidebarSnapshot);
  } catch (error) {
    if (strict) throw error;
    return [];
  }
}

interface ResolvedStandaloneChatTarget {
  workspaceId: string;
  entryId: string | null;
  archivedInEntryId: string | null;
  isArchived: boolean;
}

async function isLegacyArchivedChat(
  workspaceId: string,
  chatId: string,
): Promise<boolean> {
  const [historyChatIds, archivedAtHome] = await Promise.all([
    listHistoryChatIds(workspaceId),
    isSessionChatArchived(workspaceId, COWORK_HOME_WORKTREE_ID, chatId),
  ]);
  return historyChatIds.includes(chatId) || archivedAtHome;
}

export async function resolveStandaloneChatTarget(
  input?: {
    projectId?: string;
    projectLocalId?: string;
    chatId?: string;
    workEntryId?: string;
  },
  options?: { forArchive: boolean },
): Promise<ResolvedStandaloneChatTarget> {
  if (options?.forArchive) return resolveStandaloneArchiveTarget(input);
  const explicitProjectId = input?.projectLocalId ?? input?.projectId;
  if (explicitProjectId) {
    const workspaceId = resolveCoworkWorkspaceId(
      validateStandaloneProjectId(explicitProjectId),
    );
    const resolution = input?.chatId
      ? await resolveWorkEntryForChat(workspaceId, input.chatId)
      : { entryId: null, archivedInEntryId: null };
    const isArchived =
      resolution.archivedInEntryId !== null ||
      (input?.chatId !== undefined &&
        resolution.entryId === null &&
        (await isLegacyArchivedChat(workspaceId, input.chatId)));
    return { workspaceId, ...resolution, isArchived };
  }

  const defaultWorkspaceId = resolveCoworkWorkspaceId(DEFAULT_CHAT_PROJECT_ID);
  if (input?.chatId) {
    const sidebarSnapshot = await readAllSidebarItemsSnapshot({
      persistRemovalCleanup: false,
    });
    let unresolved = false;
    for (const workspaceId of sidebarSnapshot.indexedCoworkWorkspaceIds) {
      if (getCoworkRootDecision(workspaceId) === undefined) {
        unresolved = true;
        continue;
      }
      const resolution = await resolveWorkEntryForChat(
        workspaceId,
        input.chatId,
      );
      if (resolution.entryId || resolution.archivedInEntryId) {
        return {
          workspaceId,
          ...resolution,
          isArchived: resolution.archivedInEntryId !== null,
        };
      }
      if (await isLegacyArchivedChat(workspaceId, input.chatId)) {
        return { workspaceId, ...resolution, isArchived: true };
      }
    }
    if (
      unresolved ||
      (sidebarSnapshot.indexAuthority !== 'ok' &&
        sidebarSnapshot.indexAuthority !== 'absent') ||
      sidebarSnapshot.workspaceReads.get(defaultWorkspaceId)?.manifest ===
        'unreadable'
    )
      throw coworkSettingsUnavailable();
    await readStandaloneProjects(false, sidebarSnapshot);
  }

  return {
    workspaceId: defaultWorkspaceId,
    entryId: null,
    archivedInEntryId: null,
    isArchived: false,
  };
}

async function resolveStandaloneArchiveTarget(
  input:
    | {
        projectId?: string;
        projectLocalId?: string;
        chatId?: string;
        workEntryId?: string;
      }
    | undefined,
): Promise<ResolvedStandaloneChatTarget> {
  const chatId = input?.chatId;
  validateId(chatId, 'chatId');
  const explicit = input?.projectLocalId ?? input?.projectId;
  if (explicit !== undefined) validateId(explicit, 'projectLocalId');
  const projects = await readStandaloneProjects(true);
  const workspaceId =
    explicit === undefined ? undefined : resolveCoworkWorkspaceId(explicit);
  const scoped =
    workspaceId === undefined
      ? projects
      : projects.filter((project) => project.id === workspaceId);
  if (scoped.length === 0)
    throw new RemoteControlServiceError(
      'invalid_target',
      'The chat project is unavailable on this paired desktop.',
    );
  const {
    listArchivedContainerManifests,
    readArchivedContainerChats,
    readArchivedContainerChatArchives,
    readArchivedContainerManifestIncludingExpired,
  } = await import('../lib/archived-containers');
  const leftRetention = async (
    projectId: string,
    containerId: string,
  ): Promise<boolean> => {
    try {
      const current = await readArchivedContainerManifestIncludingExpired(
        projectId,
        containerId,
      );
      return (
        current.restoredTo !== undefined ||
        isArchivedContainerExpired(current, Date.now())
      );
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return true;
      throw error;
    }
  };
  const matches: ResolvedStandaloneChatTarget[] = [];
  for (const project of scoped) {
    const requestedId = input?.workEntryId;
    const liveIds = await listWorkEntryIds(project.id);
    let matchedLiveId: string | null = null;
    let liveIncarnation: string | undefined;
    if (requestedId !== undefined) {
      if (liveIds.includes(requestedId)) {
        if (await workEntryHoldsChat(project.id, requestedId, chatId)) {
          matchedLiveId = requestedId;
        } else {
          liveIncarnation = (
            await listWorkEntries(project.id, { strictRead: true })
          ).find((entry) => entry.id === requestedId)?.createdAt;
        }
      }
    } else {
      const resolution = await resolveWorkEntryForChat(project.id, chatId);
      const scannedId = resolution.entryId ?? resolution.archivedInEntryId;
      if (scannedId && liveIds.includes(scannedId)) matchedLiveId = scannedId;
    }
    if (matchedLiveId) {
      matches.push({
        workspaceId: project.id,
        entryId: matchedLiveId,
        archivedInEntryId: null,
        isArchived: false,
      });
      continue;
    }
    const matchesBeforeScan = matches.length;
    for (const manifest of await listArchivedContainerManifests(project.id)) {
      if (
        (liveIncarnation !== undefined &&
          manifest.originalEntry?.createdAt !== liveIncarnation) ||
        manifest.kind !== 'work-entry' ||
        manifest.projectId !== project.id ||
        manifest.restoredTo !== undefined ||
        !manifest.lockedAt ||
        manifest.originalEntry?.id !== manifest.id ||
        (input?.workEntryId !== undefined && manifest.id !== input.workEntryId)
      )
        continue;
      let containsChat: boolean;
      try {
        const tabs = await readArchivedContainerChats(project.id, manifest.id);
        containsChat =
          tabs.tabs.some((tab) => tab.id === chatId) ||
          (
            await readArchivedContainerChatArchives(project.id, manifest.id)
          ).archived.some((chat) => chat.tab.id === chatId);
      } catch (error) {
        if (await leftRetention(project.id, manifest.id)) continue;
        throw error;
      }
      if (containsChat)
        matches.push({
          workspaceId: project.id,
          entryId: null,
          archivedInEntryId: manifest.id,
          isArchived: true,
        });
    }
    if (liveIncarnation !== undefined && matches.length === matchesBeforeScan)
      throw new RemoteControlServiceError(
        'invalid_target',
        'The Work Entry changed before archive.',
      );
  }
  if (matches.length > 1)
    throw new RemoteControlServiceError(
      'invalid_target',
      'The chat target is ambiguous. Specify its project.',
    );
  const match = matches[0];
  if (!match)
    throw new RemoteControlServiceError(
      'not_found',
      'The chat has no live or retained archived Work Entry.',
    );
  return match;
}

function projectWorkEntryFields(
  entry: WorkEntryChatSummaryListItem,
  projectId: string,
): RemoteControlStandaloneWorkEntryFields {
  const notificationSpaceId = notificationSpaceIdFor({
    projectId,
    worktreeId: entry.entryId,
  });
  return {
    workEntryId: entry.entryId,
    workEntryTitle: entry.title,
    workEntryCreatedAt: entry.createdAt,
    ...(entry.lastMessageAt
      ? { workEntryLastMessageAt: entry.lastMessageAt }
      : {}),
    ...(entry.lastTouchedAt
      ? { workEntryLastTouchedAt: entry.lastTouchedAt }
      : {}),
    workEntryOrder: entry.order,
    ...(entry.pinned === true ? { workEntryPinned: true } : {}),
    ...(entry.status === 'done' ? { workEntryStatus: 'done' } : {}),
    ...(notificationSpaceId
      ? { workEntryNotificationSpaceId: notificationSpaceId }
      : {}),
  };
}

export interface StandaloneDaemonQueue {
  readonly snapshots: readonly ChatQueueUpdatedEvent[];
  readonly runningChatIds: ReadonlySet<string>;
  readonly unreadChatIds?: ReadonlySet<string>;
  readonly turnByChatId?: Readonly<Record<string, SessionChatTurn>>;
  readonly turnsUnread?: boolean;
}

function typedDaemonQueueReadError(error: unknown, opening: boolean): unknown {
  const reason =
    daemonUnreachableReason(error) ??
    (opening &&
    !(error instanceof CanopyClientError) &&
    !(error instanceof CanopyOperationError)
      ? 'host_unavailable'
      : null);
  if (reason === null) return typedChatDaemonError(error);
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'The desktop daemon is not reachable now.',
      details: { reason },
      retry: LATCHING_UNREACHABLE_REASONS.has(reason)
        ? { kind: 'never' }
        : { kind: 'same_request', delayMs: 1_000 },
    },
    error,
  );
}

export async function readStandaloneDaemonQueue(
  scope: { projectId: string; worktreeId: string },
  options: ChatLiveTurnRouteOptions = {},
): Promise<StandaloneDaemonQueue | null> {
  if (
    resolveDaemonChatRoute(DAEMON_CHAT_LIVE_TURN_PLATFORMS, options)() !==
    'daemon'
  )
    return null;
  const client = await daemonChatRouteSession(
    options,
    'electron-main:chat-live-turns',
    true,
  ).catch((error: unknown) => {
    throw typedDaemonQueueReadError(error, true);
  });
  try {
    const wire = { workspaceId: scope.projectId, worktreeId: scope.worktreeId };
    const full = await client.query('core.chat.queue.snapshot.get', {
      scope: wire,
    });
    const { runningTurns } = await client.query(
      'core.chat.queue.snapshot.get',
      { scope: wire, runningTurnsOnly: true },
    );
    return {
      snapshots: readerQueueSnapshots(full)
        .snapshots as unknown as ChatQueueUpdatedEvent[],
      runningChatIds: new Set(runningTurns?.map(({ chatId }) => chatId)),
      ...(full.unreadChatIds && {
        unreadChatIds: new Set(full.unreadChatIds),
      }),
    };
  } catch (error) {
    throw typedDaemonQueueReadError(error, false);
  }
}

function buildStandaloneChatSummary(
  projectId: string,
  projectName: string,
  tab: PersistedChatTab,
  options?: {
    scheduledMessagesIndex:
      | ReadonlyMap<string, RemoteControlChatScheduledMessages>
      | undefined;
    hasActiveChat?: boolean;
    deferredToolsAllowed?: boolean;
    includeDelivery?: boolean;
    lastMessageAt?: string;
    workEntry?: WorkEntryChatSummaryListItem;
    pendingQuestions?: readonly PersistedPendingQuestion[];
    daemonQueue?: StandaloneDaemonQueue;
  },
): RemoteControlStandaloneChatSummary {
  const workEntryId = options?.workEntry?.entryId;
  const daemonQueue = options?.daemonQueue;
  const turn = daemonQueue?.turnByChatId?.[tab.id];
  const showTurnFacts = workEntryId !== undefined && daemonQueue !== undefined;
  const runsInDaemon =
    workEntryId !== undefined &&
    daemonQueue?.runningChatIds.has(tab.id) === true;
  const hasActiveChat =
    options?.hasActiveChat === undefined && turn === undefined
      ? undefined
      : summaryTurnActive(
          options?.hasActiveChat === true || runsInDaemon,
          turn?.phase,
        );
  const session =
    workEntryId !== undefined
      ? getActiveSessionInfos(projectId, workEntryId).find(
          ({ chatId }) => chatId === tab.id,
        )
      : undefined;
  const lastTurnEnd = projectRemoteControlLastTurnEnd(tab);
  const lastMessageAt = tab.transcript
    ? tab.transcript.lastMessageAt
    : tab.messages[tab.messages.length - 1]?.timestamp;
  const providerType =
    tab.providerType === 'claude' ||
    tab.providerType === 'codex' ||
    tab.providerType === 'opencode'
      ? tab.providerType
      : undefined;
  const capabilities = workEntryId
    ? (turn?.steeringCapabilities ??
      getSession(projectId, workEntryId, tab.id)?.getSteeringCapabilities?.())
    : undefined;
  const queueSnapshot = workEntryId
    ? daemonQueue?.snapshots.find((snapshot) => snapshot.chatId === tab.id)
    : undefined;
  const queuedMessages = queueSnapshot
    ? queueSnapshot.queue.map((message) => ({
        id: message.id,
        text: message.text,
        origin: message.origin,
        promptSource: message.promptSource,
        ...(message.autoResume ? { autoResume: message.autoResume } : {}),
        supersedesUserMessageId: message.supersedesUserMessageId,
        enqueuedAtMs: message.enqueuedAtMs,
        attachmentEditsPreservePayload: true,
        ...(message.turnPhase !== undefined
          ? { turnPhase: message.turnPhase }
          : {}),
        ...(message.retryable === true ? { retryable: true } : {}),
        ...(message.retryBlockedReason
          ? { retryBlockedReason: message.retryBlockedReason }
          : {}),
        ...(message.heldUntilRetry ? { heldUntilRetry: true as const } : {}),
        ...(message.editLocked ? { editLocked: true } : {}),
        ...(message.canSteer === true ? { canSteer: true } : {}),
        ...(message.agentSent ? { agentSent: message.agentSent } : {}),
        ...(message.steerBlockedByCapabilityChange === true
          ? { steerBlockedByCapabilityChange: true }
          : {}),
        ...queuedMessageWaitingFields(message),
        ...((message as { hasAttachments?: boolean }).hasAttachments ||
        message.attachmentPaths?.length ||
        message.fileReferences?.length ||
        message.attachmentPromptContexts?.length
          ? { hasAttachments: true }
          : {}),
      }))
    : [];
  const queueUnread = daemonQueue?.unreadChatIds?.has(tab.id) === true;
  return {
    ...(queueUnread ? {} : { queuedMessages }),
    steeringCapabilities: capabilities,
    ...(options?.includeDelivery === false
      ? {}
      : {
          inputDelivery: inputDeliveryViews(tab.inputDelivery, capabilities),
        }),
    projectLocalId: projectId,
    projectId,
    chatId: tab.id,
    ...(queueSnapshot?.waitingDelegationIds === undefined
      ? {}
      : { waitingDelegationIds: queueSnapshot.waitingDelegationIds }),
    title: tab.title || projectName,
    ...(tab.customTitle !== undefined ? { customTitle: tab.customTitle } : {}),
    description: tab.description,
    ...(options?.workEntry
      ? projectWorkEntryFields(options.workEntry, projectId)
      : {}),
    modelLabel: tab.model ? getModelDisplayName(tab.model) : undefined,
    lastMessageAt:
      options?.lastMessageAt ??
      (lastMessageAt !== undefined
        ? new Date(lastMessageAt).toISOString()
        : tab.createdAt),
    lastMessageRole: chatLastMessageRole(tab),
    createdAt: tab.createdAt,
    archived: false,
    ...(hasActiveChat !== undefined ? { hasActiveChat } : {}),
    ...(showTurnFacts && workEntryId !== undefined
      ? {
          awaitingApproval: hasPendingApprovalForChat({
            projectId,
            worktreeId: workEntryId,
            chatId: tab.id,
          }),
          ...(options?.scheduledMessagesIndex
            ? {
                scheduledMessages: options.scheduledMessagesIndex.get(
                  scheduledMessageChatKey({
                    workspaceId: projectId,
                    worktreeId: workEntryId,
                    chatId: tab.id,
                  }),
                ) ?? { count: 0 },
              }
            : {}),
          ...(turn
            ? { backgroundTasks: sessionChatBackgroundTasks(turn) }
            : {}),
        }
      : {}),
    hasUnread: tab.unread === true,
    providerType,
    ...(options?.includeDelivery !== false &&
    (tab.providerType === 'opencode' || tab.model?.startsWith('opencode:'))
      ? {
          usage: {
            model: tab.model,
            opencodeReportedUsage: tab.usage?.opencodeReportedUsage ?? null,
          },
        }
      : {}),
    ...(options?.includeDelivery !== false &&
    tab.usage?.reportedTurnUsage !== undefined
      ? {
          usage: {
            model: tab.model,
            reportedTurnUsage: tab.usage.reportedTurnUsage,
          },
        }
      : {}),
    executionHarness: runningHarnessOf(tab),
    ...(tab.claudeConnectorAvailability
      ? { claudeConnectorAvailability: tab.claudeConnectorAvailability }
      : {}),
    modelHarnessLocked:
      hasChatContinuationSession(tab) ||
      (tab.transcript?.messageCount ??
        tab.transcript?.committedMessageCount ??
        tab.messages.length) > 0 ||
      queuedMessages.length > 0 ||
      queueUnread ||
      options?.hasActiveChat === true,

    model: tab.model,
    providerAvailability: peekRemoteControlProviderAvailability({
      antigravity: !isBotProjectId(projectId),
    }),
    pluginSelectionsDetail: normalizePluginSelections(tab.pluginSelections),
    deferredToolsAllowed:
      options?.deferredToolsAllowed ?? tab.deferredToolsAllowed,
    ...(workEntryId !== undefined
      ? standaloneTurnFields(
          session,
          summaryTurnActive(
            session?.turnActive === true || runsInDaemon,
            turn?.phase,
          ),
        )
      : {}),
    ...(showTurnFacts && turn?.activeTurnId !== undefined
      ? { runningTurnId: turn.activeTurnId }
      : {}),
    ...(lastTurnEnd ? { lastTurnEnd } : {}),
    ...(options?.pendingQuestions !== undefined
      ? {
          pendingQuestions: projectRemoteControlQuestionStates(
            tab.id,
            options.pendingQuestions,
          ),
        }
      : {}),
  };
}

function buildCompactStandaloneChatSummary(
  projectId: string,
  projectName: string,
  entry: WorkEntryChatSummaryListItem,
  chat: CoworkWorkEntryChatSummary,
  scheduledMessagesIndex:
    | ReadonlyMap<string, RemoteControlChatScheduledMessages>
    | undefined,
  daemonQueue: StandaloneDaemonQueue,
): RemoteControlStandaloneChatSummary {
  const { pluginSelectionsDetail, ...summary } = buildStandaloneChatSummary(
    projectId,
    projectName,
    {
      id: chat.id,
      title: chat.title,
      customTitle: chat.customTitle,
      description: chat.description,
      createdAt: chat.createdAt,
      kind: 'chat',
      messages: [],
      providerType: chat.providerType,
      executionHarness: chat.executionHarness,
      executionHarnessExplicitlyChosen:
        chat.executionHarnessExplicitlyChosen ?? true,
      claudeConnectorAvailability: chat.claudeConnectorAvailability,
      model: chat.model,
      unread: chat.unread,
      pluginSelections: chat.pluginSelections,
    },
    {
      hasActiveChat:
        getActiveChatIds(projectId, entry.entryId).includes(chat.id) ||
        daemonQueue.runningChatIds.has(chat.id) ||
        daemonQueue.turnsUnread === true,
      lastMessageAt: chat.lastMessageAt,
      workEntry: entry,
      includeDelivery: false,
      scheduledMessagesIndex,
      daemonQueue,
    },
  );
  delete summary.deferredToolsAllowed;
  return chat.pluginSelections
    ? {
        ...summary,
        lastMessageRole: chat.lastMessageRole,
        pluginSelectionsDetail,
      }
    : { ...summary, lastMessageRole: chat.lastMessageRole };
}

export async function listStandaloneChats(options?: {
  strict?: boolean;
  sidebarSnapshot?: SidebarItemsSnapshot;
  projectIds?: readonly string[];
}): Promise<RemoteControlStandaloneChatSummary[]> {
  const projects = await readStandaloneProjects(
    options?.strict,
    options?.sidebarSnapshot,
  );
  if (projects.length === 0) return [];
  const summaries: RemoteControlStandaloneChatSummary[] = [];
  const scheduledMessagesIndex =
    await getAutomationsService().getScheduledMessagesIndex();
  for (const project of projects) {
    if (options?.projectIds && !options.projectIds.includes(project.id))
      continue;
    const entries = options?.strict
      ? await listWorkEntryChatSummaries(project.id, { strict: true })
      : await listWorkEntryChatSummaries(project.id);
    for (const entry of entries) {
      if (entry.chats.length === 0) continue;
      const queue = await readStandaloneDaemonQueue({
        projectId: project.id,
        worktreeId: entry.entryId,
      });
      if (!queue) throw new Error('The daemon serves no chat queue now');
      const complete = options?.projectIds !== undefined;
      const scope = complete
        ? await readSessionChatScope(project.id, entry.entryId, {
            askOnce: true,
          }).catch(() => undefined)
        : undefined;
      const turnByChatId =
        scope?.daemon?.turnByChatId ??
        (await readDaemonChatTurns(project.id, entry.entryId).catch(
          () => undefined,
        ));
      const daemonQueue = {
        ...queue,
        ...(turnByChatId ? { turnByChatId } : { turnsUnread: true }),
      };
      const tabs =
        complete && scope
          ? new Map(scope.tabsFile.tabs.map((tab) => [tab.id, tab]))
          : undefined;
      for (const chat of entry.chats) {
        const summary = buildCompactStandaloneChatSummary(
          project.id,
          project.name,
          entry,
          chat,
          scheduledMessagesIndex,
          daemonQueue,
        );
        if (tabs && scope) {
          const tab = tabs.get(chat.id);
          summaries.push({
            ...summary,
            ...(tab
              ? { lastTurnEnd: projectRemoteControlLastTurnEnd(tab) }
              : {}),
            pendingQuestions: projectRemoteControlQuestionStates(
              chat.id,
              scope.tabsFile.pendingQuestions ?? [],
            ),
          });
        } else {
          summaries.push(await withLiveSessionQuestions(summary));
        }
      }
    }
  }
  return summaries.sort((left, right) =>
    (right.lastMessageAt ?? '').localeCompare(left.lastMessageAt ?? ''),
  );
}

export function projectStandaloneChatSnapshot(
  chat: RemoteControlStandaloneChatSummary,
): RemoteControlSessionShellState['standaloneChats'][number] {
  return {
    localId: chat.chatId,
    queuedMessages: chat.queuedMessages,
    inputDelivery: chat.inputDelivery,
    waitingDelegationIds: chat.waitingDelegationIds,
    steeringCapabilities: chat.steeringCapabilities,
    projectLocalId: chat.projectLocalId,
    title: chat.title,
    ...(chat.customTitle !== undefined
      ? { customTitle: chat.customTitle }
      : {}),
    modelLabel: chat.modelLabel,
    description: chat.description,
    workEntryId: chat.workEntryId,
    workEntryTitle: chat.workEntryTitle,
    workEntryCreatedAt: chat.workEntryCreatedAt,
    workEntryLastMessageAt: chat.workEntryLastMessageAt,
    workEntryLastTouchedAt: chat.workEntryLastTouchedAt,
    workEntryOrder: chat.workEntryOrder,
    workEntryPinned: chat.workEntryPinned,
    workEntryStatus: chat.workEntryStatus,
    workEntryNotificationSpaceId: chat.workEntryNotificationSpaceId,
    lastMessageAt: chat.lastMessageAt,
    lastMessageRole: chat.lastMessageRole,
    createdAt: chat.createdAt,
    archived: chat.archived,
    hasActiveChat: chat.hasActiveChat,
    ...(chat.backgroundTasks === undefined
      ? {}
      : { backgroundTasks: chat.backgroundTasks }),
    ...(chat.awaitingApproval === undefined
      ? {}
      : { awaitingApproval: chat.awaitingApproval }),
    ...(chat.scheduledMessages === undefined
      ? {}
      : { scheduledMessages: chat.scheduledMessages }),
    hasUnread: chat.hasUnread,
    providerType: chat.providerType,
    executionHarness: chat.executionHarness,
    modelHarnessLocked: chat.modelHarnessLocked,
    ...(chat.claudeConnectorAvailability
      ? { claudeConnectorAvailability: chat.claudeConnectorAvailability }
      : {}),
    model: chat.model,
    ...(chat.usage !== undefined ? { usage: chat.usage } : {}),
    availableModels: chat.availableModels,
    providerAvailability: chat.providerAvailability,
    pluginSelectionsDetail: chat.pluginSelectionsDetail,
    deferredToolsAllowed: chat.deferredToolsAllowed,
    turnActive: chat.turnActive,
    ...(chat.settingApplication !== undefined
      ? { settingApplication: chat.settingApplication }
      : {}),
    ...(chat.turnSettings !== undefined
      ? { turnSettings: chat.turnSettings }
      : {}),
    ...(chat.runningTurnId !== undefined
      ? { runningTurnId: chat.runningTurnId }
      : {}),
    ...(chat.lastTurnEnd !== undefined
      ? { lastTurnEnd: chat.lastTurnEnd }
      : {}),
    ...(chat.pendingQuestions !== undefined
      ? { pendingQuestions: chat.pendingQuestions }
      : {}),
  };
}

export async function withStandalonePendingQuestions(
  chat: RemoteControlStandaloneChatSummary,
): Promise<RemoteControlStandaloneChatSummary> {
  if (chat.workEntryId === undefined || chat.pendingQuestions !== undefined)
    return chat;
  const { tabsFile } = await readSessionChatScope(
    chat.projectLocalId,
    chat.workEntryId,
    { askOnce: true },
  );
  const tab = tabsFile.tabs.find((candidate) => candidate.id === chat.chatId);
  const lastTurnEnd = tab ? projectRemoteControlLastTurnEnd(tab) : undefined;
  return {
    ...chat,
    ...(lastTurnEnd ? { lastTurnEnd } : {}),
    pendingQuestions: projectRemoteControlQuestionStates(
      chat.chatId,
      tabsFile.pendingQuestions ?? [],
    ),
  };
}

async function withLiveSessionQuestions(
  chat: RemoteControlStandaloneChatSummary,
): Promise<RemoteControlStandaloneChatSummary> {
  const hasLiveSession =
    chat.workEntryId !== undefined &&
    getActiveSessionInfos(chat.projectLocalId, chat.workEntryId).some(
      (session) => session.chatId === chat.chatId,
    );
  return hasLiveSession ? withStandalonePendingQuestions(chat) : chat;
}

export function emitStandaloneWorkEntrySummary(): void {
  requestDesktopSessionSnapshotInvalidation(
    'standalone-chat.work-entry-summary',
  );
}

export function emitStandaloneWorkspaceWorkEntrySummaries(): void {
  requestDesktopSessionSnapshotInvalidation(
    'standalone-chat.workspace-summaries',
  );
}

export function emitStandaloneChatRemovals(): void {
  requestDesktopSessionSnapshotInvalidation('standalone-chat.removals');
}
