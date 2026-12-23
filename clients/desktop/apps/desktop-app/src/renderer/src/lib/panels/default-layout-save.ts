/**
 * Captures the worktree's current layout and persists it as the default
 * template for its surface (code worktrees vs cowork workspaces keep
 * independent defaults).
 */
import type { SerializablePanelLayoutFile } from '@canopy/protocol';
import {
  createNamedPanelLayouts,
  type NamedPanelLayouts,
} from '@canopy/ui-app/panel-layout-store';
import { usePanelLayoutStore } from '@/stores/panelLayoutStore';
import {
  templateHasChatHost,
  templatizeLayoutForDefault,
} from './default-layout-template';
import { panelSurfaceForWorktreeKey } from './panel-surface';
import { withoutEphemeralPanels } from './ephemeral-panels';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';

export function namedLayoutsFor(worktreeKey: string): NamedPanelLayouts {
  return createNamedPanelLayouts(
    'canopy:named-panel-layouts:v1:' + panelSurfaceForWorktreeKey(worktreeKey),
    () => window.localStorage,
    worktreeKey,
  );
}

// Both kinds of save use the same portable, worktree-independent template.
export function captureLayoutTemplate(
  worktreeKey: string,
): SerializablePanelLayoutFile | null {
  if (getWorkspaceLayoutMode(worktreeKey) !== 'advanced') {
    return null;
  }
  const file = usePanelLayoutStore.getState().serializeLayout(worktreeKey);
  if (file === null) {
    return null;
  }
  // New tabs are never written (older builds reject the kind).
  const template = templatizeLayoutForDefault(withoutEphemeralPanels(file));
  return templateHasChatHost(template) ? template : null;
}

export async function saveCurrentLayoutAsDefault(
  worktreeKey: string,
): Promise<boolean> {
  const template = captureLayoutTemplate(worktreeKey);
  if (!template) return false;
  return saveLayoutTemplateAsDefault(worktreeKey, template);
}

export async function saveLayoutTemplateAsDefault(
  worktreeKey: string,
  template: SerializablePanelLayoutFile,
): Promise<boolean> {
  try {
    await window.api.panelLayout.saveDefaultLayout({
      surface: panelSurfaceForWorktreeKey(worktreeKey),
      layout: template,
    });
    return true;
  } catch {
    return false;
  }
}
