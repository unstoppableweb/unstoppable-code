import type {
  W5DiscardGitCleanupResult,
  W5WorktreeRemovalHostPort,
  W5WorktreeRemovalHostTypes,
} from '@canopy/core-runtime/node/w5/worktree-removal-host-port';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import { runWithCapturedWorktreeKeys } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { W5DiscardPorts } from '@canopy/core-runtime/node/w5/worktree-removal';
import {
  captureAutoDeleteAttention,
  resolveAutoDeleteAttention,
  type AutoDeleteAttentionGeneration,
} from './auto-delete-attention';
import { verifyArchivedGitQuarantineSnapshots } from './archived-container-git';
import { notifyLedgerOfArchivedContainerDeletion } from './archived-container-ledger';
import {
  withArchivedContainerOperationLock,
  withArchivedWorkspaceOperationLock,
} from './archived-containers';
import { getArchivedContainerManifestPath } from './paths';
import {
  executeRetainedArchiveDiscard,
  type RetainedArchivePlan,
} from './retained-archive-discard';
import { readWorkspaceWorktreesDetailed } from './workspace-persistence';
import {
  cleanUpGitMetadata,
  finish,
  inspectWorktreeDiscard,
  lstatOrNull,
  removeTarget,
  type DiscardPlan,
} from './worktree-discard';
import { assertWorktreeDiscardAdmitted } from './worktree-discard-admission';
import { applyReservedWorktreeRemoval } from './worktree-creation-decision-port';
import { completeArchivedContainerGitCapture } from './archived-container-git';
import { cleanupPersistedTurnDiffTreeRefs } from './git';
import { logMainProcessWarn } from './main-process-logging';
import {
  electronDestructiveStepRunner,
  electronLifecycleJournalPort,
  supersededDiscardOperationId,
} from './w5-destructive-recovery';
import {
  applyArchiveCleanupTombstone,
  applyArchivedWorktreeRowRemoval,
} from './worktree-archive-record-decision-port';
import { electronLiveResourcePort } from './worktree-live-cleanup';
import {
  GIT_CLEANUP_OUTCOMES,
  gitCleanupWarning,
  publicGitCleanupStatus,
  type GitCleanupOutcome,
} from './worktree-discard-git-residue';
import {
  electronDiscardTailHost,
  electronFinalizeHost,
  electronRemovalEnvelopeHost,
  retryDeferredTemporaryWorkspaceDeletion,
  type ElectronFinalizeContext,
  type ElectronRemovalEnvelopeOptions,
} from './worktree-service';

/*
 * The Electron worktree removal host (CAN-4098 L6b-1): each member is the host
 * work of one discard step, over today's functions. Core orchestration owns
 * the order, the refusals, the journal, the fences and the row removal.
 */

export interface ElectronWorktreeRemovalHostTypes extends W5WorktreeRemovalHostTypes {
  readonly discardPlan: DiscardPlan;
  readonly retainedArchive: RetainedArchivePlan;
  readonly attention: AutoDeleteAttentionGeneration[];
  readonly turnDiffRepo: string;
  readonly finalizeContext: ElectronFinalizeContext;
}

function gitCleanupOutcomeOf(
  result: W5DiscardGitCleanupResult,
): GitCleanupOutcome {
  const outcome = GIT_CLEANUP_OUTCOMES.find(
    (candidate) => candidate === result.outcome,
  );
  if (!outcome)
    throw new Error(`Unknown Git cleanup outcome: ${result.outcome}`);
  return outcome;
}

function supersedesOf(plan: DiscardPlan): { supersedes?: string } {
  const supersedes =
    plan.supersede?.operationId ??
    (plan.resume ? supersededDiscardOperationId(plan.resume) : undefined);
  return supersedes ? { supersedes } : {};
}

