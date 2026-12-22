'use client';

// ---------------------------------------------------------------------------
// One computer's direct child (CAN-5985, extracted for CAN-7442).
//
// The selected computer's portable adapter over its relay transport, with
// the connection status its `connection.status` port reports, the session
// open effect and an epoch per opening of the session. `/chat` builds its
// Remote Control session on it; the Marketplace reads and changes the
// computer's installed items through it. The child module loads lazily, so
// pages only ship it to accounts that control a computer.
// ---------------------------------------------------------------------------

import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { CanopyClient, ConnectionStatusEvent } from '@canopy/app-core';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import type * as DirectRemoteChildModule from '@/lib/canopy-client/direct-remote-child';
import type { DirectControlClient } from '@/lib/remote-control-direct/client';
import { directFailureCodeOf } from '@/lib/remote-control-direct/direct-failure-code';
import type {
  DirectComputer,
  DirectState,
} from '@/lib/remote-control-direct/protocol';
import type { DirectRemoteControl } from './direct-remote-control-provider';

/** The page's view of one computer's direct link. */
export function directLinkStatus(
  state: DirectState | null,
  computer: DirectComputer | null,
  wasActive: boolean,
): RemoteControlConnectionStatus {
  if (state === null || computer === null) return 'ended';
  if (state.connection === 'connected' && computer.session === 'open')
    return 'active';
  if (state.connection === 'connected' && !computer.online) return 'inactive';
  // Coming back (a dropped relay or session) versus first contact.
  return wasActive ? 'reconnecting' : 'pending';
}

export type DirectChildModule = typeof DirectRemoteChildModule;

let directChildModule: Promise<DirectChildModule> | null = null;

/**
 * The portable adapter behind a direct child, loaded the first time a
 * computer is controlled so a page doesn't ship it to accounts that never
 * control one. A failed load is retried on the next attempt.
 */
function loadDirectChildModule(): Promise<DirectChildModule> {
  directChildModule ??= import('@/lib/canopy-client/direct-remote-child').catch(
    (error: unknown) => {
      directChildModule = null;
      throw error;
    },
  );
  return directChildModule;
}

/** One listener set for a child's `connection.status` port. */
function createStatusFeed(initial: RemoteControlConnectionStatus): {
  set(status: RemoteControlConnectionStatus): void;
  subscribe(handler: (event: ConnectionStatusEvent) => void): () => void;
} {
  let status = initial;
  const handlers = new Set<(event: ConnectionStatusEvent) => void>();
  const event = (): ConnectionStatusEvent => ({
    status,
    occurredAt: new Date().toISOString(),
  });
  return {
    set(next) {
      if (next === status) return;
      status = next;
      for (const handler of [...handlers]) handler(event());
    },
    subscribe(handler) {
      handlers.add(handler);
      handler(event());
      return () => handlers.delete(handler);
    },
  };
}

export interface UseDirectComputerChildInput {
  readonly direct: DirectRemoteControl;
  /** The computer to control, or null when none is. */
  readonly computer: DirectComputer | null;
}

export interface DirectComputerChild {
  /** The computer's portable adapter; null until it and its module exist. */
  readonly child: CanopyClient | null;
  /** The loaded child module, for its authority helpers. */
  readonly childModule: DirectChildModule | null;
  readonly status: RemoteControlConnectionStatus;
  /** Whether the computer's session is open now. */
  readonly open: boolean;
  /** Bumps on each opening of the session; reads from an earlier one are stale. */
  readonly epoch: number;
}

/** The app-wide child for one computer, shared by every page that needs it. */
export interface SharedDirectComputerChild {
  readonly client: DirectControlClient;
  readonly deviceId: string;
  readonly child: DirectComputerChild;
}

const SharedDirectComputerChildContext =
  createContext<SharedDirectComputerChild | null>(null);

/** Mounted once, app-wide, by `AppDirectComputerProvider`. */
export const SharedDirectComputerChildProvider =
  SharedDirectComputerChildContext.Provider;

/**
 * The computer's child. A page controlling the computer the app-wide
 * provider already holds a child for reuses that one, so the rail's Bots,
 * `/chat` and the Marketplace share one adapter, one session open and one
 * registry read; another computer gets its own.
 */
export function useDirectComputerChild({
  direct,
  computer,
}: UseDirectComputerChildInput): DirectComputerChild {
  const shared = useContext(SharedDirectComputerChildContext);
  const reusesShared =
    shared !== null &&
    computer !== null &&
    shared.client === direct.client &&
    shared.deviceId === computer.deviceId;
  const own = useOwnDirectComputerChild({
    direct,
    computer: reusesShared ? null : computer,
  });
  return reusesShared ? shared.child : own;
}

