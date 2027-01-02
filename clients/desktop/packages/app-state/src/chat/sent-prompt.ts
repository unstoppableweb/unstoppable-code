export interface SentPromptSummary {
  latest: { id: string; timestamp: number } | null;
  promptCount: number;
  queuedCount: number;
  queuedIds?: readonly string[];
  seenQueuedIds?: ReadonlySet<string>;
  seenQueuedPromptIds?: ReadonlySet<string>;
}

export function detectSentPrompt(
  previous: SentPromptSummary,
  next: SentPromptSummary,
): boolean {
  const sentNewPrompt =
    next.latest !== null &&
    !previous.seenQueuedPromptIds?.has(next.latest.id) &&
    next.latest.id !== previous.latest?.id &&
    next.latest.timestamp >= (previous.latest?.timestamp ?? 0) &&
    next.promptCount + next.queuedCount >
      previous.promptCount + previous.queuedCount;
  const previousQueueIds = previous.queuedIds;
  const nextQueueIds = next.queuedIds;
  const queuedNewPrompt =
    previousQueueIds !== undefined && nextQueueIds !== undefined
      ? nextQueueIds.some(
          (id) =>
            !previous.seenQueuedIds?.has(id) && !previousQueueIds.includes(id),
        )
      : next.queuedCount > previous.queuedCount;
  return sentNewPrompt || queuedNewPrompt;
}
