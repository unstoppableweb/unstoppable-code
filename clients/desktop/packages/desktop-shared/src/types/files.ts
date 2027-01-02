import type { FileWatchUnavailableReason } from '../lib/file-watch-unavailable';
import type { ReviewAnnotation, ReviewCommentThread } from './code-review';
import type { ShowFilesWorkspaceTarget } from '@canopy/agent-transcript/chat-state/types';

export interface FileIndexEntry {
  relativePath: string;
  filename: string;
  absolutePath: string;
  isIgnored: boolean;
}

export interface FileIndexRequest {
  projectId: string;
  worktreeId: string;
  purpose?: 'mentions' | 'file-explorer';
}

export interface FileTreeEntry {
  name: string;
  relativePath: string;
  absolutePath: string;
  kind: 'file' | 'directory';
  isIgnored: boolean;
  isIndexExcluded: boolean;
  isSymlink: boolean;
  hasChildren: boolean;
}

export interface FileTreeRootsRequest {
  projectId: string;
  worktreeId: string;
}

export interface FileTreeDirectoryRequest {
  projectId: string;
  worktreeId: string;
  repoId: string;
  relativeDir: string;
}

export interface FileTreeDirectoryResponse {
  entries: FileTreeEntry[];
  ignoreStateUnknown?: boolean;
}

export interface FileTreeItemReference {
  repoId: string;
  relativePath: string;
}

export type FileTreeMutationRequest =
  | (FileTreeRootsRequest & {
      operation: 'create-file' | 'create-directory';
      target: FileTreeItemReference;
    })
  | (FileTreeRootsRequest & {
      operation: 'move' | 'copy';
      source: FileTreeItemReference;
      target: FileTreeItemReference;
      conflict?: 'error' | 'increment';
    })
  | (FileTreeRootsRequest & {
      operation: 'delete';
      target: FileTreeItemReference;
      useTrash?: boolean;
    });

export interface FileTreeMutationResponse {
  operation: FileTreeMutationRequest['operation'];
  source?: FileTreeItemReference;
  target?: FileTreeItemReference;
}

export interface FileTreeChangeEvent extends FileTreeRootsRequest {
  changeCount: number;
  watchUnavailable?: FileWatchUnavailableReason;
}

export interface FileReferenceResolveRequest {
  projectId: string;
  worktreeId: string;
  baseFilePath: string;
  href: string;
  mode?: 'markdown' | 'transcript';
}

export interface FileReferenceCanonicalLink {
  fileRootId: string;
  relativePath: string;
  name: string;
  kind: 'file' | 'directory';
}

export type FileReferenceResolveResponse = {
  absolutePath: string;
  filename: string;
  kind: 'file' | 'directory';
  canonical?: FileReferenceCanonicalLink;
} | null;

export interface FileAnnotationDocument {
  filePath: string;
  revision?: number;
  annotations: ReviewAnnotation[];
  commentThreads: ReviewCommentThread[];
}

export interface FileAnnotationsState {
  version: 1;
  files: FileAnnotationDocument[];
}

export interface FileAnnotationsScopeRequest {
  projectId: string;
  worktreeId: string;
}

export interface FileAnnotationsGetRequest extends FileAnnotationsScopeRequest {
  filePath: string;
}

export interface FileAnnotationsSaveRequest extends FileAnnotationsScopeRequest {
  document: FileAnnotationDocument;
  baseCommentThreadIds: string[];
  expectedRevision?: number;
}

export interface FileAnnotationsSaveAnswer extends FileAnnotationDocument {
  outcome?: 'unknown';
}

export interface FileAnnotationsAppendRequest extends FileAnnotationsScopeRequest {
  filePath: string;
  annotations: ReviewAnnotation[];
  commentThreads: ReviewCommentThread[];
}

export interface FileAnnotationsDismissRequest extends FileAnnotationsScopeRequest {
  filePath: string;
  annotationId: string;
}

export interface FileAnnotationsUpdatedEvent extends FileAnnotationsScopeRequest {
  document: FileAnnotationDocument;
}

export interface FileAnnotationsApi {
  get(request: FileAnnotationsGetRequest): Promise<FileAnnotationDocument>;
  save(request: FileAnnotationsSaveRequest): Promise<FileAnnotationsSaveAnswer>;
  append(
    request: FileAnnotationsAppendRequest,
  ): Promise<FileAnnotationDocument>;
  dismiss(
    request: FileAnnotationsDismissRequest,
  ): Promise<FileAnnotationDocument>;
  onUpdated(callback: (event: FileAnnotationsUpdatedEvent) => void): () => void;
}

export interface FilePreviewRequest {
  absolutePath: string;
  workflowAttachment?: never;
  videoFrame?: boolean;
}

export interface FilePreviewResponse {
  kind: 'image' | 'text' | 'markdown' | 'html' | 'unsupported';
  content: string;
  filename: string;
  sizeBytes: number;
  truncated: boolean;
  modifiedAtMs: number;
}

export interface FileDocumentBytesRequest {
  absolutePath: string;
  workspaceTarget: ShowFilesWorkspaceTarget;
  workflowArchiveAttachment?: { chatId: string; messageId: string };
}

export type FileDocumentBytesResponse =
  | {
      status: 'ready';
      bytes: Uint8Array;
      filename: string;
      sizeBytes: number;
      modifiedAtMs: number;
    }
  | { status: 'too-large'; maxBytes: number; sizeBytes: number }
  | { status: 'missing' };

export interface FileContentRequest {
  absolutePath: string;
  allowedRoot?: 'codex-generated-images';
  workspaceTarget?: ShowFilesWorkspaceTarget;
  file?: FileContentReadIdentity;
}

export interface FileContentReadIdentity {
  fileRootId: string;
  relativePath: string;
}

export interface FileContentCanonicalRead {
  fileRootId: string;
  relativePath: string;
  name: string;
  contentKind: 'text' | 'markdown' | 'html' | 'image' | 'unsupported';
  mediaType?: string;
  sizeBytes: number;
  returnedBytes: number;
  truncated: boolean;
  modifiedAt: string;
  version: string;
}

export interface FileContentResponse {
  kind: 'image' | 'text' | 'markdown' | 'html' | 'unsupported' | 'missing';
  content: string;
  filename: string;
  sizeBytes: number;
  truncated: boolean;
  modifiedAtMs: number;
  canonical?: FileContentCanonicalRead;
}
