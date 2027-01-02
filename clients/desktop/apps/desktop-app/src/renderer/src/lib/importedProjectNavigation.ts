import {
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { getSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import { navigateAfterRepositoryWorkspaceCreated } from '@/lib/postWorkspaceCreateNavigation';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';

export interface ProjectImportSubmission {
  readonly sidebarContext: WorkspaceContext | undefined;
  readonly accountEpoch: number;
  readonly revision: number;
  readonly contextKey: string;
}

export function captureProjectImportSubmission(): ProjectImportSubmission {
  const state = useWorkspaceContextStore.getState();
  return {
    sidebarContext: getSidebarScopingContext(),
    accountEpoch: state.accountEpoch,
    revision: state.state.revision,
    contextKey: serializeWorkspaceContext(state.state.context),
  };
}

export async function openImportedProject(
  submission: ProjectImportSubmission,
  workspaceId: string,
  stillWanted: () => boolean = (): boolean => true,
): Promise<void> {
  const current = useWorkspaceContextStore.getState();
  const stillCurrent =
    current.accountEpoch === submission.accountEpoch &&
    current.state.revision === submission.revision &&
    serializeWorkspaceContext(current.state.context) === submission.contextKey;
  if (!stillCurrent) return;
  if (submission.sidebarContext?.kind === 'organization') {
    await current.setContext({ kind: 'personal' });
  }
  if (!stillWanted()) return;
  navigateAfterRepositoryWorkspaceCreated(workspaceId);
}
