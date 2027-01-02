import { buildProjectedModelCatalog } from '../remote-projection/model-catalog-projection';
import { resolveCatalogAgentDefaultModel } from '../agents/agent-default-model';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import { peekRemoteControlProviderAvailability } from '../auth/provider-auth-state';
import { projectSidebarItemGroups } from './sidebar-item-groups-service';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { getOrgProjectCatalogService } from './org-project-catalog-service';
import { appendOrgProjectPlaceholderRows } from './org-project-placeholder-rows';
import type { DesktopSessionSnapshotArgs } from '@canopy/desktop-shared/types';
import { recordStaleWork } from '@canopy/desktop-shared/node/work-counters';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { SessionSnapshotArgsSchema } from '@canopy/protocol/canopy-core';
import {
  emptySessionShell,
  relayDesktopSessionInputs,
  readSessionChats,
} from './desktop-session-snapshot-relay';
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
import { createFreshCoalescer } from '@canopy/core-runtime/node/coalesce-fresh';
import { createPacedFreshRead } from '../lib/paced-fresh-read';
import { meterRemoteRead } from '../lib/remote-read-meter';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

function isOverviewTarget(target: RemoteControlTarget | undefined): boolean {
  return (
    target === undefined ||
    Object.values(target).every((value) => value === undefined)
  );
}

type SnapshotStandaloneChat =
  RemoteControlSessionShellState['standaloneChats'][number];

const DISCOVERY_MIN_GAP_MS = 250;
const DISCOVERY_MAX_GAP_MS = 2_000;

const coalesceSnapshotBuild =
  createFreshCoalescer<RemoteControlSessionShellState>();
const readPacedSidebarDiscovery = createSidebarDiscovery();

async function timedSessionSnapshotBuild(
  args?: DesktopSessionSnapshotArgs,
): Promise<RemoteControlSessionShellState> {
  const startedAt = performance.now();
  try {
    return await readDesktopSessionInputs(args);
  } finally {
    recordStaleWork('snapshot.build');
    recordStaleWork(
      'snapshot.build.us',
      Math.round((performance.now() - startedAt) * 1000),
    );
  }
}

export async function buildDesktopSessionSnapshot(
  args?: DesktopSessionSnapshotArgs,
): Promise<RemoteControlSessionShellState> {
  const selectors =
    args === undefined
      ? undefined
      : SessionSnapshotArgsSchema.parse(args ?? {});
  if (selectors?.noticesOnly === true)
    return timedSessionSnapshotBuild(selectors);
  return coalesceSnapshotBuild(
    selectors === undefined ? 'none' : JSON.stringify(selectors),
    () => timedSessionSnapshotBuild(selectors),
  );
}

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

function desktopNoticesSnapshot(): RemoteControlSessionShellState {
  return { ...emptySessionShell(), ...desktopNotices() };
}

async function readDesktopSessionInputs(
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
  const sidebarSnapshot = await meterRemoteRead(
    'snapshot.discovery',
    readPacedSidebarDiscovery,
  );
  await meterRemoteRead('snapshot.entities', () =>
    listWorkspaceRemoteControlEntities(target, {
      sidebarSnapshot,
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
    try {
      const catalog = getOrgProjectCatalogService().peek(context);
      if (catalog)
        snapshotWorkspaces = appendOrgProjectPlaceholderRows(
          workspaces,
          catalog,
          context,
        );
    } catch {}
  }
  const chats = await readSessionChats({
    sidebarSnapshot,
    workspaces,
    worktrees,
    target,
    includeStandalone,
    includeChatSummaries,
    standaloneChatLocalId,
  });
  let standaloneChats = chats.standaloneChats;

  const destinationCatalog = (
    projectId: string,
    worktreeId?: string,
    chatId?: string,
    standaloneChat?: SnapshotStandaloneChat,
  ): Promise<NonNullable<RemoteControlSessionShellState['availableModels']>> =>
    meterRemoteRead('snapshot.catalog', async () => {
      const owner = await resolveAiCreditsScopeOwner(
        {
          kind: 'work',
          projectId,
          worktreeId,
          chatId,
        },
        { askOnce: true },
      );
      return buildProjectedModelCatalog(undefined, {
        cursor: true,
        antigravity: !isBotProjectId(projectId),
        copilot: true,
        opencode: true,
        owner,
        projectId,
        persistentRoute: standaloneChat
          ? await chats.predictPersistentRoute?.(standaloneChat)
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
  return relayDesktopSessionInputs({
    args: {
      ...scope,
      includeChatSummaries,
      standaloneChatLocalId,
      compactChats,
    },
    ...(isOverviewTarget(target) && desktopNotices()),
    ...(appAdvisorItemGroups === undefined ? {} : { appAdvisorItemGroups }),
    ...(availableModels === undefined
      ? {}
      : {
          availableModels,
          providerAvailability: peekRemoteControlProviderAvailability({
            antigravity: !isBotProjectId(destinationProjectId ?? ''),
          }),
        }),
    workspaces: snapshotWorkspaces,
    worktrees,
    standaloneChats,
    summaries: chats.summaries,
    activity: chats.activity,
  });
}
