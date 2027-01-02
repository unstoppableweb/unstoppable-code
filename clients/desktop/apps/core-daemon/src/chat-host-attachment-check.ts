import { realpath } from 'node:fs/promises';
import * as hostPath from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import {
  CORE_CHAT_ATTACHMENT_CHECK_NOT_FOUND,
  CORE_CHAT_SCOPE_GRANTS,
  type CanopyCallerDescriptor,
  type CoreChatAttachmentCheckParams,
  type CoreChatAttachmentCheckResult,
} from '@canopy/protocol/canopy-core';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { assertDerivedChatStorageConfined } from './chat-host-reads';

type HostPath = Pick<
  typeof hostPath,
  'isAbsolute' | 'join' | 'relative' | 'resolve' | 'sep'
>;

interface StoredAttachments {
  readonly attachmentPaths?: readonly string[];
  readonly attachmentPromptContexts?: readonly {
    readonly attachmentPath: string;
  }[];
}

export function storedAttachmentPaths(message: StoredAttachments): string[] {
  return [
    ...(message.attachmentPaths ?? []),
    ...(message.attachmentPromptContexts ?? []).map(
      ({ attachmentPath }) => attachmentPath,
    ),
  ];
}

export function attachmentPathMatcher(
  dataRoot: string,
  folder: string,
  attachmentId: string,
  paths: HostPath = hostPath,
): {
  readonly matches: (stored: string) => boolean;
  readonly otherRootOf: (stored: string) => string | undefined;
} {
  const requested = paths.resolve(folder, attachmentId);
  const below = paths.relative(dataRoot, requested);
  const suffix =
    below === '..' ||
    below.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(below)
      ? undefined
      : `${paths.sep}${below}`;
  return {
    matches: (stored) =>
      paths.isAbsolute(stored) && paths.resolve(stored) === requested,
    otherRootOf: (stored) => {
      if (suffix === undefined || !paths.isAbsolute(stored)) return undefined;
      const resolved = paths.resolve(stored);
      return resolved.endsWith(suffix) && resolved.length > suffix.length
        ? resolved.slice(0, -suffix.length)
        : undefined;
    },
  };
}

export async function chatAttachmentsFolder(
  dataRoot: string,
  fileRoots: DaemonChatFileRoots | undefined,
  scope: { readonly projectId: string; readonly worktreeId: string },
): Promise<string | null> {
  const appManaged = hostPath.join(dataRoot, 'app-workspaces', scope.projectId);
  switch (classifyChatScopeProject(scope.projectId)) {
    case 'bot': {
      const managed = fileRoots?.managedDirName;
      return managed
        ? hostPath.join(appManaged, 'home', managed, 'attachments')
        : null;
    }
    case 'code_review':
    case 'plan_explore':
      return hostPath.join(appManaged, 'attachments', scope.worktreeId);
    case 'workspace': {
      const root = (await fileRoots?.resolveAttachmentsRoot?.(scope)) ?? null;
      return root === null ? null : hostPath.resolve(dataRoot, root);
    }
    default:
      return null;
  }
}

function refusal(
  kind:
    | 'cancelled'
    | 'failed_precondition'
    | 'not_found'
    | 'permission_denied'
    | 'unavailable',
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    ...(kind === 'not_found' && { code: CORE_CHAT_ATTACHMENT_CHECK_NOT_FOUND }),
    message,
    retry: { kind: 'never' },
  });
}

async function isDataRoot(path: string, dataRoot: string): Promise<boolean> {
  try {
    return (await realpath(path)) === dataRoot;
  } catch (error) {
    const code: unknown =
      typeof error === 'object' && error !== null
        ? Reflect.get(error, 'code')
        : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

export interface DaemonChatAttachmentCheckOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly dataRoot: string;
  readonly fileRoots?: DaemonChatFileRoots;
}

export function createDaemonChatAttachmentCheck(
  options: DaemonChatAttachmentCheckOptions,
): (
  params: CoreChatAttachmentCheckParams,
  context: {
    readonly caller: CanopyCallerDescriptor;
    readonly signal: AbortSignal;
  },
) => Promise<CoreChatAttachmentCheckResult> {
  const { dataRoot, fileRoots } = options;
  return async ({ scope, attachmentId }, { caller, signal }) => {
    if (!caller.grants.includes(CORE_CHAT_SCOPE_GRANTS.host))
      throw refusal(
        'permission_denied',
        'Chat attachments are checked only for the desktop that runs the chat.',
      );
    if (isDaemonWorkflowChatScope(scope.workspaceId, scope.worktreeId))
      throw refusal(
        'permission_denied',
        'Workflow assistant chats are not read here.',
      );
    const repository = options.getRepository();
    if (!repository)
      throw refusal('unavailable', 'The daemon chat state host is not ready.');
    const chatScope = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    };
    const folder = await chatAttachmentsFolder(
      dataRoot,
      fileRoots,
      chatScope,
    ).catch(() => null);
    const matcher =
      folder === null
        ? undefined
        : attachmentPathMatcher(dataRoot, folder, attachmentId);
    const otherRoots = new Set<string>();
    let read: Awaited<ReturnType<ChatStateV2Repository['someLiveMessage']>>;
    let attached = false;
    try {
      await assertDerivedChatStorageConfined(dataRoot, scope);
      read = await repository.someLiveMessage(
        chatScope,
        scope.chatId,
        (message) => {
          signal.throwIfAborted();
          if (!matcher) return true;
          return storedAttachmentPaths(message).some((stored) => {
            if (matcher.matches(stored)) return true;
            const root = matcher.otherRootOf(stored);
            if (root !== undefined) otherRoots.add(root);
            return false;
          });
        },
      );
      if (read.kind === 'read') {
        attached = read.found;
        for (const root of otherRoots)
          attached ||= await isDataRoot(root, dataRoot);
      }
    } catch {
      if (signal.aborted)
        throw refusal('cancelled', 'The attachment check was cancelled.');
      throw refusal('unavailable', "The chat's messages could not be read.");
    }
    if (read.kind === 'cold')
      throw refusal('unavailable', "The chat's messages are not loaded.");
    if (read.kind === 'unknown')
      throw refusal('not_found', 'The chat was not found.');
    if (folder === null)
      throw refusal(
        'failed_precondition',
        "The chat's attachments folder could not be read.",
      );
    return { attached };
  };
}
