'use client';

import {
  createContext,
  createElement,
  useContext,
  type ReactNode,
} from 'react';
import type { CanopyClient, ShellCommandReceipt } from '@canopy/app-core';
import { CHANNEL_UNAVAILABLE_CODE } from '@canopy/protocol/remote-control';
import {
  CLOUD_ATTACHMENT_MAX_BYTES,
  isCloudAttachmentFilename,
} from '@canopy/protocol/cloud-attachments';
import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatCloudAttachmentRef,
  RemoteControlInvocableChatTarget,
  RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import { pluginCatalogFromResult } from '@canopy/protocol/remote-control/shell';
import type {
  FileMentionOption,
  SlashCommandOption,
} from '@canopy/ui-rich/types';
import type { ClaudeModsSkippedMod } from '@canopy/ui-shared/components';
import { CloudAttachmentRequestError } from '@/lib/cloud-client/cloud-attachments';
import {
  fileMentionOptionsFromResult,
  insertTextFromResult,
  invocableOptionsFromResult,
  skippedModsFromResult,
  slashCommandOptionsFromResult,
} from '@/lib/canopy-client/composer-editor';

export const DirectComposerClientContext = createContext<CanopyClient | null>(
  null,
);

export function useDirectComposerClient(): CanopyClient | null {
  return useContext(DirectComposerClientContext);
}

export type DirectSecretRequestSupport =
  | 'supported'
  | 'unsupported'
  | 'other-tab'
  | 'unknown';

export const DirectSecretRequestSupportContext =
  createContext<DirectSecretRequestSupport>('unknown');

export function useDirectSecretRequestSupport(): DirectSecretRequestSupport {
  return useContext(DirectSecretRequestSupportContext);
}

interface WorktreeScope {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

function scopeArgs(scope: WorktreeScope): {
  readonly target: { workspaceLocalId: string; worktreeLocalId: string };
} {
  return {
    target: {
      workspaceLocalId: scope.workspaceLocalId,
      worktreeLocalId: scope.worktreeLocalId,
    },
  };
}

export type DirectInventoryChat =
  | { readonly kind: 'worktree'; readonly chatId: string }
  | { readonly kind: 'standalone'; readonly chatId: string };

function resultOf(
  receipt: ShellCommandReceipt,
): Record<string, unknown> | undefined {
  return receipt.ok === false || receipt.error !== undefined
    ? undefined
    : receipt.result;
}

async function orRefused<T>(read: Promise<T>, refused: T): Promise<T> {
  try {
    return await read;
  } catch {
    return refused;
  }
}

async function menuReadResult(
  read: Promise<ShellCommandReceipt>,
  failure: string,
): Promise<Record<string, unknown> | undefined> {
  let receipt: ShellCommandReceipt;
  try {
    receipt = await read;
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === CHANNEL_UNAVAILABLE_CODE
    ) {
      return undefined;
    }
    throw error;
  }
  const result = resultOf(receipt);
  if (result === undefined) throw new Error(failure);
  return result;
}

export async function directSlashCommands(
  client: CanopyClient,
  scope: WorktreeScope,
): Promise<SlashCommandOption[]> {
  const result = await menuReadResult(
    client.query('editor.slashCommands', {
      payload: {
        projectId: scope.workspaceLocalId,
        worktreeId: scope.worktreeLocalId,
      },
      ...scopeArgs(scope),
    }),
    'The slash commands could not be read.',
  );
  return slashCommandOptionsFromResult(result);
}

function chatTarget(
  scope: WorktreeScope,
  chat: DirectInventoryChat,
): RemoteControlInvocableChatTarget {
  return chat.kind === 'worktree'
    ? {
        kind: 'worktree',
        projectId: scope.workspaceLocalId,
        worktreeId: scope.worktreeLocalId,
        chatId: chat.chatId,
      }
    : {
        kind: 'standalone',
        projectLocalId: scope.workspaceLocalId,
        chatId: chat.chatId,
      };
}

