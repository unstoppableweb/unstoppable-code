/**
 * Workspace items store — Notes/Prompts/Attachments backing the shared
 * activity cards (and the @-mention candidate source in ChatInput/Home).
 *
 * Notes and prompts are workspace-global, keyed by `projectId`; attachments
 * are per-worktree, keyed by `${projectId}/${worktreeId}` (mirroring
 * `activityStore`'s keying). Storage differences per workspace type live
 * entirely behind `window.api.workspaceItems` (see
 * `main/ipc/workspace-items.ts`) — this store is storage-agnostic.
 */
import { create } from 'zustand';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import type {
  ClipboardAttachmentData,
  WorkspaceAttachmentItem,
  WorkspaceNoteItem,
  WorkspacePromptItem,
} from '@canopy/desktop-shared/types';

/**
 * Listings per scope, numbered as they are asked for, and the newest one
 * applied. Listings can overlap (a reload when the window comes back to the
 * front, the refresh after an import or a delete), and one asked for earlier
 * can answer later: an answer is applied only when it is newer than the one
 * shown, so it never brings back a file a later listing no longer has, and a
 * later listing that fails never discards an earlier one that answered.
 */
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
    title: string;
    content: string;
    originWorktreeId?: string;
  }) => Promise<WorkspaceNoteItem | null>;
  deleteNote: (projectId: string, noteId: string) => Promise<void>;
  readNote: (
    projectId: string,
    noteId: string,
  ) => Promise<{ meta: WorkspaceNoteItem; content: string } | null>;

  loadPrompts: (projectId: string) => Promise<void>;
  savePrompt: (params: {
    projectId: string;
    promptId?: string;
    title: string;
    content: string;
    originWorktreeId?: string;
  }) => Promise<WorkspacePromptItem | null>;
  deletePrompt: (projectId: string, promptId: string) => Promise<void>;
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
    isCurrent?: () => boolean,
  ) => Promise<void>;
}

/**
 * A list read again that holds what the store already has. Every chat that
 * mounts reads these lists, several readers each, and storing an equal list
 * as a new array re-rendered the composer once per read.
 */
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
        // Notes live in a local workspace; a cloud project has none here.
        const items =
          isWebCoreScope(projectId) || isPairedComputerId(projectId)
            ? []
            : await window.api.workspaceItems.listNotes({ projectId });
        set((state) =>
          isSameListing(state.notes[projectId], items)
            ? state
            : { notes: { ...state.notes, [projectId]: items } },
        );
      } catch {
        // Listing is best-effort; the card shows its empty state.
      }
    },

    saveNote: async (params): Promise<WorkspaceNoteItem | null> => {
      try {
        const saved = await window.api.workspaceItems.saveNote(params);
        await get().loadNotes(params.projectId);
        return saved;
      } catch {
        return null;
      }
    },

    deleteNote: async (projectId, noteId): Promise<void> => {
      try {
        await window.api.workspaceItems.deleteNote({ projectId, noteId });
      } finally {
        await get().loadNotes(projectId);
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
        // Prompts live in a local workspace; a cloud project has none here.
        const items =
          isWebCoreScope(projectId) || isPairedComputerId(projectId)
            ? []
            : await window.api.workspaceItems.listPrompts({ projectId });
        set((state) =>
          isSameListing(state.prompts[projectId], items)
            ? state
            : { prompts: { ...state.prompts, [projectId]: items } },
        );
      } catch {
        // Listing is best-effort; the card shows its empty state.
      }
    },

    savePrompt: async (params): Promise<WorkspacePromptItem | null> => {
      try {
        const saved = await window.api.workspaceItems.savePrompt(params);
        await get().loadPrompts(params.projectId);
        return saved;
      } catch {
        return null;
      }
    },

    deletePrompt: async (projectId, promptId): Promise<void> => {
      try {
        await window.api.workspaceItems.deletePrompt({ projectId, promptId });
      } finally {
        await get().loadPrompts(projectId);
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
      } catch {
        // Listing is best-effort; the card shows its empty state.
      }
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
      isCurrent,
    ): Promise<void> => {
      if (isCurrent?.() === false) return;
      try {
        await window.api.workspaceItems.deleteAttachment({
          projectId,
          worktreeId,
          filename,
        });
      } finally {
        await get().loadAttachments(projectId, worktreeId, isCurrent);
      }
    },
  }),
);
