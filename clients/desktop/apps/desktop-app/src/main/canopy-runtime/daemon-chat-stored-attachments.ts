import { basename, join } from 'node:path';
import { CanopyClientError, runAgentHostRead } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { storedAttachmentDigest } from '@canopy/core-runtime/node/chat/stored-attachments';
import type {
  PersistedChatMessage,
  PersistedChatTab,
  StandaloneArchiveReadResponse,
} from '@canopy/desktop-shared/types';
import { getCoworkManagedSubdirCandidates } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { buildPluginMentionAbsolutePath } from '@canopy/desktop-shared/lib/plugin-mention';
import {
  CORE_CHAT_STORED_ATTACHMENTS_MAX_MESSAGES,
  type CanopyCallerDescriptor,
  type CoreChatStoredMention,
  type CoreChatStoredAttachmentsGetParams,
  type CoreChatStoredAttachmentsGetResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  resolveAgentAttachmentsDirCandidates,
  sharedBotAttachmentsDirCandidates,
} from '../lib/agent-attachments';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  getCoworkWorkspaceRootDir,
  getWorktreeAttachmentsDir,
} from '../lib/paths';
import { isReadOnlyWorkflowArchiveScope } from '../lib/retired-chat-scope-guard';
import {
  assertWorkflowChatScopeAccess,
  isWorkflowChatScope,
  selectedWorkflowSelectionRevisionNow,
  WorkflowChatScopeAccessError,
} from '../pipeline-editor/workflow-scope-access';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { routesStandaloneHistoryToDaemon } from './daemon-chat-archive-route';
import { daemonSession } from './daemon-chat-route';
import { daemonOnly, resolveDaemonChatRoute } from './daemon-chat-session';
import { generatedImagePath } from './daemon-chat-view';
import { isDaemonRoutableCaller } from './daemon-routable-caller';

const OPERATION = 'core.chat.storedAttachments.get';

export const DAEMON_CHAT_STORED_ATTACHMENTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

export interface StoredAttachmentsTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly standaloneHistory?: boolean;
}

export type StoredAttachmentsRead = (
  params: CoreChatStoredAttachmentsGetParams,
) => Promise<CoreChatStoredAttachmentsGetResult>;

