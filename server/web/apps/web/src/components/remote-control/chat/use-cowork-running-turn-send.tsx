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

/** What a Cowork composer shows and sends while the chat's turn runs. */
export interface CoworkRunningTurnSend {
  /** What a send now does to the running turn, for the placeholder and tip. */
  readonly mode: SendWhileRunning;
  /** Labs "Steer by default" is on for the account. */
  readonly steerByDefaultEnabled: boolean;
  /** The tip's "When a turn is running" picker, bound to the account. */
  readonly toggle: ReactNode;
  /**
   * The steer request for a send pressed now, decided from the live choice,
   * the computer's live session and the chat's live summary; undefined
   * when the send queues.
   */
  readonly intentForSend: (
    chat: CoworkChat,
    sendsInFlight: number,
  ) => RunningTurnSteerIntent | undefined;
}

/**
 * The web Cowork composer's steer-by-default wiring (CAN-10289): the
 * account's "When a turn is running" choice, read again when the window
 * regains focus, and whether the selected computer's session takes a steer
 * request. Every unknown queues; the computer still decides.
 */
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
    steerByDefaultEnabled: choice.steerByDefaultEnabled,
    toggle: (
      <SendWhileRunningAccountTipToggle
        state={accountState}
        onChange={onPick}
      />
    ),
    intentForSend,
  };
}
