import { createContext } from 'react';
import type { useSortable } from '@dnd-kit/sortable';
import type { SidebarDragFrameStore } from './sidebar-drag';

/**
 * The dnd-kit sortable state a wrapper shares with the handles and header
 * copies rendered beneath it (through portals too). Lives apart from the
 * sortable wrapper so the sections can read it without importing the
 * component that imports them.
 */
export interface SortableHandleState {
  readonly attributes: ReturnType<typeof useSortable>['attributes'];
  readonly listeners: ReturnType<typeof useSortable>['listeners'];
  /** This item is the active drag source. */
  readonly isDragging: boolean;
}

export const WorkspaceSortableStateContext =
  createContext<SortableHandleState | null>(null);
export const WorktreeSortableStateContext =
  createContext<SortableHandleState | null>(null);

/**
 * Where a project drag would land, frame by frame: the project under the
 * pointer and the edge of it the dragged project would take. Provided by the
 * sortable list as a store, so only the line inside that project re-renders.
 */
export const WorkspaceDropIndicatorContext =
  createContext<SidebarDragFrameStore | null>(null);
