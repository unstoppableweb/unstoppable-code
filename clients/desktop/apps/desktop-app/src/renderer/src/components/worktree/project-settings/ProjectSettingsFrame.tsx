import { useLayoutEffect, type JSX, type ReactNode } from 'react';
import {
  ProjectSettingsWindow,
  type ProjectSettingsWindowProps,
  type WorkspaceKind,
} from '@canopy/ui-shared/components';
export type { ProjectSettingsNavItem } from '@canopy/ui-shared/components';
import { SidebarPageNav } from '@/components/sidebar/SidebarPageNav';
import { useSidebarPageHandoffStore } from '@/stores/sidebarPageHandoffStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { ProjectIcon } from '../../shared/ProjectIcon';

interface ProjectSettingsFrameProps<T extends string> extends Omit<
  ProjectSettingsWindowProps<T>,
  'projectIcon' | 'renderSidebar' | 'projectName'
> {
  readonly projectName: string;
  readonly projectColor?: string;
  readonly repoPath?: string;
  readonly workspaceId?: string;
  readonly kind?: WorkspaceKind;
  readonly temporary?: boolean;
}

export function ProjectSettingsFrame<T extends string>({
  projectName,
  projectColor,
  repoPath,
  workspaceId,
  kind = 'single-repo',
  temporary,
  ...props
}: ProjectSettingsFrameProps<T>): JSX.Element {
  const sidebarWidth = useSidebarStore((state) => state.width);
  const setSidebarWidth = useSidebarStore((state) => state.setWidth);

  useLayoutEffect(() => {
    const handoff = useSidebarPageHandoffStore.getState();
    handoff.setActive(true, { coversMainShell: true });
    return (): void => handoff.setActive(false);
  }, []);

  return (
    <ProjectSettingsWindow
      {...props}
      projectName={projectName}
      projectIcon={
        <ProjectIcon
          kind={kind}
          workspaceId={workspaceId}
          temporary={temporary}
          color={projectColor}
          repoPath={repoPath}
        />
      }
      renderSidebar={(navigation: ReactNode) => (
        <SidebarPageNav
          ariaLabel="Project settings"
          sidebarTestId="project-settings-sidebar"
          backTestId="project-settings-back"
          resizeHandleTestId="project-settings-sidebar-resize-handle"
          scrollViewportTestId="project-settings-nav-scroll-container"
          onBack={props.onClose}
          width={sidebarWidth}
          onResize={setSidebarWidth}
        >
          {navigation}
        </SidebarPageNav>
      )}
    />
  );
}
