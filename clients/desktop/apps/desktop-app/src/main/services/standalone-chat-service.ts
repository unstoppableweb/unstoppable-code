import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { coworkSettingsUnavailable } from '../lib/cowork-folder-guard';
import { hasChatContinuationSession } from '@canopy/desktop-shared/lib/chat-model-selection';
import { chatLastMessageRole } from '../lib/chat-last-message-role';
import { inputDeliveryViews } from '@canopy/desktop-shared/chat-input-delivery';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  getChatQueueService,
  queuedMessageWaitingFields,
} from './chat-queue-service';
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
import { readChatArchivesFile } from '../lib/chat-archives';
import { listHistoryChatIds } from '../lib/standalone-history-index';
import { hasPendingApprovalForChat } from '../approvals/pending-approvals';
import {
  getAutomationsService,
  scheduledMessageChatKey,
} from '../automations/service';
import { notificationSpaceIdFor } from '../lib/space-notification-gate';
import { getAdmittedChatStateService } from './chat-state-service';
import {
  readSessionChatScope,
  sessionChatBackgroundTasks,
  sessionChatTurnFromState,
  type SessionChatTurn,
} from './session-chat-scope-reads';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';
import { summaryTurnActive } from '@canopy/agent-transcript/lib/background-work';
import {
  foregroundTurnUserMessageId,
  type PersistedChatTurnState,
} from '@canopy/agent-transcript/turn';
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

/**
 * A standalone summary's turn fields, from the chat's live session: whether
 * a turn runs and, for a session that applies setters only from its next
 * turn, its declaration and the running turn's settings, so a composer can
 * show a mid-turn change as pending. The canonical turn names the running
 * turn, which a typed send from another device names to steer it
 * (CAN-10289).
 */
export function standaloneTurnFields(
  session: ChatActiveSessionInfo | undefined,
  canonicalTurn: PersistedChatTurnState | undefined,
): Pick<
  RemoteControlStandaloneChatSummary,
  'turnActive' | 'settingApplication' | 'turnSettings' | 'runningTurnId'
