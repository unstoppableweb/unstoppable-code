import type {
  TurnGroup,
  TurnGroupOrMessage,
  TurnMessage,
} from '@canopy/desktop-shared/lib/turn-utils';

function isCommentRow(message: TurnMessage): boolean {
  return message.blocks.some(
    (block) =>
      block.type === 'live_share_comment' ||
      block.type === 'live_share_presence',
  );
}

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
        .map((message): TurnGroupOrMessage => ({
          kind: 'standalone',
          message,
        })),
    ];
    lifted.set(item, rows);
    return rows;
  });
}
