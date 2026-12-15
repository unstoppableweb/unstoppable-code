import { buildProjectedModelCatalog } from '../remote-projection/model-catalog-projection';
import { resolveCatalogAgentDefaultModel } from '../agents/agent-default-model';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import { peekRemoteControlProviderAvailability } from '../auth/provider-auth-state';
import { projectSidebarItemGroups } from './sidebar-item-groups-service';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { getOrgProjectCatalogService } from './org-project-catalog-service';
import { appendOrgProjectPlaceholderRows } from './org-project-placeholder-rows';
import { resolveModelAlias } from '@canopy/desktop-shared/types';
import type { CodexSpeedRouteFacts } from '@canopy/execution-engine/lib/codex-speed-availability';
import type { DesktopSessionSnapshotArgs } from '@canopy/desktop-shared/types';
import { recordStaleWork } from '@canopy/desktop-shared/node/work-counters';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { validateId } from '../lib/validation';
import {
  listWorktreeChatSummaries,
  predictChatPersistentRoute,
} from './chat-service';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { listWorktreeChatSummaryBatch } from './worktree-chat-summary-batch';
import {
  projectRemoteBackgroundService,
  projectRemoteW5Recovery,
  type RemoteControlSessionShellState,
  type RemoteControlTarget,
} from '@canopy/protocol/remote-control/shell';
import { peekDesktopW5RecoveryForRemote } from '../canopy-runtime/desktop-w5-recovery';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { listWorkspaceRemoteControlEntities } from './workspace-remote-control-service';
import {
  readAllSidebarItemsSnapshot,
  type SidebarItemsSnapshot,
} from '../lib/sidebar-items';
import {
  runDesktopW5CachedReadView,
  W5_DISCOVER_REQUEST,
} from '../canopy-runtime/w5-read-cache-server';
import { workspaceStorageUnavailable } from '../lib/workspace-storage-availability';
import { createFreshCoalescer } from '../lib/coalesce-fresh';
import { createPacedFreshRead } from '../lib/paced-fresh-read';
import { meterRemoteRead } from '../lib/remote-read-meter';
import {
  listStandaloneChats,
  projectStandaloneChatSnapshot,
  withStandalonePendingQuestions,
} from './standalone-chat-service';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

/** Placeholders belong to the unscoped overview only; a scoped snapshot names real rows. */
function isOverviewTarget(target: RemoteControlTarget | undefined): boolean {
  return (
    target === undefined ||
    Object.values(target).every((value) => value === undefined)
  );
}

type SnapshotChatSummary =
  RemoteControlSessionShellState['chatSummaries'][number];
type SnapshotStandaloneChat =
  RemoteControlSessionShellState['standaloneChats'][number];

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
  const file = await readChatTabsFile(
    target.projectId,
    target.worktreeId,
  ).catch(() => undefined);
  const tab = file?.tabs.find((candidate) => candidate.id === target.chatId);
  if (
    !tab?.model ||
    resolveModelAlias(tab.model) !== resolveModelAlias(chat.model)
  )
    return undefined;
  return predictChatPersistentRoute(target, tab);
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

function compactSummary(row: SnapshotChatSummary): SnapshotChatSummary {
  const compact = compactChatRow(row);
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
    compact.codexPersistentAvailable = true;
  return compact;
}

function isActivityId(value: string): boolean {
  try {
    validateId(value, 'activityId');
    return true;
  } catch {
    return false;
  }
}

/*
 * Bounds the work a burst of snapshot requests can start (a web Remote
 * Control tab refreshing every watched worktree, reconnects, several
 * clients): concurrent identical requests share builds, so each key costs at
 * most one running and one queued build, and every caller still gets a build
 * that started after its request. The snapshot depends only on its
 * arguments and this computer's state, never on the caller, so sharing a
 * result across callers is safe. Joiners receive the same object: the only
 * caller returns it to IPC, which copies it per reply.
 *
 * Discovery (the full sidebar read) is shared across every key: at most one
 * runs and one waits, and every request still gets a read that started after
 * it. Discovery is also paced: a read starts no sooner than the last one took
 * (between DISCOVERY_MIN_GAP_MS and DISCOVERY_MAX_GAP_MS) after it settled.
 * The upper bound keeps one stalled read from delaying every snapshot as
 * long again, past the web's 30 s read deadline. Capping coalescing alone
 * left a client that re-read on every stale push or stream tick running the
 * read back to back, so main spent all its time in it (2026-12-07).
 */
