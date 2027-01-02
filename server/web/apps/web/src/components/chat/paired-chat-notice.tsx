'use client';

import { useContext, type JSX } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared/primitives';
import {
  FILES_ONLY_CHAT_MESSAGE,
  PAIRED_CHAT_NOT_UPDATING_MESSAGE,
  PAIRED_CHAT_READ_ONLY_MESSAGE,
} from '@/lib/remote-control/files-only-computer';
import {
  PairedChatsContext,
  PairedChatUpdatingContext,
} from './paired-chat-thread';
import { LIST_OUTDATED } from './use-paired-chats';

export function PairedChatNotice({
  readsChats,
}: {
  readonly readsChats: boolean;
}): JSX.Element {
  const chats = useContext(PairedChatsContext)?.chats;
  const updating = useContext(PairedChatUpdatingContext);
  if (readsChats && chats?.failure && chats.summaries.length > 0)
    return (
      <Notice
        composerRank="files-only-computer"
        intent="destructive"
        errorSource="paired-chats-refresh"
        data-testid="paired-chats-outdated"
        actions={<NoticeButton onClick={chats.refresh}>Try again</NoticeButton>}
      >
        {updating ? null : `${PAIRED_CHAT_NOT_UPDATING_MESSAGE} `}
        {LIST_OUTDATED}
      </Notice>
    );
  if (!updating)
    return (
      <Notice composerRank="files-only-computer">
        {PAIRED_CHAT_NOT_UPDATING_MESSAGE}
      </Notice>
    );
  return (
    <Notice composerRank="files-only-computer" role="none">
      {readsChats ? PAIRED_CHAT_READ_ONLY_MESSAGE : FILES_ONLY_CHAT_MESSAGE}
    </Notice>
  );
}
