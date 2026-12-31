import type {
  WorkspaceMetadataPatch as CoreWorkspaceMetadataPatch,
  WorkspaceMetadataUpdateRequest as CoreWorkspaceMetadataUpdateRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';
import type { ActivitySectionId } from '@canopy/desktop-shared/types';

/*
 * The desktop's typed workspace metadata requests (CAN-3807). Every rename,
 * recolor, pin, collapse, sort mode, activity section order, Always show and
 * start page change, and every workspace move, is decided only by the
 * daemon's hosted `core.workspace.update` and `core.workspace.reorder`
 * (CAN-9912 C1): main sends them through `daemon-workspace-metadata-route.ts`
 * and keeps no in-process decider for them.
 */

export { WorkspaceMetadataRefusedError } from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';

export type WorkspaceMetadataPatch =
  CoreWorkspaceMetadataPatch<ActivitySectionId>;
export type WorkspaceMetadataUpdateRequest =
  CoreWorkspaceMetadataUpdateRequest<ActivitySectionId>;
