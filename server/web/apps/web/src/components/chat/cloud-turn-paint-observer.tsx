'use client';

import { useLayoutEffect, type JSX } from 'react';
import { useChatStore } from '@canopy/app-state';
import {
  cloudFirstTextMessageId,
  observeCloudTextCommit,
} from '@/lib/cloud-client/cloud-turn-latency';

/** Mounted only alongside the selected chat's real shared transcript. */
export function CloudTurnPaintObserver({
  chatId,
}: {
  readonly chatId: string;
}): JSX.Element {
  const messageId = useChatStore((state) => {
    const expected = cloudFirstTextMessageId(chatId);
    if (expected === undefined) return undefined;
    const messages = state.threads[chatId]?.messages;
    // The new assistant row is at the tail, possibly followed by its timer.
    // Walk backwards to avoid traversing the accumulated history on deltas.
    for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
      if (messages?.[index]?.messageId === expected) return expected;
    }
    return undefined;
  });
  useLayoutEffect(() => {
    if (messageId === undefined) return;
    return observeCloudTextCommit(chatId, messageId);
  }, [chatId, messageId]);
  return <></>;
}