const DISCOVERY_MIN_GAP_MS = 250;
const DISCOVERY_MAX_GAP_MS = 2_000;

let coalesceSnapshotBuild =
  createFreshCoalescer<RemoteControlSessionShellState>();
let readPacedSidebarDiscovery = createSidebarDiscovery();

export function __resetDesktopSessionSnapshotCoalescersForTests(): void {
  coalesceSnapshotBuild = createFreshCoalescer();
  readPacedSidebarDiscovery = createSidebarDiscovery();
}

/**
 * The six known arguments only, so the coalescing key and the build are
 * derived from the same object. `undefined` arguments (the unscoped
 * overview) stay distinct from `{}`. A remote controller's arguments arrive
 * as JSON without validation, so `null` can reach here; the build has always
 * read it as `{}`.
 */
function normalizeSnapshotArgs(
  received: DesktopSessionSnapshotArgs | null | undefined,
): {
  key: string;
  args: DesktopSessionSnapshotArgs | undefined;
} {
  if (received === undefined)
    return { key: JSON.stringify(['none']), args: undefined };
  const args: DesktopSessionSnapshotArgs = received ?? {};
  const normalized: DesktopSessionSnapshotArgs = {
    ...(args.includeChatSummaries === undefined
      ? {}
      : { includeChatSummaries: args.includeChatSummaries }),
    ...(args.workspaceLocalId === undefined
      ? {}
      : { workspaceLocalId: args.workspaceLocalId }),
    ...(args.worktreeLocalId === undefined
      ? {}
      : { worktreeLocalId: args.worktreeLocalId }),
    ...(args.standaloneChatLocalId === undefined
      ? {}
      : { standaloneChatLocalId: args.standaloneChatLocalId }),
    ...(args.noticesOnly === undefined
      ? {}
      : { noticesOnly: args.noticesOnly }),
    ...(args.compactChats === undefined
      ? {}
      : { compactChats: args.compactChats }),
  };
  // An absent field encodes as `[]`, so it never merges with an explicit
  // value such as `null`.
  const field = (value: unknown): unknown[] =>
    value === undefined ? [] : [value];
  return {
    key: JSON.stringify([
      'args',
      field(normalized.includeChatSummaries),
      field(normalized.workspaceLocalId),
      field(normalized.worktreeLocalId),
      field(normalized.standaloneChatLocalId),
      field(normalized.noticesOnly),
      field(normalized.compactChats),
    ]),
    args: normalized,
  };
}

/** One session snapshot build, counted with its wall time (CAN-6970). */
async function timedSessionSnapshotBuild(
  args?: DesktopSessionSnapshotArgs,
): Promise<RemoteControlSessionShellState> {
  const startedAt = performance.now();
  try {
    return await composeDesktopSessionSnapshot(args);
  } finally {
    recordStaleWork('snapshot.build');
    recordStaleWork(
      'snapshot.build.us',
      Math.round((performance.now() - startedAt) * 1000),
    );
  }
}

/**
 * A session snapshot; concurrent identical requests share builds (see
 * `coalesceSnapshotBuild`). `snapshot.build` still counts builds that ran,
 * not calls.
 */
export async function buildDesktopSessionSnapshot(
  args?: DesktopSessionSnapshotArgs,
): Promise<RemoteControlSessionShellState> {
  const normalized = normalizeSnapshotArgs(args);
  // Synchronous and read-free: it must answer while discovery fails.
  if (normalized.args?.noticesOnly === true)
    return timedSessionSnapshotBuild(normalized.args);
  return coalesceSnapshotBuild(normalized.key, () =>
    timedSessionSnapshotBuild(normalized.args),
  );
}

