import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

export type BotShareRead = 'reading' | 'shared' | 'not_shared' | 'unknown';

export interface BotShareReadState {
  readonly read: BotShareRead | null;
  readonly reading: boolean;
  readonly offer: 'shared' | 'unknown' | null;
}

export function useBotShareRead(
  confirmingBotId: string | null,
): BotShareReadState {
  const [readState, setReadState] = useState<{
    readonly botId: string;
    readonly read: BotShareRead;
  } | null>(null);
  const read: BotShareRead | null =
    confirmingBotId === null
      ? null
      : readState?.botId === confirmingBotId
        ? readState.read
        : 'reading';
  useEffect(() => {
    if (confirmingBotId === null) return undefined;
    setReadState({ botId: confirmingBotId, read: 'reading' });
    let cancelled = false;
    void readShareRecord(confirmingBotId).then(
      (sharedBotId) => {
        if (!cancelled)
          setReadState({
            botId: confirmingBotId,
            read: sharedBotId === null ? 'not_shared' : 'shared',
          });
      },
      (readError: unknown) => {
        reportClientAppError(readError);
        if (!cancelled)
          setReadState({ botId: confirmingBotId, read: 'unknown' });
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [confirmingBotId]);
  return {
    read,
    reading: read === 'reading',
    offer: read === 'shared' ? 'shared' : read === 'unknown' ? 'unknown' : null,
  };
}

export async function readShareRecord(botId: string): Promise<string | null> {
  const record = await window.api.bots.shareGetRecord({
    botId,
    recordOnly: true,
  });
  return record.sharedBotId;
}
