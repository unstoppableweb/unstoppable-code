'use client';

import { useContext, type JSX, type ReactNode } from 'react';
import { ChatThreadVisibleContext } from '@canopy/app-state';
import { ChatTranscriptSkeleton } from '@canopy/ui-app/chat-panel';
import { usePanelHostState } from '@canopy/ui-app/panel-contexts';
import { EmptyState, ErrorState } from '@canopy/ui-shared/components';
import { PairedChatsContext } from './paired-chat-thread';
import { LIST_FAILED, type PairedChats } from './use-paired-chats';

export function PairedChatView({
  workspaceId,
  shown = true,
  children,
  chatView = children,
}: {
  readonly workspaceId: string | undefined;
  readonly shown?: boolean;
  readonly chatView?: ReactNode;
  readonly children: ReactNode;
}): ReactNode {
  const source = useContext(PairedChatsContext);
  const paneVisible = useContext(ChatThreadVisibleContext);
  const hostShown = usePanelHostState().visible !== false;
  if (source === null || workspaceId === undefined) return children;
  if (!source.serves(workspaceId)) return children;
  const { chats } = source;
  if (!chats.selected) return children;
  return chats.summaries.length > 0 ? (
    <ChatThreadVisibleContext.Provider
      value={paneVisible && hostShown && shown}
    >
      {chatView}
    </ChatThreadVisibleContext.Provider>
  ) : (
    <PairedChatsEmpty chats={chats} />
  );
}

function PairedChatsEmpty({
  chats: { read, failure, refresh },
}: {
  readonly chats: Pick<PairedChats, 'read' | 'failure' | 'refresh'>;
}): JSX.Element {
  if (failure !== null)
    return (
      <ErrorState
        space="panel"
        message={LIST_FAILED}
        {...(failure === LIST_FAILED ? {} : { details: failure })}
        onRetry={refresh}
        testId="paired-chats-failed"
      />
    );
  return read ? (
    <EmptyState
      title="No chats from this browser yet"
      subtitle="You can't start a chat on this computer from here yet"
      testId="paired-chats-empty"
    />
  ) : (
    <div className="flex size-full overflow-hidden p-6">
      <ChatTranscriptSkeleton slowNote="Still loading chats…" />
    </div>
  );
}
