import type {
  FileContentRequest,
  FileContentResponse,
  FileIndexRequest,
  FileIndexResponse,
  FileTreeDirectoryRequest,
  FileTreeDirectoryResponse,
  FileTreeMutationRequest,
  FileTreeMutationResponse,
  FileTreeRootsRequest,
  FileTreeRootsResponse,
} from '@canopy/desktop-shared/types';
import type { ScopedFileOperations } from '@canopy/ipc-canopy-client';
import { isWebCoreScope } from '../chat-authority';
import { createWebCoreFileOperations } from './web-core-file-operations';
import { createWebCoreFileSource } from './web-core-file-source';

export interface WorkspaceFileSource {
  readonly onThisComputer: boolean;
  getFileIndex(request: FileIndexRequest): Promise<FileIndexResponse>;
  getFileTreeRoots(
    request: FileTreeRootsRequest,
  ): Promise<FileTreeRootsResponse>;
  getFileTreeDirectory(
    request: FileTreeDirectoryRequest,
  ): Promise<FileTreeDirectoryResponse>;
  mutateFileTree(
    request: FileTreeMutationRequest,
  ): Promise<FileTreeMutationResponse>;
  readFileContent(request: FileContentRequest): Promise<FileContentResponse>;
}

export const localWorkspaceFileSource: WorkspaceFileSource = {
  onThisComputer: true,
  getFileIndex: (request) => window.api.getFileIndex(request),
  getFileTreeRoots: (request) => window.api.getFileTreeRoots(request),
  getFileTreeDirectory: (request) => window.api.getFileTreeDirectory(request),
  mutateFileTree: (request) => window.api.mutateFileTree(request),
  readFileContent: (request) => window.api.readFileContent(request),
};

let webCoreFileSource: WorkspaceFileSource | null = null;

export function workspaceFileSourceFor(
  worktreeId: string,
): WorkspaceFileSource {
  if (!isWebCoreScope(worktreeId)) return localWorkspaceFileSource;
  webCoreFileSource ??= createWebCoreFileSource(window.canopyCore);
  return webCoreFileSource;
}

let webCoreFileOperations: ScopedFileOperations | null = null;

export function scopedFileOperationsFor(
  worktreeId: string,
): ScopedFileOperations | undefined {
  if (!isWebCoreScope(worktreeId)) return undefined;
  webCoreFileOperations ??= createWebCoreFileOperations(window.canopyCore);
  return webCoreFileOperations;
}
