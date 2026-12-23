import type { CodexSpeedRouteFacts } from '@canopy/execution-engine/lib/codex-speed-availability';
import { readSessionChatScope } from './session-chat-scope-reads';
import {
  listStandaloneChats,
  projectStandaloneChatSnapshot,
  withStandalonePendingQuestions,
} from './standalone-chat-service';
import type { RemoteControlTarget } from '@canopy/protocol/remote-control/shell';
import type { SidebarItemsSnapshot } from '../lib/sidebar-items';
import { meterRemoteRead } from '../lib/remote-read-meter';
import { validateId } from '../lib/validation';
import { resolveModelAlias } from '@canopy/desktop-shared/types';
import type { RemoteControlSessionShellState as Shell } from '@canopy/protocol/remote-control/shell';
import type { SessionSnapshotParams } from '@canopy/protocol/canopy-core';
import { readSessionSnapshotOnDaemon } from '../canopy-runtime/daemon-session-snapshot';
import {
  listWorktreeChatSummaries,
  predictChatPersistentRoute,
} from './chat-service';
import {
  listWorktreeChatSummaryBatch,
  type WorktreeChatSummaryTarget,
} from './worktree-chat-summary-batch';

type SnapshotChatSummary = Shell['chatSummaries'][number];
type SnapshotStandaloneChat = Shell['standaloneChats'][number];
type Batches = Awaited<ReturnType<typeof listWorktreeChatSummaryBatch>>;

// Both readers use chat-service's chatSummaryEntity. Keep the existing
// four-worktree bound and the scoped persistent-route lookup.
function readSessionChatSummaries(
  targets: WorktreeChatSummaryTarget[],
  scoped: boolean,
): Promise<Batches> {
  return listWorktreeChatSummaryBatch(
    targets,
    scoped
      ? ({ workspaceLocalId, worktreeLocalId }) =>
          listWorktreeChatSummaries({
            workspaceId: workspaceLocalId,
            worktreeId: worktreeLocalId,
            includePersistent: true,
          })
      : undefined,
  );
}

/** Compact Cowork rows omit the routing and selection fields of the tab. */
async function predictStandaloneChatPersistentRoute(
  chat: SnapshotStandaloneChat,
): Promise<CodexSpeedRouteFacts | undefined> {
  if (chat.providerType !== 'codex' || !chat.model || !chat.workEntryId)
    return undefined;
  const target = {
    projectId: chat.projectLocalId,
    worktreeId: chat.workEntryId,
    chatId: chat.localId,
  };
  // This is a metadata read, not a transcript page. If the tab disappeared
  // or changed models after discovery, don't lend its route to the old row.
  const file = (
    await readSessionChatScope(target.projectId, target.worktreeId).catch(
      () => undefined,
    )
  )?.tabsFile;
  const tab = file?.tabs.find((candidate) => candidate.id === target.chatId);
  if (
    !tab?.model ||
    resolveModelAlias(tab.model) !== resolveModelAlias(chat.model)
  )
    return undefined;
  return predictChatPersistentRoute(target, tab);
}

function isActivityId(value: string): boolean {
  try {
    validateId(value, 'activityId');
    return true;
  } catch {
    return false;
  }
}

type SessionChats = {
  predictPersistentRoute?: typeof predictStandaloneChatPersistentRoute;
  standaloneChats: Shell['standaloneChats'];
  summaries: Batches;
  activity: SessionSnapshotParams['chats']['activity'];
};

type SessionChatRequest = Pick<Shell, 'workspaces' | 'worktrees'> & {
  sidebarSnapshot: SidebarItemsSnapshot;
  target?: RemoteControlTarget;
  includeStandalone: boolean;
  includeChatSummaries?: boolean;
  standaloneChatLocalId?: string;
};

export type SessionChatSource = (
  request: SessionChatRequest,
) => Promise<SessionChats>;

