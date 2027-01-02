import { useSyncExternalStore } from 'react';
import {
  type AttachmentMeta,
  type ClipboardAttachmentData,
} from '@canopy/desktop-shared/types';
import { CLOUD_ATTACHMENTS_MAX_PER_MESSAGE } from '@canopy/protocol/cloud-attachments';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  CLOUD_ATTACHMENT_ACCEPT,
  rememberCloudAttachmentSource,
  screenCloudAttachmentFiles,
} from '@/cloud-chats/cloud-chat-attachments';
import { isCoworkChatTarget } from '@/lib/cowork';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isWebCoreScope } from '@/lib/chat-authority';
import { useChatStore } from '@/stores/chatStore';
import { uploadWebCoreChatAttachment } from '@/stores/chat/web-core';
import { useFileListStore } from '@/stores/fileListStore';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'application/pdf': '.pdf',
};

export const ATTACHMENT_IMPORT_ERROR_MESSAGE =
  "Couldn't attach that file. It may have moved or become unavailable. Try selecting it again.";

function mimeExtension(mimeType: string): string {
  return MIME_EXTENSIONS[mimeType] ?? '.png';
}

export interface AttachmentImportTarget {
  projectId: string;
  worktreeId: string;
}

export interface ActiveChatAttachmentTarget extends AttachmentImportTarget {
  chatId: string;
}

export function resolveActiveEditableChatTarget(): ActiveChatAttachmentTarget | null {
  const chat = useChatStore.getState();
  const selected = chat.selectedWorktree;
  if (!selected) {
    return null;
  }
  const key = `${selected.projectId}/${selected.worktreeId}`;
  const worktreeChat = chat.worktreeChats[key];
  const activeTab = worktreeChat?.tabs.find(
    (tab) => tab.id === worktreeChat.activeTabId,
  );
  if (!activeTab || activeTab.kind === 'file' || activeTab.readOnly) {
    return null;
  }
  return {
    projectId: selected.projectId,
    worktreeId: selected.worktreeId,
    chatId: activeTab.id,
  };
}

function mapStandaloneAttachment(result: {
  filename: string;
  absolutePath: string;
  sizeBytes?: number;
}): AttachmentMeta {
  return {
    filename: result.filename,
    absolutePath: result.absolutePath,
    sizeBytes: result.sizeBytes,
  };
}

export async function fileToClipboardAttachment(
  file: File,
  fallbackBasename: string,
): Promise<ClipboardAttachmentData> {
  const buffer = await file.arrayBuffer();
  const mimeType = file.type || 'application/octet-stream';
  const ext = mimeExtension(mimeType);
  const filename = file.name || `${fallbackBasename}${ext}`;
  return { filename, data: new Uint8Array(buffer) };
}

export async function createClipboardAttachments(
  files: File[],
  fallbackBasename: string,
): Promise<ClipboardAttachmentData[]> {
  if (files.length === 0) {
    return [];
  }

  return Promise.all(
    files.map((file) => fileToClipboardAttachment(file, fallbackBasename)),
  );
}

export async function importChatAttachments(
  target: AttachmentImportTarget,
  filePaths: string[],
  clipboardItems?: ClipboardAttachmentData[],
  isCurrent?: () => boolean,
): Promise<AttachmentMeta[]> {
  if (isCurrent?.() === false) return [];
  if (isWebCoreScope(target.projectId) || isWebCoreScope(target.worktreeId))
    throw new Error("A cloud chat's files can't be staged on this computer.");
  if (
    isPairedComputerId(target.projectId) ||
    isPairedComputerId(target.worktreeId)
  ) {
    throw new Error(
      "A paired computer chat's files can't be staged on this computer.",
    );
  }
  if (isCoworkChatTarget(target.projectId)) {
    const result = await window.api.workspaceItems.importAttachments({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      filePaths,
      clipboardItems,
    });
    if (isCurrent?.() === false) return [];
    await useWorkspaceItemsStore
      .getState()
      .loadAttachments(target.projectId, target.worktreeId, isCurrent);
    if (isCurrent?.() === false) return [];
    return result.attachments.map(mapStandaloneAttachment);
  }

  const result = await window.api.importWorktreeAttachments({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    filePaths,
    clipboardItems,
  });
  if (isCurrent?.() === false) return [];
  await useWorkspaceItemsStore
    .getState()
    .loadAttachments(target.projectId, target.worktreeId, isCurrent);
  if (isCurrent?.() === false) return [];
  return result.attachments;
}

