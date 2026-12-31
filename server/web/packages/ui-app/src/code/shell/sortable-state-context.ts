import { createContext } from 'react';
import type { useSortable } from '@dnd-kit/sortable';
import type { SidebarDragFrameStore } from './sidebar-drag';

export interface SortableHandleState {
  readonly attributes: ReturnType<typeof useSortable>['attributes'];
  readonly listeners: ReturnType<typeof useSortable>['listeners'];
  readonly isDragging: boolean;
}

export const WorkspaceSortableStateContext =
  createContext<SortableHandleState | null>(null);
export const WorktreeSortableStateContext =
  createContext<SortableHandleState | null>(null);

export const WorkspaceDropIndicatorContext =
  createContext<SidebarDragFrameStore | null>(null);
