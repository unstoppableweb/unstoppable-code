import type {
  RemoteControlChatSummaryEntity,
  RemoteControlFileTreeNode,
} from '@/components/remote-control/remote-control-types';
import {
  compareUtf8,
  DELIVERABLES_DIRECTORY,
  fetchChatDeliverableFiles,
  type CloudDeliverableFile,
} from '@/lib/cloud-client/cloud-deliverables';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

/**
 * Durable-deliverables fallback for the single-root File Explorer (REG-2924).
 *
 * While the sandbox cannot be listed, the `deliverables/` node of the tree is
 * served from the deliverables store in the SAME shape the harness writes to
 * disk — `deliverables/<agentSessionId>/<filename>` — so the live listing can
 * replace it in place once the sandbox answers. One source at a time: this
 * module never merges live and durable rows.
 */

import {
  CLOUD_SANDBOX_NOT_AWAKE_CODES,
  isCloudSandboxNotAwakeCode,
  type CloudSandboxNotAwakeCode,
} from '@canopy/protocol/cloud-session';
export const SANDBOX_NOT_AWAKE_CODES = CLOUD_SANDBOX_NOT_AWAKE_CODES;
export type SandboxNotAwakeCode = CloudSandboxNotAwakeCode;
export const isSandboxNotAwakeCode = isCloudSandboxNotAwakeCode;

export interface DeliverableTreeChat {
  /** Cloud chat external id (what the deliverables API is addressed by). */
  readonly chatId: string;
  /** The session folder name under `deliverables/`. */
  readonly coreAgentSessionId: string;
}

/** Durable deliverables grouped by agent session id; files sorted by name. */
export type DeliverableTree = ReadonlyMap<
  string,
  readonly CloudDeliverableFile[]
>;

export function deliverableTreeChatsOf(
  chatSummaries: readonly RemoteControlChatSummaryEntity[],
  worktreeLocalId: string,
): DeliverableTreeChat[] {
  return chatSummaries.flatMap((summary) =>
    summary.worktreeLocalId === worktreeLocalId &&
    summary.coreAgentSessionId !== undefined
      ? [
          {
            chatId: cloudExternalIdOf(summary.chatId),
            coreAgentSessionId: summary.coreAgentSessionId,
          },
        ]
      : [],
  );
}

export async function fetchDeliverableTree(
  chats: readonly DeliverableTreeChat[],
  webCore: WebCoreConnection | null = null,
): Promise<DeliverableTree> {
  const pages = await Promise.all(
    chats.map((chat) =>
      fetchChatDeliverableFiles(chat.chatId, { strict: true, webCore }),
    ),
  );
  const tree = new Map<string, CloudDeliverableFile[]>();
  chats.forEach((chat, index) => {
    const files = pages[index];
    if (files.length === 0) return;
    const bucket = tree.get(chat.coreAgentSessionId) ?? [];
    bucket.push(...files);
    tree.set(chat.coreAgentSessionId, bucket);
  });
  for (const bucket of tree.values()) {
    bucket.sort((a, b) => compareUtf8(a.filename, b.filename));
  }
  return tree;
}

export function buildDeliverablesFallbackEntries(
  relativeDir: string,
  tree: DeliverableTree,
): RemoteControlFileTreeNode[] {
  if (relativeDir === '') {
    return tree.size === 0
      ? []
      : [{ name: DELIVERABLES_DIRECTORY, isDir: true, savedCopy: true }];
  }
  if (relativeDir === DELIVERABLES_DIRECTORY) {
    return [...tree.keys()]
      .sort(compareUtf8)
      .map((sessionId) => ({ name: sessionId, isDir: true }));
  }
  const prefix = `${DELIVERABLES_DIRECTORY}/`;
  if (!relativeDir.startsWith(prefix)) return [];
  const sessionId = relativeDir.slice(prefix.length);
  const files = sessionId.includes('/') ? undefined : tree.get(sessionId);
  return (files ?? []).map((file) => ({
    name: file.filename,
    isDir: false,
    // The exact `.by-id` locator: `file.read` and download route on it.
    relativePath: file.relativePath,
  }));
}