/**
 * The full sidebar read, inside its own read view. Joiners share the result
 * object, and a rejection reaches them as the same error. Nothing downstream
 * mutates it: `listWorkspaceRemoteControlEntities` and `listStandaloneChats`
 * only filter, map and copy its rows. Recheck before adding a consumer.
 *
 * One read serves every argument set, with no deadline: a request waits for
 * the running read, then the pacing gap, then its own, and a read that never
 * settles stalls every snapshot, the desktop's own included. Before, each
 * call read on its own but waited on the same repository locks.
 */
function createSidebarDiscovery(): () => Promise<SidebarItemsSnapshot> {
  return createPacedFreshRead(
    () =>
      runDesktopW5CachedReadView(W5_DISCOVER_REQUEST, async (view) => {
        if (view.status === 'uncaptured' && view.error) throw view.error;
        const sidebarSnapshot = await readAllSidebarItemsSnapshot();
        if (sidebarSnapshot.indexAuthority === 'unreadable')
          throw workspaceStorageUnavailable(sidebarSnapshot.indexUnserved);
        return sidebarSnapshot;
      }),
    { minGapMs: DISCOVERY_MIN_GAP_MS, maxGapMs: DISCOVERY_MAX_GAP_MS },
  );
}

/** Remote Control shows the same notices as this computer (CAN-7061). */
function desktopNotices(): Pick<
  RemoteControlSessionShellState,
  'w5Recovery' | 'backgroundService'
> {
  const backgroundService = projectRemoteBackgroundService(
    getElectronDaemonHealth().getStatus(),
  );
  return {
    w5Recovery: projectRemoteW5Recovery(peekDesktopW5RecoveryForRemote()),
    ...(backgroundService && { backgroundService }),
  };
}

/**
 * The notices alone: no workspace read, so they still arrive while the
 * overview's discovery fails closed with the background service down.
 */
