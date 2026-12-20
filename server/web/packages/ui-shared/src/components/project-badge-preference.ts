import { useSyncExternalStore } from 'react';
import { isProjectMark, type ProjectMark } from '../icons/AppIcons';
import { WORKSPACE_COLOR_PALETTE } from './workspace-color-palette';

export type ProjectGlyph = 'folder' | ProjectMark;
export interface ProjectAppearance {
  readonly glyph?: ProjectGlyph;
  readonly color?: string;
}

// Local display choices only. Desktop already saves colors in workspace
// metadata. A cloud creation color is a fallback until settings are saved.
const prefix = 'canopy:project-badge:v1:';
const cache = new Map<string, ProjectAppearance | undefined>();
const subscribers = new Set<() => void>();

function read(key: string): ProjectAppearance | undefined {
  if (!cache.has(key)) {
    let choice: ProjectAppearance | undefined;
    try {
      const [glyph, color] = (localStorage.getItem(key) ?? '').split('/');
      if (glyph === 'folder' || isProjectMark(glyph)) {
        choice = {
          glyph,
          color: WORKSPACE_COLOR_PALETTE.find((value) => value === color),
        };
      }
    } catch {
      // Storage can be unavailable in a restricted browser.
    }
    cache.set(key, choice);
  }
  return cache.get(key);
}

function onStorage(event: StorageEvent): void {
  if (event.key === null) cache.clear();
  else if (!cache.delete(event.key)) return;
  subscribers.forEach((notify) => notify());
}

function subscribe(notify: () => void): () => void {
  if (!subscribers.size) window.addEventListener('storage', onStorage);
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) window.removeEventListener('storage', onStorage);
  };
}

// Local project IDs can be reused after deletion.
export function clearProjectAppearance(id: string): void {
  const key = prefix + id;
  try {
    localStorage.removeItem(key);
  } catch {
    // At least forget the previous project's icon in this window.
  }
  cache.set(key, undefined);
  subscribers.forEach((notify) => notify());
}

export function saveProjectAppearance(
  id: string,
  choice: ProjectAppearance,
): void {
  if (!choice.glyph && !choice.color) return;
  const key = prefix + id;
  const glyph = choice.glyph ?? 'folder';
  try {
    localStorage.setItem(key, glyph + '/' + (choice.color ?? ''));
  } catch {
    // Keep the choice in this window for the session.
  }
  cache.set(key, { ...choice, glyph });
  subscribers.forEach((notify) => notify());
}

const noSubscription = (): (() => void) => () => {};

export function useProjectAppearance(
  id?: string,
): ProjectAppearance | undefined {
  return useSyncExternalStore(
    id ? subscribe : noSubscription,
    () => (id ? read(prefix + id) : undefined),
    () => undefined,
  );
}
