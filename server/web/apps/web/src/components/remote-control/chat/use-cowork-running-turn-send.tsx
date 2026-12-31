'use client';

import { useCallback, useLayoutEffect, useRef, type ReactNode } from 'react';
import type { RunningTurnSteerIntent } from '@canopy/app-state';
import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';
import {
  SendWhileRunningAccountTipToggle,
  currentSendWhileRunningAccountState,
  pickSendWhileRunningAccountChoice,
  sendWhileRunningAccountSendChoice,
  useSendWhileRunningAccountState,
} from '@canopy/ui-app/settings/appearance';
import { useSelectedDirectComputerClient } from '@/components/chat/direct-remote-control-provider';
import { lazyWebSettingsClient } from '@/lib/canopy-client/lazy-web-settings-client';
import {
  decideWebRunningTurnSend,
  type WebRunningTurnSendInputs,
} from './running-turn-send';

type CoworkChat = WebRunningTurnSendInputs['chat'];

export interface CoworkRunningTurnSend {
  readonly mode: SendWhileRunning;
  readonly toggle: ReactNode;
  readonly intentForSend: (
    chat: CoworkChat,
    sendsInFlight: number,
  ) => RunningTurnSteerIntent | undefined;
}

export function useCoworkRunningTurnSend(
  chat: CoworkChat,
): CoworkRunningTurnSend {
  const accountState = useSendWhileRunningAccountState(lazyWebSettingsClient, {
    refreshOnFocus: true,
  });
  const direct = useSelectedDirectComputerClient();
  const deviceId = direct.selection?.deviceId;
  const hostAcceptsSteerIntent =
    deviceId !== undefined &&
    direct.state?.computers.find((computer) => computer.deviceId === deviceId)
      ?.chatSendSteerIntent === true;
  const hostRef = useRef(hostAcceptsSteerIntent);
  useLayoutEffect(() => {
    hostRef.current = hostAcceptsSteerIntent;
  }, [hostAcceptsSteerIntent]);

  const choice = sendWhileRunningAccountSendChoice(accountState);
  const mode = decideWebRunningTurnSend({
    choice,
    hostAcceptsSteerIntent,
    chat,
  }).mode;
  const intentForSend = useCallback(
    (
      live: CoworkChat,
      sendsInFlight: number,
    ): RunningTurnSteerIntent | undefined => {
      const decision = decideWebRunningTurnSend({
        choice: sendWhileRunningAccountSendChoice(
          currentSendWhileRunningAccountState(lazyWebSettingsClient),
        ),
        hostAcceptsSteerIntent: hostRef.current,
        chat: live,
        sendsInFlight,
      });
      return decision.mode === 'steer' ? decision.intent : undefined;
    },
    [],
  );
  const onPick = useCallback(
    (next: SendWhileRunning): void =>
      pickSendWhileRunningAccountChoice(lazyWebSettingsClient, next),
    [],
  );
  return {
    mode,
    toggle: (
      <SendWhileRunningAccountTipToggle
        state={accountState}
        onChange={onPick}
      />
    ),
    intentForSend,
  };
}
