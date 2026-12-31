'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountTelegramLinks,
  TelegramLinkMoveRefusal,
  TelegramLinkStartRefusal,
} from '@canopy/protocol/settings/account-telegram-link';
import { SettingsOperationError } from '@canopy/protocol/settings/errors';
import { useSettingsClient } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';
import { announceTelegramLinksChanged } from './telegram-links-changed';

const ERROR_SCOPE = 'telegram-link-settings';

/** The first wait before reading again while Telegram finishes connecting. */
export const TELEGRAM_CONNECT_POLL_MS = 3_000;
/** The longest wait between reads; each wait is half again the last. */
export const TELEGRAM_CONNECT_POLL_MAX_MS = 15_000;

/** A deep link the person is finishing in Telegram. */
export interface TelegramPendingConnect {
  readonly url: string;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

/** How a Change computer ended. */
export type TelegramLinkMoveOutcome = 'moved' | 'gone' | 'refused';

export interface TelegramLinksController {
  /** The last good read; kept while a refresh runs or fails. */
  readonly data: AccountTelegramLinks | null;
  readonly loadError: SettingsFailure | null;
  readonly refresh: (options?: { readonly quiet?: boolean }) => void;
  /** The link a Disconnect, Pause or Resume is running for. */
  readonly busyLinkId: string | null;
  readonly actionError: SettingsFailure | null;
  readonly clearActionError: () => void;
  /** Resolves true once the link is gone. */
  readonly remove: (linkId: string) => Promise<boolean>;
  readonly setPaused: (linkId: string, paused: boolean) => Promise<void>;
  /**
   * Connect: makes the computer's one-time deep link and starts waiting for
   * Telegram. Resolves the link, or null after a refusal (`startError`).
   */
  readonly start: (remoteId: string) => Promise<string | null>;
  readonly starting: boolean;
  readonly startError: TelegramLinkStartRefusal | 'failed' | null;
  readonly clearStartError: () => void;
  /** The deep link being finished in Telegram, while it is. */
  readonly pending: TelegramPendingConnect | null;
  /** The last deep link expired before Telegram connected. */
  readonly expired: boolean;
  /** Stops waiting for Telegram (Cancel, or a new attempt). */
  readonly cancelPending: () => void;
  /** Counts the links that landed while waiting. */
  readonly connectedCount: number;
  readonly move: (
    linkId: string,
    remoteId: string,
  ) => Promise<TelegramLinkMoveOutcome>;
  readonly movingLinkId: string | null;
  readonly moveError: TelegramLinkMoveRefusal | null;
  readonly clearMoveError: () => void;
}

/**
 * The one Telegram link controller for the Connections page (CAN-9005). It
 * reads the link through the settings client, runs Disconnect, Pause,
 * Resume and Change computer, and starts Connect: the deep link is made
 * here, the person opens it and taps Start in Telegram, and the section
 * reads again every few seconds until the link lands or the link expires.
 * It also reads again when the window regains focus.
 */
export function useTelegramLinks({
  userId,
}: {
  readonly userId: string;
}): TelegramLinksController {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const [data, setData] = useState<AccountTelegramLinks | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [busyLinkId, setBusyLinkId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<SettingsFailure | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<
    TelegramLinkStartRefusal | 'failed' | null
  >(null);
  const [pending, setPending] = useState<TelegramPendingConnect | null>(null);
  const [expired, setExpired] = useState(false);
  const [connectedCount, setConnectedCount] = useState(0);
  const [movingLinkId, setMovingLinkId] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<TelegramLinkMoveRefusal | null>(
    null,
  );
  // Bumped per read and per account, so an older answer never lands.
  const readGeneration = useRef(0);
  const readInFlight = useRef<number | null>(null);
  // The links on screen when a connect started; null while none waits.
  const linksBefore = useRef<ReadonlySet<string> | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;

  const refresh = useCallback(
    (options?: { readonly quiet?: boolean }): void => {
      const generation = ++readGeneration.current;
      readInFlight.current = generation;
      if (options?.quiet !== true) setLoadError(null);
      void client
        .read('account.telegram.link.read', {})
        .then((next) => {
          if (generation !== readGeneration.current) return;
          setData(next);
          setLoadError(null);
          const before = linksBefore.current;
          if (
            before !== null &&
            next.links.some((link) => !before.has(link.linkId))
          ) {
            linksBefore.current = null;
            setPending(null);
            setConnectedCount((count) => count + 1);
            announceTelegramLinksChanged();
          }
        })
        .catch((error: unknown) => {
          if (generation !== readGeneration.current) return;
          setLoadError(errorCopy.loadFailure(error));
        })
        .finally(() => {
          if (readInFlight.current === generation) readInFlight.current = null;
        });
    },
    [client, errorCopy],
  );

  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (loadedFor.current === userId) {
      refresh({ quiet: true });
    } else {
      loadedFor.current = userId;
      setData(null);
      setActionError(null);
      setPending(null);
      linksBefore.current = null;
      refresh();
    }
    return (): void => {
      readGeneration.current += 1;
      readInFlight.current = null;
    };
  }, [userId, refresh]);

