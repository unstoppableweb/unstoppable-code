import { useEffect } from 'react';
import {
  decideRunningTurnSend,
  runningTurnSendChoice,
  type RunningTurnSendChoice,
  type RunningTurnSendDecision,
} from '@canopy/app-state';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isTypedSteerChatTarget } from '@/lib/cowork';
import { isPairedCoworkWorkspace } from '@/paired-computers/paired-computers-sidebar-store';
import { pairedComputerAddress } from '@/stores/remoteControlStore';
import {
  ensureSendWhileRunningSubscription,
  useSendWhileRunningStore,
} from '@/stores/sendWhileRunningStore';
import {
  pairedComputerHasCapability,
  usePairedComputerConnectionStore,
} from './paired-computer/connection-store';
import type { ChatTabRenderEntry } from './render-stores';
import type { ChatState } from './state';
import type { SendMessageDispatchOptions } from './types';

export function readRunningTurnSendChoice(): RunningTurnSendChoice {
  return runningTurnSendChoice(useSendWhileRunningStore.getState());
}

export function useRunningTurnSendChoice(): RunningTurnSendChoice {
  const loaded = useSendWhileRunningStore((state) => state.loaded);
  const confirmed = useSendWhileRunningStore((state) => state.confirmed);
  const saving = useSendWhileRunningStore((state) => state.saving);
  useEffect(() => {
    ensureSendWhileRunningSubscription();
  }, []);
  return runningTurnSendChoice({ loaded, confirmed, saving });
}

const DELIVERY_ROW_WAITING_STATES: ReadonlySet<string> = new Set([
  'sending',
  'pending',
  'cancelling',
]);

function hostAcceptsSteerIntent(projectId: string): boolean {
  if (isPairedComputerId(projectId))
    return pairedComputerHasCapability(
      usePairedComputerConnectionStore.getState(),
      projectId,
      'steerIntent',
    );
  return !isWebCoreScope(projectId);
}

function isTypedSteerChat(projectId: string): boolean {
  const paired = pairedComputerAddress(projectId);
  if (paired === null) return isTypedSteerChatTarget(projectId);
  return (
    !isBotProjectId(paired.localId) &&
    isPairedCoworkWorkspace(paired.deviceId, paired.localId)
  );
}

export function decideDesktopRunningTurnSend(
  projectId: string,
  { tab, runtime }: ChatTabRenderEntry,
  choice: RunningTurnSendChoice,
): RunningTurnSendDecision {
  return decideRunningTurnSend({
    preference: choice.preference,
    hostAcceptsSteerIntent: hostAcceptsSteerIntent(projectId),
    steeringCapabilities: runtime?.steeringCapabilities,
    runningTurnId: runtime?.activeTurn?.userMessageId,
    typedSteerChat: isTypedSteerChat(projectId),
    otherRowsWaiting:
      (tab?.queuedMessages.length ?? 0) > 0 ||
      (runtime?.queuedMessageIds.length ?? 0) > 0 ||
      tab?.inputDelivery?.rows.some((row) =>
        DELIVERY_ROW_WAITING_STATES.has(row.state),
      ) === true,
  });
}

export type RunningTurnSendWay = 'enter' | 'other-way';

export function decideDesktopRunningTurnSendWay(
  projectId: string,
  entry: ChatTabRenderEntry,
  choice: RunningTurnSendChoice,
  way: RunningTurnSendWay,
): RunningTurnSendDecision {
  const enter = decideDesktopRunningTurnSend(projectId, entry, choice);
  if (way === 'enter') return enter;
  if (enter.mode === 'steer' || !choice.known) return { mode: 'queue' };
  return decideDesktopRunningTurnSend(projectId, entry, {
    ...choice,
    preference: 'steer',
  });
}

export function desktopRunningTurnSendWays(
  projectId: string,
  entry: ChatTabRenderEntry,
  choice: RunningTurnSendChoice,
): {
  readonly enter: RunningTurnSendDecision['mode'];
  readonly otherWay: RunningTurnSendDecision['mode'] | null;
} {
  const enter = decideDesktopRunningTurnSendWay(
    projectId,
    entry,
    choice,
    'enter',
  ).mode;
  const otherWay = decideDesktopRunningTurnSendWay(
    projectId,
    entry,
    choice,
    'other-way',
  ).mode;
  return { enter, otherWay: otherWay === enter ? null : otherWay };
}

export function composerSteerIntent(
  state: Pick<ChatState, 'worktreeChats' | 'runtimeByChatId'>,
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  way: RunningTurnSendWay = 'enter',
): SendMessageDispatchOptions['steerIntent'] {
  const tab = state.worktreeChats[
    `${target.projectId}/${target.worktreeId}`
  ]?.tabs.find((candidate) => candidate.id === target.chatId);
  const decision = decideDesktopRunningTurnSendWay(
    target.projectId,
    { tab, runtime: state.runtimeByChatId[target.chatId] },
    readRunningTurnSendChoice(),
    way,
  );
  return decision.mode === 'steer' ? decision.intent : undefined;
}
