'use client';

/**
 * Telegram on a custom Bot's Triggers tab (CAN-10499): whether the person's
 * Telegram link reaches the computer the Bot runs on, read from the
 * Connections page's own link read (`account.telegram.link.read`, CAN-9005).
 * Connections stays the link's home (rename, pause, disconnect). On this
 * computer the tab also runs the steps that make Telegram reach it, with the
 * Connections row's own writes (CAN-10612, T6): Connect Telegram
 * (`account.telegram.link.start`) and Send Telegram here
 * (`account.telegram.link.move`). It reads the link again on focus, when the
 * window becomes visible, when Connections changes the link in this window,
 * and on a bounded timer while a step waits for the cloud (T7).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccountTelegramLinkMoveResult,
  AccountTelegramLinkStartResult,
  AccountTelegramLinks,
} from '@canopy/protocol/settings/account-telegram-link';
import { SettingsOperationError } from '@canopy/protocol/settings/errors';
import {
  announceTelegramLinksChanged,
  TELEGRAM_LINKS_CHANGED_EVENT,
} from '../../settings/telegram/telegram-links-changed';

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
  /**
   * This computer isn't one the account paired for agents, so no link can
   * reach it yet (desktop only).
   */
  | { readonly kind: 'not_set_up' }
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
      /** Another computer has the same name (or it has none): say "other". */
      readonly nameShared: boolean;
    }
  /** Linked to another computer, which is offline. */
  | {
      readonly kind: 'offline';
      readonly computerName: string;
      readonly hereName: string | null;
      readonly nameShared: boolean;
    }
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
 * The link the tab shows. An account holds one link; should a read list
 * more, the one reaching the Bot's computer, else the newest.
 */
function shownLink(
  links: AccountTelegramLinks,
  deviceId: string | null,
): AccountTelegramLinks['links'][number] | undefined {
  return (
    links.links.find(
      (candidate) => sameDevice(deviceId, candidate.computer.deviceId) === true,
    ) ?? links.links[0]
  );
}

/** The account's computer paired with this relay device, if any. */
function pairedComputer(
  links: AccountTelegramLinks,
  deviceId: string | null,
): AccountTelegramLinks['computers'][number] | undefined {
  return links.computers.find(
    (computer) => sameDevice(deviceId, computer.deviceId) === true,
  );
}

/**
 * The one status for the tab, each step leading to the next (T6): Telegram
 * unavailable, this computer not set up (desktop), not connected, needs
 * attention, paused, then where its messages go (another computer offline,
 * another computer, here and not listening, here).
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
  const link = shownLink(links, deviceId);
  if (
    !links.available ||
    link?.attentionReason === 'not_enabled' ||
    link?.attentionReason === 'client_disabled'
  )
    return link === undefined
      ? { kind: 'unavailable' }
      : { kind: 'channel_unavailable' };
  // On this computer, a link reaches it only once it is one of the
  // account's computers paired for agents.
  if (here === 'this_computer' && pairedComputer(links, deviceId) === undefined)
    return { kind: 'not_set_up' };
  if (link === undefined) return { kind: 'not_connected' };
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
  if (!isHere) {
    const computerName = link.computer.name.trim();
    const sameName = computerName.toLowerCase();
    const nameShared =
      computerName === '' ||
      links.computers.some(
        (computer) =>
          computer.remoteId !== link.computer.remoteId &&
          computer.name.trim().toLowerCase() === sameName,
      );
    return {
      kind: link.computer.online ? 'elsewhere' : 'offline',
      computerName,
      hereName,
      nameShared,
    };
  }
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
  /**
   * Connect Telegram (T6 step 2): makes this computer's one-time deep link,
   * opens it, then waits for Start in Telegram until the link lands or the
   * deep link expires. Absent where it can't run (off this computer).
   */
  readonly connect?: {
    readonly run: () => void;
    /** Making the deep link. */
    readonly busy: boolean;
    /** The deep link is open; waiting for Start in Telegram. */
    readonly waiting: boolean;
    /** Not made, or it expired before Start: Try again. */
    readonly failed: boolean;
    /** Stops waiting (the person closed Telegram). */
    readonly cancel: () => void;
  };
  /**
   * Send Telegram here (T6 step 3): moves the link to this computer. Absent
   * where it can't run (off this computer).
   */
  readonly sendHere?: {
    readonly run: () => void;
    readonly busy: boolean;
    readonly failed: boolean;
  };
  /**
   * After this computer was set up: reads the link again on a bounded timer
   * until the tab leaves Set up this computer (T7).
   */
  readonly watchSetUp: () => void;
}

