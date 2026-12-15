import type { JSX } from 'react';
import type { LiveShareCommentBlock } from '@canopy/agent-transcript';
import { LiveShareMessage } from '@canopy/ui-app/sharing';
import { useLiveShareCommentActions } from './live-share-comments';

/**
 * A live share message in a chat (CAN-10119): the shared bubble, with the
 * actions the surface showing it allows (the owner's Attach to prompt and
 * Delete, a viewer's Delete on their own).
 */
export function LiveShareCommentRow({
  block,
}: {
  readonly block: LiveShareCommentBlock;
}): JSX.Element {
  const actions = useLiveShareCommentActions();
  const { attach, remove, canRemove } = actions ?? {};
  return (
    <LiveShareMessage
      authorName={block.authorName}
      createdAt={block.timestamp}
      body={block.body}
      authorRemoved={block.authorRemoved}
      replyTo={block.replyExcerpt}
      {...(attach !== undefined && { onAttach: (): void => attach(block) })}
      {...(remove !== undefined &&
        (canRemove?.(block) ?? true) && {
          onDelete: (): void => remove(block),
        })}
    />
  );
}
