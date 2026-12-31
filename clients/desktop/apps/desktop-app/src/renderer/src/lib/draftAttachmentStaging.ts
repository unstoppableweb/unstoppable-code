import {
  STANDALONE_CHAT_PROJECT_ID,
  type AttachmentMeta,
  type ClipboardAttachmentData,
  type PromotedAttachmentReceipt,
} from '@canopy/desktop-shared/types';
import {
  encodeChatDraftAttachmentScope,
  parseChatDraftAttachmentScope,
} from '@canopy/desktop-shared/lib/chat-draft-attachment-scope';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isOrgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isRemoteWindow } from '@/client/relay-call';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isRegisteredCoworkWorkspaceId } from '@/lib/cowork-registry';
import { useChatStore } from '@/stores/chatStore';
import {
  composerRecoveryKey,
  composerRecoveryStore,
} from '@/stores/composerRecoveryStore';
import { useFileListStore } from '@/stores/fileListStore';
import { useWorkspaceItemsStore } from '@/stores/workspaceItemsStore';

export interface DraftAttachmentChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

interface StagedEntry {
  readonly target: DraftAttachmentChatTarget;
  readonly generation: number;
  readonly filename: string;
  reserved: boolean;
}

const registry = new Map<string, StagedEntry>();
const discardedPaths = new Set<string>();
const generations = new Map<string, number>();
const trackedTargets = new Map<string, DraftAttachmentChatTarget>();

function chatKey(target: { projectId: string; chatId: string }): string {
  return `${target.projectId}\u0000${target.chatId}`;
}

function generationOf(target: { projectId: string; chatId: string }): number {
  return generations.get(chatKey(target)) ?? 0;
}

function sameChat(
  a: { projectId: string; chatId: string },
  b: { projectId: string; chatId: string },
): boolean {
  return a.projectId === b.projectId && a.chatId === b.chatId;
}

export function isDraftAttachmentStagingTarget(
  target: DraftAttachmentChatTarget | null | undefined,
  composer: { terminalMode: boolean; editing: boolean },
): target is DraftAttachmentChatTarget {
  if (!target || composer.terminalMode || composer.editing) return false;
  const { projectId, worktreeId, chatId } = target;
  if (
    projectId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(projectId) ||
    isWebCoreScope(projectId) ||
    isWebCoreScope(worktreeId) ||
    isPairedComputerId(projectId) ||
    isPairedComputerId(worktreeId)
  )
    return false;
  if (
    !isOrgDefaultCoworkWorkspaceId(projectId) &&
    !isRegisteredCoworkWorkspaceId(projectId)
  )
    return false;
  if (encodeChatDraftAttachmentScope(projectId) === null) return false;
  const scope = encodeChatDraftAttachmentScope(chatId);
  if (scope === null || parseChatDraftAttachmentScope(scope) !== chatId)
    return false;
  return !isRemoteWindow();
}

export function isStagedDraftAttachment(absolutePath: string): boolean {
  return registry.has(absolutePath);
}

export function hasSendingDraftAttachments(target: {
  projectId: string;
  chatId: string;
}): boolean {
  return [...registry.values()].some(
    (entry) => entry.reserved && sameChat(entry.target, target),
  );
}

function reportDiscardFailure(error: unknown): void {
  reportClientAppError(error, {
    source: 'chat_input.draft_attachment_discard',
  });
}

function discardByName(
  target: { projectId: string; chatId: string },
  filenames: string[],
): void {
  if (filenames.length === 0) return;
  void window.api.workspaceItems
    .discardDraftAttachments({
      projectId: target.projectId,
      chatId: target.chatId,
      filenames,
    })
    .then((result) => {
      if (result.failed.length > 0)
        reportDiscardFailure(
          new Error(
            `Couldn't discard ${result.failed.length} staged attachment(s)`,
          ),
        );
    })
    .catch(reportDiscardFailure);
}

function forget(paths: readonly string[]): void {
  for (const path of paths) {
    registry.delete(path);
    discardedPaths.add(path);
  }
}

