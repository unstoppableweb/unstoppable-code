import { randomUUID } from 'node:crypto';
import type {
  ChatCoreMutation,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import type {
  ChangedFileInfo,
  PersistedChatMessage,
  TurnDiffTreeRef,
} from '@canopy/agent-transcript/types';

/**
 * CAN-9199 B3-E: `core.chat.resetToPoint`, ported from Electron main's
 * `lib/chat-reset-to-point.ts`. A reset rolls the worktree's Git state back
 * to the snapshot taken before a user message's turn and appends a
 * `revert_info` system row; the transcript itself is unchanged. The
 * checkouts come through `ChatResetCheckouts`, so this module never reads a
 * workspace registry or a host path from a request, and no refusal message
 * carries a host path (main's restore failure named the repository path).
 */

export type ChatResetRefusalReason =
  | 'unsupported_scope'
  | 'chat_not_found'
  | 'message_not_found'
  | 'no_snapshot'
  | 'no_repos'
  | 'restore_failed';

export class ChatResetToPointRefusal extends Error {
  constructor(
    readonly reason: ChatResetRefusalReason,
    message: string,
    readonly restored?: { readonly done: number; readonly total: number },
  ) {
    super(message);
    this.name = 'ChatResetToPointRefusal';
  }
}

type Scope = { readonly projectId: string; readonly worktreeId: string };

/** One checkout of a worktree; `path` never leaves the host. */
export interface ChatResetCheckout {
  readonly path: string;
  /** Absent for a single-repo worktree. */
  readonly repoId?: string;
  readonly repoName?: string;
}

/** The worktree's checkouts and Git steps a reset runs through. */
export interface ChatResetCheckouts {
  list(scope: Scope): Promise<{
    readonly kind: 'single-repo' | 'multi-repo' | 'cowork';
    readonly checkouts: readonly ChatResetCheckout[];
  }>;
  captureTree(checkout: ChatResetCheckout): Promise<string>;
  restore(
    scope: Scope,
    checkout: ChatResetCheckout,
    ref: TurnDiffTreeRef,
  ): Promise<void>;
  diff(
    checkout: ChatResetCheckout,
    fromTree: string,
    toTree: string,
  ): Promise<ChangedFileInfo[]>;
}

export interface ChatResetPlan {
  readonly userMessage: PersistedChatMessage;
  readonly treeRefs: readonly TurnDiffTreeRef[];
  /** Async questions asked after the reset point, settled by the reset. */
  readonly revertedQuestionIds: ReadonlySet<string>;
}

/** The message and snapshot a reset to `userMessageId` restores. */
export function planChatReset(
  tab: PersistedChatTab | undefined,
  userMessageId: string,
): ChatResetPlan {
  if (!tab)
    throw new ChatResetToPointRefusal('chat_not_found', 'Chat not found.');
  const index = tab.messages.findIndex(
    (message) => message.id === userMessageId && message.role === 'user',
  );
  const userMessage = tab.messages[index];
  if (!userMessage)
    throw new ChatResetToPointRefusal(
      'message_not_found',
      'User message not found in chat.',
    );
  const treeRefs = tab.turnDiffs?.[userMessageId]?.treeRefs ?? [];
  if (treeRefs.length === 0)
    throw new ChatResetToPointRefusal(
      'no_snapshot',
      'No snapshot available for this message.',
    );
  return {
    userMessage,
    treeRefs,
    revertedQuestionIds: new Set(
      tab.messages
        .slice(index + 1)
        .flatMap((message) =>
          message.blocks.flatMap((block) =>
            block.type === 'text' && block.asyncQuestion
              ? [block.asyncQuestion.requestId]
              : [],
          ),
        ),
    ),
  };
}

export interface ChatResetTarget {
  readonly checkout: ChatResetCheckout;
  readonly ref: TurnDiffTreeRef;
}

/** Main's `resolveRepoTargets`: each checkout with the snapshot it restores. */
export function matchChatResetTargets(
  listed: Awaited<ReturnType<ChatResetCheckouts['list']>>,
  treeRefs: readonly TurnDiffTreeRef[],
): ChatResetTarget[] {
  if (listed.kind === 'cowork')
    throw new ChatResetToPointRefusal(
      'unsupported_scope',
      'Revert is only supported for worktree chats.',
    );
  if (listed.kind === 'single-repo') {
    const checkout = listed.checkouts[0];
    const ref = treeRefs.find((candidate) => !candidate.repoId) ?? treeRefs[0];
    if (!checkout)
      throw new ChatResetToPointRefusal(
        'no_repos',
        'Project has no repos to restore.',
      );
    if (!ref)
      throw new ChatResetToPointRefusal(
        'no_snapshot',
        'No snapshot available for this message.',
      );
    return [{ checkout, ref }];
  }
  if (listed.checkouts.length === 0)
    throw new ChatResetToPointRefusal(
      'no_repos',
      'Project has no repos to restore.',
    );
  const byRepo = new Map(
    treeRefs.flatMap((ref) => (ref.repoId ? [[ref.repoId, ref] as const] : [])),
  );
  const missing = listed.checkouts.filter(
    ({ repoId }) => repoId === undefined || !byRepo.has(repoId),
  );
  if (missing.length > 0)
    throw new ChatResetToPointRefusal(
      'no_snapshot',
      `No snapshot available for repo(s): ${missing
        .map(({ repoName, repoId }) => repoName ?? repoId ?? 'unknown')
        .join(', ')}`,
    );
  return listed.checkouts.map((checkout) => ({
    checkout,
    ref: byRepo.get(checkout.repoId ?? '') as TurnDiffTreeRef,
  }));
}

export interface ChatResetChanges {
  readonly files: ChangedFileInfo[];
  readonly totalInsertions: number;
  readonly totalDeletions: number;
}

/**
 * Captures each checkout's pre-reset tree, restores every snapshot in
 * order, then diffs what the reset rolled back. Capture and diff failures
 * are non-fatal (the banner shows fewer files); a restore failure refuses
 * with how many checkouts were already restored and no host path.
 */
export async function restoreChatResetTargets(
  scope: Scope,
  targets: readonly ChatResetTarget[],
  checkouts: ChatResetCheckouts,
  onRestoreError?: (error: unknown) => void,
): Promise<ChatResetChanges> {
  const before = await Promise.all(
    targets.map(({ checkout }) =>
      checkouts.captureTree(checkout).catch((): null => null),
    ),
  );
  for (const [index, { checkout, ref }] of targets.entries()) {
    try {
      await checkouts.restore(scope, checkout, ref);
    } catch (cause) {
      onRestoreError?.(cause);
      const label = checkout.repoName ?? checkout.repoId ?? 'the worktree';
      const partial =
        index > 0
          ? ` ${index} repo(s) already restored — project state is inconsistent and may need manual recovery.`
          : '';
      throw new ChatResetToPointRefusal(
        'restore_failed',
        `Failed to restore ${label} (repo ${index + 1} of ${targets.length}).${partial}`,
        { done: index, total: targets.length },
      );
    }
  }
  const files: ChangedFileInfo[] = [];
  for (const [index, { checkout, ref }] of targets.entries()) {
    const preTree = before[index];
    if (!preTree) continue;
    try {
      for (const file of await checkouts.diff(checkout, preTree, ref.startTree))
        files.push({
          ...file,
          ...(ref.repoId && { repoId: ref.repoId }),
          ...(checkout.repoName && { repoName: checkout.repoName }),
        });
    } catch {
      // Non-fatal: the revert_info banner just shows fewer files.
    }
  }
  return {
    files,
    totalInsertions: files.reduce((sum, file) => sum + file.insertions, 0),
    totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

function summarizeFileLine(file: ChangedFileInfo): string {
  const prefix = file.repoName ? `${file.repoName}/` : '';
  const path =
    file.status === 'renamed' && file.previousPath
      ? `${prefix}${file.previousPath} → ${prefix}${file.path}`
      : `${prefix}${file.path}`;
  return `- ${file.status} \`${path}\` (+${file.insertions}, -${file.deletions})`;
}

/** The revert summary the next message attaches, as main writes it. */
export function buildRevertSummaryMarkdown(
  reverted: PersistedChatMessage,
  { files, totalInsertions, totalDeletions }: ChatResetChanges,
): string {
  const userText = reverted.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text.trim()] : []))
    .filter((text) => text.length > 0)
    .join('\n')
    .trim();
  const sections = [
    '# Reverted turn',
    '',
    'The user clicked "Revert" on the prior turn. Git state has been rolled back to the snapshot taken before that turn began. The chat transcript is unchanged.',
    '',
    `**Reverted user message** (id: \`${reverted.id}\`, sent ${new Date(reverted.timestamp).toISOString()}):`,
    '',
    userText.length > 0
      ? `> ${userText.replace(/\n/g, '\n> ')}`
      : '> _(no text content)_',
    '',
    `**Files rolled back:** ${files.length} (+${totalInsertions}, -${totalDeletions})`,
    '',
    ...(files.length > 0
      ? files.map(summarizeFileLine)
      : [
          '_No tracked file changes were captured in the diff. The reverted turn may have been read-only._',
        ]),
  ];
  return sections.join('\n').trimEnd() + '\n';
}

