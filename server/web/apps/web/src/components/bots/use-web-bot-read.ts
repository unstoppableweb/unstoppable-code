'use client';

import { useEffect, useState } from 'react';

export interface WebBotRead<Reply> {
  readonly reply: Reply | null | undefined;
  readonly retry: () => void;
}

export function useWebBotRead<Reply>(
  read: (botId: string) => Promise<Reply | null>,
  botId: string,
): WebBotRead<Reply> {
  const [shown, setShown] = useState<{
    readonly botId: string;
    readonly reply: Reply | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void read(botId).then((reply) => {
      if (!cancelled) setShown({ botId, reply });
    });
    return (): void => {
      cancelled = true;
    };
  }, [read, botId, attempt]);
  useEffect(() => {
    const readAgain = (): void => setAttempt((current) => current + 1);
    window.addEventListener('focus', readAgain);
    return (): void => window.removeEventListener('focus', readAgain);
  }, []);
  return {
    reply: shown?.botId === botId ? shown.reply : undefined,
    retry: (): void => {
      setShown(null);
      setAttempt((current) => current + 1);
    },
  };
}
