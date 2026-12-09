import { useCallback, useEffect, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { resolveSharedResourceErrorMessage } from '@/lib/sharedResourceErrors';

/**
 * Whether the Bot being archived or deleted is shared, from this computer's
 * share record as read when its confirm opened, and again at each confirm.
 * `unknown`: the record couldn't be read, so it may be shared.
 */
export type BotShareRead = 'reading' | 'shared' | 'not_shared' | 'unknown';

export interface StopSharingFirst {
  /** The confirming Bot's share state; null when no Bot is confirming. */
  readonly read: BotShareRead | null;
  /** The share state is still being read: the confirm waits. */
  readonly reading: boolean;
  /**
   * What the confirm says about sharing: `shared`, or `unknown` when the
   * read failed and the Bot may be shared; null when it isn't shared.
   */
  readonly offer: 'shared' | 'unknown' | null;
  /** A stop is in flight: confirm, Cancel and another Bot's confirm wait. */
  readonly stopping: boolean;
  /** Why the last stop failed, in the share dialog's words. */
  readonly error: string | null;
  /**
   * Rule U: the last stop of the confirming Bot's share failed because this
   * computer couldn't read the share (`share_state_unreadable`), the cloud
   * couldn't confirm it gone (`unconfirmed`), or another account made it
   * (`other_account`). Nothing was stopped; the next confirm (Delete
   * anyway, Archive anyway) forgets that share here and goes on. Only ever
   * for the Bot whose stop failed (rule T), and only for the share record
   * the refusal was about (rule N): a record replaced since is
   * `changed_elsewhere`, which closes the offer and reads the share again.
   */
  readonly forgetOffered: boolean;
  readonly clearError: () => void;
  /**
   * Reads `botId`'s share record again, stops the share it holds (none is a
   * no-op), then runs `then` only while `botId` is still the confirming Bot.
   * One stop at a time; a call during a stop, or while the share state is
   * still being read, does nothing.
   */
  readonly stopThen: (botId: string, then: () => void) => void;
}

/**
 * CAN-9525: the one place Archive and Delete stop a Bot's share first (rule
 * A). The confirm waits while the share state is read, a failed read counts
 * as maybe shared (`offer: 'unknown'`), every step is tied to the Bot the
 * person confirmed, a stop runs single-flight, and a late answer for another
 * Bot does nothing. Rule N (a′): the share is named from this computer's
 * share record (`shareGetRecord`), never from the share preview, so a Bot
 * that can't be shared as it is now still stops its share. Rule N (a″):
 * each confirm reads the record again and stops the share it holds, so a
 * share made after the confirm opened is never left behind.
 */
export function useStopSharingFirst(
  confirmingBotId: string | null,
): StopSharingFirst {
  const [readState, setReadState] = useState<{
    readonly botId: string;
    readonly read: BotShareRead;
  } | null>(null);
  // Bumped to read the share again after a stop refused as changed
  // elsewhere, so the next confirm stops the share there now.
  const [readGeneration, setReadGeneration] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Rule T: the Bot whose failed stop offered Forget. Another Bot never
  // inherits the offer. Rule N: the share record the refusal was about
  // (null for a record that couldn't be read); Forget names it, and main
  // forgets nothing when the record is another share by then.
  const [forgetFor, setForgetFor] = useState<{
    readonly botId: string;
    readonly sharedBotId: string | null;
  } | null>(null);
  const forgetOffered =
    forgetFor !== null && forgetFor.botId === confirmingBotId;
  const forgetRef = useRef(forgetFor);
  forgetRef.current = forgetFor;
  const confirming = useRef(confirmingBotId);
  confirming.current = confirmingBotId;
  const read: BotShareRead | null =
    confirmingBotId === null
      ? null
      : readState?.botId === confirmingBotId
        ? readState.read
        : 'reading';
  const readRef = useRef(read);
  readRef.current = read;
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  // Rule Z: each confirmation (a Bot's confirm opened, closed or
  // retargeted) is a new attempt; a stop started for an earlier one never
  // sends anything after it.
  const confirmation = useRef(0);
  useEffect(() => {
    confirmation.current += 1;
    setError(null);
    setForgetFor(null);
  }, [confirmingBotId]);
  /**
   * Rule Z: the attempt started for `attempt` is still the one on screen:
   * mounted, the same Bot confirming, and the same confirmation. Checked
   * after every await, before the next IPC that changes state.
   */
  const stillCurrent = useCallback(
    (attempt: { readonly botId: string; readonly confirmation: number }) =>
      mounted.current &&
      confirming.current === attempt.botId &&
      confirmation.current === attempt.confirmation,
    [],
  );
  // Shows a record read for `botId`. Rule N: a read showing another record
  // than the one the Forget offer is about closes the offer; the next
  // confirm stops that one.
  const showRecord = useCallback(
    (botId: string, sharedBotId: string | null): void => {
      setReadState({
        botId,
        read: sharedBotId === null ? 'not_shared' : 'shared',
      });
      setForgetFor((offer) =>
        offer !== null &&
        offer.botId === botId &&
        offer.sharedBotId !== sharedBotId
          ? null
          : offer,
      );
    },
    [],
  );
  useEffect(() => {
    if (confirmingBotId === null) return undefined;
    setReadState({ botId: confirmingBotId, read: 'reading' });
    let cancelled = false;
    void readShareRecord(confirmingBotId).then(
      (sharedBotId) => {
        if (!cancelled) showRecord(confirmingBotId, sharedBotId);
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
  }, [confirmingBotId, readGeneration, showRecord]);
  const stopThen = useCallback(
    (botId: string, then: () => void): void => {
      if (
        inFlight.current ||
        confirming.current !== botId ||
        readRef.current === 'reading'
      )
        return;
      inFlight.current = true;
      setStopping(true);
      setError(null);
      const attempt = { botId, confirmation: confirmation.current };
      const offer = forgetRef.current;
      const forget = offer !== null && offer.botId === botId;
      const settle = (
        message: string | null,
        forgetRecord?: string | null,
      ): void => {
        inFlight.current = false;
        if (!mounted.current) return;
        setStopping(false);
        // Rule Z: Archive or Delete (`then`) only for the attempt on screen.
        // Rule T: an answer for a Bot no longer confirming changes nothing.
        if (!stillCurrent(attempt)) return;
        setForgetFor(
          forgetRecord === undefined
            ? null
            : { botId, sharedBotId: forgetRecord },
        );
        if (message !== null) setError(message);
        else then();
      };
      const run = async (): Promise<void> => {
        // Rule N: the share this stop or Forget is about. Forget names the
        // record its refusal was about. A stop names the share this
        // computer's record holds now (a′, a″), read again at this confirm;
        // a record that can't be read is named as none, and main answers
        // `share_state_unreadable`, which offers Forget.
        let expectedSharedBotId: string | null;
        if (forget) expectedSharedBotId = offer.sharedBotId;
        else {
          try {
            expectedSharedBotId = await readShareRecord(botId);
          } catch (readError: unknown) {
            reportClientAppError(readError);
            expectedSharedBotId = null;
          }
          // The checkbox shows when a share appeared since the confirm
          // opened; the stop goes ahead, as the box starts ticked.
          // Rule Z: the window closed or the confirm moved to another Bot or
          // confirmation during the read: nothing is sent.
          if (!stillCurrent(attempt)) {
            settle(null);
            return;
          }
          if (expectedSharedBotId !== null)
            showRecord(botId, expectedSharedBotId);
        }
        const response = await window.api.bots.shareStop(
          forget
            ? { botId, expectedSharedBotId, forget }
            : { botId, expectedSharedBotId },
        );
        if (response.ok) {
          settle(null);
          return;
        }
        const message = resolveSharedResourceErrorMessage(response.message);
        // Rule N: the record is another share now. Nothing was stopped or
        // forgotten, and the Bot stays; the offer closes and the share is
        // read again.
        if (response.reason === 'changed_elsewhere') {
          settle(message);
          setReadGeneration((value) => value + 1);
          return;
        }
        // Rule U: Forget is offered for the record this refusal was about:
        // none readable for `share_state_unreadable`, otherwise the share
        // this stop named.
        if (response.reason === 'share_state_unreadable') settle(message, null);
        else if (
          response.reason === 'unconfirmed' ||
          response.reason === 'other_account'
        )
          settle(message, expectedSharedBotId);
        else settle(message);
      };
      run().catch((stopError: unknown) => {
        reportClientAppError(stopError);
        settle(resolveSharedResourceErrorMessage(stopError));
      });
    },
    [showRecord, stillCurrent],
  );
  const clearError = useCallback((): void => {
    setError(null);
    setForgetFor(null);
  }, []);
  return {
    read,
    reading: read === 'reading',
    offer: read === 'shared' ? 'shared' : read === 'unknown' ? 'unknown' : null,
    stopping,
    error,
    forgetOffered,
    clearError,
    stopThen,
  };
}

/** Rule N (a′): the share this computer's record holds, or null for none. */
async function readShareRecord(botId: string): Promise<string | null> {
  const record = await window.api.bots.shareGetRecord({
    botId,
    recordOnly: true,
  });
  return record.sharedBotId;
}