export async function readOnDaemon(
  params: CoreChatStoredAttachmentsGetParams,
): Promise<CoreChatStoredAttachmentsGetResult> {
  if (
    resolveDaemonChatRoute(DAEMON_CHAT_STORED_ATTACHMENTS_PLATFORMS)() !==
    'daemon'
  )
    throw daemonOnly(OPERATION);
  try {
    return await runAgentHostRead({
      operation: OPERATION,
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        return client.query('core.chat.storedAttachments.get', params);
      },
    });
  } catch (error) {
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export const unwiredStoredAttachments: StoredAttachmentsRead = () =>
  Promise.reject(daemonOnly(OPERATION));

const FILES_DEADLINE_MS = 5_000;

class ReadDeadlineError extends Error {
  override name = 'ReadDeadlineError';
}

export async function withinDeadline<T>(
  run: () => Promise<T>,
  deadlineMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ReadDeadlineError('The read took too long.')),
          deadlineMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function noteMissingFiles(cause: unknown): void {
  logMainProcessWarn('[chat-files] A chat shows without some attached files', {
    cause:
      cause instanceof CanopyOperationError
        ? cause.payload.kind
        : cause instanceof Error
          ? cause.name
          : cause,
  });
}

function paramsFor(
  target: StoredAttachmentsTarget,
  messageIds: string[],
): CoreChatStoredAttachmentsGetParams {
  const { workspaceId, worktreeId } = canonicalDaemonRoutedChatScope({
    workspaceId: target.projectId,
    worktreeId: target.worktreeId,
  });
  return {
    scope: { workspaceId, worktreeId, chatId: target.chatId },
    messageIds,
    ...(target.standaloneHistory ? { standaloneHistory: true } : {}),
  };
}

async function placesOf(
  { projectId, worktreeId }: StoredAttachmentsTarget,
  name: string,
): Promise<string[]> {
  if (isWorkflowChatScope(projectId, worktreeId)) {
    const { getWorkflowAttachmentStore } =
      await import('../pipeline-editor/workflow-attachments');
    try {
      return [getWorkflowAttachmentStore().blobPath(worktreeId, name)];
    } catch {
      return [];
    }
  }
  const folders = resolveAgentAttachmentsDirCandidates(projectId, worktreeId);
  if (isBotProjectId(projectId)) {
    folders.push(...sharedBotAttachmentsDirCandidates());
  } else {
    const worktree = getWorktreeAttachmentsDir(projectId, worktreeId);
    if (folders.includes(worktree)) {
      folders.push(
        ...getCoworkManagedSubdirCandidates(
          getCoworkWorkspaceRootDir(projectId),
          'attachments',
        ),
      );
    } else {
      folders.push(worktree);
    }
  }
  return folders.map((folder) => join(folder, name));
}

export interface MessageFiles {
  readonly attachmentPaths: readonly string[];
  readonly mentions: readonly CoreChatStoredMention[];
}

export function withMessageFiles(
  message: PersistedChatMessage,
  files: MessageFiles | undefined,
): PersistedChatMessage {
  if (!files) return message;
  const { attachmentPaths, mentions } = files;
  const mentioned = new Map(
    mentions.map((mention) => [mention.index, mention]),
  );
  let index = -1;
  return {
    ...message,
    ...(attachmentPaths.length > 0
      ? { attachmentPaths: [...attachmentPaths] }
      : {}),
    blocks: message.blocks.map((block) =>
      block.type === 'file_references'
        ? {
            ...block,
            references: block.references.map((reference) => {
              index += 1;
              const mention = mentioned.get(index);
              return mention
                ? {
                    ...reference,
                    displayPath: reference.displayPath || mention.name,
                    ...(mention.plugin && {
                      absolutePath: buildPluginMentionAbsolutePath(
                        mention.plugin,
                      ),
                    }),
                  }
                : reference;
            }),
          }
        : block,
    ),
  };
}

export async function filesByMessage(
  target: StoredAttachmentsTarget,
  messageIds: readonly string[],
  read: StoredAttachmentsRead,
): Promise<ReadonlyMap<string, MessageFiles>> {
  const found = new Map<string, MessageFiles>();
  const sealed = isWorkflowChatScope(target.projectId, target.worktreeId);
  let unknown = 0;
  let skipped = 0;
  for (
    let start = 0;
    start < messageIds.length;
    start += CORE_CHAT_STORED_ATTACHMENTS_MAX_MESSAGES
  ) {
    const answer = await read(
      paramsFor(
        target,
        messageIds.slice(
          start,
          start + CORE_CHAT_STORED_ATTACHMENTS_MAX_MESSAGES,
        ),
      ),
    );
    unknown += answer.unknownMessageIds.length;
    for (const {
      messageId,
      attachments,
      skipped: left,
      mentions = [],
    } of answer.messages) {
      skipped += left ?? 0;
      found.set(messageId, {
        mentions,
        attachmentPaths: await Promise.all(
          attachments.map(async ({ name, pathDigest, folder }) => {
            const places = await placesOf(target, name);
            if (folder)
              places.push(
                join(
                  getWorktreeAttachmentsDir(
                    folder.workspaceId,
                    folder.worktreeId,
                  ),
                  name,
                ),
              );
            const nameAlone =
              sealed && storedAttachmentDigest(name) === pathDigest;
            return (
              places.find(
                (place) =>
                  nameAlone || storedAttachmentDigest(place) === pathDigest,
              ) ?? name
            );
          }),
        ),
      });
    }
  }
  if (unknown > 0) noteMissingFiles({ unknownMessages: unknown });
  if (skipped > 0) noteMissingFiles({ unusableNames: skipped });
  return found;
}

interface ShownMessages {
  readonly messages: PersistedChatMessage[];
  readonly latestHumanMessage?: PersistedChatMessage;
}

async function withAttachments<Shown extends ShownMessages>(
  target: StoredAttachmentsTarget,
  shown: Shown,
  read: StoredAttachmentsRead,
): Promise<Shown> {
  const { latestHumanMessage } = shown;
  const asked = new Set(
    [
      ...shown.messages,
      ...(latestHumanMessage ? [latestHumanMessage] : []),
    ].flatMap(({ id, role }) => (role === 'user' ? [id] : [])),
  );
  if (asked.size === 0) return shown;
  let found: ReadonlyMap<string, MessageFiles>;
  try {
    found = await withinDeadline(
      () => filesByMessage(target, [...asked], read),
      FILES_DEADLINE_MS,
    );
  } catch (error) {
    noteMissingFiles(error);
    return shown;
  }
  if (found.size === 0) return shown;
  const fill = (message: PersistedChatMessage): PersistedChatMessage =>
    withMessageFiles(message, found.get(message.id));
  return {
    ...shown,
    messages: shown.messages.map(fill),
    ...(latestHumanMessage
      ? { latestHumanMessage: fill(latestHumanMessage) }
      : {}),
  };
}

export async function transcriptPageForWindow<Page extends ShownMessages>(
  caller: CanopyCallerDescriptor | undefined,
  target: StoredAttachmentsTarget,
  page: Page,
  read: StoredAttachmentsRead = readOnDaemon,
): Promise<Page> {
  return isDaemonRoutableCaller(caller)
    ? withAttachments(target, page, read)
    : page;
}

export async function transcriptPageWithFileNames<Page extends ShownMessages>(
  target: StoredAttachmentsTarget,
  page: Page,
  read: StoredAttachmentsRead = readOnDaemon,
): Promise<Page> {
  return withAttachments(target, page, async (params) => {
    const answer = await read(params);
    return {
      ...answer,
      messages: answer.messages.map(({ messageId, attachments, skipped }) => ({
        messageId,
        skipped,
        attachments: attachments.map(({ name }) => ({ name, pathDigest: '' })),
      })),
    };
  });
}

function withGeneratedImages(
  message: PersistedChatMessage,
): PersistedChatMessage {
  return {
    ...message,
    blocks: message.blocks.map((block) =>
      block.type === 'image' &&
      block.path === '' &&
      'generatedImageParts' in block
        ? { ...block, path: generatedImagePath(block.generatedImageParts) }
        : block,
    ),
  };
}

export async function archivedTabForWindow(
  target: StoredAttachmentsTarget,
  tab: PersistedChatTab,
  read: StoredAttachmentsRead = readOnDaemon,
): Promise<PersistedChatTab> {
  const filled = await withAttachments(target, tab, read);
  return { ...filled, messages: filled.messages.map(withGeneratedImages) };
}

export async function standaloneArchiveForWindow(
  sender: { readonly id: number },
  answer: StandaloneArchiveReadResponse,
  read: StoredAttachmentsRead = readOnDaemon,
): Promise<StandaloneArchiveReadResponse> {
  const { snapshot, transcriptScope } = answer;
  if (
    !snapshot ||
    !transcriptScope ||
    !routesStandaloneHistoryToDaemon() ||
    isRemoteBridgeSender(sender)
  )
    return answer;
  const tab = await archivedTabForWindow(transcriptScope, snapshot.tab, read);
  return { ...answer, snapshot: { ...snapshot, tab } };
}

export async function readWorkflowArchiveAttachmentOnDaemon(
  target: StoredAttachmentsTarget,
  messageId: string,
  path: string,
  read: StoredAttachmentsRead = readOnDaemon,
): Promise<{ bytes: Buffer; filename: string } | null> {
  const { projectId, worktreeId } = target;
  if (!isReadOnlyWorkflowArchiveScope(projectId, worktreeId))
    throw new WorkflowChatScopeAccessError();
  const revision = selectedWorkflowSelectionRevisionNow();
  await assertWorkflowChatScopeAccess(projectId, worktreeId);
  const { messages } = await read(paramsFor(target, [messageId]));
  const digest = storedAttachmentDigest(path);
  const name = basename(path);
  if (
    !messages.some(
      (message) =>
        message.messageId === messageId &&
        message.attachments.some(({ pathDigest }) => pathDigest === digest),
    ) ||
    !(await placesOf(target, name)).includes(path)
  )
    return null;
  const { getWorkflowAttachmentStore } =
    await import('../pipeline-editor/workflow-attachments');
  const blob = await getWorkflowAttachmentStore().read(worktreeId, name);
  await assertWorkflowChatScopeAccess(projectId, worktreeId);
  if (selectedWorkflowSelectionRevisionNow() !== revision)
    throw new WorkflowChatScopeAccessError();
  return blob
    ? { bytes: blob.bytes, filename: blob.metadata.originalFilename }
    : null;
}
