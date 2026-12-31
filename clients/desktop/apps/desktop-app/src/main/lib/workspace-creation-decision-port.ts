import type { SidebarItemsFile } from '@canopy/desktop-shared/types';
import { writeAllSidebarItems } from './sidebar-items';
import {
  workspaceAdditionWriteFor,
  workspaceCreationWriteFor,
} from './worktree-record-decision-apply';
import type {
  WorkspaceAdditionDecision,
  WorkspaceCreationDecision,
} from './worktree-record-decisions';

export async function applyWorkspaceAdditionDecision(
  decision: WorkspaceAdditionDecision,
): Promise<SidebarItemsFile> {
  const write = workspaceAdditionWriteFor(decision);
  return writeAllSidebarItems(write.items, write.options);
}

export async function applyWorkspaceCreationDecision(
  decision: WorkspaceCreationDecision,
  beforeEffects: () => void,
  privateMemory = false,
): Promise<void> {
  const write = workspaceCreationWriteFor(decision);
  const project =
    decision.kind === 'workspace.create.publish'
      ? decision.item
      : decision.workspace;
  beforeEffects();
  await writeAllSidebarItems(
    write.items,
    privateMemory
      ? {
          ...write.options,
          privateMemoryForNewProject: project.id,
        }
      : write.options,
  );
}
