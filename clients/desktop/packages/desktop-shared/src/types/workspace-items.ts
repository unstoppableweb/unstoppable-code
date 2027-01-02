import type { ClipboardAttachmentData } from '../types';

export interface WorkspaceItemIndexEntry {
  id: string;
  filename: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  originWorktreeId?: string;
  originBranchName?: string;
}

export interface WorkspaceNotesIndexFile {
  version: 1;
  items: Record<string, WorkspaceItemIndexEntry>;
}

export interface WorkspacePromptsIndexFile {
  version: 1;
  items: Record<string, WorkspaceItemIndexEntry>;
}

export interface WorkspaceItemOrigin {
  worktreeId: string;
  worktreeName?: string;
  branchName: string;
  worktreeExists: boolean;
}

export interface WorkspaceNoteItem {
  id: string;
  revision?: number;
  title: string;
  absolutePath: string;
  createdAt: string;
  updatedAt: string;
  origin?: WorkspaceItemOrigin;
}

export interface WorkspacePromptItem {
  id: string;
  revision?: number;
  title: string;
  absolutePath: string;
  createdAt: string;
  updatedAt: string;
  origin?: WorkspaceItemOrigin;
}

export interface WorkspaceAttachmentItem {
  filename: string;
  absolutePath: string;
  sizeBytes: number;
  createdAt: string;
}

export interface WorkspaceNotesListRequest {
  projectId: string;
  worktreeId?: string;
}

export interface WorkspaceNoteReadRequest {
  projectId: string;
  worktreeId?: string;
  noteId: string;
}

export interface WorkspaceNoteReadResponse {
  meta: WorkspaceNoteItem;
  content: string;
}

export interface WorkspaceNoteSaveRequest {
  projectId: string;
  noteId?: string;
  expectedRevision?: number;
  title: string;
  content: string;
  originWorktreeId?: string;
}

export interface WorkspaceNoteDeleteRequest {
  projectId: string;
  noteId: string;
  expectedRevision?: number;
}

export interface WorkspacePromptsListRequest {
  projectId: string;
  worktreeId?: string;
}

export interface WorkspacePromptReadRequest {
  projectId: string;
  worktreeId?: string;
  promptId: string;
}

export interface WorkspacePromptReadResponse {
  meta: WorkspacePromptItem;
  content: string;
}

export interface WorkspacePromptReadByPathRequest {
  projectId: string;
  absolutePath: string;
}

export interface WorkspacePromptReadByPathResponse {
  content: string;
}

export interface WorkspacePromptSaveRequest {
  projectId: string;
  promptId?: string;
  expectedRevision?: number;
  title: string;
  content: string;
  originWorktreeId?: string;
}

export interface WorkspacePromptDeleteRequest {
  projectId: string;
  promptId: string;
  expectedRevision?: number;
}

export interface WorkspaceAttachmentsListRequest {
  projectId: string;
  worktreeId: string;
}

export interface WorkspaceAttachmentsImportRequest {
  projectId: string;
  worktreeId: string;
  filePaths: string[];
  clipboardItems?: ClipboardAttachmentData[];
}

export interface WorkspaceAttachmentsImportResponse {
  attachments: WorkspaceAttachmentItem[];
}

export interface WorkspaceAttachmentDeleteRequest {
  projectId: string;
  worktreeId: string;
  filename: string;
  shownPath?: string;
}

export interface DiscardDraftAttachmentsRequest {
  projectId: string;
  chatId: string;
  filenames?: string[];
}

export interface DiscardDraftAttachmentsResponse {
  discarded: string[];
  failed: string[];
}

export type PromotedAttachmentReceipt = Pick<
  WorkspaceAttachmentItem,
  'filename' | 'sizeBytes' | 'createdAt'
>;

export interface RollbackPromotedAttachmentsRequest {
  projectId: string;
  receipts: PromotedAttachmentReceipt[];
  reconcileOnly?: true;
}

export interface RollbackPromotedAttachmentsResponse {
  removed: string[];
  kept: string[];
  verified?: string[];
}

export interface WorkspaceItemsApi {
  listNotes(request: WorkspaceNotesListRequest): Promise<WorkspaceNoteItem[]>;
  readNote(
    request: WorkspaceNoteReadRequest,
  ): Promise<WorkspaceNoteReadResponse>;
  saveNote(request: WorkspaceNoteSaveRequest): Promise<WorkspaceNoteItem>;
  deleteNote(request: WorkspaceNoteDeleteRequest): Promise<void>;
  listPrompts(
    request: WorkspacePromptsListRequest,
  ): Promise<WorkspacePromptItem[]>;
  readPrompt(
    request: WorkspacePromptReadRequest,
  ): Promise<WorkspacePromptReadResponse>;
  readPromptByPath(
    request: WorkspacePromptReadByPathRequest,
  ): Promise<WorkspacePromptReadByPathResponse>;
  savePrompt(request: WorkspacePromptSaveRequest): Promise<WorkspacePromptItem>;
  deletePrompt(request: WorkspacePromptDeleteRequest): Promise<void>;
  listAttachments(
    request: WorkspaceAttachmentsListRequest,
  ): Promise<WorkspaceAttachmentItem[]>;
  importAttachments(
    request: WorkspaceAttachmentsImportRequest,
  ): Promise<WorkspaceAttachmentsImportResponse>;
  deleteAttachment(request: WorkspaceAttachmentDeleteRequest): Promise<void>;
  discardDraftAttachments(
    request: DiscardDraftAttachmentsRequest,
  ): Promise<DiscardDraftAttachmentsResponse>;
  rollbackPromotedAttachments(
    request: RollbackPromotedAttachmentsRequest,
  ): Promise<RollbackPromotedAttachmentsResponse>;
}