function desktopNoticesSnapshot(): RemoteControlSessionShellState {
  return {
    ...desktopNotices(),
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

async function composeDesktopSessionSnapshot(
  args?: DesktopSessionSnapshotArgs,
): Promise<RemoteControlSessionShellState> {
  const {
    includeChatSummaries,
    standaloneChatLocalId,
    noticesOnly,
    compactChats,
    ...scope
  } = args ?? {};
  if (noticesOnly === true) return desktopNoticesSnapshot();
  const target = args === undefined ? undefined : scope;
  const includeStandalone =
    standaloneChatLocalId !== undefined ||
    (!target?.workspaceLocalId &&
      !(includeChatSummaries === true && !isOverviewTarget(target)));
  const workspaces: RemoteControlSessionShellState['workspaces'] = [];
  const worktrees: RemoteControlSessionShellState['worktrees'] = [];
  // Share discovery, not composition: default-project provisioning and runtime
  // decoration must run after the write-refusing view has closed.
  const sidebarSnapshot = await meterRemoteRead(
    'snapshot.discovery',
    readPacedSidebarDiscovery,
  );
  await meterRemoteRead('snapshot.entities', () =>
    listWorkspaceRemoteControlEntities(target, {
      sidebarSnapshot,
      statsSource: 'desktop-session-snapshot',
      onWorkspace: (workspace): void => {
        workspaces.push(workspace);
      },
      onWorktree: (worktree): void => {
        worktrees.push(worktree);
      },
    }),
  );
  const context = getWorkspaceContextService().getState().context;
  let snapshotWorkspaces = workspaces;
  if (
    isOverviewTarget(target) &&
    context.kind === 'organization' &&
    organizationProjectsAvailable()
  ) {
    // `peek` and not `list`: `list` refreshes a stale entry and clears an
    // unavailable one, and both broadcast — which invalidates this snapshot,
    // which rebuilds it, which reads the catalog again. Reading the cache
    // keeps the catalog's own refresh schedule the only thing that fetches,
    // and the broadcast still invalidates this snapshot once, when the rows
    // actually change.
    try {
      const catalog = getOrgProjectCatalogService().peek(context);
      if (catalog)
        snapshotWorkspaces = appendOrgProjectPlaceholderRows(
          workspaces,
          catalog,
          context,
        );
    } catch {
      // Catalog availability must never prevent local session discovery.
    }
  }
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
  let standaloneChats = (
    standaloneChatLocalId === undefined
      ? listedStandaloneChats
      : await Promise.all(
          listedStandaloneChats
            .filter((chat) => chat.chatId === standaloneChatLocalId)
            .map(withStandalonePendingQuestions),
        )
  ).map(projectStandaloneChatSnapshot);

  let chatSummaries: RemoteControlSessionShellState['chatSummaries'] = [];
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
    chatSummaries = (
      await meterRemoteRead('snapshot.chatSummaries', () =>
        listWorktreeChatSummaryBatch(
          targets,
          target?.workspaceLocalId && target.worktreeLocalId
            ? ({
                workspaceLocalId,
                worktreeLocalId,
              }): Promise<SnapshotChatSummary[]> =>
                listWorktreeChatSummaries({
                  workspaceId: workspaceLocalId,
                  worktreeId: worktreeLocalId,
                  includePersistent: true,
                })
            : undefined,
        ),
      )
    ).flatMap(({ target: pair, summaries }) =>
      summaries.filter(
        (summary) =>
          summary.scope === 'worktree' &&
          isActivityId(summary.chatId) &&
          summary.workspaceLocalId === pair.workspaceLocalId &&
          summary.worktreeLocalId === pair.worktreeLocalId,
      ),
    );
    standaloneChats = standaloneChats.filter((chat) => {
      if (!isOverviewTarget(target)) return false;
      const parent = visibleWorkspaces.get(chat.projectLocalId);
      return (
        parent?.type === 'cowork' &&
        !chat.archived &&
        isActivityId(chat.localId) &&
        (chat.workEntryId === undefined || isActivityId(chat.workEntryId))
      );
    });
  }

  const destinationCatalog = (
    projectId: string,
    worktreeId?: string,
    chatId?: string,
    standaloneChat?: SnapshotStandaloneChat,
  ): Promise<NonNullable<RemoteControlSessionShellState['availableModels']>> =>
    meterRemoteRead('snapshot.catalog', async () => {
      const owner = await resolveAiCreditsScopeOwner({
        kind: 'work',
        projectId,
        worktreeId,
        chatId,
      });
      return buildProjectedModelCatalog(undefined, {
        cursor: true,
        antigravity: !isBotProjectId(projectId),
        copilot: true,
        opencode: true,
        owner,
        projectId,
        persistentRoute: standaloneChat
          ? await predictStandaloneChatPersistentRoute(standaloneChat)
          : undefined,
        agentDefaultModel: await resolveCatalogAgentDefaultModel(projectId),
      });
    });
  if (standaloneChatLocalId !== undefined && compactChats !== true) {
    standaloneChats = await Promise.all(
      standaloneChats.map(async (chat) => ({
        ...chat,
        availableModels: await destinationCatalog(
          chat.projectLocalId,
          chat.workEntryId,
          chat.localId,
          chat,
        ),
      })),
    );
  }
  const destinationProjectId = target?.workspaceLocalId;
  const availableModels = destinationProjectId
    ? await destinationCatalog(destinationProjectId, target?.worktreeLocalId)
    : undefined;
  const appAdvisorItemGroups = await projectSidebarItemGroups({
    appAdvisor: true,
  });
  return {
    ...(isOverviewTarget(target) && desktopNotices()),
    ...(appAdvisorItemGroups === undefined ? {} : { appAdvisorItemGroups }),
    ...(availableModels === undefined
      ? {}
      : {
          availableModels,
          // Matches the catalog above: bot projects leave Antigravity out.
          providerAvailability: peekRemoteControlProviderAvailability({
            antigravity: !isBotProjectId(destinationProjectId ?? ''),
          }),
        }),
    workspaces: snapshotWorkspaces,
    worktrees,
    chatProjects: [],
    standaloneChats:
      compactChats === true
        ? standaloneChats.map(compactChatRow)
        : standaloneChats,
    scriptDescriptors: [],
    scriptRuns: [],
    hookDescriptors: [],
    hookRuns: [],
    plans: [],
    pipelines: [],
    pipelineRuns: [],
    chatMessages: [],
    chatSummaries:
      compactChats === true ? chatSummaries.map(compactSummary) : chatSummaries,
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