export function captureDraftAttachmentTarget(
  target: DraftAttachmentChatTarget,
  isCurrent?: () => boolean,
): () => boolean {
  const captured = { ...target };
  const generation = generationOf(captured);
  trackedTargets.set(chatKey(captured), captured);
  ensureRetirementWatch();
  return () => generationOf(captured) === generation && isCurrent?.() !== false;
}

export async function stageDraftAttachments(
  target: DraftAttachmentChatTarget,
  filePaths: string[],
  clipboardItems: ClipboardAttachmentData[] | undefined,
  isCurrent?: () => boolean,
): Promise<AttachmentMeta[]> {
  if (isCurrent?.() === false) return [];
  const scope = encodeChatDraftAttachmentScope(target.chatId);
  if (scope === null) throw new Error('Invalid chat draft attachment scope');
  const captured = { ...target };
  const canAdd = captureDraftAttachmentTarget(captured, isCurrent);
  const result = await window.api.importWorktreeAttachments({
    projectId: captured.projectId,
    worktreeId: scope,
    filePaths,
    clipboardItems,
  });
  if (!canAdd()) {
    discardByName(
      captured,
      result.attachments.map((attachment) => attachment.filename),
    );
    return [];
  }
  for (const attachment of result.attachments) {
    discardedPaths.delete(attachment.absolutePath);
    registry.set(attachment.absolutePath, {
      target: captured,
      generation: generationOf(captured),
      filename: attachment.filename,
      reserved: false,
    });
  }
  return result.attachments;
}

export function addStagedDraftAttachments(
  target: DraftAttachmentChatTarget,
  attachments: AttachmentMeta[],
  isCurrent?: () => boolean,
): void {
  const live = attachments.filter((attachment) =>
    registry.has(attachment.absolutePath),
  );
  if (isCurrent?.() === false) {
    for (const attachment of live)
      discardRemovedDraftAttachment(attachment.absolutePath);
  } else if (live.length > 0) {
    useChatStore.getState().addPendingAttachments(live, target);
  }
}

export function discardRemovedDraftAttachment(absolutePath: string): void {
  const entry = registry.get(absolutePath);
  if (!entry || entry.reserved) return;
  forget([absolutePath]);
  discardByName(entry.target, [entry.filename]);
}

export function retireDraftAttachments(target: {
  projectId: string;
  chatId: string;
}): void {
  const key = chatKey(target);
  generations.set(key, (generations.get(key) ?? 0) + 1);
  const tracked = trackedTargets.get(key);
  if (tracked) composerRecoveryStore.forget(composerRecoveryKey(tracked));
  const names: string[] = [];
  const paths: string[] = [];
  for (const [path, entry] of registry) {
    if (entry.reserved || !sameChat(entry.target, target)) continue;
    names.push(entry.filename);
    paths.push(path);
  }
  forget(paths);
  discardByName(target, names);
}

export function retireDraftAttachmentsForTab(tabId: string): void {
  for (const target of trackedTargets.values()) {
    if (target.chatId !== tabId) continue;
    const tab = useChatStore
      .getState()
      .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
        (candidate) => candidate.id === tabId,
      );
    retireDraftAttachments(target);
    for (const tile of tab?.pendingAttachments ?? []) {
      if (discardedPaths.has(tile.absolutePath))
        useChatStore
          .getState()
          .removePendingAttachment(tile.absolutePath, target);
    }
  }
}

let retirementWatchInstalled = false;
function ensureRetirementWatch(): void {
  if (retirementWatchInstalled) return;
  retirementWatchInstalled = true;
  useChatStore.subscribe((state, previous) => {
    if (state.worktreeChats === previous.worktreeChats) return;
    for (const [key, target] of trackedTargets) {
      const scope = `${target.projectId}/${target.worktreeId}`;
      if (
        previous.worktreeChats[scope]?.tabs.some(
          (tab) => tab.id === target.chatId,
        ) &&
        !state.worktreeChats[scope]?.tabs.some(
          (tab) => tab.id === target.chatId,
        )
      ) {
        retireDraftAttachments(target);
        trackedTargets.delete(key);
      }
    }
    if (discardedPaths.size === 0) return;
    const stale: {
      path: string;
      target: DraftAttachmentChatTarget;
    }[] = [];
    for (const [key, chats] of Object.entries(state.worktreeChats)) {
      if (previous.worktreeChats[key] === chats) continue;
      const separator = key.indexOf('/');
      const projectId = key.slice(0, separator);
      const worktreeId = key.slice(separator + 1);
      for (const tab of chats.tabs) {
        for (const attachment of tab.pendingAttachments ?? []) {
          if (discardedPaths.has(attachment.absolutePath))
            stale.push({
              path: attachment.absolutePath,
              target: { projectId, worktreeId, chatId: tab.id },
            });
        }
      }
    }
    if (stale.length === 0) return;
    queueMicrotask(() => {
      const chatStore = useChatStore.getState();
      for (const { path, target } of stale)
        chatStore.removePendingAttachment(path, target);
    });
  });
}

