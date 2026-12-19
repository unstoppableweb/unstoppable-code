'use client';

/**
 * Telegram on a custom Bot's Triggers tab (CAN-10499): whether the person's
 * Telegram link reaches the computer the Bot runs on, read from the
 * Connections page's own link read (`account.telegram.link.read`, CAN-9005).
 * The tab only reports it: links are connected, moved, paused and
 * disconnected in Settings → Connections.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountTelegramLinks } from '@canopy/protocol/settings/account-telegram-link';
import { SettingsOperationError } from '@canopy/protocol/settings/errors';

/** The link read as the tab shows it. */
export type BotTelegramLinkRead =
  | { readonly kind: 'loading' }
  /** Telegram isn't offered to this account here: there is no tab. */
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'read'; readonly links: AccountTelegramLinks };

/**
 * The tab's status line. `hereName` names the computer the Bot runs on when
 * that isn't the one showing the tab (web Remote Control); `null` is this
 * computer.
 */
export type BotTelegramLinkState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'load_failed' }
  | { readonly kind: 'not_connected' }
  /** Linked, but Telegram is switched off for everyone or this account. */
  | { readonly kind: 'channel_unavailable' }
  | {
      readonly kind: 'needs_attention';
      readonly link: AccountTelegramLinks['links'][number];
    }
  | { readonly kind: 'paused' }
  /** Either device id is unknown: no claim about which computer. */
  | { readonly kind: 'unknown_computer'; readonly accountName: string }
  | {
      readonly kind: 'elsewhere';
      readonly computerName: string;
      readonly hereName: string | null;
    }
  /** Linked to another computer, which is offline. */
  | { readonly kind: 'offline'; readonly computerName: string }
  /** This desktop is the linked one and isn't listening for Telegram. */
  | { readonly kind: 'not_listening' }
  | {
      readonly kind: 'ready';
      readonly accountName: string;
      readonly hereName: string | null;
    };

export interface BotTelegramLinkStateInput {
  readonly read: BotTelegramLinkRead;
  /**
   * The relay device id of the computer the Bot runs on: `null` when it has
   * none, `undefined` while it is still being read (the status waits).
   */
  readonly deviceId: string | null | undefined;
  /**
   * `this_computer`: the tab shows on that computer (desktop). `controlled`:
   * it shows elsewhere (web Remote Control), so the computer is named.
   */
  readonly here: 'this_computer' | 'controlled';
  /**
   * Whether this desktop listens for Telegram; `null` where unknown or where
   * the tab doesn't show on that computer. Only `false` is "not listening".
   */
  readonly listening: boolean | null;
}

function sameDevice(
  deviceId: string | null,
  linked: string | null | undefined,
): boolean | null {
  if (deviceId === null || linked === undefined || linked === null) return null;
  return deviceId === linked;
}

/**
 * The one status for the tab, in the order the Connections row checks a
 * link: Telegram unavailable, needs attention, paused, then where its
 * messages go (here and not listening, another computer offline, another
 * computer, here). An account holds one link; should a read list more, the
 * one reaching the Bot's computer is shown, else the newest.
 */
export function botTelegramLinkState({
  read,
  deviceId,
  here,
  listening,
}: BotTelegramLinkStateInput): BotTelegramLinkState {
  if (read.kind === 'loading' || deviceId === undefined)
    return { kind: 'loading' };
  if (read.kind === 'unavailable') return { kind: 'unavailable' };
  if (read.kind === 'failed') return { kind: 'load_failed' };
  const { links } = read;
  const link =
    links.links.find(
      (candidate) => sameDevice(deviceId, candidate.computer.deviceId) === true,
    ) ?? links.links[0];
  if (link === undefined)
    return links.available
      ? { kind: 'not_connected' }
      : { kind: 'unavailable' };
  if (
    !links.available ||
    link.attentionReason === 'not_enabled' ||
    link.attentionReason === 'client_disabled'
  )
    return { kind: 'channel_unavailable' };
  if (link.status === 'needs_attention')
    return { kind: 'needs_attention', link };
  if (link.status === 'paused') return { kind: 'paused' };
  const accountName = link.accountName.trim();
  const isHere = sameDevice(deviceId, link.computer.deviceId);
  const hereName =
    here === 'this_computer'
      ? null
      : links.computers.find(
          (computer) =>
            sameDevice(deviceId, computer.deviceId) === true &&
            computer.name.trim() !== '',
        )?.name;
  if (isHere === null || hereName === undefined)
    return { kind: 'unknown_computer', accountName };
  if (!isHere)
    return link.computer.online
      ? { kind: 'elsewhere', computerName: link.computer.name, hereName }
      : { kind: 'offline', computerName: link.computer.name };
  if (listening === false) return { kind: 'not_listening' };
  return { kind: 'ready', accountName, hereName };
}

