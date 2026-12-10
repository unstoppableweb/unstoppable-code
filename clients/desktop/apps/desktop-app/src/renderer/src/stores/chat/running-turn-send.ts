import { useEffect } from 'react';
import {
  decideRunningTurnSend,
  type RunningTurnSendDecision,
} from '@canopy/app-state';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { STEER_BY_DEFAULT_EXPERIMENT } from '@canopy/protocol/experiments';
import {
  resolveSendWhileRunningPreference,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isTypedSteerChatTarget } from '@/lib/cowork';
import {
  isLabsExperimentEnabled,
  useLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import {
  ensureSendWhileRunningSubscription,
  useSendWhileRunningStore,
  type SendWhileRunningState,
} from '@/stores/sendWhileRunningStore';
import type { ChatTabRenderEntry } from './render-stores';
import type { ChatState } from './state';
import type { SendMessageDispatchOptions } from './types';

/** The person's "When a turn is running" choice and the Labs gate over it. */
export interface RunningTurnSendChoice {
  readonly steerByDefaultEnabled: boolean;
  readonly preference: SendWhileRunning;
}

/**
 * The choice a send while a turn runs follows: Queue until main has confirmed
 * a value (a read or save succeeded), then the confirmed choice, else Steer
 * while Labs "Steer by default" is on. A pending or failed read, or a choice
 * still being saved, is an unknown, and every unknown queues (CAN-7353). The
 * placeholder and the send both resolve through here.
 */
export function runningTurnSendChoice(
  sendWhileRunning: Pick<SendWhileRunningState, 'loaded' | 'confirmed'>,
  steerByDefaultEnabled: boolean,
): RunningTurnSendChoice {
  return {
    steerByDefaultEnabled,
    preference: sendWhileRunning.loaded
      ? resolveSendWhileRunningPreference(
          sendWhileRunning.confirmed,
          steerByDefaultEnabled,
        )
      : 'queue',
  };
}

/** The choice as the stores hold it now, for a send's press-time decision. */
export function readRunningTurnSendChoice(): RunningTurnSendChoice {
  return runningTurnSendChoice(
    useSendWhileRunningStore.getState(),
    isLabsExperimentEnabled(
      useLabsExperimentsStore.getState().snapshot,
      STEER_BY_DEFAULT_EXPERIMENT.id,
    ),
  );
}

/** The same choice, followed for a composer's running-turn placeholder. */
export function useRunningTurnSendChoice(): RunningTurnSendChoice {
  const loaded = useSendWhileRunningStore((state) => state.loaded);
  const confirmed = useSendWhileRunningStore((state) => state.confirmed);
  const steerByDefaultEnabled = useLabsExperimentEnabled(
    STEER_BY_DEFAULT_EXPERIMENT.id,
  );
  useEffect(() => {
    ensureSendWhileRunningSubscription();
  }, []);
  return runningTurnSendChoice({ loaded, confirmed }, steerByDefaultEnabled);
}

const DELIVERY_ROW_WAITING_STATES: ReadonlySet<string> = new Set([
  'sending',
  'pending',
  'cancelling',
]);

/**
 * Whether a person's send in this chat would ask to steer its running turn,
 * from this computer's view of the chat. Main's chat host accepts the steer
 * fields; a paired computer or the web core does not yet.
 */
export function decideDesktopRunningTurnSend(
  projectId: string,
  { tab, runtime }: ChatTabRenderEntry,
  choice: RunningTurnSendChoice,
): RunningTurnSendDecision {
  return decideRunningTurnSend({
    steerByDefaultEnabled: choice.steerByDefaultEnabled,
    preference: choice.preference,
    hostAcceptsSteerIntent:
      !isPairedComputerId(projectId) && !isWebCoreScope(projectId),
    steeringCapabilities: runtime?.steeringCapabilities,
    runningTurnId: runtime?.activeTurn?.userMessageId,
    typedSteerChat: isTypedSteerChatTarget(projectId),
    otherRowsWaiting:
      (tab?.queuedMessages.length ?? 0) > 0 ||
      (runtime?.queuedMessageIds.length ?? 0) > 0 ||
      tab?.inputDelivery?.rows.some((row) =>
        DELIVERY_ROW_WAITING_STATES.has(row.state),
      ) === true,
  });
}

/**
 * The steer request for a person's composer send to `target`, read from the
 * live store at the moment of sending; undefined when the send queues.
 */
export function composerSteerIntent(
  state: Pick<ChatState, 'worktreeChats' | 'runtimeByChatId'>,
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
): SendMessageDispatchOptions['steerIntent'] {
  const tab = state.worktreeChats[
    `${target.projectId}/${target.worktreeId}`
  ]?.tabs.find((candidate) => candidate.id === target.chatId);
  const decision = decideDesktopRunningTurnSend(
    target.projectId,
    { tab, runtime: state.runtimeByChatId[target.chatId] },
    readRunningTurnSendChoice(),
  );
  return decision.mode === 'steer' ? decision.intent : undefined;
}
