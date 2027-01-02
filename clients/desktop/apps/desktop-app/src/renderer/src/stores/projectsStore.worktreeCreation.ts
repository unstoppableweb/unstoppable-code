import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { formatWorktreePrepareFailure } from '@canopy/ui-shared';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import { hasPrivateChatWork } from './chat/local-refusal';
import { usePipelineRunsStore } from './pipelineRunsStore';
import type {
  ProjectsState,
  finalizeCreatedWorktree as FinalizeCreatedWorktree,
  drainPendingTaskBranchNaming as DrainPendingTaskBranchNaming,
  removeTemporaryWorkspaceFromUi as RemoveTemporaryWorkspaceFromUi,
  discardWorkspaceRepairReservation as DiscardWorkspaceRepairReservation,
} from './projectsStore';
import type { RefreshableWorktreeRef } from './projectsStore.diffStats';

function createFailure(appError: AppError): InlineFailure {
  const failure = inlineFailure(
    appError,
    formatWorktreePrepareFailure({ hasDetails: true }),
  );
  return typeof failure.error === 'string' && failure.details === undefined
    ? { error: formatWorktreePrepareFailure({ hasDetails: false }) }
    : failure;
}

function trackTaskWorktreeCreated(details: {
  readonly projectType: string;
  readonly existingBranch: boolean;
  readonly agentInitiated: boolean;
  readonly background: boolean;
}): void {
  trackProductEvent('Task worktree created', {
    project_type: details.projectType,
    existing_branch: details.existingBranch,
    agent_initiated: details.agentInitiated,
    background: details.background,
  });
}

export function createWorktreeCreationActions({
  get,
  set,
  finalizeCreatedWorktree,
  drainPendingTaskBranchNaming,
  removeTemporaryWorkspaceFromUi,
  discardWorkspaceRepairReservation,
  refreshDiffStatsForWorktrees,
}: {
  get: () => ProjectsState;
  set: (state: Partial<ProjectsState>) => void;
  finalizeCreatedWorktree: typeof FinalizeCreatedWorktree;
  drainPendingTaskBranchNaming: typeof DrainPendingTaskBranchNaming;
  removeTemporaryWorkspaceFromUi: typeof RemoveTemporaryWorkspaceFromUi;
  discardWorkspaceRepairReservation: typeof DiscardWorkspaceRepairReservation;
  refreshDiffStatsForWorktrees: (
    worktrees: RefreshableWorktreeRef[],
    options?: { skipFetch?: boolean },
  ) => Promise<boolean>;
}): Pick<
  ProjectsState,
  | 'createWorktree'
  | 'repairPendingWorkspaceWorktree'
  | 'combineWorktreeWithWorkspace'
  | 'combineWorktreeWithExistingWorktree'