export async function directInvocables(
  client: CanopyClient,
  scope: WorktreeScope,
  chat: DirectInventoryChat,
): Promise<SlashCommandOption[]> {
  const result = await menuReadResult(
    client.query('editor.invocables', {
      payload: { target: chatTarget(scope, chat) },
      ...scopeArgs(scope),
    }),
    'The chat commands could not be read.',
  );
  if (result === undefined) return [];
  const commands = invocableOptionsFromResult(result);
  if (commands === null) {
    throw new Error('The chat commands could not be read.');
  }
  return commands;
}

export async function directSkippedMods(
  client: CanopyClient,
  scope: WorktreeScope,
  chat: DirectInventoryChat,
): Promise<ClaudeModsSkippedMod[]> {
  return orRefused(
    client
      .query('editor.invocables', {
        payload: { target: chatTarget(scope, chat) },
        ...scopeArgs(scope),
      })
      .then((receipt) => skippedModsFromResult(resultOf(receipt))),
    [],
  );
}

export async function directResolveInvocable(
  client: CanopyClient,
  scope: WorktreeScope,
  chat: DirectInventoryChat,
  entryId: string,
): Promise<{ insertText: string } | null> {
  return orRefused(
    client
      .command('editor.resolveInvocable', {
        payload: { target: chatTarget(scope, chat), entryId },
        ...scopeArgs(scope),
      })
      .then((receipt) => insertTextFromResult(resultOf(receipt))),
    null,
  );
}

export async function directFileMentions(
  client: CanopyClient,
  scope: WorktreeScope,
  query: string,
): Promise<FileMentionOption[]> {
  const result = await menuReadResult(
    client.query('editor.fileMentions', {
      payload: {
        projectId: scope.workspaceLocalId,
        worktreeId: scope.worktreeLocalId,
        query,
      },
      ...scopeArgs(scope),
    }),
    'The file matches could not be read.',
  );
  return fileMentionOptionsFromResult(result);
}

export async function directPluginCatalog(
  client: CanopyClient,
  scope: WorktreeScope,
  providerType: RemoteControlChatAgentProviderType | undefined,
): Promise<RemoteControlPluginCatalog> {
  const receipt = await client.query('editor.pluginCatalog', {
    payload: {
      projectId: scope.workspaceLocalId,
      worktreeId: scope.worktreeLocalId,
      ...(providerType === undefined ? {} : { providerType }),
    },
    ...scopeArgs(scope),
  });
  const result = resultOf(receipt);
  if (result === undefined) {
    throw new Error(receipt.error ?? 'The plugin catalog could not be read.');
  }
  return pluginCatalogFromResult(result);
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export async function uploadComposerAttachment(
  client: CanopyClient,
  input: {
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string | undefined;
    readonly chatId: string;
    readonly file: File;
    readonly signal?: AbortSignal;
  },
): Promise<RemoteControlChatCloudAttachmentRef> {
  const { file } = input;
  if (file.size === 0) {
    throw new CloudAttachmentRequestError(400, 'Attachment is empty');
  }
  if (file.size > CLOUD_ATTACHMENT_MAX_BYTES) {
    throw new CloudAttachmentRequestError(413, 'Attachment is too large');
  }
  if (!isCloudAttachmentFilename(file.name)) {
    throw new CloudAttachmentRequestError(400, 'Attachment name is invalid');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  input.signal?.throwIfAborted();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  input.signal?.throwIfAborted();
  return client.command('chat.attachments.upload', {
    workspaceLocalId: input.workspaceLocalId,
    ...(input.worktreeLocalId === undefined
      ? {}
      : { worktreeLocalId: input.worktreeLocalId }),
    chatId: input.chatId,
    fileName: file.name,
    mediaType: file.type,
    bytes,
    contentSha256: hex(digest),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

export function DirectComposerProvider({
  client,
  secretRequestSupport,
  children,
}: {
  readonly client: CanopyClient | null;
  readonly secretRequestSupport: DirectSecretRequestSupport;
  readonly children: ReactNode;
}): ReactNode {
  return createElement(
    DirectComposerClientContext.Provider,
    { value: client },
    createElement(
      DirectSecretRequestSupportContext.Provider,
      { value: secretRequestSupport },
      children,
    ),
  );
}
