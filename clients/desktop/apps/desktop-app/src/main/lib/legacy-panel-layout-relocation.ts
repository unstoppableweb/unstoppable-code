import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { migratePanelLayout } from '@canopy/protocol/panels';
import { isErrnoException } from './type-guards';

/**
 * Legacy tree migrations in Electron main (app-managed workspace moves, Code
 * Review namespace reconciliation) never move, copy, publish or remove a
 * worktree's `panel-layout.json`: core-daemon is its sole writer and deleter
 * (CAN-9905). A layout found in a legacy tree is left where it is and copied
 * into its destination scope through `core.panelLayout.worktree.save`.
 */
export const PANEL_LAYOUT_FILE_NAME = 'panel-layout.json';

export function isPanelLayoutFileName(name: string): boolean {
  return name.toLowerCase() === PANEL_LAYOUT_FILE_NAME;
}

/** A `worktree-data/<key>/panel-layout.json` path, relative to a workspace root. */
export function isWorktreePanelLayoutPath(relativePath: string): boolean {
  const parts = relativePath.split(/[\\/]/);
  return (
    parts.length === 3 &&
    parts[0] === 'worktree-data' &&
    isPanelLayoutFileName(parts[2] ?? '')
  );
}

/**
 * Whether `path` (a directory, or a file) holds a `panel-layout.json` within
 * `depth` levels. Links are not followed. An unreadable directory answers
 * true, so a caller that must not move layouts keeps it in place.
 */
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

/**
 * A copy without legacy unbound Browser placeholders, which the validator
 * rejects. Binding them needs the renderer's browser state, which main does
 * not read; the renderer rebinds every preserved browser session with no
 * panel into the restored grid, so dropping the placeholder keeps the rest
 * of the user's grid instead of stranding the whole file.
 */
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
  /** The daemon saved it into the destination scope. */
  | 'migrated'
  /** The destination already has a layout, so it wins. */
  | 'destination-present'
  /** The legacy file is not a regular readable layout the daemon accepts. */
  | 'unusable';

/**
 * Copies one legacy `panel-layout.json` into `(projectId, worktreeId)`
 * through core-daemon when that scope has no layout yet. Never writes, moves
 * or removes the legacy file. Rejects when the daemon could not answer, so
 * the caller keeps its migration pending and retries on a later launch.
 */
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