// Bind the future daemon chat-host adapter here, before any main chat read.
// The one source supplies both portable facts and the complete presentation
// rows. References are assigned only after that source has chosen its order.
export function readSessionChats(
  request: SessionChatRequest,
  source: SessionChatSource = readMainSessionChats,
): Promise<SessionChats> {
  return source(request);
}

async function readMainSessionChats({
  sidebarSnapshot,
  workspaces,
  worktrees,
  target,
  includeStandalone,
  includeChatSummaries,
  standaloneChatLocalId,
}: SessionChatRequest): Promise<SessionChats> {
  const listedStandaloneChats = !includeStandalone
    ? []
    : await meterRemoteRead('snapshot.standaloneChats', () =>
        listStandaloneChats(
          includeChatSummaries === true
            ? {
                sidebarSnapshot,
                strict: true,
                projectIds: workspaces
                  .filter(
                    (workspace) =>
                      !workspace.hidden &&
                      workspace.type === 'cowork' &&
                      isActivityId(workspace.localId),
                  )
                  .map((workspace) => workspace.localId),
              }
            : { sidebarSnapshot },
        ),
      );
  // Compact listings carry no turn end, so a chat whose session is gone would
  // read as never having ended. One chat's read takes them from its tabs
  // file, as the Portal `standalone_chat` snapshot does.
  const standaloneChats = (
    standaloneChatLocalId === undefined
      ? listedStandaloneChats
      : await Promise.all(
          listedStandaloneChats
            .filter((chat) => chat.chatId === standaloneChatLocalId)
            .map(withStandalonePendingQuestions),
        )
  ).map(projectStandaloneChatSnapshot);

  let summaries: Awaited<ReturnType<typeof readSessionChatSummaries>> = [];
  if (includeChatSummaries === true) {
    const visibleWorkspaces = new Map(
      workspaces
        .filter((workspace) => !workspace.hidden)
        .map((workspace) => [workspace.localId, workspace]),
    );
    const targets = worktrees
      .filter((worktree) => {
        const parent = visibleWorkspaces.get(worktree.workspaceLocalId);
        if (
          !parent ||
          worktree.hidden ||
          (parent.type !== 'single-repo' && parent.type !== 'multi-repo')
        )
          return false;
        if (
          target?.workspaceLocalId &&
          parent.localId !== target.workspaceLocalId
        )
          return false;
        if (
          target?.worktreeLocalId &&
          worktree.localId !== target.worktreeLocalId
        )
          return false;
        try {
          validateId(parent.localId, 'workspaceId');
          validateId(worktree.localId, 'worktreeId');
          return true;
        } catch {
          return false;
        }
      })
      .map((worktree) => ({
        workspaceLocalId: worktree.workspaceLocalId,
        worktreeLocalId: worktree.localId,
      }));
    summaries = await meterRemoteRead('snapshot.chatSummaries', () =>
      readSessionChatSummaries(
        targets,
        !!(target?.workspaceLocalId && target.worktreeLocalId),
      ),
    );
  }

  return {
    predictPersistentRoute: predictStandaloneChatPersistentRoute,
    standaloneChats,
    summaries,
    activity: worktrees.map(
      ({
        workspaceLocalId,
        localId,
        isStreaming,
        lastActivityAt,
        backgroundTasks,
        awaitingApproval,
        hasUnread,
      }) => ({
        workspaceLocalId,
        worktreeLocalId: localId,
        isStreaming,
        lastActivityAt,
        backgroundTasks,
        awaitingApproval,
        hasUnread,
      }),
    ),
  };
}

/**
 * A row as `compactChats` sends it, without its model catalog and
 * capability details. The catalog alone was about 115 KB on every row, so a
 * computer with many chats sent a snapshot a phone could not read.
 */
function compactChatRow<
  Row extends SnapshotChatSummary | SnapshotStandaloneChat,
