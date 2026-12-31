'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountDiscordLinks,
  DiscordLinkStartRefusal,
} from '@canopy/protocol/settings/account-discord-link';
import { SettingsOperationError } from '@canopy/protocol/settings/errors';
import { useSettingsClient, useSettingsHost } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';

const ERROR_SCOPE = 'discord-link-settings';

/** How often the section reads again while sign-in finishes in a browser. */
export const DISCORD_CONNECT_POLL_MS = 3_000;
/** How long it keeps reading: the sign-in link lasts 10 minutes. */
export const DISCORD_CONNECT_POLL_LIMIT_MS = 10 * 60_000;

export type DiscordConnectState =
  | { readonly kind: 'idle' }
  /** Discord sign-in is open in a browser; the section reads until it lands. */
  | { readonly kind: 'continue_in_browser' }
  | {
      readonly kind: 'start_refused';
      readonly reason: DiscordLinkStartRefusal | 'failed';
    }
  | {
      readonly kind: 'move_refused';
      readonly reason: 'computer_not_paired' | 'failed';
    };

export interface DiscordLinksController {
  readonly data: AccountDiscordLinks | null;
  readonly loadError: SettingsFailure | null;
  readonly refresh: (options?: { readonly quiet?: boolean }) => void;
  readonly busyLinkId: string | null;
  readonly movingLinkId: string | null;
  readonly actionError: SettingsFailure | null;
  readonly clearActionError: () => void;
  /** Resolves true once the link is gone. */
  readonly remove: (linkId: string) => Promise<boolean>;
  readonly setPaused: (linkId: string, paused: boolean) => Promise<void>;
  /**
   * Starts Discord sign-in for one computer and opens it in the browser.
   * Resolves true once it is open.
   */
  readonly connect: (remoteId: string) => Promise<boolean>;
  readonly connecting: boolean;
  /** Resolves `gone` when the link ended meanwhile. */
  readonly move: (
    linkId: string,
    remoteId: string,
  ) => Promise<'moved' | 'gone' | 'refused'>;
  readonly connectState: DiscordConnectState;
  readonly dismissConnectNotice: () => void;
  /** Counts the links that landed while sign-in finished in a browser. */
  readonly connectedCount: number;
}

/**
 * Discord's link controller for the Connections page (CAN-9007). It reads
 * the person's link through the settings client, runs Disconnect, Pause,
 * Resume and Change computer, and starts Connect: the settings write
 * returns Discord's sign-in URL for the picked computer, which the host
 * opens in the browser, and the section reads again every few seconds (and
 * when the window regains focus) until the link lands.
 */
