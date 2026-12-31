'use client';

/**
 * The Linear tab's connection for this computer (CAN-10221, CAN-10234): is
 * the person's Linear account linked here, with the Unstoppable app
 * installed in that workspace, so Linear events can start this Bot.
 *
 * The state comes only from {@link linearConnectionState}, over the link
 * read, this computer's relay device id and whether a Connect is waiting in
 * the browser. The hook reads the link through the settings client (one read
 * at a time, CAN-10457), starts Connect (`account.linear.link.start` for this
 * computer, opened in the browser, then read again every few seconds and
 * when the window regains focus until the wait ends), reads the workspace's
 * labels once it is ready, ensures a Bot's default label at most once per
 * label while it is mounted, and disconnects. Nothing here is logged; only a
 * waiting Connect is kept in memory, so the tab keeps waiting after it
 * remounts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  defaultBotTriggerLabel,
  type BotLinearTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import type {
  AccountLinearLabels,
  AccountLinearLinks,
  AccountLinearLinkStartResult,
  LinearAccountLink,
} from '@canopy/protocol/settings/account-linear-link';

/** How often the tab reads again while Linear sign-in finishes. */
export const LINEAR_CONNECT_POLL_MS = 3_000;
/** How long it keeps reading: the sign-in link lasts 10 minutes. */
export const LINEAR_CONNECT_POLL_LIMIT_MS = 10 * 60_000;
/**
 * How long reads must keep saying the browser step is over, with no new
 * link, before the tab says Connect didn't finish (CAN-10457). The callback
 * marks the attempt used before it talks to Linear and commits the link, which
 * can take about 35 seconds at worst; a heuristic, never a guarantee.
 */
export const LINEAR_CONNECT_END_GRACE_MS = 45_000;

export type LinearConnectionState =
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'load_failed' }
  | { readonly kind: 'unavailable' }
  /** This computer isn't paired for agents, so Linear can't reach it. */
  | { readonly kind: 'not_paired' }
  /** Linear is linked to another of the person's computers. */
  | { readonly kind: 'elsewhere'; readonly computerName: string }
  | { readonly kind: 'not_connected' }
  /** Connect opened Linear in the browser; the link hasn't landed yet. */
  | { readonly kind: 'connecting' }
  | { readonly kind: 'needs_attention' }
  /** Linked, but the workspace has no Unstoppable app. */
  | { readonly kind: 'ask_admin'; readonly workspaceName: string }
  | {
      readonly kind: 'ready';
      readonly workspaceName: string;
      /** The link Disconnect removes. */
      readonly linkId: string;
    };

export type LinearConnectRefusal =
  | 'computer_not_paired'
  | 'too_many_attempts'
  | 'failed'
  /** The browser step ended, or ran out of time, with no link (CAN-10457). */
  | 'not_finished'
  /** Disconnect didn't go through. */
  | 'disconnect_failed';

/** What the Linear tab shows and can do about the connection. */
export interface LinearTriggerConnection {
  readonly state: LinearConnectionState;
  /** A Connect is starting: its button is busy. */
  readonly starting: boolean;
  readonly refusal: LinearConnectRefusal | null;
  readonly connect: () => void;
  /** Stops waiting for the browser; Connect can start again. */
  readonly cancel: () => void;
  readonly retry: () => void;
  /** Removes the ready link; the tab reads again after. */
  readonly disconnect: () => void;
  /** A Disconnect is under way: its button is busy. */
  readonly disconnecting: boolean;
  /** The workspace's label names, once it is ready; empty until then. */
  readonly labels: readonly string[];
  /** Makes sure a Bot's default label exists; once per label, silently. */
  readonly ensureLabel: (label: string) => void;
  /**
   * Signed out, where the host can log the person in here (CAN-10689): opens
   * its log-in. Without it, Connect waits for a log-in made elsewhere.
   */
  readonly signIn?: () => void;
}

/**
 * The link that speaks for a computer, newest first (the read's order):
 * active with the app installed, then active, then one that needs attention.
 */
