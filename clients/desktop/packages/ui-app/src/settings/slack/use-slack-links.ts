'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  slackConnectHandoffPath,
  type AccountSlackLinks,
} from '@canopy/protocol/settings/account-slack-link';
import { SettingsOperationError } from '@canopy/protocol/settings/errors';
import { useSettingsClient, useSettingsHost } from '../host';
import { useSettingsErrorCopy, type SettingsFailure } from '../errors';
import {
  useSlackLinkHost,
  type SlackConnectThisComputerRefusal,
  type SlackLinkStartRefusal,
} from './slack-settings-host';

const ERROR_SCOPE = 'slack-link-settings';

export const SLACK_CONNECT_POLL_MS = 3_000;
export const SLACK_CONNECT_POLL_LIMIT_MS = 3 * 60_000;

export type SlackConnectState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'continue_in_browser' }
  | {
      readonly kind: 'start_refused';
      readonly reason: Exclude<SlackLinkStartRefusal, 'intent_invalid'>;
    }
  | {
      readonly kind: 'connect_refused';
      readonly reason: SlackConnectThisComputerRefusal;
    }
  | {
      readonly kind: 'move_refused';
      readonly reason: 'computer_not_paired' | 'failed';
    }
  | { readonly kind: 'moved_elsewhere'; readonly computerName: string };

export type SlackLinkMoveOutcome = 'moved' | 'gone' | 'refused';

export interface SlackLinksController {
  readonly data: AccountSlackLinks | null;
  readonly loading: boolean;
  readonly loadError: SettingsFailure | null;
  readonly refresh: (options?: { readonly quiet?: boolean }) => void;
  readonly busyLinkId: string | null;
  readonly actionError: SettingsFailure | null;
  readonly remove: (linkId: string) => Promise<boolean>;
  readonly setPaused: (linkId: string, paused: boolean) => Promise<void>;
  readonly clearActionError: () => void;
  readonly connect: (remoteId: string | null) => void;
  readonly connecting: boolean;
  readonly move: (
    linkId: string,
    remoteId: string,
    computerName?: string,
  ) => Promise<SlackLinkMoveOutcome>;
  readonly movingLinkId: string | null;
  readonly connectState: SlackConnectState;
  readonly dismissConnectNotice: () => void;
  readonly connectedCount: number;
  readonly preselectedRemoteId: string | null;
}

