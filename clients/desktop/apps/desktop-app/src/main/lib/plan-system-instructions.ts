import type {
  PendingSystemInstruction,
  PlanFileInstructionPurpose,
} from '@canopy/desktop-shared/types';
import { preparePlanFileSystemInstructionOnDaemon } from './daemon-plan-file-sync-route';

export interface BuildPlanFileSystemInstructionOptions {
  projectId: string;
  worktreeId: string;
  planId: string;
  purpose?: PlanFileInstructionPurpose;
  viewedRevisionNumber?: number;
  flush?: boolean;
  canWrite?: () => boolean;
  skipEdited?: boolean;
  revisionNumber?: number;
}

export async function buildPlanFileSystemInstruction(
  options: BuildPlanFileSystemInstructionOptions,
): Promise<PendingSystemInstruction | null> {
  return preparePlanFileSystemInstructionOnDaemon(options);
}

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