function rankedLink(
  links: readonly LinearAccountLink[],
  remoteId: string,
): LinearAccountLink | null {
  const here = links.filter((link) => link.computer.remoteId === remoteId);
  return (
    here.find(
      (link) => link.status === 'active' && link.appInstalled !== false,
    ) ??
    here.find((link) => link.status === 'active') ??
    here[0] ??
    null
  );
}

/** This computer among the person's computers paired for agents. */
type ThisComputer =
  | { readonly kind: 'found'; readonly remoteId: string }
  | { readonly kind: 'not_paired' }
  /** Can't tell: a listed computer doesn't say its device id. */
  | { readonly kind: 'unknown' };

function thisComputer(
  computers: NonNullable<AccountLinearLinks['computers']>,
  thisDeviceId: string | null,
): ThisComputer {
  // No relay identity yet (Remote Control never used here): not paired.
  if (thisDeviceId === null) return { kind: 'not_paired' };
  const found = computers.find(
    (computer) => computer.deviceId === thisDeviceId,
  );
  if (found !== undefined) return { kind: 'found', remoteId: found.remoteId };
  return computers.every((computer) => typeof computer.deviceId === 'string')
    ? { kind: 'not_paired' }
    : { kind: 'unknown' };
}

/**
 * The Linear tab's connection state. The first case that applies wins:
 * loading (no read yet, or this window doesn't know its device id yet),
 * load failed (the read, or its computers, couldn't be read), unavailable,
 * connecting (Connect is waiting in the browser and no new link has come),
 * this computer's link (needs attention, ask an admin, or ready), not
 * paired, Linear on another computer, and not connected.
 */
export function linearConnectionState(input: {
  readonly read: AccountLinearLinks | null;
  readonly loadFailed: boolean;
  /**
   * This computer's relay device id; null when it has none (Remote Control
   * never used here), undefined while the window doesn't know yet.
   */
  readonly thisDeviceId: string | null | undefined;
  readonly connecting: boolean;
}): LinearConnectionState {
  const { read } = input;
  if (input.loadFailed && read === null) return { kind: 'load_failed' };
  if (read === null || input.thisDeviceId === undefined)
    return { kind: 'loading' };
  if (!read.available) return { kind: 'unavailable' };
  // No computers (they couldn't be read): Connect can't name this one.
  if (read.computers === undefined) return { kind: 'load_failed' };
  if (input.connecting) return { kind: 'connecting' };
  const here = thisComputer(read.computers, input.thisDeviceId);
  if (here.kind === 'unknown') return { kind: 'load_failed' };
  const link =
    here.kind === 'found' ? rankedLink(read.links, here.remoteId) : null;
  if (link !== null) {
    if (link.status === 'needs_attention') return { kind: 'needs_attention' };
    // An older web doesn't say: read as installed.
    return link.appInstalled === false
      ? { kind: 'ask_admin', workspaceName: link.workspaceName }
      : {
          kind: 'ready',
          workspaceName: link.workspaceName,
          linkId: link.linkId,
        };
  }
  if (here.kind === 'not_paired') return { kind: 'not_paired' };
  const other = read.links.find((one) => one.status === 'active');
  return other === undefined
    ? { kind: 'not_connected' }
    : { kind: 'elsewhere', computerName: other.computer.name };
}

/** The connection while no settings client exists (signed out). */
export const SIGNED_OUT_LINEAR_CONNECTION: LinearTriggerConnection = {
  state: { kind: 'signed_out' },
  starting: false,
  refusal: null,
  connect: () => undefined,
  cancel: () => undefined,
  retry: () => undefined,
  disconnect: () => undefined,
  disconnecting: false,
  labels: [],
  ensureLabel: () => undefined,
};

/** The cloud calls the Linear tab makes, over the settings client. */
export interface LinearConnectionPort {
  readLinks(): Promise<AccountLinearLinks>;
  startLink(remoteId: string): Promise<AccountLinearLinkStartResult>;
  removeLink(linkId: string): Promise<unknown>;
  readLabels(): Promise<AccountLinearLabels>;
  ensureLabel(name: string): Promise<unknown>;
}