/** How a pending step re-reads (T7): first after this, slowing to the cap. */
const WATCH_FIRST_MS = 1_500;
const WATCH_MAX_DELAY_MS = 10_000;
/** How long a step other than Connect keeps re-reading. */
const WATCH_WINDOW_MS = 2 * 60_000;

/**
 * Reads the person's Telegram link, again on focus, on becoming visible, on
 * {@link TELEGRAM_LINKS_CHANGED_EVENT}, on retry, and on a slowing timer
 * until `watchUntil` (epoch ms; 0 for none).
 */
export function useBotTelegramLinkRead(
  read: () => Promise<AccountTelegramLinks>,
  watchUntil = 0,
): {
  readonly read: BotTelegramLinkRead;
  readonly retry: () => void;
  readonly readAgain: () => void;
} {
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
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') readAgain();
    };
    window.addEventListener('focus', readAgain);
    window.addEventListener(TELEGRAM_LINKS_CHANGED_EVENT, readAgain);
    document.addEventListener('visibilitychange', onVisible);
    return (): void => {
      window.removeEventListener('focus', readAgain);
      window.removeEventListener(TELEGRAM_LINKS_CHANGED_EVENT, readAgain);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  useEffect(() => {
    if (watchUntil <= Date.now()) return undefined;
    let delay = WATCH_FIRST_MS;
    let timer = 0;
    const tick = (): void => {
      if (Date.now() > watchUntil) return;
      setAttempt((value) => value + 1);
      delay = Math.min(Math.round(delay * 1.5), WATCH_MAX_DELAY_MS);
      timer = window.setTimeout(tick, delay);
    };
    timer = window.setTimeout(tick, delay);
    return (): void => window.clearTimeout(timer);
  }, [watchUntil]);
  const readAgain = useCallback((): void => setAttempt((v) => v + 1), []);
  const retry = useCallback((): void => {
    setState({ kind: 'loading' });
    setAttempt((value) => value + 1);
  }, []);
  return { read: state, retry, readAgain };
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
  /** `account.telegram.link.start`, for Connect Telegram (this computer). */
  readonly startLink?: (
    remoteId: string,
  ) => Promise<AccountTelegramLinkStartResult>;
  /** `account.telegram.link.move`, for Send Telegram here (this computer). */
  readonly moveLink?: (
    linkId: string,
    remoteId: string,
  ) => Promise<AccountTelegramLinkMoveResult>;
  /** Opens the deep link in the person's browser; Connect needs it. */
  readonly openUrl?: (url: string) => void;
}

type ConnectPhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'starting' }
  | { readonly kind: 'waiting'; readonly until: number }
  | { readonly kind: 'failed' };

type StepPhase = 'idle' | 'running' | 'failed';

/** How long Connect waits for Start: the deep link's life, at least a minute. */
function connectDeadline(expiresAt: string, now: number): number {
  const expires = Date.parse(expiresAt);
  const life = Number.isNaN(expires) ? 10 * 60_000 : expires - now;
  return now + Math.min(Math.max(life, 60_000), 10 * 60_000);
}

/**
 * The Telegram tab's state for a host: the link read and the step it shows,
 * with Turn on, Connect Telegram and Send Telegram here. One run of each at
 * a time. After a write whose outcome isn't known (refused, failed, or not
 * answered) the link is read again, so the tab shows what the cloud holds.
 */
