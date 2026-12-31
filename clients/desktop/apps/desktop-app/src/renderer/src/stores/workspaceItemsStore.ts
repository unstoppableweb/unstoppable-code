import { create } from 'zustand';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import type {
  ClipboardAttachmentData,
  WorkspaceAttachmentItem,
  WorkspaceNoteDeleteRequest,
  WorkspaceNoteItem,
  WorkspacePromptDeleteRequest,
  WorkspacePromptItem,
} from '@canopy/desktop-shared/types';

const askedAttachmentListings = new Map<string, number>();
const appliedAttachmentListings = new Map<string, number>();

function attachmentsKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

interface WorkspaceItemsState {
  notes: Record<string, WorkspaceNoteItem[]>;
  prompts: Record<string, WorkspacePromptItem[]>;
  attachments: Record<string, WorkspaceAttachmentItem[]>;

  loadNotes: (projectId: string) => Promise<void>;
  saveNote: (params: {
    projectId: string;
    noteId?: string;
    expectedRevision?: number;
    title: string;
    content: string;
    originWorktreeId?: string;
  }) => Promise<WorkspaceNoteItem | null>;
  deleteNote: (request: WorkspaceNoteDeleteRequest) => Promise<void>;
  readNote: (
    projectId: string,
    noteId: string,
  ) => Promise<{ meta: WorkspaceNoteItem; content: string } | null>;

  loadPrompts: (projectId: string) => Promise<void>;
  savePrompt: (params: {
    projectId: string;
    promptId?: string;
    expectedRevision?: number;
    title: string;
    content: string;
    originWorktreeId?: string;
  }) => Promise<WorkspacePromptItem | null>;
  deletePrompt: (request: WorkspacePromptDeleteRequest) => Promise<void>;
  readPrompt: (
    projectId: string,
    promptId: string,
  ) => Promise<{ meta: WorkspacePromptItem; content: string } | null>;

  loadAttachments: (
    projectId: string,
    worktreeId: string,
    isCurrent?: () => boolean,
  ) => Promise<void>;
  importAttachments: (
    params: {
      projectId: string;
      worktreeId: string;
      filePaths: string[];
      clipboardItems?: ClipboardAttachmentData[];
    },
    isCurrent?: () => boolean,
  ) => Promise<WorkspaceAttachmentItem[]>;
  deleteAttachment: (
    projectId: string,
    worktreeId: string,
    filename: string,
    shownPath: string,
    isCurrent?: () => boolean,
  ) => Promise<void>;
}

function isSameListing<T>(
  known: readonly T[] | undefined,
  read: readonly T[],
): boolean {
  return (
    known !== undefined &&
    known.length === read.length &&
    JSON.stringify(known) === JSON.stringify(read)
  );
}

export const useWorkspaceItemsStore = create<WorkspaceItemsState>(
  (set, get) => ({
    notes: {},
    prompts: {},
    attachments: {},

    loadNotes: async (projectId): Promise<void> => {
      try {
        const items =
          isWebCoreScope(projectId) || isPairedComputerId(projectId)
            ? []
            : await window.api.workspaceItems.listNotes({ projectId });
        set((state) =>
          isSameListing(state.notes[projectId], items)
            ? state
            : { notes: { ...state.notes, [projectId]: items } },
        );
      } catch {}
    },

    saveNote: async (params): Promise<WorkspaceNoteItem | null> => {
      const saved = await window.api.workspaceItems.saveNote(params);
      await get().loadNotes(params.projectId);
      return saved;
    },

    deleteNote: async (request): Promise<void> => {
      try {
        await window.api.workspaceItems.deleteNote(request);
      } finally {
        await get().loadNotes(request.projectId);
      }
    },

    readNote: async (
      projectId,
      noteId,
    ): Promise<{ meta: WorkspaceNoteItem; content: string } | null> => {
      try {
        return await window.api.workspaceItems.readNote({ projectId, noteId });
      } catch {
        return null;
      }
    },

    loadPrompts: async (projectId): Promise<void> => {
      try {
        const items =
          isWebCoreScope(projectId) || isPairedComputerId(projectId)
            ? []
            : await window.api.workspaceItems.listPrompts({ projectId });
        set((state) =>
          isSameListing(state.prompts[projectId], items)
            ? state
            : { prompts: { ...state.prompts, [projectId]: items } },
        );
      } catch {}
    },

    savePrompt: async (params): Promise<WorkspacePromptItem | null> => {
      const saved = await window.api.workspaceItems.savePrompt(params);
      await get().loadPrompts(params.projectId);
      return saved;
    },

    deletePrompt: async (request): Promise<void> => {
      try {
        await window.api.workspaceItems.deletePrompt(request);
      } finally {
        await get().loadPrompts(request.projectId);
      }
    },

    readPrompt: async (
      projectId,
      promptId,
    ): Promise<{ meta: WorkspacePromptItem; content: string } | null> => {
      try {
        return await window.api.workspaceItems.readPrompt({
          projectId,
          promptId,
        });
      } catch {
        return null;
      }
    },

    loadAttachments: async (
      projectId,
      worktreeId,
      isCurrent,
    ): Promise<void> => {
      if (isCurrent?.() === false) return;
      if (isPairedComputerId(projectId)) return;
      const key = attachmentsKey(projectId, worktreeId);
      const listing = (askedAttachmentListings.get(key) ?? 0) + 1;
      askedAttachmentListings.set(key, listing);
      try {
        const items = await window.api.workspaceItems.listAttachments({
          projectId,
          worktreeId,
        });
        if (isCurrent?.() === false) return;
        if ((appliedAttachmentListings.get(key) ?? 0) > listing) return;
        appliedAttachmentListings.set(key, listing);
        set((state) =>
          isSameListing(state.attachments[key], items)
            ? state
            : {
                attachments: {
                  ...state.attachments,
                  [key]: items,
                },
              },
        );
      } catch {}
    },

    importAttachments: async (
      params,
      isCurrent,
    ): Promise<WorkspaceAttachmentItem[]> => {
      if (isCurrent?.() === false) return [];
      const response =
        await window.api.workspaceItems.importAttachments(params);
      if (isCurrent?.() === false) return [];
      await get().loadAttachments(
        params.projectId,
        params.worktreeId,
        isCurrent,
      );
      if (isCurrent?.() === false) return [];
      return response.attachments;
    },

    deleteAttachment: async (
      projectId,
      worktreeId,
      filename,
      shownPath,
      isCurrent,
    ): Promise<void> => {
      if (isCurrent?.() === false) return;
      try {
        await window.api.workspaceItems.deleteAttachment({
          projectId,
          worktreeId,
          filename,
          shownPath,
        });
      } finally {
        await get().loadAttachments(projectId, worktreeId, isCurrent);
      }
    },
  }),
);
