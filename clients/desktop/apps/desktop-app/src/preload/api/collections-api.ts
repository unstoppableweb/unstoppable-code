import type { ShareOperationResult } from '@canopy/protocol/sharing';
import { ipcRenderer } from '../ipc-router';
import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import type {
  CollectionConfig,
  AnalyzeCollectionCapabilityPackageRequest,
  CommitCollectionCapabilityPackageRequest,
  CollectionIndexEntry,
  CollectionsAPI,
  CreateSharedCollectionRequest,
  DeleteSharedCollectionRequest,
  InstallCollectionCapabilityPackageRequest,
  InstallCollectionCapabilityPackageResult,
  ListSharedCollectionsRequest,
  ListSharedCollectionsResponse,
  SharedCollectionDetail,
  UpdateSharedCollectionRequest,
} from '@canopy/desktop-shared/types/collections';
import type { PipelinePackageAnalysisSummary } from '@canopy/execution-engine/types/pipeline';
import type { PipelinePackageRef } from '@canopy/protocol/pipelines';

export type { CollectionsAPI };

export function createCollectionsAPI(): CollectionsAPI {
  return {
    loadIndex: (): Promise<CollectionIndexEntry[]> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.LOAD_INDEX),
    loadCollection: (id: string): Promise<CollectionConfig | null> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.LOAD_COLLECTION, id),
    saveCollection: (
      collection: Partial<CollectionConfig> & { name: string },
    ): Promise<CollectionConfig> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.SAVE_COLLECTION, collection),
    deleteCollection: (id: string): Promise<void> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.DELETE_COLLECTION, id),

    duplicateCollection: (request) =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.DUPLICATE_COLLECTION, request),
    applySharedUpdate: (request) =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.APPLY_SHARED_UPDATE, request),

    listShared: (
      request: ListSharedCollectionsRequest,
    ): Promise<ListSharedCollectionsResponse> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.SHARED_LIST, request),
    getShared: (collectionId: string): Promise<SharedCollectionDetail> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.SHARED_GET, collectionId),
    createShared: (
      request: CreateSharedCollectionRequest,
    ): Promise<ShareOperationResult<SharedCollectionDetail>> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.SHARED_CREATE, request),
    updateShared: (
      request: UpdateSharedCollectionRequest,
    ): Promise<ShareOperationResult<SharedCollectionDetail>> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.SHARED_UPDATE, request),
    deleteShared: (request: DeleteSharedCollectionRequest): Promise<void> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.SHARED_DELETE, request),
    publishPublicShare: (collectionId: string) =>
      ipcRenderer.invoke(
        COLLECTIONS_CHANNELS.SHARED_PUBLIC_PUBLISH,
        collectionId,
      ),
    revokePublicShare: (collectionId: string): Promise<void> =>
      ipcRenderer.invoke(
        COLLECTIONS_CHANNELS.SHARED_PUBLIC_REVOKE,
        collectionId,
      ),
    analyzeCapabilityPackage: (
      request: AnalyzeCollectionCapabilityPackageRequest,
    ): Promise<PipelinePackageAnalysisSummary> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.PACKAGE_ANALYZE, request),
    cancelCapabilityPackageAnalysis: (analysisId: string): Promise<void> =>
      ipcRenderer.invoke(
        COLLECTIONS_CHANNELS.PACKAGE_CANCEL_ANALYSIS,
        analysisId,
      ),
    commitCapabilityPackage: (
      request: CommitCollectionCapabilityPackageRequest,
    ): Promise<
      ShareOperationResult<{
        capabilityPackage: PipelinePackageRef;
        committedPackageUploadId: string;
      }>
    > => ipcRenderer.invoke(COLLECTIONS_CHANNELS.PACKAGE_COMMIT, request),
    installCapabilityPackage: (
      request: InstallCollectionCapabilityPackageRequest,
    ): Promise<InstallCollectionCapabilityPackageResult> =>
      ipcRenderer.invoke(COLLECTIONS_CHANNELS.PACKAGE_INSTALL, request),
  };
}
