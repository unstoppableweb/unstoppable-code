import type { WorkspaceContext } from '@canopy/desktop-shared/types';
import {
  organizationProjectsAvailable,
  useCanopyOrgProjectsEnabled,
} from '@/hooks/useCanopyOrgProjectsEnabled';
import {
  useWorkspaceContext,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';

export function useSidebarScopingContext(): WorkspaceContext | undefined {
  const enabled = useCanopyOrgProjectsEnabled();
  const context = useWorkspaceContext();
  const hydrated = useWorkspaceContextStore((state) => state.hydrated);
  return enabled && hydrated ? context : undefined;
}

export function getSidebarScopingContext(): WorkspaceContext | undefined {
  const enabled = organizationProjectsAvailable();
  const { state, hydrated } = useWorkspaceContextStore.getState();
  return enabled && hydrated ? state.context : undefined;
}