>(row: Row): Row {
  const compact = { ...row };
  delete compact.availableModels;
  delete compact.providerAvailability;
  delete compact.pluginSelectionsDetail;
  delete compact.claudeConnectorAvailability;
  delete compact.inputDelivery;
  return compact;
}

function persistentAvailability(row: SnapshotChatSummary): true | undefined {
  const model = row.model && resolveModelAlias(row.model);
  if (
    row.providerType === 'codex' &&
    model &&
    row.availableModels?.some(
      (option) =>
        option.codexPersistentAvailable === true &&
        resolveModelAlias(option.id) === model,
    )
  )
    return true;
  return row.codexPersistentAvailable;
}

type Inputs = Pick<
  Shell,
  | 'workspaces'
  | 'worktrees'
  | 'availableModels'
  | 'providerAvailability'
  | 'appAdvisorItemGroups'
  | 'w5Recovery'
  | 'backgroundService'
> &
  SessionChats & {
    args: SessionSnapshotParams['args'];
  };

function chatFacts({
  localId,
  title,
  turnActive,
  lastMessageAt,
  backgroundTasks,
  awaitingApproval,
  hasUnread,
}: SnapshotChatSummary | SnapshotStandaloneChat): Pick<
  SnapshotChatSummary,
  | 'localId'
  | 'title'
  | 'turnActive'
  | 'lastMessageAt'
  | 'backgroundTasks'
  | 'awaitingApproval'
  | 'hasUnread'
> {
  return {
    localId,
    title,
    turnActive,
    lastMessageAt,
    backgroundTasks,
    awaitingApproval,
    hasUnread,
  };
}

function chatInputs(input: Inputs): SessionSnapshotParams['chats'] {
  return {
    activity: input.activity,
    standalone: input.standaloneChats.map((chat) => ({
      ...chatFacts(chat),
      projectLocalId: chat.projectLocalId,
      workEntryId: chat.workEntryId,
      archived: chat.archived,
      runningTurnId: chat.runningTurnId,
    })),
    summaries: input.summaries.map(({ target, summaries }) => ({
      target,
      summaries: summaries.map((chat) => ({
        ...chatFacts(chat),
        scope: chat.scope,
        chatId: chat.chatId,
        workspaceLocalId: chat.workspaceLocalId,
        worktreeLocalId: chat.worktreeLocalId,
        backgroundDelegations: chat.backgroundDelegations,
        codexPersistentAvailable: input.args.compactChats
          ? persistentAvailability(chat)
          : chat.codexPersistentAvailable,
      })),
    })),
  };
}

function catalogInputs(input: Inputs): SessionSnapshotParams['catalog'] {
  if (!input.availableModels) return undefined;
  const { claude, codex, ollama, cursor, copilot, antigravity, opencode } =
    input.providerAvailability ?? {};
  return {
    models: input.availableModels.map(
      ({ id, label, available, kind, provider, codexPersistentAvailable }) => ({
        id,
        label,
        available,
        kind,
        provider,
        codexPersistentAvailable,
      }),
    ),
    availability: {
      claude,
      codex,
      ollama,
      cursor,
      copilot,
      antigravity,
      opencode,
    },
  };
}

function presentation<T>(
  rows: readonly T[],
  row: number,
  matches: (detail: T) => boolean,
): T {
  const value = rows[row];
  if (value === undefined || !matches(value))
    throw new Error('Invalid session snapshot row reference.');
  return value;
}

export function emptySessionShell(): Shell {
  return {
    workspaces: [],
    worktrees: [],
    chatProjects: [],
    standaloneChats: [],
    scriptDescriptors: [],
    scriptRuns: [],
    hookDescriptors: [],
    hookRuns: [],
    plans: [],
    pipelines: [],
    pipelineRuns: [],
    chatMessages: [],
    chatSummaries: [],
    terminalSessions: [],
    terminalBuffers: {},
    changedFiles: {},
    diffSnapshots: {},
    prStatuses: {},
    fileRoots: [],
    fileTree: {},
    filePreviews: {},
    refreshing: false,
    connectionStatus: 'active',
  };
}

