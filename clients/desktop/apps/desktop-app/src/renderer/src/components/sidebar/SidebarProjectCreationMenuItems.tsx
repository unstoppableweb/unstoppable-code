import type { JSX } from 'react';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import {
  ActionMenuRowStyle,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
} from '@canopy/ui-shared/components';
import {
  MultiRepoIcon,
  RepoIcon,
  TemporaryMultiRepoIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useNavigationStore } from '@/stores/navigationStore';
import { useOrgProjectCreationEligibility } from '../worktree/useOrgProjectCreationEligibility';
import { canCombineProject } from '../worktree/projectRepositories';

export function SidebarProjectCreationMenuItems({
  organizationId,
  projects,
  closeMenu,
}: {
  readonly organizationId: string | null;
  readonly projects: readonly SidebarItem[];
  readonly closeMenu: () => void;
}): JSX.Element | null {
  const { orgCodeAvailable } = useOrgProjectCreationEligibility(organizationId);
  if (organizationId !== null && !orgCodeAvailable) return null;
  const open = (
    initialProjectType: 'single-repo' | 'multi-repo' | 'combine',
  ): void => {
    closeMenu();
    useNavigationStore.getState().openAddWorkspaceModal({ initialProjectType });
  };
  return (
    <ActionMenuRowStyle>
      <MenuItem
        data-testid="add-workspace-single-repo"
        onClick={() => open('single-repo')}
      >
        <MenuItemIcon>
          <RepoIcon />
        </MenuItemIcon>
        <span className="truncate">New Git project…</span>
      </MenuItem>
      <MenuItem
        data-testid="add-workspace-multi-repo"
        onClick={() => open('multi-repo')}
      >
        <MenuItemIcon>
          <MultiRepoIcon />
        </MenuItemIcon>
        <span className="truncate">New multi-repo project…</span>
      </MenuItem>
      {organizationId === null &&
        projects.filter(canCombineProject).length > 1 && (
          <MenuItem
            data-testid="add-workspace-combine"
            onClick={() => open('combine')}
          >
            <MenuItemIcon>
              <TemporaryMultiRepoIcon />
            </MenuItemIcon>
            <span className="truncate">Combine projects…</span>
          </MenuItem>
        )}
      <MenuDivider />
    </ActionMenuRowStyle>
  );
}
