import type { BrowserWindow } from 'electron';
import type {
  CodeReviewGenerationResult,
  CodeReviewScopeRequest,
} from '@canopy/desktop-shared/types';
import {
  createReviewScheduler,
  type ReviewScheduler,
} from '@canopy/core-runtime/node/review/scheduler';
import { createDesktopReviewSchedulerPorts } from './core-review-scheduler-ports';

/**
 * The code review triggers the desktop's call sites use, served by the core
 * scheduler. The names and parameters are the Electron scheduler's, so each
 * call site changes only its import. Updates go to every window, so the
 * window getter is accepted and unused. The scheduler is created on first
 * use: importing this module, or the cleanup registry that imports it lazily,
 * arms no timer.
 */
type GetWindow = () => BrowserWindow | null;

let scheduler: ReviewScheduler | null = null;

function reviewScheduler(): ReviewScheduler {
  scheduler ??= createReviewScheduler(createDesktopReviewSchedulerPorts());
  return scheduler;
}

export const armCodeReview: (
  scope: CodeReviewScopeRequest,
  getWindow: GetWindow,
  signal?: AbortSignal,
) => Promise<CodeReviewGenerationResult> = (scope, _getWindow, signal) =>
  reviewScheduler().arm(scope, signal);

export const requestManualCodeReviewRefresh: (
  scope: CodeReviewScopeRequest,
  getWindow: GetWindow,
  signal?: AbortSignal,
) => Promise<CodeReviewGenerationResult> = (scope, _getWindow, signal) =>
  reviewScheduler().refresh(scope, signal);

export const noteWorktreeActivityForCodeReview: (
  projectId: string,
  worktreeId: string,
  getWindow: GetWindow,
) => void = (projectId, worktreeId) =>
  reviewScheduler().noteActivity({ projectId, worktreeId });

export function noteCodeReviewTurnStart(scopeKey: string): void {
  reviewScheduler().turnStart(scopeKey);
}

export const noteCodeReviewTurnEnd: (
  scopeKey: string,
  getWindow: GetWindow,
) => void = (scopeKey) => reviewScheduler().turnEnd(scopeKey);

export function setCodeReviewModalOpen(
  scope: CodeReviewScopeRequest,
  open: boolean,
  _getWindow: GetWindow,
  consumerId?: string,
): void {
  reviewScheduler().setViewOpen(scope, open, consumerId);
}

export function drainCodeReviewForDeletion(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  return reviewScheduler().drain({ projectId, worktreeId });
}
