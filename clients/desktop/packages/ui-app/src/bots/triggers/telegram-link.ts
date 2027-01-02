'use client';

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

export type BotTelegramLinkRead =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'read'; readonly links: AccountTelegramLinks };

export type BotTelegramLinkState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'load_failed' }
  | { readonly kind: 'not_set_up' }
  | { readonly kind: 'not_connected' }
  | { readonly kind: 'channel_unavailable' }
  | {
      readonly kind: 'needs_attention';
      readonly link: AccountTelegramLinks['links'][number];
    }
  | { readonly kind: 'paused' }
  | { readonly kind: 'unknown_computer'; readonly accountName: string }
  | {
      readonly kind: 'elsewhere';
      readonly computerName: string;
      readonly hereName: string | null;
      readonly nameShared: boolean;
    }
  | {
      readonly kind: 'offline';
      readonly computerName: string;
      readonly hereName: string | null;
      readonly nameShared: boolean;
    }
  | { readonly kind: 'not_listening' }
  | {
      readonly kind: 'ready';
      readonly accountName: string;
      readonly hereName: string | null;
    };

export interface BotTelegramLinkStateInput {
  readonly read: BotTelegramLinkRead;
  readonly deviceId: string | null | undefined;
  readonly here: 'this_computer' | 'controlled';
  readonly listening: boolean | null;
}

function sameDevice(
  deviceId: string | null,
  linked: string | null | undefined,
): boolean | null {
  if (deviceId === null || linked === undefined || linked === null) return null;
  return deviceId === linked;
}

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

function pairedComputer(
  links: AccountTelegramLinks,
  deviceId: string | null,
): AccountTelegramLinks['computers'][number] | undefined {
  return links.computers.find(
    (computer) => sameDevice(deviceId, computer.deviceId) === true,
  );
}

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

export interface BotTelegramTrigger {
  readonly link: BotTelegramLinkState;
  readonly botUsername: string;
  readonly answers: boolean | 'unknown' | null;
  readonly answersUnnamed?: boolean;
  readonly onAnswersChange?: (answers: boolean) => void;
  readonly onOpenConnections?: () => void;
  readonly onRetry: () => void;
  readonly turnOn?: {
    readonly run: () => void;
    readonly busy: boolean;
    readonly failed: boolean;
  };
  readonly connect?: {
    readonly run: () => void;
    readonly busy: boolean;
    readonly waiting: boolean;
    readonly failed: boolean;
    readonly cancel: () => void;
  };
  readonly sendHere?: {
    readonly run: () => void;
    readonly busy: boolean;
    readonly failed: boolean;
  };
  readonly watchSetUp: () => void;
}

const WATCH_FIRST_MS = 1_500;
const WATCH_MAX_DELAY_MS = 10_000;
const WATCH_WINDOW_MS = 2 * 60_000;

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
  const generation = useRef(0);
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
        if (
          error instanceof SettingsOperationError &&
          error.code === 'not_found'
        )
          setState({ kind: 'unavailable' });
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

export interface BotTelegramTriggerHost {
  readonly readLinks: () => Promise<AccountTelegramLinks>;
  readonly deviceId: string | null | undefined;
  readonly here: BotTelegramLinkStateInput['here'];
  readonly listening: boolean | null;
  readonly answers: BotTelegramTrigger['answers'];
  readonly onAnswersChange?: (answers: boolean) => void;
  readonly onOpenConnections?: () => void;
  readonly setListening?: (listening: boolean) => Promise<void>;
  readonly startLink?: (
    remoteId: string,
  ) => Promise<AccountTelegramLinkStartResult>;
  readonly moveLink?: (
    linkId: string,
    remoteId: string,
  ) => Promise<AccountTelegramLinkMoveResult>;
  readonly openUrl?: (url: string) => void;
}

type ConnectPhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'starting' }
  | { readonly kind: 'waiting'; readonly until: number }
  | { readonly kind: 'failed' };

type StepPhase = 'idle' | 'running' | 'failed';

function connectDeadline(expiresAt: string, now: number): number {
  const expires = Date.parse(expiresAt);
  const life = Number.isNaN(expires) ? 10 * 60_000 : expires - now;
  return now + Math.min(Math.max(life, 60_000), 10 * 60_000);
}

export function useBotTelegramTrigger(
  host: BotTelegramTriggerHost,
): BotTelegramTrigger {
  const { setListening, startLink, moveLink, openUrl, deviceId } = host;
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
    listening: setListening === undefined ? null : host.listening,
  });
  const linkKind = useRef(link.kind);
  linkKind.current = link.kind;
  const lastDevice = useRef(deviceId);
  useEffect(() => {
    if (lastDevice.current === deviceId) return;
    lastDevice.current = deviceId;
    readAgain();
  }, [deviceId, readAgain]);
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
