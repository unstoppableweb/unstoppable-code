'use client';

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

export const LINEAR_CONNECT_POLL_MS = 3_000;
export const LINEAR_CONNECT_POLL_LIMIT_MS = 10 * 60_000;
export const LINEAR_CONNECT_END_GRACE_MS = 45_000;

export type LinearConnectionState =
  | { readonly kind: 'signed_out' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'load_failed' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'not_paired' }
  | { readonly kind: 'elsewhere'; readonly computerName: string }
  | { readonly kind: 'not_connected' }
  | { readonly kind: 'connecting' }
  | { readonly kind: 'needs_attention' }
  | { readonly kind: 'ask_admin'; readonly workspaceName: string }
  | {
      readonly kind: 'ready';
      readonly workspaceName: string;
      readonly linkId: string;
    };

export type LinearConnectRefusal =
  | 'computer_not_paired'
  | 'too_many_attempts'
  | 'failed'
  | 'not_finished'
  | 'disconnect_failed';

export interface LinearTriggerConnection {
  readonly state: LinearConnectionState;
  readonly starting: boolean;
  readonly refusal: LinearConnectRefusal | null;
  readonly connect: () => void;
  readonly cancel: () => void;
  readonly retry: () => void;
  readonly disconnect: () => void;
  readonly disconnecting: boolean;
  readonly labels: readonly string[];
  readonly ensureLabel: (label: string) => void;
  readonly signIn?: () => void;
}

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

type ThisComputer =
  | { readonly kind: 'found'; readonly remoteId: string }
  | { readonly kind: 'not_paired' }
  | { readonly kind: 'unknown' };

function thisComputer(
  computers: NonNullable<AccountLinearLinks['computers']>,
  thisDeviceId: string | null,
): ThisComputer {
  if (thisDeviceId === null) return { kind: 'not_paired' };
  const found = computers.find(
    (computer) => computer.deviceId === thisDeviceId,
  );
  if (found !== undefined) return { kind: 'found', remoteId: found.remoteId };
  return computers.every((computer) => typeof computer.deviceId === 'string')
    ? { kind: 'not_paired' }
    : { kind: 'unknown' };
}

export function linearConnectionState(input: {
  readonly read: AccountLinearLinks | null;
  readonly loadFailed: boolean;
  readonly thisDeviceId: string | null | undefined;
  readonly connecting: boolean;
}): LinearConnectionState {
  const { read } = input;
  if (input.loadFailed && read === null) return { kind: 'load_failed' };
  if (read === null || input.thisDeviceId === undefined)
    return { kind: 'loading' };
  if (!read.available) return { kind: 'unavailable' };
  if (read.computers === undefined) return { kind: 'load_failed' };
  if (input.connecting) return { kind: 'connecting' };
  const here = thisComputer(read.computers, input.thisDeviceId);
  if (here.kind === 'unknown') return { kind: 'load_failed' };
  const link =
    here.kind === 'found' ? rankedLink(read.links, here.remoteId) : null;
  if (link !== null) {
    if (link.status === 'needs_attention') return { kind: 'needs_attention' };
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

export interface LinearConnectionPort {
  readLinks(): Promise<AccountLinearLinks>;
  startLink(remoteId: string): Promise<AccountLinearLinkStartResult>;
  removeLink(linkId: string): Promise<unknown>;
  readLabels(): Promise<AccountLinearLabels>;
  ensureLabel(name: string): Promise<unknown>;
}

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

interface PendingConnect {
  readonly remoteId: string;
  readonly since: number;
  readonly before: ReadonlySet<string>;
  readonly idleSince: number | null;
}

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

export function useLinearTriggerConnection({
  client,
  thisDeviceId,
  openExternal,
}: {
  readonly client: LinearConnectionPort;
  readonly thisDeviceId: string | null | undefined;
  readonly openExternal: (url: string) => void;
}): LinearTriggerConnection {
  const [latest, setLatest] = useState<{
    readonly links: AccountLinearLinks;
    readonly sentAt: number;
  } | null>(null);
  const read = latest?.links ?? null;
  const [loadFailed, setLoadFailed] = useState(false);
  const [connecting, setConnecting] = useState<PendingConnect | null>(null);
  const [starting, setStarting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [refused, setRefused] = useState<{
    readonly reason: LinearConnectRefusal;
    readonly inState: LinearConnectionState['kind'];
  } | null>(null);
  const [labels, setLabels] = useState<readonly string[]>([]);
  const generation = useRef(0);
  const alive = useRef(true);
  const ensured = useRef(new Set<string>());
  const labelsRead = useRef(false);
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

  useEffect(() => {
    if (landed && connecting !== null)
      endConnect(connecting, null, settledKind);
  }, [landed, connecting, endConnect, settledKind]);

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

  useEffect(() => {
    if (connecting !== null || remoteId === null) return;
    const saved = pendingConnectFor(remoteId, Date.now());
    if (saved !== null) setConnecting(saved);
  }, [connecting, remoteId]);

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
        refresh();
      });
  }, [client, disconnecting, readyLinkId, refresh]);

  const ready = state.kind === 'ready';
  useEffect(() => {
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
