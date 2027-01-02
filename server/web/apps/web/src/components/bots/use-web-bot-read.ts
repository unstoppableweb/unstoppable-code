'use client';

import { useEffect, useState } from 'react';

export interface WebBotRead<Reply> {
  readonly reply: Reply | null | undefined;
  readonly failed: boolean;
  readonly retry: () => void;
}

export interface WebBotReadOptions {
  readonly keepLastReply?: boolean;
  readonly subscribe?: (listener: () => void) => () => void;
}

export function useWebBotRead<Reply>(
  read: (botId: string) => Promise<Reply | null>,
  botId: string,
  { keepLastReply = false, subscribe }: WebBotReadOptions = {},
): WebBotRead<Reply> {
  const [shown, setShown] = useState<{
    readonly botId: string;
    readonly read: (botId: string) => Promise<Reply | null>;
    readonly reply: Reply | null;
    readonly failedRead: ((botId: string) => Promise<Reply | null>) | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void read(botId).then((reply) => {
      if (cancelled) return;
      setShown((current) =>
        keepLastReply &&
        reply === null &&
        current?.botId === botId &&
        current.reply !== null
          ? { ...current, failedRead: read }
          : { botId, read, reply, failedRead: reply === null ? read : null },
      );
    });
    return (): void => {
      cancelled = true;
    };
  }, [read, botId, attempt, keepLastReply]);
  useEffect(() => {
    const readAgain = (): void => setAttempt((current) => current + 1);
    window.addEventListener('focus', readAgain);
    const unsubscribe = subscribe?.(readAgain);
    return (): void => {
      window.removeEventListener('focus', readAgain);
      unsubscribe?.();
    };
  }, [subscribe]);
  const outdated =
    keepLastReply && shown?.reply === null && shown.read !== read;
  return {
    reply: shown?.botId === botId && !outdated ? shown.reply : undefined,
    failed: shown?.botId === botId && shown.failedRead === read,
    retry: (): void => {
      if (!keepLastReply) setShown(null);
      setAttempt((current) => current + 1);
    },
  };
}
