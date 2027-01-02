import { realpath, stat } from 'node:fs/promises';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getWorkspaceInstructions } from '../canopy-runtime/workspace-instructions-dispatch';
import { listDaemonAdhocMultiRepoJoinOptions } from '../lib/daemon-adhoc-join-route';
import { listDaemonExistingWorktreeJoinOptions } from '../lib/daemon-existing-worktree-join-route';
import { disabledOrgProjectCatalog } from '../lib/org-project-catalog-gate';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveProjectStartPage } from '../lib/project-start-page';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { sendToAllWindows } from '../lib/window-send';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { computeWorkspaceReadinessAudit } from '../lib/workspace-readiness';
import { readWorkspaceSettingsData } from '../lib/workspace-source';
import { getOrgProjectCatalogService } from '../services/org-project-catalog-service';
import { getTrackedPlanForIpc, listTrackedPlansForIpc } from '../ipc/plans';
import { sidebarItemGroupsService } from '../services/sidebar-item-groups-service';
import { assertBotTurnHomeAvailable } from '../bots/bot-home';
import {
  projectedWorkspaceLifecycleCommands,
  type ProjectedWorkspaceLifecycleCommands,
} from '../canopy-runtime/workspace-lifecycle-dispatch';
import { getWorktreeTopLevel, isGitRepo } from '../lib/git';
import { createWorkspace } from '../lib/workspace-creation';
import { checkAddWorkspaceFromFolder } from '../lib/workspace-service';
import type {
  AdvisorWorkspaceActionHost,
  CodeProjectFolderInspection,
} from './advisor-workspace-actions';

export function advisorWorkspaceCaller(chatId: string): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `agent-action:${chatId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'mcp',
    grants: [],
  };
}

export function mainAdvisorWorkspaceActionHost(options: {
  chatId: string;
  projectId?: string;
}): AdvisorWorkspaceActionHost {
  const lifecycle = (): ProjectedWorkspaceLifecycleCommands =>
    projectedWorkspaceLifecycleCommands({
      dispatcher: getActiveDesktopRuntime(),
      caller: advisorWorkspaceCaller(options.chatId),
    });
  return {
    readItems: async () => (await readAllSidebarItems()).items,
    announceWorktrees: (workspaceId) => {
      sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, { workspaceId });
    },
    readGroupChildBranchesWithBase: async () =>
      (await readPreferencesFile()).groupChildBranchesWithBase,
    readSettingsData: readWorkspaceSettingsData,
    readInstructions: (workspaceId) =>
      getWorkspaceInstructions(
        getActiveDesktopRuntime(),
        advisorWorkspaceCaller(options.chatId),
        workspaceId,
      ),
    resolveStartPage: resolveProjectStartPage,
    readReadiness: (workspaceId, worktreeId) =>
      computeWorkspaceReadinessAudit(workspaceId, worktreeId),
    listJoinOptions: listDaemonAdhocMultiRepoJoinOptions,
    listExistingWorktreeJoinOptions: listDaemonExistingWorktreeJoinOptions,
    readWorkspaceContext: async () => {
      const service = getWorkspaceContextService();
      await service.initialize();
      return service.getState();
    },
    listOrgProjects: (context) =>
      Promise.resolve(
        disabledOrgProjectCatalog(context) ??
          getOrgProjectCatalogService().list(context),
      ),
    codeProjects: {
      accountEpoch: () => getWorkspaceContextService().accountEpoch(),
      assertCallerActive: async () => {
        const { projectId } = options;
        if (projectId !== undefined && isBotProjectId(projectId))
          await assertBotTurnHomeAvailable(projectId);
      },
      inspectFolder: inspectCodeProjectFolder,
      createEmpty: async (name) =>
        (
          await lifecycle().createWorkspace(
            { name, workspaceKind: 'single_repo' },
            () =>
              createWorkspace({
                source: 'new_single_repo',
                variant: { kind: 'new-single-repo', name },
              }),
          )
        ).workspace,
      importFolder: async (folderPath) =>
        (
          await lifecycle().importFolder(folderPath, () =>
            createWorkspace({
              source: 'folder',
              variant: { kind: 'local-folder', folderPath },
            }),
          )
        ).workspace,
    },
    listTrackedPlans: async (request) =>
      (
        await listTrackedPlansForIpc(
          getActiveDesktopRuntime(),
          advisorWorkspaceCaller(options.chatId),
          request,
        )
      ).plans,
    readTrackedPlan: (request) =>
      getTrackedPlanForIpc(
        getActiveDesktopRuntime(),
        advisorWorkspaceCaller(options.chatId),
        request,
      ),
    sidebarGroups: {
      describe: (scope) => sidebarItemGroupsService.describe(scope),
      list: (scope) => sidebarItemGroupsService.list(scope),
      listItems: (request) => sidebarItemGroupsService.listItems(request),
      create: (request) => sidebarItemGroupsService.create(request),
      update: (request) => sidebarItemGroupsService.update(request),
      ungroup: (request) => sidebarItemGroupsService.ungroup(request),
      moveItem: (request) => sidebarItemGroupsService.moveItem(request),
      moveGroup: (request) => sidebarItemGroupsService.moveGroup(request),
    },
  };
}

async function inspectCodeProjectFolder(
  folderPath: string,
): Promise<CodeProjectFolderInspection> {
  const isDirectory = await stat(folderPath).then(
    (entry) => entry.isDirectory(),
    (): false => false,
  );
  if (!isDirectory) return { kind: 'missing' };
  if (!(await isGitRepo(folderPath))) return { kind: 'not-git' };
  const [folder, topLevel] = await Promise.all([
    realpath(folderPath),
    getWorktreeTopLevel(folderPath).then((path) => realpath(path.trim())),
  ]);
  if (folder !== topLevel) return { kind: 'not-top-level' };
  const check = await checkAddWorkspaceFromFolder({ repoPath: folder });
  return check.status === 'already-tracked'
    ? {
        kind: 'tracked',
        workspaceId: check.workspaceId,
        personal: check.owner === null,
      }
    : { kind: 'new', folderPath: folder };
}
