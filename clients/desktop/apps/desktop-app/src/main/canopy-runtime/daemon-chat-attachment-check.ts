import { join } from 'node:path';
import { runAgentHostRead } from '@canopy/core-client';
import {
  CoreChatAttachmentCheckParamsSchema,
  type CoreChatAttachmentCheckParams,
} from '@canopy/protocol/canopy-core';
import { resolveAgentAttachmentsDir } from '../lib/agent-attachments';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { daemonSession, resolveChatStateReadRoute } from './daemon-chat-route';

export const CHAT_ATTACHMENT_CHECK_TIMEOUT_MS = 30_000;

async function attachedOnDaemon(
  params: CoreChatAttachmentCheckParams,
  signal: AbortSignal,
): Promise<boolean> {
  const { attached } = await runAgentHostRead({
    operation: 'core.chat.attachment.check',
    daemon: async (attempt) => {
      const client = await daemonSession();
      attempt.markReached();
      return client.query('core.chat.attachment.check', params, { signal });
    },
  });
  return attached;
}

function unlessAborted<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const aborted = new Promise<never>((_resolve, reject) => {
    const stop = (): void =>
      reject(new Error('The attachment check was not answered.'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([pending, aborted]);
}

export async function daemonChatAttachmentPaths(
  chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  files: readonly { readonly attachmentId?: string }[],
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  if (resolveChatStateReadRoute()() !== 'daemon') return undefined;
  const scope = {
    ...canonicalDaemonRoutedChatScope({
      workspaceId: chat.projectId,
      worktreeId: chat.worktreeId,
    }),
    chatId: chat.chatId,
  };
  const folder = resolveAgentAttachmentsDir(chat.projectId, chat.worktreeId);
  const bound = AbortSignal.any([
    ...(signal ? [signal] : []),
    AbortSignal.timeout(CHAT_ATTACHMENT_CHECK_TIMEOUT_MS),
  ]);
  const { attachmentId: attachmentName } =
    CoreChatAttachmentCheckParamsSchema.shape;
  const check = async (): Promise<string[]> => {
    const attached = new Set<string>();
    for (const { attachmentId } of files) {
      if (attachmentId === undefined) continue;
      const path = join(folder, attachmentId);
      if (attached.has(path)) continue;
      if (!attachmentName.safeParse(attachmentId).success) break;
      if (!(await attachedOnDaemon({ scope, attachmentId }, bound))) break;
      attached.add(path);
    }
    return [...attached];
  };
  return unlessAborted(check(), bound);
}