/** The port over an account's settings client. */
export function linearConnectionPort(
  client: AccountOrganizationSettingsClient,
): LinearConnectionPort {
  return {
    readLinks: () => client.read('account.linear.link.read', {}),
    startLink: (remoteId) =>
      client.write('account.linear.link.start', { remoteId }),
    removeLink: (linkId) =>
      client.write('account.linear.link.remove', { linkId }),
    readLabels: () => client.read('account.linear.labels.read', {}),
    ensureLabel: (name) =>
      client.write('account.linear.labels.ensure', { name }),
  };
}

/** A Connect waiting for the browser, for one computer. */
interface PendingConnect {
  readonly remoteId: string;
  /** When Connect's attempt existed; reads sent before don't count. */
  readonly since: number;
  /** This computer's links before Connect: a new one ends the wait. */
  readonly before: ReadonlySet<string>;
  /**
   * When the first read since Connect said no attempt is open and no new
   * link had landed; null while an attempt is open (or the web doesn't say).
   */
  readonly idleSince: number | null;
}

/**
 * Connects waiting in this window, by the computer's remote id (unique across
 * accounts), so a tab that remounts keeps waiting. Memory only: a restart
 * forgets them, and the tab shows what the next read says.
 */
const PENDING_CONNECTS = new Map<string, PendingConnect>();

function pendingConnectFor(
  remoteId: string,
  now: number,
): PendingConnect | null {
  const saved = PENDING_CONNECTS.get(remoteId);
  if (saved === undefined) return null;
  if (now - saved.since <= LINEAR_CONNECT_POLL_LIMIT_MS) return saved;
  PENDING_CONNECTS.delete(remoteId);
  return null;
}

function keepConnect(
  set: (next: PendingConnect) => void,
  next: PendingConnect,
): void {
  PENDING_CONNECTS.set(next.remoteId, next);
  set(next);
}

/**
 * The Linear connection for this computer, over the cloud port.
 * `openExternal` opens Linear's sign-in in the browser.
 */