> {
  const turnActive = session?.turnActive === true;
  const runningTurnId = foregroundTurnUserMessageId(canonicalTurn);
  return {
    turnActive,
    ...(session?.settingApplication
      ? { settingApplication: { ...session.settingApplication } }
      : {}),
    ...(turnActive && session?.turnSettings
      ? { turnSettings: { ...session.turnSettings } }
      : {}),
    ...(runningTurnId !== undefined ? { runningTurnId } : {}),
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
  /** Work entry whose live tabs contain the chat; null when the chat is new. */
  entryId: string | null;
  /** Work entry whose archive contains the chat; null for live/new chats. */
  archivedInEntryId: string | null;
  /** Includes retained pre-entry archives that have no owning Work Entry. */
  isArchived: boolean;
}

async function isLegacyArchivedChat(
  workspaceId: string,
  chatId: string,
): Promise<boolean> {
  const [historyChatIds, unifiedArchives] = await Promise.all([
    listHistoryChatIds(workspaceId),
    readChatArchivesFile(workspaceId, COWORK_HOME_WORKTREE_ID),
  ]);
  return (
    historyChatIds.includes(chatId) ||
    unifiedArchives.archived.some((entry) => entry.tab.id === chatId)
  );
}

/**
 * Resolves a portal standalone-chat reference — `(projectId?, chatId)`, no
 * entry dimension on the wire — to its cowork workspace + work entry. An
 * explicit workspace id wins; otherwise every cowork workspace is scanned
 * for the chat when its root is known. Only an unambiguous new chat falls
 * back to the default workspace with `entryId: null`.
 */
export async function resolveStandaloneChatTarget(
  input?: {
    projectId?: string;
    projectLocalId?: string;
    chatId?: string;
    /** Archive only: the displayed Work Entry; other retained archives are skipped unread. */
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

/** Mutation-only resolution: no first-match or new-chat fallback. */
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
  // A listed archive that is restored, purged or expired before its payload
  // is read no longer retains any chat, so it cannot be the target.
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
    // With the displayed Work Entry named, read only that entry: another
    // entry's unreadable files must not fail a first archive or a retry.
    // A transcript archived inside a still-live Work Entry is not a retained
    // container. Archive that Work Entry through the same authority.
    const liveIds = await listWorkEntryIds(project.id);
    let matchedLiveId: string | null = null;
    // Set when the named entry is still registered but no longer holds the
    // chat: either a partial archive (live data cleaned, row removal failed)
    // or a new entry that reused the ID. Only a retained archive of the same
    // incarnation (same creation time) may resume; otherwise refuse, so the
    // deletion can never remove a live replacement.
    let liveIncarnation: string | undefined;
    if (requestedId !== undefined) {
      if (liveIds.includes(requestedId)) {
        if (await workEntryHoldsChat(project.id, requestedId, chatId)) {
          matchedLiveId = requestedId;
        } else {
          // A row that disappeared between the two reads is no longer live
          // (a concurrent archive removed it): leave the incarnation unset so
          // the retained archive can settle the request as already archived.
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
        // Only the requested entry can match: never read (or fail on) an
        // unrelated retained archive's payload.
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

/**
 * The single projection of a Work Entry's grouping facts onto its chats. Every
 * snapshot and delta builder routes through here so a chat's container order,
 * pin and status can never drift between the two paths.
 */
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

/**
 * CAN-9199 CQ-2c-S: a Work Entry's queue as core-daemon holds it under the
 * `daemon` route (its rows, and the chats running a queue turn).
 */
export interface StandaloneDaemonQueue {
  readonly snapshots: readonly ChatQueueUpdatedEvent[];
  readonly runningChatIds: ReadonlySet<string>;
  /**
   * CAN-9908: each chat's canonical turn from the daemon's snapshot, on a
   * daemon-owned build; absent when it was not read.
   */
  readonly turnByChatId?: Readonly<Record<string, SessionChatTurn>>;
}

/**
 * CAN-9199 CQ-2c-S: a session that could not be opened or kept (host
 * identity, data folder, connect, lost connection), or any untyped failure
 * while opening it, is a typed `unavailable` with a safe message; the host
 * error stays only as the cause. It retries unless a new attempt would only
 * repeat it. A daemon refusal stays typed as it was.
 */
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

/**
 * CAN-9199 CQ-2c-S: one cowork Work Entry's daemon queue, read on main's
 * shared read-only chat session: the queued rows in the reader projection
 * (no host path, whatever grants the daemon gave the session) and then
 * the chats running a queue turn. `null` under `in_process`; a
 * failed read throws typed, with no fallback. A cowork scope needs no
 * legacy standalone alias mapping.
 */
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
    // Rows first, then turns, never in parallel: a row that leaves the queue
    // to start its turn while the rows are read is running by the time the
    // turns are read. Turns read first (or alongside) could miss it in both
    // answers and report the chat idle, unlocking its model and harness.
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
    };
  } catch (error) {
    throw typedDaemonQueueReadError(error, false);
  }
}

/**
 * Build the summary for a single standalone/cowork chat tab. Shared by the
 * snapshot list and the compact Work Entry listing so the two never drift.
 */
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
    /** The Work Entry's file-backed questions; omit for streaming updates. */
    pendingQuestions?: readonly PersistedPendingQuestion[];
    /** The Work Entry's daemon queue; main's own queue is not read. */
    daemonQueue?: StandaloneDaemonQueue;
  },
): RemoteControlStandaloneChatSummary {
  const workEntryId = options?.workEntry?.entryId;
  const daemonQueue = options?.daemonQueue;
  // The canonical turn decides, as for worktree chats (turn-state phase 41b).
  // CAN-9908: a daemon-owned build has no main turn state; the daemon's
  // snapshot turn decides there, and its queue read reports running chats.
  const chatState = getAdmittedChatStateService();
  const canonicalTurn =
    workEntryId !== undefined && chatState
      ? chatState.getTurnState({
          projectId,
          worktreeId: workEntryId,
          chatId: tab.id,
        })
      : undefined;
  const turn = chatState
    ? sessionChatTurnFromState(canonicalTurn)
    : daemonQueue?.turnByChatId?.[tab.id];
  // Main's approval and scheduled-send facts need no turn state on a
  // daemon-owned build. Daemon turns raise no approvals yet (the daemon turn
  // harness denies every ask but the bound AskUserQuestion), so main's empty
  // approval list is accurate there.
  const showTurnFacts =
    workEntryId !== undefined &&
    (turn !== undefined || (chatState === null && daemonQueue !== undefined));
  const hasActiveChat =
    options?.hasActiveChat === undefined && turn === undefined
      ? undefined
      : summaryTurnActive(
          options?.hasActiveChat === true ||
            (workEntryId !== undefined &&
              (daemonQueue
                ? daemonQueue.runningChatIds.has(tab.id)
                : getChatQueueService().isTurnActive({
                    projectId,
                    worktreeId: workEntryId,
                    chatId: tab.id,
                  }))),
          turn?.phase,
        );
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
    ? getSession(projectId, workEntryId, tab.id)?.getSteeringCapabilities?.()
    : undefined;
  const queueSnapshot = workEntryId
    ? (
        daemonQueue?.snapshots ??
        getChatQueueService().getWorktreeSnapshots(projectId, workEntryId)
      ).find((snapshot) => snapshot.chatId === tab.id)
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
        ...(message.editLocked ? { editLocked: true } : {}),
        ...(message.canSteer === true ? { canSteer: true } : {}),
        ...(message.agentSent ? { agentSent: message.agentSent } : {}),
        ...(message.steerBlockedByCapabilityChange === true
          ? { steerBlockedByCapabilityChange: true }
          : {}),
        ...queuedMessageWaitingFields(message),
        // A daemon row in the reader projection carries only the flag.
        ...((message as { hasAttachments?: boolean }).hasAttachments ||
        message.attachmentPaths?.length ||
        message.fileReferences?.length ||
        message.attachmentPromptContexts?.length
          ? { hasAttachments: true }
          : {}),
      }))
    : [];
  return {
    // Remote Control shows a Cowork chat's queue from this row alone
    // (CAN-9939), so even a compact row carries it. Only the delivery ledger
    // needs the full tab.
    queuedMessages,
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
    // Live tabs in `chat-tabs.json` are never archived; archived
    // chats live in a separate `standalone-chat/{projectId}/history/`
    // tree projected through a different service. Surface `false`
    // here so the wire shape stays deterministic.
    archived: false,
    ...(hasActiveChat !== undefined ? { hasActiveChat } : {}),
    ...(showTurnFacts && workEntryId !== undefined
      ? {
          awaitingApproval: hasPendingApprovalForChat({
            projectId,
            worktreeId: workEntryId,
            chatId: tab.id,
          }),
          // Omitted when the index is unknown, rather than reported as 0.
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
          // Sent whenever the turn is known, zero included.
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
    executionHarness: tab.executionHarness,
    ...(tab.claudeConnectorAvailability
      ? { claudeConnectorAvailability: tab.claudeConnectorAvailability }
      : {}),
    modelHarnessLocked:
      hasChatContinuationSession(tab) ||
      (tab.transcript?.messageCount ??
        tab.transcript?.committedMessageCount ??
        tab.messages.length) > 0 ||
      queuedMessages.length > 0 ||
      options?.hasActiveChat === true,

    // Projected composer state (CAN-1219) so the portal's standalone model
    // picker seeds from and reconciles against the desktop.
    model: tab.model,
    // Bot projects' catalogs leave Antigravity out, so their pickers get no
    // Antigravity setup reason either.
    providerAvailability: peekRemoteControlProviderAvailability({
      antigravity: !isBotProjectId(projectId),
    }),
    pluginSelectionsDetail: normalizePluginSelections(tab.pluginSelections),
    deferredToolsAllowed:
      options?.deferredToolsAllowed ?? tab.deferredToolsAllowed,
    ...(workEntryId !== undefined
      ? standaloneTurnFields(
          getActiveSessionInfos(projectId, workEntryId).find(
            (session) => session.chatId === tab.id,
          ),
          canonicalTurn,
        )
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
  daemonQueue: StandaloneDaemonQueue | undefined,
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
      claudeConnectorAvailability: chat.claudeConnectorAvailability,
      model: chat.model,
      unread: chat.unread,
      pluginSelections: chat.pluginSelections,
    },
    {
      // CAN-9199 CQ-2c-S: under the `daemon` route the turn runs there.
      hasActiveChat:
        getActiveChatIds(projectId, entry.entryId).includes(chat.id) ||
        daemonQueue?.runningChatIds.has(chat.id) === true,
      lastMessageAt: chat.lastMessageAt,
      workEntry: entry,
      includeDelivery: false,
      scheduledMessagesIndex,
      ...(daemonQueue ? { daemonQueue } : {}),
    },
  );
  // Compact entries do not retain this policy. Omit the unknown value so a
  // Work Entry refresh cannot overwrite a policy verified from the full tab.
  delete summary.deferredToolsAllowed;
  // An unopened version 1 scope's summary can lack selections. They stay
  // unknown, never a verified empty set; opening the chat projects its tab.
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
  /** Share session discovery without putting provisioning inside its view. */
  sidebarSnapshot?: SidebarItemsSnapshot;
  /** Authorized visible parents for a complete Activity inventory. */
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
  // The desktop shell needs chat metadata, not transcript bodies. The Work
  // Entry registry's write-through summaries keep this startup projection
  // proportional to chat count rather than transcript bytes.
  for (const project of projects) {
    if (options?.projectIds && !options.projectIds.includes(project.id))
      continue;
    const entries = options?.strict
      ? await listWorkEntryChatSummaries(project.id, { strict: true })
      : await listWorkEntryChatSummaries(project.id);
    for (const entry of entries) {
      if (entry.chats.length === 0) continue;
      // CAN-9199 CQ-2c-S: under the `daemon` route core-daemon owns this
      // queue. A failed read fails the snapshot, never an empty queue.
      const queue =
        (await readStandaloneDaemonQueue({
          projectId: project.id,
          worktreeId: entry.entryId,
        })) ?? undefined;
      // CAN-9908: on a daemon-owned build the rows' turn facts come from the
      // daemon's snapshot. Unread, a row leaves them out (absent, never 0)
      // rather than failing the listing.
      const daemonQueue =
        queue && !isChatStateConstructionAdmitted()
          ? {
              ...queue,
              turnByChatId: await readSessionChatScope(
                project.id,
                entry.entryId,
              ).then(
                (read) => read.daemon?.turnByChatId,
                () => undefined,
              ),
            }
          : queue;
      for (const chat of entry.chats) {
        summaries.push(
          await withLiveSessionQuestions(
            buildCompactStandaloneChatSummary(
              project.id,
              project.name,
              entry,
              chat,
              scheduledMessagesIndex,
              daemonQueue,
            ),
          ),
        );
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

/**
 * Add one chat's AskUserQuestion state and latest turn end, read from its Work
 * Entry's tabs file. Registry summaries lack both, so only chats with a live session and a
 * snapshot that targets one chat pay for the read. A failed read throws:
 * cached payloads are replaced whole, so publishing without the questions
 * would erase one that is still awaited. Delta publishers skip that update,
 * and a snapshot fails so it can be retried.
 */
export async function withStandalonePendingQuestions(
  chat: RemoteControlStandaloneChatSummary,
): Promise<RemoteControlStandaloneChatSummary> {
  if (chat.workEntryId === undefined || chat.pendingQuestions !== undefined)
    return chat;
  const { tabsFile } = await readSessionChatScope(
    chat.projectLocalId,
    chat.workEntryId,
    { chatIds: [chat.chatId], pageOnly: true },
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

/**
 * An awaited question lives in its chat's session, which pauses its turn
 * (`turnActive: false`) while it waits. So every summary of a chat with a
 * live session carries its questions: payloads replace cached ones whole, and
 * one without them would drop a question that is still awaited.
 */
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

/**
 * Stale the desktop session snapshot after a Work Entry's container title or
 * primary chat changes, so its sibling chats are re-read.
 */
export function emitStandaloneWorkEntrySummary(): void {
  requestDesktopSessionSnapshotInvalidation(
    'standalone-chat.work-entry-summary',
  );
}

/**
 * Stale the desktop session snapshot after a cowork workspace's Work Entry
 * list changes. A reorder rewrites every Work Entry's registry index at once.
 */
export function emitStandaloneWorkspaceWorkEntrySummaries(): void {
  requestDesktopSessionSnapshotInvalidation(
    'standalone-chat.workspace-summaries',
  );
}

/** Stale the desktop session snapshot after cowork chats are removed. */
export function emitStandaloneChatRemovals(): void {
  requestDesktopSessionSnapshotInvalidation('standalone-chat.removals');
}
