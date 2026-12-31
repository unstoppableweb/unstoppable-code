import { useMemo, useRef } from 'react';
import {
  placeAgentActivity,
  type AgentActivityPlacement,
  type AgentArtifactReceiptV1,
} from '@canopy/protocol/agent-artifacts';
import type {
  RemoteControlChatMessage,
  RemoteControlChatTurnGroup,
} from '@canopy/protocol/remote-control/shell';
import { collectTurnAgentArtifacts } from './turn-agent-artifacts';

const NO_LIVE_RUNS: ReadonlySet<string> = new Set();

interface TurnReceipts {
  readonly messages: readonly RemoteControlChatMessage[];
  readonly receipts: readonly AgentArtifactReceiptV1[];
}

function sameMessages(
  left: readonly RemoteControlChatMessage[],
  right: readonly RemoteControlChatMessage[],
): boolean {
  return (
    left.length === right.length &&
    left.every((message, index) => message === right[index])
  );
}

export function useChatAgentActivityPlacement(
  turnGroups: readonly RemoteControlChatTurnGroup[],
  messagesById: Readonly<Record<string, RemoteControlChatMessage | undefined>>,
  liveRunKeys: ReadonlySet<string> = NO_LIVE_RUNS,
): Readonly<Record<string, readonly AgentArtifactReceiptV1[]>> {
  const collectedRef = useRef(new Map<string, TurnReceipts>());
  const placementRef = useRef<AgentActivityPlacement | undefined>(undefined);
  return useMemo(() => {
    const collected = new Map<string, TurnReceipts>();
    const byTurn: Record<string, readonly AgentArtifactReceiptV1[]> = {};
    for (const turnGroup of turnGroups) {
      const messages = [
        ...turnGroup.intermediateMessageIds,
        ...turnGroup.finalMessageIds,
      ].flatMap((id) => {
        const message = messagesById[id];
        return message ? [message] : [];
      });
      const prior = collectedRef.current.get(turnGroup.userMessageId);
      const entry =
        prior && sameMessages(prior.messages, messages)
          ? prior
          : { messages, receipts: collectTurnAgentArtifacts(messages) };
      collected.set(turnGroup.userMessageId, entry);
      byTurn[turnGroup.userMessageId] = entry.receipts;
    }
    collectedRef.current = collected;
    const placement = placeAgentActivity(
      byTurn,
      turnGroups.map((turnGroup) => turnGroup.userMessageId),
      liveRunKeys,
      placementRef.current,
    );
    placementRef.current = placement;
    return placement.byTurn;
  }, [liveRunKeys, messagesById, turnGroups]);
}
