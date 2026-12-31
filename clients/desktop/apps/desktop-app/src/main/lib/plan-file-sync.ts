import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { hasTrackedPlanStorage } from './tracked-plan-scope';
import type { SendableBrowserWindow } from './window-send';
import {
  beginPlanTurnLeaseOnDaemon,
  configureDaemonPlanFileSyncWindow,
  forgetPlanFileOnDaemon,
  materializePlanFileOnDaemon,
  setPlanFileVisibilityOnDaemon,
} from './daemon-plan-file-sync-route';

export interface PlanFileScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface PlanFileRef extends PlanFileScope {
  readonly planId: string;
}

export type PlanFileWindowGetter = () => SendableBrowserWindow | null;

export interface MaterializePlanFileOptions {
  readonly flush: boolean;
  readonly canWrite?: () => boolean;
  readonly skipEdited?: boolean;
  readonly revisionNumber?: number;
}

export interface MaterializedPlanFile {
  readonly filePath: string;
  readonly title: string;
  readonly latestRevisionNumber: number;
}

export interface PlanTurnLease {
  end(): void;
}

export function planFileKey(ref: PlanFileRef): string {
  return JSON.stringify([
    ref.projectId,
    worktreeStorageKey(ref.projectId, ref.worktreeId),
    ref.planId,
  ]);
}

function planScopeKey(scope: PlanFileScope): string {
  return JSON.stringify([
    scope.projectId,
    worktreeStorageKey(scope.projectId, scope.worktreeId),
  ]);
}

export function planChatTurnKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return JSON.stringify([projectId, worktreeId, chatId]);
}

export function resolvePlanTurnScope(
  projectId: string,
  worktreeId: string,
): PlanFileScope | null {
  return hasTrackedPlanStorage(projectId) ? { projectId, worktreeId } : null;
}

export class PlanFileSyncService {
  private readonly localTurns = new Map<string, { scopeKey: string }>();

  constructor(options?: { getWindow?: PlanFileWindowGetter }) {
    if (options?.getWindow) {
      configureDaemonPlanFileSyncWindow(options.getWindow);
    }
  }

  configure(options: { getWindow: PlanFileWindowGetter }): void {
    configureDaemonPlanFileSyncWindow(options.getWindow);
  }

  async materializePlanFile(
    ref: PlanFileRef,
    options: MaterializePlanFileOptions,
  ): Promise<MaterializedPlanFile | null> {
    if (!hasTrackedPlanStorage(ref.projectId)) {
      return null;
    }
    return materializePlanFileOnDaemon(ref, options);
  }

  beginTurn(turnKey: string, scope: PlanFileScope): PlanTurnLease {
    if (!hasTrackedPlanStorage(scope.projectId)) {
      return { end: () => undefined };
    }
    const turn = { scopeKey: planScopeKey(scope) };
    this.localTurns.set(turnKey, turn);
    const daemonLease = beginPlanTurnLeaseOnDaemon(turnKey, scope);
    return {
      end: () => {
        if (this.localTurns.get(turnKey) !== turn) return;
        this.localTurns.delete(turnKey);
        daemonLease.end();
      },
    };
  }

  isScopeActive(scope: PlanFileScope): boolean {
    const key = planScopeKey(scope);
    return Array.from(this.localTurns.values()).some(
      (turn) => turn.scopeKey === key,
    );
  }

  acquireVisibility(ref: PlanFileRef, ownerId: string): void {
    setPlanFileVisibilityOnDaemon(ref, ownerId, true);
  }

  releaseVisibility(ref: PlanFileRef, ownerId: string): void {
    setPlanFileVisibilityOnDaemon(ref, ownerId, false);
  }

  async checkPlanFileForChange(ref: PlanFileRef): Promise<void> {
    if (!hasTrackedPlanStorage(ref.projectId)) return;
    await materializePlanFileOnDaemon(ref, { flush: true });
  }

  forgetPlanFile(ref: PlanFileRef): void {
    forgetPlanFileOnDaemon(ref, ref.planId);
  }

  forgetScope(scope: PlanFileScope): void {
    forgetPlanFileOnDaemon(scope);
  }
}

let service: PlanFileSyncService | null = null;

export function getPlanFileSyncService(): PlanFileSyncService {
  if (!service) {
    service = new PlanFileSyncService();
  }
  return service;
}
