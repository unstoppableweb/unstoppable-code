import type { SerializablePanelLayoutFile } from '@canopy/protocol/panels';
import {
  isWorkspaceLayoutMode,
  type WorkspaceLayoutMode,
} from '@canopy/protocol/preferences';

export {
  WORKSPACE_LAYOUT_MODES,
  isWorkspaceLayoutMode,
} from '@canopy/protocol/preferences';
export type { WorkspaceLayoutMode } from '@canopy/protocol/preferences';

export interface PanelLayoutModeFileV1 {
  version: 1;
  mode: WorkspaceLayoutMode;
}

export function isPanelLayoutModeFileV1(
  value: unknown,
): value is PanelLayoutModeFileV1 {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'mode' in value &&
    isWorkspaceLayoutMode(value.mode)
  );
}

export interface LoadWorktreeModeRequest {
  projectId: string;
  worktreeId: string;
}

export interface LoadWorktreeModeResponse {
  mode: WorkspaceLayoutMode | null;
}

export interface SaveWorktreeModeRequest {
  projectId: string;
  worktreeId: string;
  mode: WorkspaceLayoutMode;
}

export type SaveWorktreeModeResponse = void;

export interface LoadWorktreePanelLayoutRequest {
  projectId: string;
  worktreeId: string;
}

export interface LoadWorktreePanelLayoutResponse {
  layout: unknown;
  fileState?: 'absent' | 'present' | 'corrupt';
}

export interface SaveWorktreePanelLayoutRequest {
  projectId: string;
  worktreeId: string;
  layout: SerializablePanelLayoutFile;
  hasUserChanges?: boolean;
}

export interface DeleteWorktreePanelLayoutRequest {
  projectId: string;
  worktreeId: string;
}

export const PANEL_LAYOUT_SURFACES = ['code', 'cowork'] as const;
export type PanelLayoutSurface = (typeof PANEL_LAYOUT_SURFACES)[number];

export function isPanelLayoutSurface(
  value: unknown,
): value is PanelLayoutSurface {
  return value === 'code' || value === 'cowork';
}

export interface SaveDefaultPanelLayoutRequest {
  surface: PanelLayoutSurface;
  layout: SerializablePanelLayoutFile;
}

export interface LoadDefaultPanelLayoutRequest {
  surface: PanelLayoutSurface;
}

export interface LoadDefaultPanelLayoutResponse {
  layout: SerializablePanelLayoutFile | null;
}

export interface PanelLayoutApi {
  loadWorktreeLayout(
    request: LoadWorktreePanelLayoutRequest,
  ): Promise<LoadWorktreePanelLayoutResponse>;
  saveWorktreeLayout(request: SaveWorktreePanelLayoutRequest): Promise<void>;
  deleteWorktreeLayout(
    request: DeleteWorktreePanelLayoutRequest,
  ): Promise<void>;
  loadWorktreeMode(
    request: LoadWorktreeModeRequest,
  ): Promise<LoadWorktreeModeResponse>;
  saveWorktreeMode(
    request: SaveWorktreeModeRequest,
  ): Promise<SaveWorktreeModeResponse>;
  saveDefaultLayout(request: SaveDefaultPanelLayoutRequest): Promise<void>;
  loadDefaultLayout(
    request: LoadDefaultPanelLayoutRequest,
  ): Promise<LoadDefaultPanelLayoutResponse>;
}