export class DraftAttachmentPromotionError extends Error {
  readonly reason: unknown;

  constructor(reason: unknown) {
    super(
      `Couldn't confirm publication of a staged attachment; a project copy may remain: ${
        reason instanceof Error ? reason.message : String(reason)
      }`,
    );
    this.name = 'DraftAttachmentPromotionError';
    this.reason = reason;
  }
}

interface Member {
  readonly tile: AttachmentMeta;
  readonly staged?: StagedEntry;
  promoted?: AttachmentMeta;
  receipt?: PromotedAttachmentReceipt;
}

type SettlementState = 'reserved' | 'settling' | 'settled';

export interface DraftAttachmentSubmission {
  promote(): Promise<AttachmentMeta[]>;
  isCurrentDraft(): boolean;
  settleAccepted(): boolean;
  settleOwnerChanged(dispatchInvoked: boolean): void;
  settleAmbiguous(): AttachmentMeta[] | null;
  settlePreDispatchFailure(): Promise<AttachmentMeta[] | null>;
}

export function reserveDraftAttachmentSubmission(
  target: DraftAttachmentChatTarget | undefined,
  tiles: readonly AttachmentMeta[],
  ownsSubmission: () => boolean = () => true,
): DraftAttachmentSubmission | null | false {
  if (
    tiles.some((tile) => {
      const entry = registry.get(tile.absolutePath);
      return (
        discardedPaths.has(tile.absolutePath) ||
        Boolean(
          entry &&
          (!target ||
            entry.reserved ||
            !sameChat(entry.target, target) ||
            entry.generation !== generationOf(target)),
        )
      );
    })
  )
    return false;
  if (!target) return null;
  const members: Member[] = tiles.map((tile) => {
    const entry = registry.get(tile.absolutePath);
    return entry && !entry.reserved && sameChat(entry.target, target)
      ? { tile, staged: entry }
      : { tile };
  });
  if (!members.some((member) => member.staged)) return null;
  for (const member of members) {
    if (member.staged) member.staged.reserved = true;
  }
  const captured = { ...target };
  const generation = generationOf(captured);
  let state: SettlementState = 'reserved';
  let projectMayHaveChanged = false;

  const claim = (): boolean => {
    if (state !== 'reserved') return false;
    state = 'settling';
    return true;
  };
  const refreshProject = (): void => {
    if (!projectMayHaveChanged) return;
    void useWorkspaceItemsStore
      .getState()
      .loadAttachments(captured.projectId, captured.worktreeId)
      .catch((error: unknown) =>
        reportClientAppError(error, {
          source: 'chat_input.draft_attachment_refresh',
        }),
      );
    const fileStore = useFileListStore.getState();
    fileStore.invalidate(captured.projectId, captured.worktreeId);
    void fileStore.fetchFileIndex(captured.projectId, captured.worktreeId);
  };
  const discardOriginals = (selected: readonly Member[]): void => {
    const names: string[] = [];
    const paths: string[] = [];
    for (const member of selected) {
      if (!member.staged) continue;
      names.push(member.staged.filename);
      paths.push(member.tile.absolutePath);
    }
    forget(paths);
    discardByName(captured, names);
  };
  const unreserve = (member: Member): void => {
    if (member.staged) member.staged.reserved = false;
  };
  const isCurrentDraft = (): boolean =>
    ownsSubmission() && generationOf(captured) === generation;
  const promotionReceipts = (): PromotedAttachmentReceipt[] =>
    members.flatMap((member) => (member.receipt ? [member.receipt] : []));
  const rollback = async (
    receipts: PromotedAttachmentReceipt[],
  ): Promise<Set<string>> => {
    const removed = new Set<string>();
    if (receipts.length > 0) {
      try {
        const result =
          await window.api.workspaceItems.rollbackPromotedAttachments({
            projectId: captured.projectId,
            receipts,
          });
        for (const name of result.removed) removed.add(name);
      } catch (error) {
        reportClientAppError(error, {
          source: 'chat_input.draft_attachment_rollback',
        });
      }
    }
    return removed;
  };
  const sendable = (member: Member): AttachmentMeta =>
    member.promoted ?? member.tile;

  return {
    async promote(): Promise<AttachmentMeta[]> {
      for (const member of members) {
        if (!isCurrentDraft()) throw new Error('Chat draft retired');
        if (!member.staged || member.promoted) continue;
        projectMayHaveChanged = true;
        let response;
        try {
          response = await window.api.workspaceItems.importAttachments({
            projectId: captured.projectId,
            worktreeId: captured.worktreeId,
            filePaths: [member.tile.absolutePath],
          });
        } catch (error) {
          throw new DraftAttachmentPromotionError(error);
        }
        const [copied, ...extra] = response.attachments;
        if (!copied || extra.length > 0)
          throw new DraftAttachmentPromotionError(
            new Error('Unexpected promotion result'),
          );
        member.receipt = {
          filename: copied.filename,
          sizeBytes: copied.sizeBytes,
          createdAt: copied.createdAt,
        };
        if (!ownsSubmission()) {
          void rollback([member.receipt]);
          throw new Error('Chat draft retired');
        }
        member.promoted = {
          filename: copied.filename,
          absolutePath: copied.absolutePath,
          sizeBytes: copied.sizeBytes,
          ...(member.tile.promptKind
            ? { promptKind: member.tile.promptKind }
            : {}),
        };
      }
      if (!isCurrentDraft()) throw new Error('Chat draft retired');
      return members.map(sendable);
    },

    isCurrentDraft,

    settleOwnerChanged(dispatchInvoked): void {
      if (!claim()) return;
      if (!dispatchInvoked) void rollback(promotionReceipts());
      discardOriginals(members);
      state = 'settled';
    },

    settleAccepted(): boolean {
      if (!claim()) return false;
      discardOriginals(members.filter((member) => member.promoted));
      for (const member of members) unreserve(member);
      state = 'settled';
      refreshProject();
      return true;
    },

    settleAmbiguous(): AttachmentMeta[] | null {
      if (!claim()) return null;
      discardOriginals(members.filter((member) => member.promoted));
      for (const member of members) unreserve(member);
      state = 'settled';
      refreshProject();
      return isCurrentDraft() ? members.map(sendable) : null;
    },

    async settlePreDispatchFailure(): Promise<AttachmentMeta[] | null> {
      if (!claim()) return null;
      const receipts = promotionReceipts();
      const removed = await rollback(receipts);
      const remaining = receipts.filter(
        (receipt) => !removed.has(receipt.filename),
      );
      const verified = new Set<string>();
      if (ownsSubmission() && remaining.length > 0) {
        reportClientAppError(
          new Error(
            `${remaining.length} published attachment(s) may remain after a refused send`,
          ),
          { source: 'chat_input.draft_attachment_rollback' },
        );
        try {
          const result =
            await window.api.workspaceItems.rollbackPromotedAttachments({
              projectId: captured.projectId,
              receipts: remaining,
              reconcileOnly: true,
            });
          for (const name of result.verified ?? []) verified.add(name);
        } catch (error) {
          reportClientAppError(error, {
            source: 'chat_input.draft_attachment_rollback',
          });
        }
      }
      const retained = (member: Member): boolean =>
        Boolean(member.receipt && verified.has(member.receipt.filename));
      for (const member of members) unreserve(member);
      state = 'settled';
      if (ownsSubmission()) refreshProject();
      if (!isCurrentDraft()) {
        discardOriginals(members);
        return null;
      }
      discardOriginals(members.filter(retained));
      return members.map((member) =>
        retained(member) ? sendable(member) : member.tile,
      );
    },
  };
}