> {
  const latestAttempts = new Map<string, symbol>();
  const beginAttempt = (key: string): { key: string; id: symbol } => {
    const attempt = Symbol();
    latestAttempts.set(key, attempt);
    set({ worktreeError: null });
    return { key, id: attempt };
  };
  const isCurrentAttempt = (attempt: { key: string; id: symbol }): boolean =>
    latestAttempts.get(attempt.key) === attempt.id;
  const finishAttempt = (attempt: { key: string; id: symbol }): void => {
    if (isCurrentAttempt(attempt)) latestAttempts.delete(attempt.key);
  };
  const refusePrivateMove = (
    projectId: string,
    worktreeId: string,
  ): boolean => {
    if (!hasPrivateChatWork(projectId, worktreeId)) return false;
    set({
      worktreeError: {
        error:
          "Couldn't combine worktrees. Finish your drafts and check pending messages in the chats you're moving, then try again.",
      },
    });
    return true;
  };
  return {
    createWorktree: async (projectId, options) => {
      const item = get().projects.find((p) => p.id === projectId);
      if (!item || item.type === 'cowork') return undefined;
      const failureToCaller = options?.failureToCaller;
      const attempt =
        failureToCaller === undefined
          ? beginAttempt(JSON.stringify(['create', projectId]))
          : null;

      const expanding = get().projects.map((p) => {
        if (p.id !== projectId || options?.background) return p;
        return { ...p, collapsed: false };
      });
      const nextCreating = new Set(get().creatingWorktreeForProject);
      nextCreating.add(projectId);
      set({
        projects: expanding,
        creatingWorktreeForProject: nextCreating,
      });

      try {
        if (item.type === 'multi-repo') {
          const created = await window.api.createWorkspaceWorktree({
            workspaceId: projectId,
            existingWorktreeIds: item.worktrees.map((wt) => worktreeNameOf(wt)),
            ...(options?.worktreeId === undefined
              ? {}
              : { worktreeId: options.worktreeId }),
            ...(options?.worktreeName === undefined
              ? {}
              : { worktreeName: options.worktreeName }),
            ...(options?.relayedAction
              ? { relayedAction: options.relayedAction }
              : {}),
            sidebarItemGroupId: options?.sidebarItemGroupId,
            baseWorktreeId: options?.baseWorktreeId,
            baseBranch: options?.baseBranch,
            existingBranch: options?.existingBranch,
            branchName: options?.branchName,
            suggestedBranch: options?.suggestedBranch,
          });
          const doneCreating = new Set(get().creatingWorktreeForProject);
          doneCreating.delete(projectId);

          if (created.needsRepair && options?.onNeedsPerson) {
            set({ creatingWorktreeForProject: doneCreating });
            try {
              await discardWorkspaceRepairReservation(
                projectId,
                created.id,
                get,
                set,
              );
            } catch (error) {
              reportClientAppError(error);
            }
            options.onNeedsPerson('worktree_repair');
            return undefined;
          }
          if (created.needsRepair) {
            set({
              creatingWorktreeForProject: doneCreating,
              pendingWorkspaceRepair: {
                workspaceId: projectId,
                workspaceName: item.name,
                id: created.id,
                displayName: created.displayName,
                branchName: created.branchName,
                repairIssues: created.repairIssues,
                existingBranch: created.existingBranch,
                trackedRepoBaseBranches: created.trackedRepoBaseBranches,
              },
            });
            return undefined;
          }

          set({
            creatingWorktreeForProject: doneCreating,
          });
          if (options?.sidebarItemGroupId) {
            const { useSidebarItemGroupsStore } =
              await import('./sidebarItemGroupsStore');
            useSidebarItemGroupsStore
              .getState()
              .confirmCreatedItem(
                { workspaceLocalId: projectId },
                options.sidebarItemGroupId,
                created.id,
              );
          }
          const finalized = await finalizeCreatedWorktree(
            projectId,
            created,
            get,
            set,
            {
              select: options?.select,
              background: options?.background,
              onRegistered: options?.onRegistered,
              suppressStartPage: options?.suppressStartPage,
              eagerChat: !options?.existingBranch,
            },
          );
          if (finalized)
            trackTaskWorktreeCreated({
              projectType: item.type,
              existingBranch: Boolean(options?.existingBranch),
              agentInitiated: failureToCaller !== undefined,
              background: options?.background === true,
            });
          return finalized
            ? {
                id: finalized.uuid,
                ...(finalized.setupPhase
                  ? { setupPhase: finalized.setupPhase }
                  : {}),
                ...(created.botHold ? { botHold: true as const } : {}),
              }
            : undefined;
        }

        const created = await window.api.createWorktree({
          submissionId: crypto.randomUUID(),
          projectId,
          repoPath: item.repoPath,
          existingWorktreeIds: item.worktrees.map((wt) => worktreeNameOf(wt)),
          ...(options?.worktreeId === undefined
            ? {}
            : { worktreeId: options.worktreeId }),
          ...(options?.worktreeName === undefined
            ? {}
            : { worktreeName: options.worktreeName }),
          ...(options?.relayedAction
            ? { relayedAction: options.relayedAction }
            : {}),
          sidebarItemGroupId: options?.sidebarItemGroupId,
          baseWorktreeId: options?.baseWorktreeId,
          baseBranch: options?.baseBranch,
          existingBranch: options?.existingBranch,
          branchName: options?.branchName,
          suggestedBranch: options?.suggestedBranch,
        });
        const doneCreating = new Set(get().creatingWorktreeForProject);
        doneCreating.delete(projectId);
        set({
          creatingWorktreeForProject: doneCreating,
        });
        if (options?.sidebarItemGroupId) {
          const { useSidebarItemGroupsStore } =
            await import('./sidebarItemGroupsStore');
          useSidebarItemGroupsStore
            .getState()
            .confirmCreatedItem(
              { workspaceLocalId: projectId },
              options.sidebarItemGroupId,
              created.id,
            );
        }
        const finalized = await finalizeCreatedWorktree(
          projectId,
          created,
          get,
          set,
          {
            select: options?.select,
            background: options?.background,
            onRegistered: options?.onRegistered,
            suppressStartPage: options?.suppressStartPage,
            eagerChat: !options?.existingBranch,
          },
        );
        if (finalized)
          trackTaskWorktreeCreated({
            projectType: item.type,
            existingBranch: Boolean(options?.existingBranch),
            agentInitiated: failureToCaller !== undefined,
            background: options?.background === true,
          });
        return finalized
          ? {
              id: finalized.uuid,
              ...(finalized.setupPhase
                ? { setupPhase: finalized.setupPhase }
                : {}),
              ...(created.botHold ? { botHold: true as const } : {}),
            }
          : undefined;
      } catch (error) {
        const doneCreating = new Set(get().creatingWorktreeForProject);
        doneCreating.delete(projectId);
        const appError = toAppError(resolveClientAppError(error));
        set({
          creatingWorktreeForProject: doneCreating,
          ...(attempt !== null && isCurrentAttempt(attempt)
            ? {
                worktreeError: appError ? createFailure(appError) : null,
              }
            : {}),
        });
        if (failureToCaller !== undefined && appError)
          failureToCaller(createFailure(appError));
        return undefined;
      } finally {
        if (attempt !== null) finishAttempt(attempt);
      }
    },
    repairPendingWorkspaceWorktree: async (restoreClaudeMd) => {
      const pending = get().pendingWorkspaceRepair;
      if (!pending) {
        return;
      }

      const attempt = beginAttempt(
        JSON.stringify(['repair', pending.workspaceId, pending.id]),
      );
      set({
        workspaceRepairPending: true,
        worktreeError: null,
      });

      try {
        const repaired = await window.api.repairWorkspaceWorktree({
          workspaceId: pending.workspaceId,
          worktreeId: pending.id,
          branchName: pending.branchName,
          ...(pending.existingBranch
            ? { existingBranch: pending.existingBranch }
            : {}),
          restoreClaudeMd,
          trackedRepoBaseBranches: pending.trackedRepoBaseBranches,
        });
        set({
          pendingWorkspaceRepair: null,
        });
        await finalizeCreatedWorktree(
          pending.workspaceId,
          { ...repaired, displayName: pending.displayName },
          get,
          set,
        );
        drainPendingTaskBranchNaming(pending.workspaceId, pending.id, get);
        void usePipelineRunsStore
          .getState()
          .flushPendingForWorktree(pending.workspaceId, pending.id);
      } catch (error) {
        const appError = toAppError(resolveClientAppError(error));
        if (appError && isCurrentAttempt(attempt))
          set({
            worktreeError: inlineFailure(
              appError,
              "Couldn't repair the project.",
            ),
          });
      } finally {
        finishAttempt(attempt);
        set({ workspaceRepairPending: false });
      }
    },
    combineWorktreeWithWorkspace: async (request) => {
      if (
        request.mode === 'temporary' &&
        refusePrivateMove(request.sourceWorkspaceId, request.sourceWorktreeId)
      )
        return undefined;
      const attempt = beginAttempt(
        JSON.stringify([
          'join',
          request.sourceWorkspaceId,
          request.sourceWorktreeId,
        ]),
      );
      try {
        const response = await window.api.combineWorktreeWithWorkspace(request);
        await get().loadProjects({ silent: true });
        removeTemporaryWorkspaceFromUi(
          response.removedTemporaryWorkspaceId,
          get,
          set,
        );
        globalThis.setTimeout(() => {
          void refreshDiffStatsForWorktrees([
            {
              projectId: response.destinationWorkspaceId,
              worktreeId: response.destinationWorktreeId,
            },
          ]);
        }, 0);
        if (isCurrentAttempt(attempt)) set({ worktreeError: null });
        return response;
      } catch (error) {
        const appError = toAppError(resolveClientAppError(error));
        if (appError && isCurrentAttempt(attempt))
          set({
            worktreeError: inlineFailure(
              appError,
              "Couldn't combine projects.",
            ),
          });
        return undefined;
      } finally {
        finishAttempt(attempt);
      }
    },
    combineWorktreeWithExistingWorktree: async (request) => {
      if (
        (request.mode === 'temporary' &&
          refusePrivateMove(
            request.sourceWorkspaceId,
            request.sourceWorktreeId,
          )) ||
        refusePrivateMove(request.joinWorkspaceId, request.joinWorktreeId)
      )
        return undefined;
      const attempt = beginAttempt(
        JSON.stringify([
          'join',
          request.sourceWorkspaceId,
          request.sourceWorktreeId,
        ]),
      );
      try {
        const response =
          await window.api.combineWorktreeWithExistingWorktree(request);
        await get().loadProjects({ silent: true });
        removeTemporaryWorkspaceFromUi(
          response.removedTemporaryWorkspaceId,
          get,
          set,
        );
        removeTemporaryWorkspaceFromUi(
          response.joinedWorktree.removedTemporaryWorkspaceId,
          get,
          set,
        );
        globalThis.setTimeout(() => {
          void refreshDiffStatsForWorktrees([
            {
              projectId: response.destinationWorkspaceId,
              worktreeId: response.destinationWorktreeId,
            },
          ]);
        }, 0);
        if (isCurrentAttempt(attempt)) set({ worktreeError: null });
        return response;
      } catch (error) {
        const appError = toAppError(resolveClientAppError(error));
        if (appError && isCurrentAttempt(attempt))
          set({
            worktreeError: inlineFailure(
              appError,
              "Couldn't join the worktree.",
            ),
          });
        return undefined;
      } finally {
        finishAttempt(attempt);
      }
    },
  };
}
