import { useShallow } from 'zustand/shallow';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { useHomeComposerStore } from '@/stores/homeComposerStore';
import { useProjectsStore } from '@/stores/projectsStore';
import type { HomeLinkTargetState } from './homeLinkTarget';
import { isHomeCloudTarget } from './homeScope';

export type HomeLinkProjectPreview =
  | { kind: 'existing-project'; workspaceId: string }
  | { kind: 'create-project'; repositoryLabel: string };

export interface HomeLinkProjectPreviewInput {
  mode: string;
  linkTarget: HomeLinkTargetState;
  workspaceId: string | null;
  workspaceSelectionExplicit: boolean;
  projects: readonly SidebarItem[];
}

export function homeLinkProjectPreview({
  mode,
  linkTarget,
  workspaceId,
  workspaceSelectionExplicit,
  projects,
}: HomeLinkProjectPreviewInput): HomeLinkProjectPreview | null {
  if (mode !== 'chat' || isHomeCloudTarget(workspaceId)) return null;
  const selected = projects.find((project) => project.id === workspaceId);
  if (
    workspaceSelectionExplicit &&
    selected !== undefined &&
    selected.type !== 'cowork'
  ) {
    return null;
  }
  const plan =
    linkTarget.status === 'ready' || linkTarget.status === 'submitting'
      ? linkTarget.plan
      : linkTarget.status === 'resolving'
        ? linkTarget.previousPlan
        : undefined;
  if (!plan) return null;
  if (plan.kind === 'create-project') {
    return {
      kind: 'create-project',
      repositoryLabel: `${plan.repository.owner}/${plan.repository.repo}`,
    };
  }
  return plan.workspaceId === workspaceId
    ? null
    : { kind: 'existing-project', workspaceId: plan.workspaceId };
}

export function useHomeLinkProjectPreview(): HomeLinkProjectPreview | null {
  const projects = useProjectsStore((s) => s.projects);
  return useHomeComposerStore(
    useShallow((s) =>
      homeLinkProjectPreview({
        mode: s.mode,
        linkTarget: s.linkTarget,
        workspaceId: s.workspaceId,
        workspaceSelectionExplicit: s.workspaceSelectionExplicit,
        projects,
      }),
    ),
  );
}
