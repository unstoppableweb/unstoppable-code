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