export function useLinearTriggerConnection({
  client,
  thisDeviceId,
  openExternal,
}: {
  readonly client: LinearConnectionPort;
  /** See {@link linearConnectionState}: undefined while not known yet. */
  readonly thisDeviceId: string | null | undefined;
  readonly openExternal: (url: string) => void;
}): LinearTriggerConnection {
  const [latest, setLatest] = useState<{
    readonly links: AccountLinearLinks;
    /** When this read was sent: only reads sent after Connect can end it. */
    readonly sentAt: number;
  } | null>(null);
  const read = latest?.links ?? null;
  const [loadFailed, setLoadFailed] = useState(false);
  const [connecting, setConnecting] = useState<PendingConnect | null>(null);
  const [starting, setStarting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  // A refusal answers the Connect pressed in one state; once the state moves
  // on (paired meanwhile, linked from elsewhere) it no longer applies.
  const [refused, setRefused] = useState<{
    readonly reason: LinearConnectRefusal;
    readonly inState: LinearConnectionState['kind'];
  } | null>(null);
  const [labels, setLabels] = useState<readonly string[]>([]);
  const generation = useRef(0);
  const alive = useRef(true);
  const ensured = useRef(new Set<string>());
  const labelsRead = useRef(false);
  // One read at a time (CAN-10457): a refresh asked for while one is out
  // runs once after it, so a read slower than the poll still lands.
  const reading = useRef<number | null>(null);
  const readAgain = useRef(false);
  const readSeq = useRef(0);

  const refresh = useMemo(() => {
    const start = (): void => {
      if (reading.current !== null) {
        readAgain.current = true;
        return;
      }
      const token = ++readSeq.current;
      reading.current = token;
      const current = generation.current;
      const sentAt = Date.now();
      void client
        .readLinks()
        .then(
          (links) => {
            if (current !== generation.current) return;
            setLatest({ links, sentAt });
            setLoadFailed(false);
          },
          () => {
            if (current !== generation.current) return;
            setLoadFailed(true);
          },
        )
        .finally(() => {
          if (reading.current !== token) return;
          reading.current = null;
          if (current !== generation.current || !readAgain.current) return;
          readAgain.current = false;
          start();
        });
    };
    return start;
  }, [client]);

  useEffect(() => {
    alive.current = true;
    refresh();
    const onFocus = (): void => refresh();
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return (): void => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      // A read or a Connect answering after unmount (sign-out, another
      // account) changes nothing and opens nothing.
      generation.current += 1;
      reading.current = null;
      readAgain.current = false;
      alive.current = false;
    };
  }, [refresh]);

  const remoteId =
    read?.computers?.find(
      (computer) => thisDeviceId !== null && computer.deviceId === thisDeviceId,
    )?.remoteId ?? null;

  // Reconnecting replaces a link with a new one: only a link that wasn't
  // there when Connect started ends the wait.
  const landed =
    connecting !== null &&
    read !== null &&
    read.links.some(
      (link) =>
        link.computer.remoteId === connecting.remoteId &&
        !connecting.before.has(link.linkId),
    );
  const waiting = connecting !== null && !landed;
  const state = linearConnectionState({
    read,
    loadFailed,
    thisDeviceId,
    connecting: waiting,
  });
  // What the tab shows once the wait ends, for a "didn't finish" line.
  const settledKind = linearConnectionState({
    read,
    loadFailed,
    thisDeviceId,
    connecting: false,
  }).kind;

  const endConnect = useCallback(
    (
      ended: PendingConnect,
      reason: 'not_finished' | null,
      inState: LinearConnectionState['kind'],
    ): void => {
      if (PENDING_CONNECTS.get(ended.remoteId) === ended)
        PENDING_CONNECTS.delete(ended.remoteId);
      setConnecting((current) => (current === ended ? null : current));
      if (reason !== null) setRefused({ reason, inState });
    },
    [],
  );

  // Once a new link has landed the Connect is done: a later read (that link
  // superseded from another computer, or disconnected) shows what is true
  // then, never "finish in the browser" again.
  useEffect(() => {
    if (landed && connecting !== null)
      endConnect(connecting, null, settledKind);
  }, [landed, connecting, endConnect, settledKind]);

  // The browser step is over with no new link (cancelled, failed, another
  // account): reads sent after Connect say no attempt is open, for long
  // enough that a link being committed would have landed. An older web
  // doesn't say, and only the time limit ends the wait.
  useEffect(() => {
    if (connecting === null || landed || latest === null) return;
    if (latest.sentAt < connecting.since) return;
    if (latest.links.connectPending !== false) {
      if (connecting.idleSince !== null)
        keepConnect(setConnecting, { ...connecting, idleSince: null });
      return;
    }
    const idleSince = connecting.idleSince ?? latest.sentAt;
    if (latest.sentAt - idleSince >= LINEAR_CONNECT_END_GRACE_MS)
      endConnect(connecting, 'not_finished', settledKind);
    else if (connecting.idleSince === null)
      keepConnect(setConnecting, { ...connecting, idleSince });
  }, [connecting, landed, latest, endConnect, settledKind]);

  // A Connect this window started keeps waiting after the tab remounts.
  useEffect(() => {
    if (connecting !== null || remoteId === null) return;
    const saved = pendingConnectFor(remoteId, Date.now());
    if (saved !== null) setConnecting(saved);
  }, [connecting, remoteId]);

  // While sign-in finishes in the browser: read again until the wait ends,
  // or the sign-in link (10 minutes) has expired.
  useEffect(() => {
    if (connecting === null || !waiting) return undefined;
    const timer = setInterval(() => {
      if (Date.now() - connecting.since > LINEAR_CONNECT_POLL_LIMIT_MS)
        endConnect(connecting, 'not_finished', settledKind);
      else refresh();
    }, LINEAR_CONNECT_POLL_MS);
    return (): void => clearInterval(timer);
  }, [connecting, waiting, refresh, endConnect, settledKind]);

  const kind = state.kind;
  const connect = useCallback((): void => {
    if (starting || remoteId === null) return;
    const before = new Set(read?.links.map((link) => link.linkId) ?? []);
    setStarting(true);
    setRefused(null);
    void client
      .startLink(remoteId)
      .then((result) => {
        if (!alive.current) return;
        if (!result.ok) {
          setRefused({ reason: result.reason, inState: kind });
          return;
        }
        openExternal(result.authorizeUrl);
        // Taken after the attempt exists: a read sent before it never
        // counts toward "the browser step is over".
        keepConnect(setConnecting, {
          remoteId,
          since: Date.now(),
          before,
          idleSince: null,
        });
      })
      .catch(() => {
        if (alive.current) setRefused({ reason: 'failed', inState: kind });
      })
      .finally(() => {
        if (alive.current) setStarting(false);
      });
  }, [client, kind, openExternal, read, remoteId, starting]);

  const cancel = useCallback((): void => {
    if (connecting !== null) endConnect(connecting, null, settledKind);
  }, [connecting, endConnect, settledKind]);

  const readyLinkId = state.kind === 'ready' ? state.linkId : null;
  // The link a Disconnect removed: until a read stops showing it, another
  // Disconnect has nothing to remove.
  const removed = useRef<string | null>(null);
  const disconnect = useCallback((): void => {
    if (
      disconnecting ||
      readyLinkId === null ||
      removed.current === readyLinkId
    )
      return;
    setDisconnecting(true);
    setRefused(null);
    void client
      .removeLink(readyLinkId)
      .then(() => {
        removed.current = readyLinkId;
      })
      .catch(() => {
        if (alive.current)
          setRefused({ reason: 'disconnect_failed', inState: 'ready' });
      })
      .finally(() => {
        if (!alive.current) return;
        setDisconnecting(false);
        // Whatever the answer, the next read shows what is true now.
        refresh();
      });
  }, [client, disconnecting, readyLinkId, refresh]);

  const ready = state.kind === 'ready';
  useEffect(() => {
    // Read again each time it becomes ready, and after a failed read.
    if (!ready) {
      labelsRead.current = false;
      return;
    }
    if (labelsRead.current) return;
    labelsRead.current = true;
    void client
      .readLabels()
      .then((next) => {
        if (alive.current) setLabels(next.labels);
      })
      .catch(() => {
        labelsRead.current = false;
      });
  }, [client, ready]);

  const ensureLabel = useCallback(
    (label: string): void => {
      if (!ready || ensured.current.has(label)) return;
      ensured.current.add(label);
      // Silent: the Bot's trigger is saved either way, and a label that
      // isn't there yet can still be added by hand.
      void client.ensureLabel(label).catch(() => undefined);
    },
    [client, ready],
  );

  return {
    state,
    starting,
    refusal:
      refused !== null && refused.inState === kind ? refused.reason : null,
    connect,
    cancel,
    retry: (): void => {
      setRefused(null);
      refresh();
    },
    disconnect,
    disconnecting,
    labels,
    ensureLabel,
  };
}

/**
 * The one rule for the silent label (CAN-10221 C4): while Linear is ready
 * here, the Linear trigger is set up with Labelled on and its label is the
 * Bot's default, that label is made sure of in Linear. It runs on mount and
 * on every change into that case (set up, Labelled on, an install
 * finishing, a rename); the connection sends each label at most once while
 * mounted, never retries a failure until the tab mounts again, and logs
 * nothing (a label carries the Bot's name).
 */
export function useEnsureDefaultLinearLabel(
  linear: LinearTriggerConnection | undefined,
  linearTriggers: BotLinearTriggerSettings | null,
  botName: string,
): void {
  const defaultLabel = defaultBotTriggerLabel(botName);
  const target =
    linear?.state.kind === 'ready' &&
    linearTriggers !== null &&
    linearTriggers.events.labelled &&
    (linearTriggers.label ?? defaultLabel) === defaultLabel
      ? defaultLabel
      : null;
  const ensureLabel = linear?.ensureLabel;
  useEffect(() => {
    if (target !== null) ensureLabel?.(target);
  }, [target, ensureLabel]);
}
