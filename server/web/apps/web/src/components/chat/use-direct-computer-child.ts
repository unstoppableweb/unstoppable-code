'use client';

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

export function directLinkStatus(
  state: DirectState | null,
  computer: DirectComputer | null,
  wasActive: boolean,
): RemoteControlConnectionStatus {
  if (state === null || computer === null) return 'ended';
  if (state.connection === 'connected' && computer.session === 'open')
    return 'active';
  if (state.connection === 'connected' && !computer.online) return 'inactive';
  return wasActive ? 'reconnecting' : 'pending';
}

export type DirectChildModule = typeof DirectRemoteChildModule;

let directChildModule: Promise<DirectChildModule> | null = null;

function loadDirectChildModule(): Promise<DirectChildModule> {
  directChildModule ??= import('@/lib/canopy-client/direct-remote-child').catch(
    (error: unknown) => {
      directChildModule = null;
      throw error;
    },
  );
  return directChildModule;
}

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
  readonly computer: DirectComputer | null;
}

export interface DirectComputerChild {
  readonly child: CanopyClient | null;
  readonly childModule: DirectChildModule | null;
  readonly status: RemoteControlConnectionStatus;
  readonly open: boolean;
  readonly epoch: number;
}

export interface SharedDirectComputerChild {
  readonly client: DirectControlClient;
  readonly deviceId: string;
  readonly child: DirectComputerChild;
}

const SharedDirectComputerChildContext =
  createContext<SharedDirectComputerChild | null>(null);

export const SharedDirectComputerChildProvider =
  SharedDirectComputerChildContext.Provider;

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

export function useOwnDirectComputerChild({
  direct,
  computer,
}: UseDirectComputerChildInput): DirectComputerChild {
  const { client, state, reportConnectFailure, markHostUnsupported } = direct;
  const deviceId = computer?.deviceId ?? null;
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
      core: client.core(deviceId),
      botsSupport: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)?.bots ??
        'unknown',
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
      botModeSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.botMode === true,
      botSignInsSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.botSignIns === true,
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
      rootRelativeFilesSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.rootRelativeFiles === true,
      voiceCallsSupported: () =>
        client
          .getState()
          ?.computers.find((listed) => listed.deviceId === deviceId)
          ?.voiceCall === true,
      filesOnly: {
        deviceId,
        listed: () =>
          client
            .getState()
            ?.computers.find((listed) => listed.deviceId === deviceId)
            ?.filesOnly,
      },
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
