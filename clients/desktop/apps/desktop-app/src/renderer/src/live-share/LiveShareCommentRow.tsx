import type { JSX } from 'react';
import type { LiveShareCommentBlock } from '@canopy/agent-transcript';
import {
  LiveShareMessage,
  liveShareAuthorIdentity,
  mentionsLiveSharePerson,
  useLiveSharePeople,
} from '@canopy/ui-app/sharing';
import { useLiveShareCommentActions } from './live-share-comments';

/**
 * A live share message in a chat (CAN-10119): the shared row, with the
 * actions the surface showing it allows (the owner's Attach to prompt and
 * Delete, a viewer's Delete on their own). Its author is looked up among the
 * share's people by the email it was recorded under, for their registered
 * name and avatar (CAN-10562).
 */
export function LiveShareCommentRow({
  block,
}: {
  readonly block: LiveShareCommentBlock;
}): JSX.Element {
  const actions = useLiveShareCommentActions();
  const people = useLiveSharePeople();
  const { attach, remove, canRemove, sendToAgent, owner, readerName } =
    actions ?? {};
  // The owner's room messages (CAN-10563) name the owner; anyone else's,
  // their author among the share's people.
  const byOwner = block.byOwner === true;
  const author =
    byOwner && owner !== undefined
      ? {
          displayName: owner.name ?? block.authorName,
          email: block.authorName,
          image: owner.image,
          external: false,
          removed: false,
        }
      : liveShareAuthorIdentity(people, block.authorName, block.authorRemoved);
  const reading = owner?.reading === true;
  return (
    <LiveShareMessage
      authorName={block.authorName}
      author={author}
      createdAt={block.timestamp}
      body={block.body}
      authorRemoved={block.authorRemoved}
      replyTo={block.replyExcerpt}
      you={(byOwner && reading) || block.own}
      continued={block.continued === true}
      mentionsReader={
        !block.own &&
        readerName != null &&
        mentionsLiveSharePerson(block.body, readerName)
      }
      // Attach to prompt quotes another person's message; the owner's own
      // goes on with Send to agent.
      {...(attach !== undefined &&
        !byOwner && { onAttach: (): void => attach(block) })}
      {...(sendToAgent !== undefined &&
        byOwner &&
        reading && { onSendToAgent: (): void => sendToAgent(block) })}
      {...(remove !== undefined &&
        (canRemove?.(block) ?? true) && {
          onDelete: (): void => remove(block),
        })}
    />
  );
}