export function useDiscordLinks({
  userId,
}: {
  readonly userId: string;
}): DiscordLinksController {
  const client = useSettingsClient();
  const settingsHost = useSettingsHost();
  const navigation = settingsHost.useNavigation();
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const [data, setData] = useState<AccountDiscordLinks | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [busyLinkId, setBusyLinkId] = useState<string | null>(null);
  const [movingLinkId, setMovingLinkId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<SettingsFailure | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [connectState, setConnectState] = useState<DiscordConnectState>({
    kind: 'idle',
  });
  const [connectedCount, setConnectedCount] = useState(0);
  const readGeneration = useRef(0);
  const readInFlight = useRef<number | null>(null);
  const linksBeforeConnect = useRef<ReadonlySet<string> | null>(null);
  const handOffStartedAt = useRef(0);
  const dataRef = useRef(data);
  dataRef.current = data;

  const refresh = useCallback(
    (options?: { readonly quiet?: boolean }): void => {
      const generation = ++readGeneration.current;
      readInFlight.current = generation;
      if (options?.quiet !== true) setLoadError(null);
      void client
        .read('account.discord.link.read', {})
        .then((next) => {
          if (generation !== readGeneration.current) return;
          setData(next);
          setLoadError(null);
          const before = linksBeforeConnect.current;
          if (
            before !== null &&
            next.links.some((link) => !before.has(link.linkId))
          ) {
            linksBeforeConnect.current = null;
            setConnectState({ kind: 'idle' });
            setConnectedCount((count) => count + 1);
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
      linksBeforeConnect.current = null;
      setConnectState({ kind: 'idle' });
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

  const finishingElsewhere = connectState.kind === 'continue_in_browser';
  useEffect(() => {
    if (!finishingElsewhere) return undefined;
    const timer = window.setInterval(() => {
      if (
        Date.now() - handOffStartedAt.current >
        DISCORD_CONNECT_POLL_LIMIT_MS
      ) {
        window.clearInterval(timer);
        linksBeforeConnect.current = null;
        setConnectState({ kind: 'idle' });
        return;
      }
      if (readInFlight.current !== null) return;
      refresh({ quiet: true });
    }, DISCORD_CONNECT_POLL_MS);
    return (): void => window.clearInterval(timer);
  }, [finishingElsewhere, refresh]);

  const remove = useCallback(
    async (linkId: string): Promise<boolean> => {
      setBusyLinkId(linkId);
      setActionError(null);
      try {
        await client.write('account.discord.link.remove', { linkId });
        setData((current) =>
          current === null
            ? current
            : {
                ...current,
                links: current.links.filter((link) => link.linkId !== linkId),
              },
        );
        refresh({ quiet: true });
        return true;
      } catch (error: unknown) {
        setActionError(
          errorCopy.actionFailure(error, { action: 'disconnect Discord' }),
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
        await client.write('account.discord.link.pause', { linkId, paused });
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
      } catch (error: unknown) {
        setActionError(
          errorCopy.actionFailure(error, {
            action: paused ? 'pause Discord' : 'resume Discord',
          }),
        );
      } finally {
        setBusyLinkId(null);
        refresh({ quiet: true });
      }
    },
    [client, errorCopy, refresh],
  );

  const connect = useCallback(
    async (remoteId: string): Promise<boolean> => {
      setConnectState({ kind: 'idle' });
      setConnecting(true);
      try {
        const result = await client.write('account.discord.link.start', {
          remoteId,
        });
        if (!result.ok) {
          setConnectState({ kind: 'start_refused', reason: result.reason });
          if (result.reason === 'computer_not_paired') refresh({ quiet: true });
          return false;
        }
        const current = dataRef.current;
        linksBeforeConnect.current =
          current === null
            ? null
            : new Set(current.links.map((link) => link.linkId));
        handOffStartedAt.current = Date.now();
        navigation.openExternal(result.authorizeUrl);
        setConnectState({ kind: 'continue_in_browser' });
        return true;
      } catch (error: unknown) {
        // Logged with its raw reason; the section shows our copy.
        errorCopy.actionFailure(error, { action: 'connect Discord' });
        setConnectState({ kind: 'start_refused', reason: 'failed' });
        return false;
      } finally {
        setConnecting(false);
      }
    },
    [client, errorCopy, navigation, refresh],
  );

  const move = useCallback(
    async (
      linkId: string,
      remoteId: string,
    ): Promise<'moved' | 'gone' | 'refused'> => {
      setMovingLinkId(linkId);
      setConnectState({ kind: 'idle' });
      try {
        const result = await client.write('account.discord.link.move', {
          linkId,
          remoteId,
        });
        if (!result.ok) {
          setConnectState({ kind: 'move_refused', reason: result.reason });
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
        setConnectState({ kind: 'move_refused', reason: 'failed' });
        return 'refused';
      } finally {
        setMovingLinkId(null);
        refresh({ quiet: true });
      }
    },
    [client, errorCopy, refresh],
  );

  const dismissConnectNotice = useCallback((): void => {
    setConnectState((current) =>
      current.kind === 'continue_in_browser' ? current : { kind: 'idle' },
    );
  }, []);
  const clearActionError = useCallback((): void => setActionError(null), []);

  return {
    data,
    loadError,
    refresh,
    busyLinkId,
    movingLinkId,
    actionError,
    clearActionError,
    remove,
    setPaused,
    connect,
    connecting,
    move,
    connectState,
    dismissConnectNotice,
    connectedCount,
  };
}