export const CLOUD_UPLOAD_FAILURE: Readonly<Record<string, string>> = {
  too_large: 'Attachment is too large',
  offline: "Couldn't upload it. Check your connection and try again",
  unauthenticated: 'Log in again to attach files to cloud chats',
  disabled: "Attachments aren't available in this cloud chat",
  rejected: "Couldn't upload it",
  unknown: "Couldn't confirm the file uploaded. Attach it again to be sure",
};

const UNREADABLE_FILE = "Couldn't read it. It may have moved";

export function pickCloudAttachmentFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = CLOUD_ATTACHMENT_ACCEPT;
    input.addEventListener(
      'change',
      () => resolve(Array.from(input.files ?? [])),
      { once: true },
    );
    input.addEventListener('cancel', () => resolve([]), { once: true });
    input.click();
  });
}

function isDiskFile(file: File): boolean {
  try {
    return window.api.getPathForFile(file) !== '';
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

const uploadingByChat = new Map<string, number>();
const uploadListeners = new Set<() => void>();
let uploadsVersion = 0;

function setUploading(chatKey: string, count: number): void {
  if (count > 0) uploadingByChat.set(chatKey, count);
  else uploadingByChat.delete(chatKey);
  uploadsVersion += 1;
  for (const listener of [...uploadListeners]) listener();
}

export function useCloudChatUploading(
  target: { projectId: string; worktreeId: string; chatId: string } | null,
): boolean {
  useSyncExternalStore(
    (listener) => {
      uploadListeners.add(listener);
      return (): void => {
        uploadListeners.delete(listener);
      };
    },
    () => uploadsVersion,
  );
  return (
    target !== null &&
    (uploadingByChat.get(
      `${target.projectId}/${target.worktreeId}/${target.chatId}`,
    ) ?? 0) > 0
  );
}

export interface WebCoreChatFilesResult {
  readonly attachments: AttachmentMeta[];
  readonly problems: string[];
}

export async function importWebCoreChatFiles(
  target: ActiveChatAttachmentTarget,
  files: readonly File[] | null,
  isCurrent?: () => boolean,
): Promise<WebCoreChatFilesResult> {
  const chosen = files ?? (await pickCloudAttachmentFiles());
  if (chosen.length === 0 || isCurrent?.() === false)
    return { attachments: [], problems: [] };
  const key = `${target.projectId}/${target.worktreeId}`;
  const chatKey = `${key}/${target.chatId}`;
  const pending =
    useChatStore
      .getState()
      .worktreeChats[key]?.tabs.find((tab) => tab.id === target.chatId)
      ?.pendingAttachments?.length ?? 0;
  const { accepted: taken, problems } = screenCloudAttachmentFiles(
    chosen,
    CLOUD_ATTACHMENTS_MAX_PER_MESSAGE -
      pending -
      (uploadingByChat.get(chatKey) ?? 0),
  );
  if (taken.length === 0) return { attachments: [], problems };
  setUploading(chatKey, (uploadingByChat.get(chatKey) ?? 0) + taken.length);
  const uploads = taken.map(async ({ file, mediaType }) => {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (isCurrent?.() === false) return null;
      const result = await uploadWebCoreChatAttachment(target, {
        name: file.name,
        mediaType,
        bytes,
      });
      if (result.ok) {
        if (isDiskFile(file))
          rememberCloudAttachmentSource(result.attachment.absolutePath, file);
        return result.attachment;
      }
      problems.push(
        `${file.name}: ${result.message ?? CLOUD_UPLOAD_FAILURE[result.reason] ?? CLOUD_UPLOAD_FAILURE.rejected}`,
      );
      return null;
    } catch (error) {
      reportClientAppError(error);
      problems.push(`${file.name}: ${UNREADABLE_FILE}`);
      return null;
    }
  });
  let settled: (AttachmentMeta | null)[];
  try {
    settled = await Promise.all(uploads);
  } finally {
    setUploading(chatKey, (uploadingByChat.get(chatKey) ?? 0) - taken.length);
  }
  const attachments = settled.filter(
    (attachment): attachment is AttachmentMeta => attachment !== null,
  );
  return isCurrent?.() === false
    ? { attachments: [], problems: [] }
    : { attachments, problems };
}

export function addPendingAttachmentsAndRefreshIndex(
  target: AttachmentImportTarget,
  attachments: AttachmentMeta[],
  addOverride?: (attachments: AttachmentMeta[]) => void,
  pendingTarget?: { projectId: string; worktreeId: string; chatId: string },
): void {
  if (attachments.length === 0) {
    return;
  }

  if (addOverride) {
    addOverride(attachments);
  } else {
    useChatStore.getState().addPendingAttachments(attachments, pendingTarget);
  }
  const fileStore = useFileListStore.getState();
  fileStore.invalidate(target.projectId, target.worktreeId);
  void fileStore.fetchFileIndex(target.projectId, target.worktreeId);
}
