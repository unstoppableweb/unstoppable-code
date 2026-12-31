import { formatPendingInstructionBlock } from '@canopy/core-runtime/node/chat/state/lib/terminal-transcript-merge';
import { isInputLedger } from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';

type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
export type PendingInstruction = NonNullable<
  ChatTab['pendingSystemInstructions']
>[number];

export function storedInstructions(
  tab: ChatTab | undefined,
  ids: readonly string[] | undefined,
): PendingInstruction[] {
  if (!ids?.length) return [];
  const named = new Set(ids);
  return (tab?.pendingSystemInstructions ?? [])
    .filter(({ id }) => named.has(id))
    .map(({ id, text }) => ({ id, text }));
}

const MAX_OWED_INSTRUCTIONS = 100;

export function owedInstructions(
  tab: ChatTab | undefined,
): PendingInstruction[] {
  return (tab?.pendingSystemInstructions ?? [])
    .filter(({ id }) => id.length > 0 && id.length <= 512)
    .slice(0, MAX_OWED_INSTRUCTIONS)
    .map(({ id, text }) => ({ id, text }));
}

export function deliverableInstructions(
  tab: ChatTab | undefined,
  messageId: string,
  ids: readonly string[] | undefined,
): PendingInstruction[] {
  const stored = storedInstructions(tab, ids);
  const ledger = tab?.inputDelivery;
  if (stored.length === 0 || !isInputLedger(ledger)) return stored;
  const steering = new Set(
    ledger.rows
      .filter(
        ({ id, state }) =>
          id !== messageId && (state === 'sending' || state === 'pending'),
      )
      .flatMap(({ payload }) => payload.pendingSystemInstructions ?? [])
      .map(({ id }) => id),
  );
  return stored.filter(({ id }) => !steering.has(id));
}

export async function readDeliverableInstructions(
  repository: Pick<ChatStateV2Repository, 'getState'>,
  target: {
    readonly scope: { readonly projectId: string; readonly worktreeId: string };
    readonly chatId: string;
    readonly messageId: string;
  },
  ids: readonly string[] | undefined,
): Promise<PendingInstruction[]> {
  if (!ids?.length) return [];
  const { tabsFile } = await repository.getState(target.scope, {
    chatIds: [target.chatId],
  });
  return deliverableInstructions(
    tabsFile.tabs.find(({ id }) => id === target.chatId),
    target.messageId,
    ids,
  );
}

export function remainingInstructions(
  tab: ChatTab | undefined,
  consumed: readonly PendingInstruction[],
): PendingInstruction[] | undefined {
  const stored = tab?.pendingSystemInstructions ?? [];
  const remaining = stored.filter(
    ({ id, text }) =>
      !consumed.some((sent) => sent.id === id && sent.text === text),
  );
  return remaining.length === stored.length ? undefined : remaining;
}

export function instructedPrompt(
  instructions: readonly PendingInstruction[],
  text: string,
): string {
  const block = formatPendingInstructionBlock([...instructions]);
  return block ? [block, '', text].join('\n') : text;
}
