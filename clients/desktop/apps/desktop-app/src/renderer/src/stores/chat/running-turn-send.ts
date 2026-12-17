import { useEffect } from 'react';
import {
  decideRunningTurnSend,
  runningTurnSendChoice,
  type RunningTurnSendChoice,
  type RunningTurnSendDecision,
} from '@canopy/app-state';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { STEER_BY_DEFAULT_EXPERIMENT } from '@canopy/protocol/experiments';
import { isWebCoreScope } from '@/lib/chat-authority';
import { isTypedSteerChatTarget } from '@/lib/cowork';
import { isPairedCoworkWorkspace } from '@/paired-computers/paired-computers-sidebar-store';
import {
  isLabsExperimentEnabled,
  useLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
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
  const saving = useSendWhileRunningStore((state) => state.saving);
  const steerByDefaultEnabled = useLabsExperimentEnabled(
    STEER_BY_DEFAULT_EXPERIMENT.id,
  );
  useEffect(() => {
    ensureSendWhileRunningSubscription();
  }, []);
  return runningTurnSendChoice(
    { loaded, confirmed, saving },
    steerByDefaultEnabled,
  );
}

const DELIVERY_ROW_WAITING_STATES: ReadonlySet<string> = new Set([
  'sending',
  'pending',
  'cancelling',
]);

/**
 * Whether the chat's host takes the steer fields: main's chat host, and a
 * paired computer that announced `steerIntent` (CAN-10289). The web core
 * does not yet.
 */
function hostAcceptsSteerIntent(projectId: string): boolean {
  if (isPairedComputerId(projectId))
    return pairedComputerHasCapability(
      usePairedComputerConnectionStore.getState(),
      projectId,
      'steerIntent',
    );
  return !isWebCoreScope(projectId);
}

/**
 * Whether the chat's host steers a person's typed send in it. A paired
 * computer's chat follows that computer's rule, as `isTypedSteerChatTarget`
 * reads this one's: a chat of a Cowork project there.
 */
function isTypedSteerChat(projectId: string): boolean {
  const paired = pairedComputerAddress(projectId);
  if (paired === null) return isTypedSteerChatTarget(projectId);
  return (
    !isBotProjectId(paired.localId) &&
    isPairedCoworkWorkspace(paired.deviceId, paired.localId)
  );
}

/**
 * Whether a person's send in this chat would ask to steer its running turn,
 * from this computer's view of the chat. The chat's host still decides.
 */
export function decideDesktopRunningTurnSend(
  projectId: string,
  { tab, runtime }: ChatTabRenderEntry,
  choice: RunningTurnSendChoice,
): RunningTurnSendDecision {
  return decideRunningTurnSend({
    steerByDefaultEnabled: choice.steerByDefaultEnabled,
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

/**
 * Which key sent: Enter (or the Send button) follows the person's "When a
 * turn is running" choice; ⌘↵ sends the other way.
 */
export type RunningTurnSendWay = 'enter' | 'other-way';

/**
 * A send's decision while a turn runs, for the way it was sent. The other
 * way queues a send Enter would steer, and steers one Enter would queue when
 * this chat can steer at all (the same scope Enter's steer needs, whatever
 * the person's choice); otherwise it queues too. While the choice is unknown
 * Enter queues, so the other way queues as well: it never steers by
 * flipping a placeholder.
 */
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

/**
 * What Enter and ⌘↵ do in this chat while its turn runs. `otherWay` is null
 * when both would queue, so the composer offers only one way.
 */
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
