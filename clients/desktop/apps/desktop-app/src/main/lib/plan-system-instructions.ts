import { BRAND } from '@canopy/brand/current';
import type {
  PendingSystemInstruction,
  PlanFileInstructionPurpose,
} from '@canopy/desktop-shared/types';
import { sanitizeSystemInstructionText } from '@canopy/desktop-shared/lib/pending-system-instructions';
import {
  getPlanFileSyncService,
  type MaterializedPlanFile,
} from './plan-file-sync';

export interface BuildPlanFileSystemInstructionOptions {
  projectId: string;
  worktreeId: string;
  planId: string;
  /** Defaults to `authored-plan`. */
  purpose?: PlanFileInstructionPurpose;
  /** An older revision on screen (`active-plan` only). */
  viewedRevisionNumber?: number;
  /** Save an edited plan.md as a revision first. Defaults to true. */
  flush?: boolean;
  /** Whether the caller may still write the plan file (CAN-9406). */
  canWrite?: () => boolean;
  /** No instruction when plan.md holds an unsaved edit (CAN-9417). */
  skipEdited?: boolean;
  /** No instruction unless the plan's latest revision is this one (CAN-9449). */
  revisionNumber?: number;
}

/** Collapse embedded newlines and neutralize the reserved instruction delimiter. */
function sanitizePlanTitleForInstruction(title: string): string {
  return sanitizeSystemInstructionText(
    title.replace(/\s*[\r\n]+\s*/g, ' ').trim(),
  );
}

function buildActivePlanInstructionText(
  planId: string,
  materialized: MaterializedPlanFile,
  viewedRevisionNumber: number | undefined,
): string {
  const title = sanitizePlanTitleForInstruction(materialized.title);
  const lines = [
    `The user is working with the tracked plan "${title}" (plan ${planId}), now at revision ${String(materialized.latestRevisionNumber)}. Its latest content is at:`,
    `  ${materialized.filePath}`,
    `If the user asks you to change the plan, edit that file; ${BRAND.displayName} saves each change as a new plan revision when your turn ends. Do not edit it otherwise. Discussing the plan does not by itself ask you to implement it.`,
  ];
  if (
    viewedRevisionNumber !== undefined &&
    viewedRevisionNumber !== materialized.latestRevisionNumber
  ) {
    lines.push(
      `The user was viewing revision ${String(viewedRevisionNumber)}, which is read-only; make any requested change in the file above, which holds revision ${String(materialized.latestRevisionNumber)}.`,
    );
  }
  return lines.join('\n');
}

function buildAuthoredPlanInstructionText(
  materialized: MaterializedPlanFile,
): string {
  return [
    `The implementation plan you previously prepared has been parsed by ${BRAND.displayName} and is now persisted as a markdown file at:`,
    `  ${materialized.filePath}`,
    'For any future reads or updates to that plan, use that file as the source of truth instead of relying on the earlier chat transcript.',
  ].join('\n');
}

/**
 * Build the pending system instruction that points a turn at a tracked
 * plan's materialized `plan.md`, or `null` when the scope has no tracked
 * plans or the plan does not exist. Flushes unless `flush` is false: an edited working copy
 * becomes a new revision first, unless a turn is already running in the
 * plan's scope, in which case the working copy is left for that scope's
 * next check.
 *
 * `authored-plan` (default) is for a plan the agent itself just prepared
 * (Claude ExitPlanMode, Codex plan tracking): id `plan-file-location:<id>`.
 * `active-plan` is for the plan the user has open while chatting, captured
 * with the message rather than derived from any tab state: id
 * `active-plan:<planId>`. Neither purpose writes the plan-explore registry;
 * ordinary chats resolve their own real `(projectId, worktreeId)` scope.
 */
export async function buildPlanFileSystemInstruction(
  options: BuildPlanFileSystemInstructionOptions,
): Promise<PendingSystemInstruction | null> {
  const materialized = await getPlanFileSyncService().materializePlanFile(
    {
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      planId: options.planId,
    },
    {
      flush: options.flush ?? true,
      canWrite: options.canWrite,
      // A plan link's instruction never pairs the saved revision with a
      // plan.md holding a parked edit (CAN-9449): the link stages none.
      skipEdited:
        options.skipEdited ??
        (options.purpose ?? 'authored-plan') === 'authored-plan',
      revisionNumber: options.revisionNumber,
    },
  );
  if (
    !materialized ||
    (options.revisionNumber !== undefined &&
      materialized.latestRevisionNumber !== options.revisionNumber)
  ) {
    return null;
  }

  const purpose: PlanFileInstructionPurpose =
    options.purpose ?? 'authored-plan';
  if (purpose === 'active-plan') {
    return {
      id: `active-plan:${options.planId}`,
      text: buildActivePlanInstructionText(
        options.planId,
        materialized,
        options.viewedRevisionNumber,
      ),
    };
  }

  return {
    id: `plan-file-location:${options.planId}`,
    text: buildAuthoredPlanInstructionText(materialized),
  };
}

/**
 * The instruction this computer builds for another computer's plan link
 * (CAN-9417). It never flushes: a remote link must not save this computer's
 * plan.md edits as a revision, and an edited file keeps its edits. Nor does
 * it point the agent at a plan.md holding such an edit, which isn't the
 * revision an approval runs: that link gets no instruction.
 */
export function buildRemotePlanLinkInstruction(
  options: Omit<
    BuildPlanFileSystemInstructionOptions,
    'flush' | 'purpose' | 'skipEdited'
  >,
): Promise<PendingSystemInstruction | null> {
  return buildPlanFileSystemInstruction({
    ...options,
    flush: false,
    skipEdited: true,
  });
}
