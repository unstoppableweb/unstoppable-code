import type { JSX } from 'react';
import type { LiveShareCommentBlock } from '@canopy/agent-transcript';
import {
  LiveShareMessage,
  liveShareAuthorIdentity,
  mentionsLiveSharePerson,
  useLiveSharePeople,
} from '@canopy/ui-app/sharing';
import { useLiveShareCommentActions } from './live-share-comments';

export function LiveShareCommentRow({
  block,
}: {
  readonly block: LiveShareCommentBlock;
}): JSX.Element {
  const actions = useLiveShareCommentActions();
  const people = useLiveSharePeople();
  const { attach, remove, canRemove, sendToAgent, owner, readerName } =
    actions ?? {};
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
