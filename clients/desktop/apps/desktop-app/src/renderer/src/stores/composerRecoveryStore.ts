import type { Descendant } from 'slate';
import {
  composerRecoveryTranscriptHead,
  createComposerRecoveryStore,
  type ComposerRecoveryTranscriptHead,
  type ComposerRecoveryTranscriptMessage,
} from '@canopy/ui-app/composer-recovery';
import type { LiveShareAttachedQuote } from '@/live-share/live-share-comments';
import type {
  AppAdvisorBotContextProject,
  AttachmentMeta,
} from '@canopy/desktop-shared/types';
import { messageHasAgentActivity } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import type { EditorSelectionContext } from '@/lib/editorSelectionContext';
import { chatBannerKey } from '@/stores/aiCreditsBannerStore';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import type {
  ChatMessage,
  QueuedChatMessage,
  QueuedWithoutDispatchLocation,
} from '@/stores/chat/types';

export interface DesktopComposerReservedInputs {
  localAccountEpoch?: number;
  attachments: readonly AttachmentMeta[];
  selections: readonly EditorSelectionContext[];
  revertAttachmentPath?: string;
  quote?: LiveShareAttachedQuote;
  contextProject?: AppAdvisorBotContextProject;
}

export const composerRecoveryStore = createComposerRecoveryStore<
  Descendant[],
  DesktopComposerReservedInputs
>();

export const composerRecoveryKey = chatBannerKey;

registerPairedTeardown('composer recovery', (drops) => {
  for (const key of composerRecoveryStore.keys())
    if (drops(key)) composerRecoveryStore.forget(key);
});

export function restoreRejectedComposerInputs(
  key: string,
  generation: number,
  restore: () => void,
): void {
  if (composerRecoveryStore.get(key)?.generation !== generation) {
    restore();
    return;
  }
  if (!composerRecoveryStore.claim(key, generation)) return;
  try {
    restore();
    composerRecoveryStore.settle(key, generation, 'reserved-inputs-restored');
  } finally {
    composerRecoveryStore.unclaim(key, generation);
  }
}

export function handOffComposerRecoveryToQueue(
  key: string | undefined,
  generation: number | undefined,
  location: QueuedWithoutDispatchLocation,
): void {
  if (location !== 'host' || key === undefined || generation === undefined) {
    return;
  }
  composerRecoveryStore.release(key, generation);
}

export function settleAcceptedComposerRecovery(
  key: string | undefined,
  generation: number | undefined,
): void {
  if (key === undefined || generation === undefined) return;
  queueMicrotask(() =>
    composerRecoveryStore.settle(key, generation, 'accepted'),
  );
}

export type HeldQueueRows = ReadonlyMap<string, string>;

function isCreditHeldQueueRow(row: QueuedChatMessage): boolean {
  return (
    row.retryable === true || row.retryBlockedReason === 'insufficient_credits'
  );
}

export function advanceHeldQueueRows(
  held: HeldQueueRows,
  rows: readonly QueuedChatMessage[] | undefined,
): { held: Map<string, string>; releasedTexts: string[] } {
  const next = new Map<string, string>();
  if (!rows) return { held: next, releasedTexts: [] };
  const present = new Map<string, QueuedChatMessage>();
  for (const row of rows) {
    if (row.hostQueueEntryId !== undefined) {
      present.set(row.hostQueueEntryId, row);
    }
  }
  const releasedTexts: string[] = [];
  for (const [entryId, text] of held) {
    const row = present.get(entryId);
    if (row) next.set(entryId, row.text);
    else releasedTexts.push(text);
  }
  for (const [entryId, row] of present) {
    if (isCreditHeldQueueRow(row)) next.set(entryId, row.text);
  }
  return { held: next, releasedTexts };
}

export function draftMatchesReleasedHeldRow(
  draftText: string,
  releasedTexts: readonly string[],
): boolean {
  const draft = draftText.trim();
  return (
    draft.length > 0 && releasedTexts.some((text) => text.trim() === draft)
  );
}

export interface HeldQueueDraft {
  key: string | undefined;
  text: string;
  occupancy: {
    attachments: boolean;
    selections: boolean;
    revertAttachment: boolean;
    fileReferences: boolean;
    scheduledSend: boolean;
    queuedEdit: boolean;
    terminal: boolean;
    stashedDraft: boolean;
  };
}

export function bindHeldQueueComposerRecovery(port: {
  subscribe: (listener: () => void) => () => void;
  readQueue: () =>
    | { key: string; rows: readonly QueuedChatMessage[] }
    | undefined;
  readDraft: () => HeldQueueDraft | undefined;
  clearDraft: () => void;
}): () => void {
  const initial = port.readQueue();
  let key = initial?.key;
  let rows = initial?.rows;
  let held: HeldQueueRows = advanceHeldQueueRows(new Map(), rows).held;
  return port.subscribe(() => {
    const current = port.readQueue();
    if (!current || current.key !== key) {
      key = current?.key;
      rows = current?.rows;
      held = advanceHeldQueueRows(new Map(), rows).held;
      return;
    }
    if (current.rows === rows) return;
    rows = current.rows;
    const next = advanceHeldQueueRows(held, rows);
    held = next.held;
    if (next.releasedTexts.length === 0) return;
    const draft = port.readDraft();
    if (
      !draft ||
      draft.key !== key ||
      Object.values(draft.occupancy).some(Boolean) ||
      !draftMatchesReleasedHeldRow(draft.text, next.releasedTexts)
    )
      return;
    port.clearDraft();
  });
}

export function composerRecoveryTranscript(
  messages: readonly ChatMessage[],
): ComposerRecoveryTranscriptMessage[] {
  return messages.map((message) => ({
    id: message.id,
    isUser: message.role === 'user',
    hasAgentActivity: messageHasAgentActivity(message),
  }));
}

export function composerRecoveryHead(
  messages: readonly ChatMessage[],
): ComposerRecoveryTranscriptHead {
  return composerRecoveryTranscriptHead(composerRecoveryTranscript(messages));
}