/** What a host gives the Telegram tab (CAN-10499). */
export interface BotTelegramTrigger {
  /** Where the person's Telegram link sends messages. */
  readonly link: BotTelegramLinkState;
  /** The hosted bot's username, without the `@`; empty when unknown. */
  readonly botUsername: string;
  /**
   * Answer Telegram messages; `null` while it is read, `unknown` where the
   * computer is too old to say (web Remote Control).
   */
  readonly answers: boolean | 'unknown' | null;
  /** Saves Answer Telegram messages; absent where it can't change here. */
  readonly onAnswersChange?: (answers: boolean) => void;
  /** Opens Settings → Connections, where the link is managed. */
  readonly onOpenConnections?: () => void;
  /** Reads the link again after a failed read. */
  readonly onRetry: () => void;
  /** Turns listening for Telegram on here; absent off this computer. */
  readonly turnOn?: {
    readonly run: () => void;
    readonly busy: boolean;
    readonly failed: boolean;
  };
}

/** Reads the person's Telegram link, again on focus and on retry. */
export function useBotTelegramLinkRead(
  read: () => Promise<AccountTelegramLinks>,
): { readonly read: BotTelegramLinkRead; readonly retry: () => void } {
  const [state, setState] = useState<BotTelegramLinkRead>({
    kind: 'loading',
  });
  const [attempt, setAttempt] = useState(0);
  // Bumped per read, so an older answer never lands.
  const generation = useRef(0);
  // The host's read for the account it was mounted for (hosts key this by
  // account), so a new function each render reads nothing again.
  const readLinks = useRef(read);
  readLinks.current = read;
  useEffect(() => {
    const current = ++generation.current;
    void readLinks
      .current()
      .then((links) => {
        if (current === generation.current) setState({ kind: 'read', links });
      })
      .catch((error: unknown) => {
        if (current !== generation.current) return;
        // Where Telegram isn't offered the read answers not found.
        if (
          error instanceof SettingsOperationError &&
          error.code === 'not_found'
        )
          setState({ kind: 'unavailable' });
        // A focus read that fails keeps the last good answer.
        else
          setState((shown) =>
            shown.kind === 'read' ? shown : { kind: 'failed' },
          );
      });
    return (): void => {
      generation.current += 1;
    };
  }, [attempt]);
  useEffect(() => {
    const readAgain = (): void => setAttempt((value) => value + 1);
    window.addEventListener('focus', readAgain);
    return (): void => window.removeEventListener('focus', readAgain);
  }, []);
  const retry = useCallback((): void => {
    setState({ kind: 'loading' });
    setAttempt((value) => value + 1);
  }, []);
  return { read: state, retry };
}

/** What a host knows for its Telegram tab. */
export interface BotTelegramTriggerHost {
  readonly readLinks: () => Promise<AccountTelegramLinks>;
  /** See {@link BotTelegramLinkStateInput}. */
  readonly deviceId: string | null | undefined;
  readonly here: BotTelegramLinkStateInput['here'];
  readonly listening: boolean | null;
  readonly answers: BotTelegramTrigger['answers'];
  readonly onAnswersChange?: (answers: boolean) => void;
  readonly onOpenConnections?: () => void;
  /** Turns listening for Telegram on or off here; rejects when not saved. */
  readonly setListening?: (listening: boolean) => Promise<void>;
}

/** The Telegram tab's state for a host: the link read, its line, Turn on. */
export function useBotTelegramTrigger(
  host: BotTelegramTriggerHost,
): BotTelegramTrigger {
  const { read, retry } = useBotTelegramLinkRead(host.readLinks);
  const [turningOn, setTurningOn] = useState(false);
  const [turnOnFailed, setTurnOnFailed] = useState(false);
  const { setListening } = host;
  const runTurnOn = useCallback((): void => {
    if (setListening === undefined || turningOn) return;
    setTurningOn(true);
    setTurnOnFailed(false);
    void setListening(true)
      .catch(() => setTurnOnFailed(true))
      .finally(() => setTurningOn(false));
  }, [setListening, turningOn]);
  return {
    link: botTelegramLinkState({
      read,
      deviceId: host.deviceId,
      here: host.here,
      // Not listening is a state only where Turn on can change it.
      listening: setListening === undefined ? null : host.listening,
    }),
    botUsername: read.kind === 'read' ? read.links.botUsername : '',
    answers: host.answers,
    onRetry: retry,
    ...(host.onAnswersChange === undefined
      ? {}
      : { onAnswersChange: host.onAnswersChange }),
    ...(host.onOpenConnections === undefined
      ? {}
      : { onOpenConnections: host.onOpenConnections }),
    ...(setListening === undefined
      ? {}
      : {
          turnOn: { run: runTurnOn, busy: turningOn, failed: turnOnFailed },
        }),
  };
}