  useEffect(() => {
    const onFocus = (): void => refresh({ quiet: true });
    window.addEventListener('focus', onFocus);
    return (): void => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  // While Telegram finishes connecting, read quietly until the link lands
  // (the read above ends the wait) or the deep link expires, backing off
  // from 3 to 15 seconds; coming back to the window reads at once anyway.
  const waitingUntil = pending?.expiresAt ?? null;
  useEffect(() => {
    if (waitingUntil === null) return undefined;
    let delay = TELEGRAM_CONNECT_POLL_MS;
    let timer = 0;
    const tick = (): void => {
      if (Date.now() > waitingUntil) {
        linksBefore.current = null;
        setPending(null);
        setExpired(true);
        return;
      }
      if (readInFlight.current === null) refresh({ quiet: true });
      delay = Math.min(Math.round(delay * 1.5), TELEGRAM_CONNECT_POLL_MAX_MS);
      timer = window.setTimeout(tick, delay);
    };
    timer = window.setTimeout(tick, delay);
    return (): void => window.clearTimeout(timer);
  }, [waitingUntil, refresh]);

  const start = useCallback(
    async (remoteId: string): Promise<string | null> => {
      setStarting(true);
      setStartError(null);
      setExpired(false);
      try {
        const result = await client.write('account.telegram.link.start', {
          remoteId,
        });
        if (!result.ok) {
          setStartError(result.reason);
          if (result.reason === 'computer_not_paired') refresh({ quiet: true });
          return null;
        }
        const current = dataRef.current;
        linksBefore.current = new Set(
          (current?.links ?? []).map((link) => link.linkId),
        );
        const expiresAt = Date.parse(result.expiresAt);
        setPending({
          url: result.url,
          expiresAt: Number.isNaN(expiresAt)
            ? Date.now() + 10 * 60_000
            : expiresAt,
        });
        return result.url;
      } catch (error: unknown) {
        // Logged with its raw reason; the dialog shows our copy.
        errorCopy.actionFailure(error, { action: 'connect Telegram' });
        setStartError('failed');
        return null;
      } finally {
        setStarting(false);
      }
    },
    [client, errorCopy, refresh],
  );

  const cancelPending = useCallback((): void => {
    linksBefore.current = null;
    setPending(null);
  }, []);

  const remove = useCallback(
    async (linkId: string): Promise<boolean> => {
      setBusyLinkId(linkId);
      setActionError(null);
      try {
        await client.write('account.telegram.link.remove', { linkId });
        setData((current) =>
          current === null
            ? current
            : {
                ...current,
                links: current.links.filter((link) => link.linkId !== linkId),
              },
        );
        refresh({ quiet: true });
        announceTelegramLinksChanged();
        return true;
      } catch (error: unknown) {
        setActionError(
          errorCopy.actionFailure(error, { action: 'disconnect Telegram' }),
        );
        return false;
      } finally {
        setBusyLinkId(null);
      }
    },
    [client, errorCopy, refresh],
  );

  const setPaused = useCallback(
    async (linkId: string, paused: boolean): Promise<void> => {
      setBusyLinkId(linkId);
      setActionError(null);
      try {
        await client.write('account.telegram.link.pause', { linkId, paused });
        setData((current) =>
          current === null
            ? current
            : {
                ...current,
                links: current.links.map((link) =>
                  link.linkId === linkId && link.status !== 'needs_attention'
                    ? { ...link, status: paused ? 'paused' : 'active' }
                    : link,
                ),
              },
        );
        announceTelegramLinksChanged();
      } catch (error: unknown) {
        setActionError(
          errorCopy.actionFailure(error, {
            action: paused ? 'pause Telegram' : 'resume Telegram',
          }),
        );
      } finally {
        setBusyLinkId(null);
        refresh({ quiet: true });
      }
    },
    [client, errorCopy, refresh],
  );

  const move = useCallback(
    async (
      linkId: string,
      remoteId: string,
    ): Promise<TelegramLinkMoveOutcome> => {
      setMovingLinkId(linkId);
      setMoveError(null);
      try {
        const result = await client.write('account.telegram.link.move', {
          linkId,
          remoteId,
        });
        if (!result.ok) {
          setMoveError(result.reason);
          return 'refused';
        }
        return 'moved';
      } catch (error: unknown) {
        if (
          error instanceof SettingsOperationError &&
          error.code === 'not_found'
        )
          return 'gone';
        errorCopy.actionFailure(error, { action: 'change computer' });
        setMoveError('failed');
        return 'refused';
      } finally {
        setMovingLinkId(null);
        refresh({ quiet: true });
        // An open Bot Telegram tab in this window reads it again (T7).
        announceTelegramLinksChanged();
      }
    },
    [client, errorCopy, refresh],
  );

  return {
    data,
    loadError,
    refresh,
    busyLinkId,
    actionError,
    clearActionError: useCallback(() => setActionError(null), []),
    remove,
    setPaused,
    start,
    starting,
    startError,
    clearStartError: useCallback(() => setStartError(null), []),
    pending,
    expired,
    cancelPending,
    connectedCount,
    move,
    movingLinkId,
    moveError,
    clearMoveError: useCallback(() => setMoveError(null), []),
  };
}
