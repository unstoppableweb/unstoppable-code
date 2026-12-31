import type {
  TurnGroup,
  TurnGroupOrMessage,
  TurnMessage,
} from '@canopy/desktop-shared/lib/turn-utils';

/*
 * Live share messages are chat-level (CAN-10119): they never belong to an
 * agent turn. Display ordering places a turn's timer at the end of its span,
 * so a message written after a turn finished would land inside it and could
 * change which row reads as the turn's reply. After grouping, each one is
 * lifted out to stand on its own after the turn it was written during.
 */

function isCommentRow(message: TurnMessage): boolean {
  return message.blocks.some(
    (block) =>
      block.type === 'live_share_comment' ||
      // Arrival and departure lines stand on their own too (CAN-10563).
      block.type === 'live_share_presence',
  );
}

/** Groups already lifted, so a turn that didn't change keeps its identity. */
const lifted = new WeakMap<TurnGroup, TurnGroupOrMessage[]>();

export function liftLiveShareComments(
  items: TurnGroupOrMessage[],
): TurnGroupOrMessage[] {
  if (
    !items.some(
      (item) =>
        item.kind === 'turn-group' && item.assistantMessages.some(isCommentRow),
    )
  )
    return items;
  return items.flatMap((item): TurnGroupOrMessage[] => {
    if (
      item.kind !== 'turn-group' ||
      !item.assistantMessages.some(isCommentRow)
    )
      return [item];
    const cached = lifted.get(item);
    if (cached) return cached;
    const rows: TurnGroupOrMessage[] = [
      {
        ...item,
        assistantMessages: item.assistantMessages.filter(
          (message) => !isCommentRow(message),
        ),
      },
      ...item.assistantMessages
        .filter(isCommentRow)
        .map(
          (message): TurnGroupOrMessage => ({ kind: 'standalone', message }),
        ),
    ];
    lifted.set(item, rows);
    return rows;
  });
}