export const electronWorktreeRemovalHost: W5WorktreeRemovalHostPort<ElectronWorktreeRemovalHostTypes> =
  {
    captureAttention: (workspaceId) =>
      captureAutoDeleteAttention(workspaceId).catch((error: unknown) => {
        logMainProcessWarn('Could not read Auto Delete attention', error);
        return [];
      }),
    resolveAttention: ({ workspaceId, worktreeId }, createdAt, observed) =>
      resolveAutoDeleteAttention(
        workspaceId,
        worktreeId,
        createdAt,
        false,
        observed,
      ).catch((error: unknown) =>
        logMainProcessWarn('Could not resolve Auto Delete attention', error),
      ),
    async inspectDiscard({ workspaceId, worktreeId }, options) {
      const inspection = await inspectWorktreeDiscard(
        workspaceId,
        worktreeId,
        options.retainedArchives === true ? { retainedArchives: true } : {},
      );
      const { plan } = inspection;
      return {
        description: inspection.description,
        ...(plan
          ? {
              plan: {
                view: {
                  createdAt: plan.createdAt,
                  hasRow: plan.row !== null,
                  capturedKeys: {
                    storageKey: plan.captured.storageKey,
                    checkoutName: plan.captured.checkoutName,
                  },
                  containerId: plan.containerId,
                  targets: plan.targets.map((target) => target.kind),
                  sources: plan.sources.map((source) => ({
                    repoId: source.repoId,
                    state: source.state,
                  })),
                  ...(plan.supersede ? { supersede: plan.supersede } : {}),
                  ...(plan.resume ? { resume: plan.resume } : {}),
                  ...supersedesOf(plan),
                },
                ref: plan,
              },
            }
          : {}),
        ...(inspection.retained ? { retained: inspection.retained } : {}),
      };
    },
    checkDiscardAdmission({ workspaceId, worktreeId }) {
      try {
        assertWorktreeDiscardAdmitted(workspaceId, worktreeId);
        return null;
      } catch {
        return 'busy';
      }
    },
    refusedDescription(description, reason, retry) {
      const { confirmation: _confirmation, ...rest } = description;
      void _confirmation;
      return finish({
        ...rest,
        status: 'refused',
        refusal: { reason, ...(retry ? { retry } : {}) },
      }).description;
    },
    verifyQuarantineSnapshots: ({ workspaceId, worktreeId }, plan) =>
      verifyArchivedGitQuarantineSnapshots(
        workspaceId,
        worktreeId,
        plan.captured,
      ),
    discardOwnedPaths: (plan) => [
      ...plan.targets.map((target) => ({
        path: target.path,
        identity: target.identity,
      })),
      ...plan.protectedPaths,
    ],
    async readRowCreatedAt({ workspaceId, worktreeId }) {
      const list = await readWorkspaceWorktreesDetailed(workspaceId, {
        persistRemovalCleanup: false,
      });
      if (list.authority !== 'ok' && list.authority !== 'absent')
        throw new W5CommitRefusedError(
          'recovery-required',
          list.unserved
            ? `${list.unserved.message} The discard stopped.`
            : 'The worktree list is unreadable; the discard stopped.',
          { workspaceId, worktreeId, phase: 'discard-row' },
        );
      return (
        list.worktrees.find((worktree) => worktree.uuid === worktreeId)
          ?.createdAt ?? null
      );
    },
    async removeDiscardTarget({ workspaceId, worktreeId }, plan, index) {
      const target = plan.targets[index];
      if (!target) throw new Error(`The discard has no target ${index}.`);
      await removeTarget(workspaceId, worktreeId, plan.createdAt, target);
    },
    cleanUpDiscardGitMetadata: ({ workspaceId, worktreeId }, plan) =>
      cleanUpGitMetadata(workspaceId, worktreeId, plan),
    describeGitCleanup(result) {
      const outcome = gitCleanupOutcomeOf(result);
      return {
        warning: gitCleanupWarning(outcome, result.repoId),
        status: publicGitCleanupStatus(outcome),
      };
    },
    async retainedManifestExists({ workspaceId }, containerId) {
      return (
        (await lstatOrNull(
          getArchivedContainerManifestPath(workspaceId, containerId),
        )) !== null
      );
    },
    withWorkspaceArchiveLock: (workspaceId, work) =>
      withArchivedWorkspaceOperationLock(workspaceId, work),
    withContainerOperationLock: ({ workspaceId, worktreeId }, work) =>
      withArchivedContainerOperationLock(workspaceId, worktreeId, work),
    discardRetainedArchive: (retained) =>
      executeRetainedArchiveDiscard(retained),
    notifyRetainedArchiveDeleted: (retained) => {
      notifyLedgerOfArchivedContainerDeletion(retained.manifest);
    },
    retryTemporaryWorkspaceDeletion: (workspaceId) =>
      retryDeferredTemporaryWorkspaceDeletion(workspaceId),
    setPhase: (phase) => {
      electronDiscardTailHost.setPhase(phase);
    },
    markSetupCancellation: (target, createdAt) => {
      electronDiscardTailHost.markSetupCancellation(target, createdAt);
    },
    failRemoval: (target, createdAt, error) =>
      electronDiscardTailHost.failRemoval(target, createdAt, error),
    withCapturedKeys: (plan, work) =>
      runWithCapturedWorktreeKeys(plan.captured, work),
    withRemovalVerification: (target, work) =>
      electronDiscardTailHost.withRemovalVerification(target, work),
    cleanupPipelines: (target) =>
      electronDiscardTailHost.cleanupPipelines(target),
    turnDiffRepos: (plan) =>
      plan.sources
        .filter((source) => source.state === 'available')
        .map((source) => source.path),
    cleanupTurnDiffRefs: ({ workspaceId, worktreeId }, repoPath) =>
      cleanupPersistedTurnDiffTreeRefs(repoPath, workspaceId, worktreeId),
    discardFinalizeContext: ({ workspaceId, worktreeId }, plan) => ({
      w5Commit: { operation: 'core.worktree.discard' },
      workspaceId,
      worktreeId,
      containerId: worktreeId,
      mode: 'live-service',
      liveServices: {
        cleanupLiveState: (projectId, liveWorktreeId, onSessionsDestroyed) =>
          electronLiveResourcePort.drainWorktree(
            { workspaceId: projectId, worktreeId: liveWorktreeId },
            { onSessionsDestroyed },
          ),
        purgeObservabilityData: (projectId, liveWorktreeId) =>
          electronLiveResourcePort.purgeObservability({
            workspaceId: projectId,
            worktreeId: liveWorktreeId,
          }),
      },
      setupRef: { workspaceId, worktreeId, createdAt: plan.createdAt },
      persistedWorktree: plan.row,
      captured: plan.captured,
    }),
  };

/**
 * Core's worktree discard over this process's ports (CAN-4098 L6b-1), built
 * on use so the modules it joins are loaded by then.
 */
export function electronDiscardPorts(): W5DiscardPorts<
  ElectronWorktreeRemovalHostTypes,
  ElectronRemovalEnvelopeOptions
> {
  return {
    host: electronWorktreeRemovalHost,
    runner: electronDestructiveStepRunner,
    journal: electronLifecycleJournalPort,
    live: electronLiveResourcePort,
    envelope: { host: electronRemovalEnvelopeHost, options: {} },
    finalize: {
      host: electronFinalizeHost,
      decisions: {
        applyReservedWorktreeRemoval,
        applyArchivedWorktreeRowRemoval,
        applyArchiveCleanupTombstone,
      },
      completeGitCapture: ({ workspaceId, containerId }) =>
        completeArchivedContainerGitCapture(workspaceId, containerId),
    },
  };
}
