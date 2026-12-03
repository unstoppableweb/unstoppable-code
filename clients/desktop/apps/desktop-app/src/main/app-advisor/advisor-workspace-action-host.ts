import { realpath, stat } from 'node:fs/promises';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getWorkspaceInstructions } from '../canopy-runtime/workspace-instructions-dispatch';
import { listAdhocMultiRepoJoinOptions } from '../lib/adhoc-multi-repo-workspaces';
import { listExistingWorktreeJoinOptions } from '../lib/adhoc-existing-worktree-join';
import { disabledOrgProjectCatalog } from '../lib/org-project-catalog-gate';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveProjectStartPage } from '../lib/project-start-page';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { sendToAllWindows } from '../lib/window-send';
import { isStartPageFeatureEnabled } from '../lib/start-page-feature-flag';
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

/**
 * App Advisor's identity for the core reads its moved workspace actions
 * make. It carries no grant itself: each read adds only the one its
 * operation requires, such as core.workspace.instructions.read or
 * core.plan.read. The core lifecycle admits it to project create and import
 * (`isLocalDesktopAgentActionCaller`, CAN-8697), and to no other lifecycle
 * command.
 */
export function advisorWorkspaceCaller(chatId: string): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `agent-action:${chatId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'mcp',
    grants: [],
  };
}

/**
 * The main owners behind App Advisor's moved workspace actions (CAN-5998),
 * the same ones the window's IPC handlers call. The sidebar group service
 * announces its group changes to every window.
 */
export function mainAdvisorWorkspaceActionHost(options: {
  chatId: string;
  /** The calling chat's project: a Bot's, or a code project's. */
  projectId?: string;
}): AdvisorWorkspaceActionHost {
  // The window's lifecycle projection, as App Advisor with core.workspace.write.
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
    isStartPageEnabled: isStartPageFeatureEnabled,
    resolveStartPage: resolveProjectStartPage,
    readReadiness: (workspaceId, worktreeId) =>
      computeWorkspaceReadinessAudit(workspaceId, worktreeId),
    listJoinOptions: listAdhocMultiRepoJoinOptions,
    listExistingWorktreeJoinOptions,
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
        // A custom Bot must still be active; the Orchestrator and project
        // chats are not gated here.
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
    // The window's own projections, so a Cowork project lists no plans here too.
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

/** The org Code create's folder rule: an existing git repository's top folder. */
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
  // The real path, so an alias of a tracked folder is never added again.
  const check = await checkAddWorkspaceFromFolder({ repoPath: folder });
  return check.status === 'already-tracked'
    ? {
        kind: 'tracked',
        workspaceId: check.workspaceId,
        personal: check.owner === null,
      }
    : { kind: 'new', folderPath: folder };
}
