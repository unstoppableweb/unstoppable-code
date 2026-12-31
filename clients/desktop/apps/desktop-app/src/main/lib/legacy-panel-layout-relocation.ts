import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { migratePanelLayout } from '@canopy/protocol/panels';
import { isErrnoException } from './type-guards';

export const PANEL_LAYOUT_FILE_NAME = 'panel-layout.json';

export function isPanelLayoutFileName(name: string): boolean {
  return name.toLowerCase() === PANEL_LAYOUT_FILE_NAME;
}

export function isWorktreePanelLayoutPath(relativePath: string): boolean {
  const parts = relativePath.split(/[\\/]/);
  return (
    parts.length === 3 &&
    parts[0] === 'worktree-data' &&
    isPanelLayoutFileName(parts[2] ?? '')
  );
}

export async function treeHoldsPanelLayout(
  path: string,
  depth = 3,
): Promise<boolean> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    return !(isErrnoException(error) && error.code === 'ENOENT');
  }
  if (!info.isDirectory()) return false;
  let names: string[];
  try {
    names = await readdir(path);
  } catch {
    return true;
  }
  for (const name of names) {
    if (isPanelLayoutFileName(name)) return true;
    if (depth > 1 && (await treeHoldsPanelLayout(join(path, name), depth - 1)))
      return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnboundBrowserPanel(panel: unknown): boolean {
  if (!isRecord(panel) || panel.kind !== 'browser') return false;
  const instance = panel.instance;
  return !(
    isRecord(instance) &&
    typeof instance.browserId === 'string' &&
    instance.browserId.length > 0
  );
}

function withoutUnboundBrowserPlaceholders(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutUnboundBrowserPlaceholders);
  if (!isRecord(node)) return node;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node))
    copy[key] = withoutUnboundBrowserPlaceholders(value);
  if (copy.type === 'leaf' && Array.isArray(copy.panels)) {
    const panels = copy.panels.filter((panel) => !isUnboundBrowserPanel(panel));
    copy.panels = panels;
    const active = copy.activePanelId;
    if (
      typeof active === 'string' &&
      !panels.some((panel) => isRecord(panel) && panel.panelId === active)
    ) {
      const first = panels.find(isRecord);
      copy.activePanelId =
        first !== undefined && typeof first.panelId === 'string'
          ? first.panelId
          : null;
    }
  }
  return copy;
}

export type LegacyPanelLayoutRelocation =
  | 'migrated'
  | 'destination-present'
  | 'unusable';

export async function relocateLegacyPanelLayoutThroughDaemon(
  legacyFilePath: string,
  projectId: string,
  worktreeId: string,
): Promise<LegacyPanelLayoutRelocation> {
  let raw: unknown;
  try {
    const info = await lstat(legacyFilePath);
    if (!info.isFile()) return 'unusable';
    raw = JSON.parse(await readFile(legacyFilePath, 'utf8'));
  } catch {
    return 'unusable';
  }
  const layout =
    migratePanelLayout(raw) ??
    migratePanelLayout(withoutUnboundBrowserPlaceholders(raw));
  if (layout === null) return 'unusable';
  const { panelLayoutPersistenceStore } = await import('../panels/persistence');
  const current = await panelLayoutPersistenceStore.loadWorktreeLayoutWithState(
    projectId,
    worktreeId,
  );
  if (current.fileState !== 'absent') return 'destination-present';
  try {
    await panelLayoutPersistenceStore.saveWorktreeLayout(
      projectId,
      worktreeId,
      layout,
      true,
    );
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      (error.payload.code === 'core.panelLayout.invalidLayout' ||
        error.payload.kind === 'invalid_argument')
    )
      return 'unusable';
    throw error;
  }
  return 'migrated';
}
