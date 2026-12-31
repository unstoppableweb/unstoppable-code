import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

/**
 * Whether the Bot being archived or deleted is shared, from this computer's
 * share record as read when its confirm opened.
 * `unknown`: the record couldn't be read, so it may be shared.
 */
export type BotShareRead = 'reading' | 'shared' | 'not_shared' | 'unknown';

export interface BotShareReadState {
  /** The confirming Bot's share state; null when no Bot is confirming. */
  readonly read: BotShareRead | null;
  /** The share state is still being read: the confirm waits. */
  readonly reading: boolean;
  /**
   * What the confirm says about sharing: `shared`, or `unknown` when the
   * read failed and the Bot may be shared; null when it isn't shared.
   */
  readonly offer: 'shared' | 'unknown' | null;
}

/**
 * CAN-9525: what Archive and Delete say about the confirming Bot's sharing.
 * Main stops the share itself, in its per-Bot share queue: Delete since
 * CAN-9594, Archive since CAN-9988 (with the person's "Stop sharing too?"
 * choice). Main reads the record again at its turn, so a share made after
 * the confirm opened is stopped too. Rule N (a′): the state comes from this
 * computer's share record (`shareGetRecord`), never from the share preview.
 * A late answer for another Bot does nothing.
 */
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

/** Rule N (a′): the share this computer's record holds, or null for none. */
export async function readShareRecord(botId: string): Promise<string | null> {
  const record = await window.api.bots.shareGetRecord({
    botId,
    recordOnly: true,
  });
  return record.sharedBotId;
}