export function useBotTelegramTrigger(
  host: BotTelegramTriggerHost,
): BotTelegramTrigger {
  const { setListening, startLink, moveLink, openUrl, deviceId } = host;
  // The step a timed re-read waits to leave, and until when.
  const [watching, setWatching] = useState<{
    readonly from: BotTelegramLinkState['kind'];
    readonly until: number;
  } | null>(null);
  const [connect, setConnect] = useState<ConnectPhase>({ kind: 'idle' });
  const { read, retry, readAgain } = useBotTelegramLinkRead(
    host.readLinks,
    connect.kind === 'waiting' ? connect.until : (watching?.until ?? 0),
  );
  const [turnOn, setTurnOn] = useState<StepPhase>('idle');
  const [move, setMove] = useState<StepPhase>('idle');
  const running = useRef({ turnOn: false, connect: false, move: false });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return (): void => {
      alive.current = false;
    };
  }, []);
  const link = botTelegramLinkState({
    read,
    deviceId,
    here: host.here,
    // Not listening is a state only where Turn on can change it.
    listening: setListening === undefined ? null : host.listening,
  });
  const linkKind = useRef(link.kind);
  linkKind.current = link.kind;
  // A new device id (this computer was just set up) reads the link again.
  const lastDevice = useRef(deviceId);
  useEffect(() => {
    if (lastDevice.current === deviceId) return;
    lastDevice.current = deviceId;
    readAgain();
  }, [deviceId, readAgain]);
  // A timed re-read ends once the tab leaves its step; Connect's wait ends
  // once the link lands, or as Failed when the deep link expires.
  useEffect(() => {
    if (link.kind === 'loading') return;
    if (watching !== null && link.kind !== watching.from) setWatching(null);
    if (connect.kind === 'waiting' && link.kind !== 'not_connected')
      setConnect({ kind: 'idle' });
  }, [connect.kind, link.kind, watching]);
  useEffect(() => {
    if (connect.kind !== 'waiting') return undefined;
    const timer = window.setTimeout(
      () => setConnect({ kind: 'failed' }),
      Math.max(0, connect.until - Date.now()),
    );
    return (): void => window.clearTimeout(timer);
  }, [connect]);

  const links = read.kind === 'read' ? read.links : null;
  const hereRemoteId =
    links === null
      ? null
      : (pairedComputer(links, deviceId ?? null)?.remoteId ?? null);
  const linkId =
    links === null
      ? null
      : (shownLink(links, deviceId ?? null)?.linkId ?? null);

  const watchSetUp = useCallback((): void => {
    setWatching({ from: 'not_set_up', until: Date.now() + WATCH_WINDOW_MS });
  }, []);
  const runTurnOn = useCallback((): void => {
    if (setListening === undefined || running.current.turnOn) return;
    running.current.turnOn = true;
    setTurnOn('running');
    void setListening(true).then(
      () => {
        running.current.turnOn = false;
        if (alive.current) setTurnOn('idle');
      },
      () => {
        running.current.turnOn = false;
        if (alive.current) setTurnOn('failed');
      },
    );
  }, [setListening]);
  const runConnect = useCallback((): void => {
    if (
      startLink === undefined ||
      openUrl === undefined ||
      hereRemoteId === null ||
      running.current.connect
    )
      return;
    running.current.connect = true;
    setConnect({ kind: 'starting' });
    void startLink(hereRemoteId).then(
      (result) => {
        running.current.connect = false;
        if (!alive.current) return;
        if (!result.ok) {
          setConnect({ kind: 'failed' });
          // Refused because the computer list changed: show the step it is.
          readAgain();
          return;
        }
        openUrl(result.url);
        setConnect({
          kind: 'waiting',
          until: connectDeadline(result.expiresAt, Date.now()),
        });
      },
      () => {
        running.current.connect = false;
        if (alive.current) setConnect({ kind: 'failed' });
      },
    );
  }, [hereRemoteId, openUrl, readAgain, startLink]);
  const cancelConnect = useCallback((): void => {
    setConnect((phase) =>
      phase.kind === 'waiting' ? { kind: 'idle' } : phase,
    );
  }, []);
  const runMove = useCallback((): void => {
    if (
      moveLink === undefined ||
      linkId === null ||
      hereRemoteId === null ||
      running.current.move
    )
      return;
    running.current.move = true;
    setMove('running');
    const from = linkKind.current;
    const settle = (moved: boolean): void => {
      running.current.move = false;
      if (!alive.current) return;
      setMove(moved ? 'idle' : 'failed');
      // Moved: read until the tab shows it here. Otherwise read once, in
      // case the move landed though its answer didn't.
      if (moved) setWatching({ from, until: Date.now() + WATCH_WINDOW_MS });
      else readAgain();
    };
    void moveLink(linkId, hereRemoteId).then(
      (result) => {
        if (result.ok) announceTelegramLinksChanged();
        settle(result.ok);
      },
      () => settle(false),
    );
  }, [hereRemoteId, linkId, moveLink, readAgain]);

  return {
    link,
    watchSetUp,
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
          turnOn: {
            run: runTurnOn,
            busy: turnOn === 'running',
            failed: turnOn === 'failed',
          },
        }),
    ...(startLink === undefined ||
    openUrl === undefined ||
    hereRemoteId === null
      ? {}
      : {
          connect: {
            run: runConnect,
            busy: connect.kind === 'starting',
            waiting: connect.kind === 'waiting',
            failed: connect.kind === 'failed',
            cancel: cancelConnect,
          },
        }),
    ...(moveLink === undefined || hereRemoteId === null || linkId === null
      ? {}
      : {
          sendHere: {
            run: runMove,
            busy: move === 'running',
            failed: move === 'failed',
          },
        }),
  };
}