/** A child this caller owns: built, opened and dropped with it. */
export function useOwnDirectComputerChild({
  direct,
  computer,
}: UseDirectComputerChildInput): DirectComputerChild {
  const { client, state, reportConnectFailure, markHostUnsupported } = direct;
  const deviceId = computer?.deviceId ?? null;
  // Whether this computer's session has been open under this owner client:
  // a later drop then reads as reconnecting, not first contact. Adjusted
  // during render, so the status never lags a frame behind.
  const [activeFor, setActiveFor] = useState<{
    readonly client: DirectControlClient;
    readonly deviceId: string;
  } | null>(null);
  const openNow = directLinkStatus(state, computer, false) === 'active';
  if (
    openNow &&
    client !== null &&
    deviceId !== null &&
    (activeFor?.client !== client || activeFor.deviceId !== deviceId)
  )
    setActiveFor({ client, deviceId });
  const wasActive =
    activeFor !== null &&
    activeFor.client === client &&
    activeFor.deviceId === deviceId;
  const status =
    client === null ? 'ended' : directLinkStatus(state, computer, wasActive);

  // One child per computer and owner client; it outlives reconnects.
  const feed = useMemo(
    () => (deviceId === null ? null : createStatusFeed('pending')),
    [deviceId],
  );
  const [childModule, setChildModule] = useState<DirectChildModule | null>(
    null,
  );
  const wantsChild = client !== null && deviceId !== null;
  useEffect(() => {
    if (!wantsChild || childModule !== null) return undefined;
    let cancelled = false;
    void loadDirectChildModule().then(
      (loaded) => {
        if (!cancelled) setChildModule(loaded);
      },
      () => undefined,
    );
    return (): void => {
      cancelled = true;
    };
  }, [wantsChild, childModule]);
  const child = useMemo((): CanopyClient | null => {
    if (
      client === null ||
      deviceId === null ||
      feed === null ||
      childModule === null
    )
      return null;
    return childModule.createDirectRemoteChild({
      transport: client.transport(deviceId),
      appAdvisorTransport: client.transport(deviceId, 'app-advisor'),
      uploadFile: (fileName, bytes) => client.upload(deviceId, fileName, bytes),
      settleSecretRequest: (params) =>
        client.settleSecretRequest(deviceId, params),
      // Directory listings go over core.call when the computer lists them
      // (CAN-8398 4b-1).
      core: client.core(deviceId),
      // The host's Bot targets fact, read from the owner's current state at
      // call time: the child outlives reconnects and is created before its
      // session opens (CAN-7400).
      botsSupport: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)?.bots ??
        'unknown',
      // ...and its Bot archive fact (CAN-8299), the same way.
      botsArchiveSupport: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.botsArchive ?? 'unknown',
      suggestedBotsSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.suggestedBots === true,
      botTriggersSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.botTriggers === true,
      botSchedulesSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.botSchedules === true,
      botWorkSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.botWork === true,
      archiveScheduleImpactSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.archiveScheduleImpact === true,
      chatWorkflowRunsSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.chatWorkflowRuns === true,
      slackInterestTermsSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.slackInterestTerms === true,
      chatWorkflowAgentTranscriptsSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.chatWorkflowAgentTranscripts === true,
      planApprovalRevisionSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.planApprovalRevision === true,
      // ...whether it reads a file by root and path alone (CAN-8398)...
      rootRelativeFilesSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.rootRelativeFiles === true,
      // ...and whether it takes voice calls from this browser (CAN-8620).
      voiceCallsSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.voiceCall === true,
      // ...and whether it checks a delivery editor's session (CAN-8815).
      deliveryEditTokensSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.deliveryEditTokens === true,
      subscribeConnectionStatus: (handler) => feed.subscribe(handler),
    });
  }, [client, deviceId, feed, childModule]);

  useEffect(() => {
    feed?.set(status);
  }, [feed, status]);

  // Open the session when the computer is reachable. The owner reopens it on
  // its own after a drop; a refusal is reported once and not retried here.
  const online = computer?.online === true;
  const relayUp = state?.connection === 'connected';
  const session = computer?.session ?? 'none';
  const wantsOpen =
    client !== null &&
    deviceId !== null &&
    online &&
    relayUp &&
    (session === 'none' || session === 'closed');
  useEffect(() => {
    if (!wantsOpen || client === null || deviceId === null) return;
    void client.connect(deviceId).catch((error: unknown) => {
      const code = directFailureCodeOf(error);
      if (code === null || code === 'offline' || code === 'not_paired') return;
      if (code === 'host_unsupported') markHostUnsupported(deviceId);
      else reportConnectFailure(deviceId, code);
    });
  }, [wantsOpen, client, deviceId, markHostUnsupported, reportConnectFailure]);

  // Each opening of the session is its own epoch: a read made before a drop
  // never shows after the reconnect.
  const open = status === 'active';
  const [epoch, setEpoch] = useState({ open: false, value: 0 });
  if (epoch.open !== open)
    setEpoch({ open, value: open ? epoch.value + 1 : epoch.value });

  const epochValue = epoch.value;
  return useMemo(
    (): DirectComputerChild => ({
      child,
      childModule,
      status,
      open,
      epoch: epochValue,
    }),
    [child, childModule, status, open, epochValue],
  );
}