export function useSlackLinks({
  userId,
}: {
  readonly userId: string;
}): SlackLinksController {
  const client = useSettingsClient();
  const settingsHost = useSettingsHost();
  const navigation = settingsHost.useNavigation();
  const host = useSlackLinkHost();
  const errorCopy = useSettingsErrorCopy(ERROR_SCOPE);
  const [data, setData] = useState<AccountSlackLinks | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [busyLinkId, setBusyLinkId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<SettingsFailure | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [movingLinkId, setMovingLinkId] = useState<string | null>(null);
  const [connectState, setConnectState] = useState<SlackConnectState>({
    kind: 'idle',
  });
  const [preselectedRemoteId, setPreselectedRemoteId] = useState<string | null>(
    null,
  );
  const [connectedCount, setConnectedCount] = useState(0);
  const readGeneration = useRef(0);
  const linksBeforeConnect = useRef<ReadonlySet<string> | null>(null);
  const handOffStartedAt = useRef(0);
  const readInFlight = useRef<number | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;

  const refresh = useCallback(
    (options?: { readonly quiet?: boolean }): void => {
      const generation = ++readGeneration.current;
      readInFlight.current = generation;
      if (options?.quiet !== true) setLoading(true);
      void client
        .read('account.slack.link.read', {})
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
          if (generation === readGeneration.current) setLoading(false);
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
      if (Date.now() - handOffStartedAt.current > SLACK_CONNECT_POLL_LIMIT_MS) {
        window.clearInterval(timer);
        linksBeforeConnect.current = null;
        setConnectState({ kind: 'idle' });
        return;
      }
      if (readInFlight.current !== null) return;
      refresh({ quiet: true });
    }, SLACK_CONNECT_POLL_MS);
    return (): void => window.clearInterval(timer);
  }, [finishingElsewhere, refresh]);

  const handOff = useCallback((): void => {
    const current = dataRef.current;
    linksBeforeConnect.current =
      current === null
        ? null
        : new Set(current.links.map((link) => link.linkId));
    handOffStartedAt.current = Date.now();
    setConnectState({ kind: 'continue_in_browser' });
  }, []);

  useEffect(() => {
    if (host.kind !== 'inline') return;
    const intent = host.takeConnectIntent();
    if (intent === null) return;
    setConnecting(true);
    void host.startLink({ intent }).then((result) => {
      if (result.ok) {
        host.followAuthorizeUrl(result.authorizeUrl);
        return;
      }
      setConnecting(false);
      if (result.remoteId !== undefined)
        setPreselectedRemoteId(result.remoteId);
      if (result.reason !== 'intent_invalid')
        setConnectState({ kind: 'start_refused', reason: result.reason });
    });
  }, [host]);

  const remove = useCallback(
    async (linkId: string): Promise<boolean> => {
      setBusyLinkId(linkId);
      setActionError(null);
      try {
        await client.write('account.slack.link.remove', { linkId });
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
          errorCopy.actionFailure(error, { action: 'disconnect Slack' }),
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
        await client.write('account.slack.link.pause', { linkId, paused });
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
            action: paused ? 'pause Slack' : 'resume Slack',
          }),
        );
      } finally {
        setBusyLinkId(null);
        refresh({ quiet: true });
      }
    },
    [client, errorCopy, refresh],
  );

  const connectByIntent = useCallback(
    (remoteId: string): void => {
      setConnecting(true);
      void client
        .write('account.slack.link.intent', { remoteId })
        .then(
          (result) => {
            if (result.ok) {
              navigation.openExternal(
                `${settingsHost.webOrigin()}${slackConnectHandoffPath(result.intent)}`,
              );
              handOff();
              return;
            }
            setConnectState({ kind: 'start_refused', reason: result.reason });
            if (result.reason === 'computer_not_paired')
              refresh({ quiet: true });
          },
          (error: unknown) => {
            errorCopy.actionFailure(error, { action: 'connect Slack' });
            setConnectState({ kind: 'start_refused', reason: 'failed' });
          },
        )
        .finally(() => setConnecting(false));
    },
    [client, navigation, settingsHost, refresh, errorCopy, handOff],
  );

  const connect = useCallback(
    (remoteId: string | null): void => {
      setConnectState({ kind: 'idle' });
      switch (host.kind) {
        case 'browser':
          if (remoteId !== null) {
            connectByIntent(remoteId);
            return;
          }
          host.continueInBrowser();
          handOff();
          return;
        case 'thisComputer':
          if (remoteId !== null) {
            connectByIntent(remoteId);
            return;
          }
          setConnecting(true);
          void host
            .connectThisComputer()
            .then(
              (result) => {
                if (result.ok) handOff();
                else
                  setConnectState({
                    kind: 'connect_refused',
                    reason: result.reason,
                  });
              },
              (error: unknown) => {
                errorCopy.actionFailure(error, { action: 'connect Slack' });
                setConnectState({ kind: 'connect_refused', reason: 'failed' });
              },
            )
            .finally(() => {
              setConnecting(false);
              refresh({ quiet: true });
            });
          return;
        case 'inline':
          if (remoteId === null) return;
          setConnecting(true);
          void host.startLink({ remoteId }).then((result) => {
            if (result.ok) {
              host.followAuthorizeUrl(result.authorizeUrl);
              return;
            }
            setConnecting(false);
            if (result.reason !== 'intent_invalid')
              setConnectState({
                kind: 'start_refused',
                reason: result.reason,
              });
            if (result.reason === 'computer_not_paired')
              refresh({ quiet: true });
          });
          return;
      }
    },
    [host, refresh, errorCopy, handOff, connectByIntent],
  );

  const move = useCallback(
    async (
      linkId: string,
      remoteId: string,
      computerName?: string,
    ): Promise<SlackLinkMoveOutcome> => {
      setMovingLinkId(linkId);
      setConnectState({ kind: 'idle' });
      try {
        const result = await client.write('account.slack.link.move', {
          linkId,
          remoteId,
        });
        if (!result.ok) {
          setConnectState({ kind: 'move_refused', reason: result.reason });
          return 'refused';
        }
        if (computerName !== undefined)
          setConnectState({ kind: 'moved_elsewhere', computerName });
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
    loading,
    loadError,
    refresh,
    busyLinkId,
    actionError,
    remove,
    setPaused,
    clearActionError,
    connect,
    connecting,
    move,
    movingLinkId,
    connectState,
    dismissConnectNotice,
    connectedCount,
    preselectedRemoteId,
  };
}
