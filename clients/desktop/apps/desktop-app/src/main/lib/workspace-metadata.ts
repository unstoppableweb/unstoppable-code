import type {
  WorkspaceMetadataPatch as CoreWorkspaceMetadataPatch,
  WorkspaceMetadataUpdateRequest as CoreWorkspaceMetadataUpdateRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';
import type { ActivitySectionId } from '@canopy/desktop-shared/types';

export { WorkspaceMetadataRefusedError } from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';

export type WorkspaceMetadataPatch =
  CoreWorkspaceMetadataPatch<ActivitySectionId>;
export type WorkspaceMetadataUpdateRequest =
  CoreWorkspaceMetadataUpdateRequest<ActivitySectionId>;
