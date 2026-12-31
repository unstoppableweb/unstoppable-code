import type {
  RemoteControlChatMessage,
  RemoteControlChatTurnGroup,
} from '@canopy/protocol/remote-control/shell';

export type TurnMessages = Readonly<Record<string, RemoteControlChatMessage>>;

function sameTurnMessages(left: TurnMessages, right: TurnMessages): boolean {
  const ids = Object.keys(left);
  return (
    ids.length === Object.keys(right).length &&
    ids.every((id) => left[id] === right[id])
  );
}

export function turnMessagesByTurn(
  turnGroups: readonly RemoteControlChatTurnGroup[],
  messagesById: TurnMessages,
  previous: ReadonlyMap<string, TurnMessages>,
): ReadonlyMap<string, TurnMessages> {
  const byTurn = new Map<string, TurnMessages>();
  for (const turnGroup of turnGroups) {
    const own: Record<string, RemoteControlChatMessage> = {};
    for (const id of [
      turnGroup.userMessageId,
      ...(turnGroup.leadingMessageIds ?? []),
      ...turnGroup.intermediateMessageIds,
      ...turnGroup.finalMessageIds,
      ...(turnGroup.expandedMessageIds ?? []),
    ]) {
      const message = messagesById[id];
      if (message !== undefined) own[id] = message;
    }
    const prior = previous.get(turnGroup.userMessageId);
    byTurn.set(
      turnGroup.userMessageId,
      prior !== undefined && sameTurnMessages(prior, own) ? prior : own,
    );
  }
  return byTurn;
}