// Only the daemon chooses the rows and their order. Resolve presentation
// fields against this invocation's inputs, never a cache. Host paths, queued
// messages and the large per-chat catalogs do not travel over the socket.
export async function relayDesktopSessionInputs(input: Inputs): Promise<Shell> {
  const result = await readSessionSnapshotOnDaemon({
    args: input.args,
    workspaces: input.workspaces.map(
      ({ localId, name, type, hidden, placeholder }) => ({
        localId,
        name,
        type,
        hidden,
        placeholderProjectId: placeholder?.projectId,
      }),
    ),
    worktrees: input.worktrees.map(
      ({
        workspaceLocalId,
        localId,
        branch,
        hidden,
        pipelineStatus,
        terminalStatus,
        hookStatus,
        scriptStatus,
        isRunningRun,
      }) => ({
        workspaceLocalId,
        localId,
        branch,
        hidden,
        pipelineStatus,
        terminalStatus,
        hookStatus,
        scriptStatus,
        isRunningRun,
      }),
    ),
    chats: chatInputs(input),
    catalog: catalogInputs(input),
    appAdvisorItemGroups: input.appAdvisorItemGroups,
    w5Recovery: input.w5Recovery,
    backgroundService: input.backgroundService,
  });
  const { catalog, appAdvisorItemGroups, w5Recovery, backgroundService } =
    result;
  return {
    ...emptySessionShell(),
    ...(w5Recovery && { w5Recovery }),
    ...(backgroundService && { backgroundService }),
    ...(appAdvisorItemGroups && { appAdvisorItemGroups }),
    ...(catalog && {
      availableModels: catalog.models.map((model, row) => ({
        ...presentation(
          input.availableModels ?? [],
          row,
          (entry) =>
            entry.id === model.id &&
            entry.provider === model.provider &&
            entry.kind === model.kind,
        ),
        ...model,
      })),
      providerAvailability: {
        ...input.providerAvailability,
        ...catalog.availability,
      },
    }),
    workspaces: result.workspaces.map(
      ({ row, placeholderProjectId, ...facts }) => ({
        ...presentation(
          input.workspaces,
          row,
          (entry) =>
            entry.localId === facts.localId &&
            entry.placeholder?.projectId === placeholderProjectId,
        ),
        ...facts,
      }),
    ),
    worktrees: result.worktrees.map(({ row, ...facts }) => {
      const detail = {
        ...presentation(
          input.worktrees,
          row,
          (entry) =>
            entry.workspaceLocalId === facts.workspaceLocalId &&
            entry.localId === facts.localId,
        ),
      };
      delete detail.isStreaming;
      delete detail.lastActivityAt;
      delete detail.backgroundTasks;
      delete detail.awaitingApproval;
      delete detail.hasUnread;
      return { ...detail, ...facts };
    }),
    chatSummaries: result.chatSummaries.map(({ batch, row, ...facts }) => {
      const chat = presentation(
        presentation(
          input.summaries,
          batch,
          ({ target }) =>
            target.workspaceLocalId === facts.workspaceLocalId &&
            target.worktreeLocalId === facts.worktreeLocalId,
        ).summaries,
        row,
        (entry) =>
          entry.localId === facts.localId && entry.chatId === facts.chatId,
      );
      return {
        ...(result.compactChats ? compactChatRow(chat) : chat),
        ...facts,
      };
    }),
    standaloneChats: result.standaloneChats.map(({ row, ...facts }) => {
      const chat = presentation(
        input.standaloneChats,
        row,
        (entry) =>
          entry.projectLocalId === facts.projectLocalId &&
          entry.localId === facts.localId &&
          entry.workEntryId === facts.workEntryId,
      );
      return {
        ...(result.compactChats ? compactChatRow(chat) : chat),
        ...facts,
      };
    }),
  };
}