/** The `revert_info` system row a reset appends. */
export function revertInfoMessage(
  plan: ChatResetPlan,
  changes: ChatResetChanges,
  timestamp: number,
  attachmentPath: string | undefined,
): PersistedChatMessage {
  return {
    id: `msg-revert-${timestamp}-${randomUUID()}`,
    role: 'system',
    blocks: [
      {
        type: 'revert_info',
        timestamp,
        revertedFromMessageId: plan.userMessage.id,
        revertedFromTimestamp: plan.userMessage.timestamp,
        files: changes.files,
        totalInsertions: changes.totalInsertions,
        totalDeletions: changes.totalDeletions,
        treeRefs: [...plan.treeRefs],
        ...(attachmentPath && { attachmentPath }),
      },
    ],
    timestamp,
  };
}

/**
 * The reset's commit against the latest state: the row, the one-shot
 * attachment for the next send, and the reverted questions' removal. A chat
 * removed while Git restored refuses.
 */
export function chatResetMutations(
  current: {
    readonly tabsFile: {
      readonly tabs: readonly PersistedChatTab[];
      readonly pendingQuestions?: readonly {
        readonly chatId: string;
        readonly requestId: string;
      }[];
    };
  },
  chatId: string,
  plan: ChatResetPlan,
  message: PersistedChatMessage,
  attachmentPath: string | undefined,
): ChatCoreMutation[] {
  if (!current.tabsFile.tabs.some(({ id }) => id === chatId))
    throw new ChatResetToPointRefusal(
      'chat_not_found',
      'Chat no longer exists.',
    );
  return [
    { type: 'message.upserted', chatId, message },
    {
      type: 'tab.metadata_patched',
      tabId: chatId,
      patch: { pendingRevertAttachmentPath: attachmentPath ?? null },
    },
    ...(current.tabsFile.pendingQuestions ?? []).flatMap(
      (question): ChatCoreMutation[] =>
        question.chatId === chatId &&
        plan.revertedQuestionIds.has(question.requestId)
          ? [
              {
                type: 'pending_question.removed',
                chatId,
                requestId: question.requestId,
              },
            ]
          : [],
    ),
  ];
}
