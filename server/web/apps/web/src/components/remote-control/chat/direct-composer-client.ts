'use client';

/**
 * The composer's menus, picker catalog and attachments for a directly
 * controlled computer (CAN-5985, CAN-7217).
 *
 * Remote Control reaches a computer directly, with no Portal session. The
 * page provides that computer's `CanopyClient` here, and the composer asks it
 * for its `/` and `@` menus, plugin catalog and attachments through the
 * shared contract (`editor.slashCommands`, `editor.invocables`,
 * `editor.resolveInvocable`, `editor.fileMentions`, `editor.pluginCatalog`,
 * `chat.attachments.upload`). Receipts keep the result shapes the composer's
 * parsers already read.
 *
 * A menu read that the computer refuses or that fails in transit (for
 * example while it reconnects) rejects, so the menu says it couldn't load
 * and offers Try again; the next open asks again too. A computer on an older
 * release that does not serve the read lists nothing, since only updating
 * it helps. The plugin catalog read rejects too, so the picker keeps the
 * last catalog it showed. Picking a row (`editor.resolveInvocable`) still
 * answers null when the computer refuses it.
 */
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
import { pluginCatalogFromResult } from '@/lib/canopy-client/plugin-catalog-result';

/** The directly controlled computer's client, or null on Portal and cloud. */
export const DirectComposerClientContext = createContext<CanopyClient | null>(
  null,
);

export function useDirectComposerClient(): CanopyClient | null {
  return useContext(DirectComposerClientContext);
}

/**
 * Whether secret answers can go to the directly controlled computer from
 * this tab (U7). `unsupported`: the computer needs an update. `other-tab`:
 * another tab holds the connection, and this tab's handoff to it would
 * cross a channel every same-origin tab reads. Both lock the paired secret
 * form, with their reason, before anything is typed.
 */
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

/**
 * The chat whose `/` inventory the composer lists: a worktree chat, or a
 * Cowork chat that the computer resolves to its Work Entry.
 */
export type DirectInventoryChat =
  | { readonly kind: 'worktree'; readonly chatId: string }
  | { readonly kind: 'standalone'; readonly chatId: string };

/** A receipt's result, or undefined for a refusal. */
function resultOf(
  receipt: ShellCommandReceipt,
): Record<string, unknown> | undefined {
  return receipt.ok === false || receipt.error !== undefined
    ? undefined
    : receipt.result;
}

/** The read's value, or `refused` when the computer could not answer it. */
async function orRefused<T>(read: Promise<T>, refused: T): Promise<T> {
  try {
    return await read;
  } catch {
    return refused;
  }
}

/**
 * A menu read's result. Rejects when the read fails in transit or the
 * computer refuses it; undefined when the computer's release does not serve
 * the read at all, which no retry fixes.
 */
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

/** The computer's discovery list. Rejects when the read failed. */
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

/** The chat's inventory rows. Rejects when the list failed. */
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

/**
 * The Mods the chat's last discovery on the computer forecast its next launch
 * to skip; empty when the read failed or was refused, or the computer
 * predates the forecast.
 */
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

/**
 * The computer's insert text for one row, after enabling it; or null when
 * the row must not be inserted.
 */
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

/** The computer's file matches. Rejects when the read failed. */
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

/**
 * The computer's plugin catalog. Rejects when the read fails or is refused,
 * so the picker keeps its last catalog instead of showing an empty one.
 */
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

/**
 * Stores one attachment through the target's client before the send that
 * names it: on a directly controlled computer, or in cloud storage for a
 * cloud chat. Every host gets the same limits, so the composer reports the
 * same errors.
 */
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
    // Composer ingestion admits only cloud media types.
    mediaType: file.type,
    bytes,
    contentSha256: hex(digest),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

/** Provides the direct computer's client and its secret-answer support. */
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
