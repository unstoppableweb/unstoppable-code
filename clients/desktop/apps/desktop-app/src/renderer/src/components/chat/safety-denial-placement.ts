import type { ApprovalSafetyDeniedInfo } from '@canopy/protocol/approvals';
import { isUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type { ChatMessage } from '@/stores/chat/types';
import type { DisplayMessage } from './types';

function receiptOf(message: ChatMessage): ApprovalSafetyDeniedInfo | null {
  if (message.role !== 'system' || message.blocks.length !== 1) return null;
  const block = message.blocks[0];
  return block?.type === 'approval_safety_denied_info' ? block : null;
}

const placedMessages = new WeakMap<
  ChatMessage,
  { signature: string; message: ChatMessage }
>();

function withReceipts(
  message: ChatMessage,
  receipts: readonly ApprovalSafetyDeniedInfo[],
): ChatMessage {
  const signature = receipts.map((receipt) => receipt.receiptId).join('\0');
  const cached = placedMessages.get(message);
  if (cached?.signature === signature) return cached.message;
  const rowEndIndexById = new Map<string, number>();
  message.blocks.forEach((block, index) => {
    if (block.type !== 'tool_use') return;
    let rowEnd = index;
    let next = message.blocks[rowEnd + 1];
    while (next?.type === 'tool_result' && next.toolUseId === block.toolUseId) {
      rowEnd += 1;
      next = message.blocks[rowEnd + 1];
    }
    rowEndIndexById.set(block.toolUseId, rowEnd);
  });
  const insertions = new Map<number, ApprovalSafetyDeniedInfo[]>();
  for (const receipt of receipts) {
    const index =
      receipt.toolUseId === undefined
        ? undefined
        : rowEndIndexById.get(receipt.toolUseId);
    if (index === undefined) continue;
    insertions.set(index, [...(insertions.get(index) ?? []), receipt]);
  }
  const blocks = message.blocks.flatMap((block, index) => [
    block,
    ...(insertions.get(index) ?? []),
  ]);
  const placed: ChatMessage = { ...message, blocks };
  placedMessages.set(message, { signature, message: placed });
  return placed;
}

export function placeSafetyDenialReceipts(
  messages: ChatMessage[],
): ChatMessage[] {
  if (!messages.some((message) => receiptOf(message) !== null)) {
    return messages;
  }

  const rowIndexesById = new Map<string, number[]>();
  const turnByIndex: (string | undefined)[] = [];
  let turnUserMessageId: string | undefined;
  messages.forEach((message, index) => {
    if (
      isUserTurnBoundary(message) &&
      message.parentBlockId === undefined &&
      message.parentToolUseId === undefined
    )
      turnUserMessageId = message.id;
    turnByIndex[index] = turnUserMessageId;
    if (message.role === 'system') return;
    for (const block of message.blocks) {
      if (block.type !== 'tool_use') continue;
      const indexes = rowIndexesById.get(block.toolUseId) ?? [];
      if (indexes[indexes.length - 1] !== index) indexes.push(index);
      rowIndexesById.set(block.toolUseId, indexes);
    }
  });

  const seen = new Set<string>();
  const placedByIndex = new Map<number, ApprovalSafetyDeniedInfo[]>();
  const removed = new Set<number>();
  messages.forEach((message, index) => {
    const receipt = receiptOf(message);
    if (!receipt) return;
    if (seen.has(receipt.receiptId)) {
      removed.add(index);
      return;
    }
    seen.add(receipt.receiptId);
    const indexes =
      receipt.toolUseId === undefined
        ? undefined
        : rowIndexesById.get(receipt.toolUseId);
    if (!indexes) return;
    const origin = receipt.turnUserMessageId ?? turnByIndex[index];
    const originCandidates = indexes.filter(
      (rowIndex) => turnByIndex[rowIndex] === origin,
    );
    const threadCandidates =
      receipt.subagentId === undefined
        ? []
        : originCandidates.filter(
            (rowIndex) =>
              messages[rowIndex]?.codexThreadId === receipt.subagentId,
          );
    const candidates =
      threadCandidates.length > 0 ? threadCandidates : originCandidates;
    if (candidates.length !== 1) return;
    const target = candidates[0];
    if (target === undefined) return;
    const targetMessage = messages[target];
    if (
      receipt.subagentId !== undefined &&
      (targetMessage?.codexThreadId !== undefined
        ? targetMessage.codexThreadId !== receipt.subagentId
        : targetMessage?.parentBlockId === undefined &&
          targetMessage?.parentToolUseId === undefined)
    )
      return;
    const list = placedByIndex.get(target) ?? [];
    list.push(receipt);
    placedByIndex.set(target, list);
    removed.add(index);
  });

  if (removed.size === 0) return messages;
  return messages.flatMap((message, index) => {
    if (removed.has(index)) return [];
    const receipts = placedByIndex.get(index);
    return receipts ? [withReceipts(message, receipts)] : [message];
  });
}

export function displayMessageHasSafetyDenial(
  message: DisplayMessage,
): boolean {
  return message.blocks.some(
    (block) => block.type === 'approval_safety_denied_info',
  );
}
