'use client';

/**
 * The Linear tab's connection for this computer (CAN-10221, CAN-10234): is
 * the person's Linear account linked here, with the Unstoppable app
 * installed in that workspace, so Linear events can start this Bot.
 *
 * The state comes only from {@link linearConnectionState}, over the link
 * read, this computer's relay device id and whether a Connect is waiting in
 * the browser. The hook reads the link through the settings client, starts
 * Connect (`account.linear.link.start` for this computer, opened in the
 * browser, then read again every few seconds and when the window regains
 * focus until the link lands), reads the workspace's labels once it is
 * ready, and ensures a Bot's default label at most once per label while it
 * is mounted. Nothing here is cached or logged.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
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
  | { readonly kind: 'ready'; readonly workspaceName: string };

export type LinearConnectRefusal =
  | 'computer_not_paired'
  | 'too_many_attempts'
  | 'failed';

/** What the Linear tab shows and can do about the connection. */
export interface LinearTriggerConnection {
  readonly state: LinearConnectionState;
  /** A Connect is starting: its button is busy. */
  readonly starting: boolean;
  readonly refusal: LinearConnectRefusal | null;
  readonly connect: () => void;
  readonly retry: () => void;
  /** The workspace's label names, once it is ready; empty until then. */
  readonly labels: readonly string[];
  /** Makes sure a Bot's default label exists; once per label, silently. */
  readonly ensureLabel: (label: string) => void;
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
      : { kind: 'ready', workspaceName: link.workspaceName };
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
  retry: () => undefined,
  labels: [],
  ensureLabel: () => undefined,
};

/** The cloud calls the Linear tab makes, over the settings client. */
export interface LinearConnectionPort {
  readLinks(): Promise<AccountLinearLinks>;
  startLink(remoteId: string): Promise<AccountLinearLinkStartResult>;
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
    readLabels: () => client.read('account.linear.labels.read', {}),
    ensureLabel: (name) =>
      client.write('account.linear.labels.ensure', { name }),
  };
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
  const [read, setRead] = useState<AccountLinearLinks | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [connecting, setConnecting] = useState<{
    readonly since: number;
    /** This computer, and its links before Connect: a new one ends the wait. */
    readonly remoteId: string;
    readonly before: ReadonlySet<string>;
  } | null>(null);
  const [starting, setStarting] = useState(false);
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

  const refresh = useCallback((): void => {
    const current = ++generation.current;
    void client
      .readLinks()
      .then((next) => {
        if (current !== generation.current) return;
        setRead(next);
        setLoadFailed(false);
      })
      .catch(() => {
        if (current !== generation.current) return;
        setLoadFailed(true);
      });
  }, [client]);

  useEffect(() => {
    alive.current = true;
    refresh();
    const onFocus = (): void => refresh();
    window.addEventListener('focus', onFocus);
    return (): void => {
      window.removeEventListener('focus', onFocus);
      // A read or a Connect answering after unmount (sign-out, another
      // account) changes nothing and opens nothing.
      generation.current += 1;
      alive.current = false;
    };
  }, [refresh]);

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
  // Once a new link has landed the Connect is done: a later read (that link
  // superseded from another computer, or disconnected) shows what is true
  // then, never "finish in the browser" again.
  if (landed) setConnecting(null);
  const waiting = connecting !== null && !landed;
  const state = linearConnectionState({
    read,
    loadFailed,
    thisDeviceId,
    connecting: waiting,
  });

  // While sign-in finishes in the browser: read again until a new link
  // lands, or the sign-in link (10 minutes) has expired.
  useEffect(() => {
    if (connecting === null || !waiting) return undefined;
    const timer = setInterval(() => {
      if (Date.now() - connecting.since > LINEAR_CONNECT_POLL_LIMIT_MS)
        setConnecting(null);
      else refresh();
    }, LINEAR_CONNECT_POLL_MS);
    return (): void => clearInterval(timer);
  }, [connecting, waiting, refresh]);

  const remoteId =
    read?.computers?.find(
      (computer) => thisDeviceId !== null && computer.deviceId === thisDeviceId,
    )?.remoteId ?? null;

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
        setConnecting({ since: Date.now(), remoteId, before });
      })
      .catch(() => {
        if (alive.current) setRefused({ reason: 'failed', inState: kind });
      })
      .finally(() => {
        if (alive.current) setStarting(false);
      });
  }, [client, kind, openExternal, read, remoteId, starting]);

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
    retry: (): void => {
      setRefused(null);
      refresh();
    },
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
