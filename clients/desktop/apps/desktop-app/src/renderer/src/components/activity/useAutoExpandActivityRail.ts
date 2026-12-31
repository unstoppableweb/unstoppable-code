import { useEffect } from 'react';
import {
  isActivitySectionVisibleForWorkspaceType,
  isWorkActivitySection,
} from '@canopy/app-state';
import type {
  ActivitySectionId,
  ActivitySurface,
} from '@canopy/desktop-shared/types';
import { usePanelPlacement } from '@/lib/panels/panel-placement-context';
import { expandActivityRailFromContent } from '@/lib/panels/persistence-bridge';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';

export interface AutoExpandActivityRailOptions {
  readonly surface: ActivitySurface;
  readonly sectionHasContent: Partial<Record<ActivitySectionId, boolean>>;
}

export function hasWorkActivityContent(
  sectionHasContent: Partial<Record<ActivitySectionId, boolean>>,
  surface: ActivitySurface,
): boolean {
  const workspaceType = surface === 'cowork' ? 'cowork' : undefined;
  for (const [sectionId, hasContent] of Object.entries(sectionHasContent)) {
    if (hasContent !== true) continue;
    if (!isWorkActivitySection(sectionId, workspaceType)) continue;
    if (!isActivitySectionVisibleForWorkspaceType(sectionId, workspaceType)) {
      continue;
    }
    return true;
  }
  return false;
}

export function useAutoExpandActivityRail({
  surface,
  sectionHasContent,
}: AutoExpandActivityRailOptions): void {
  const placement = usePanelPlacement();
  const layoutKey = placement?.layoutKey ?? null;
  const groupId = placement?.groupId ?? null;
  const revision = usePanelLayoutStore((state) =>
    layoutKey === null ? null : (state.layouts[layoutKey]?.revision ?? null),
  );
  const hasWorkContent = hasWorkActivityContent(sectionHasContent, surface);

  useEffect(() => {
    if (surface === 'cowork') return;
    if (!hasWorkContent) return;
    if (layoutKey === null || groupId === null || revision === null) return;
    expandActivityRailFromContent(layoutKey, groupId);
  }, [surface, hasWorkContent, layoutKey, groupId, revision]);
}