/**
 * Resolve a LIVE `deliverables/<sessionId>/<filename>` path to its newest
 * durable copy, for a download that found the sandbox asleep after listing.
 */
export async function findDurableDeliverable(
  chats: readonly DeliverableTreeChat[],
  relativePath: string,
  webCore: WebCoreConnection | null = null,
): Promise<{ chatId: string; deliverableId: string } | null> {
  const segments = relativePath.split('/');
  if (segments.length !== 3 || segments[0] !== DELIVERABLES_DIRECTORY) {
    return null;
  }
  const [, sessionId, filename] = segments;
  const matches = chats.filter((chat) => chat.coreAgentSessionId === sessionId);
  if (matches.length === 0) return null;
  const files = (
    await Promise.all(
      matches.map((chat) =>
        fetchChatDeliverableFiles(chat.chatId, { strict: true, webCore }),
      ),
    )
  )
    .flat()
    .filter((file) => file.filename === filename)
    .sort(
      (a, b) =>
        Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
        compareUtf8(b.deliverableId, a.deliverableId),
    );
  const newest = files[0];
  return newest === undefined
    ? null
    : { chatId: newest.chatId, deliverableId: newest.deliverableId };
}

/**
 * The `deliverables/` folder name the selected chat writes to, or `undefined`
 * when nothing is selected, the chat belongs to another worktree, or it has
 * no agent session yet — every case where the listing must stay unfiltered.
 */
export function currentDeliverablesSessionId(
  chatSummaries: readonly RemoteControlChatSummaryEntity[],
  worktreeLocalId: string,
  selectedChatId: string | undefined,
): string | undefined {
  if (selectedChatId === undefined) return undefined;
  const chat = chatSummaries.find(
    (summary) =>
      summary.chatId === selectedChatId &&
      summary.worktreeLocalId === worktreeLocalId,
  );
  return chat?.coreAgentSessionId || undefined;
}

/**
 * Marker for the shared sandbox: every chat of the worktree writes into the
 * same `deliverables/`, so the top-level listing flags the selected chat's
 * own session folder with `currentSession` (rendered as a "This chat" badge,
 * like "Saved copy"). The folder keeps its chat title as secondary text, and
 * every other row — sibling session folders, their titles, file rows, order,
 * and paths — is returned unchanged. Without a current session the listing
 * is returned as-is.
 */
export function markCurrentSessionFolder(
  entries: readonly RemoteControlFileTreeNode[],
  relativeDir: string,
  currentSessionId: string | undefined,
): RemoteControlFileTreeNode[] {
  if (relativeDir !== DELIVERABLES_DIRECTORY || currentSessionId === undefined)
    return [...entries];
  return entries.map((entry) =>
    entry.isDir && entry.name === currentSessionId
      ? { ...entry, currentSession: true }
      : entry,
  );
}

export function withSessionFolderTitles(
  entries: readonly RemoteControlFileTreeNode[],
  relativeDir: string,
  chatSummaries: readonly RemoteControlChatSummaryEntity[],
  worktreeLocalId: string,
  currentSessionId?: string,
): RemoteControlFileTreeNode[] {
  if (relativeDir !== DELIVERABLES_DIRECTORY) return [...entries];
  const titles = new Map<string, string>();
  const candidates = chatSummaries
    .filter((chat) => chat.worktreeLocalId === worktreeLocalId)
    .slice()
    .sort((a, b) => compareUtf8(a.chatId, b.chatId));
  for (const chat of candidates) {
    const title = chat.cloudTitleIsPlaceholder ? '' : chat.title.trim();
    if (
      chat.coreAgentSessionId &&
      title &&
      !titles.has(chat.coreAgentSessionId)
    ) {
      titles.set(chat.coreAgentSessionId, title);
    }
  }
  const titled = entries.map((entry) => {
    const title = entry.isDir ? titles.get(entry.name) : undefined;
    return title === undefined ? entry : { ...entry, secondaryLabel: title };
  });
  return markCurrentSessionFolder(titled, relativeDir, currentSessionId);
}
