import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { memo, useCallback, useContext, type JSX, type ReactNode } from 'react';
import {
  SubagentTranscriptRows,
  type SubagentTranscriptContentItem,
} from '@canopy/ui-app/subagents';
import type { AgentSentReceivingContext } from '@canopy/ui-shared';
import {
  MarkdownImageSourcePolicyProvider,
  isRemoteContentImageSource,
} from '@canopy/ui-shared/components/Markdown';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  ChatBlockRenderer,
  isNetworkPathImageSource,
} from '@/components/chat/ChatBlockRenderer';
import { ChatMarkdownFileTargetContext } from '@/components/chat/chat-markdown-file-target';
import { useRemoteImagesAllowed } from '@/lib/remote-image';
import { getDisplayBlockKey } from '@/components/chat/display-block-keys';
import type { SubagentChatTranscriptItem } from '@canopy/agent-transcript';

interface SubagentChatTranscriptProps {
  readonly items: readonly SubagentChatTranscriptItem[];
  readonly originChatTabId: string;
  readonly streaming?: boolean;
  readonly receivingContext?: AgentSentReceivingContext;
}

/** Renders the host-built transcript with the shared subagent chat bubbles. */
export const SubagentChatTranscript = memo(function SubagentChatTranscript({
  items,
  originChatTabId,
  streaming = false,
  receivingContext,
}: SubagentChatTranscriptProps): JSX.Element {
  const renderContent = useCallback(
    (
      item: SubagentTranscriptContentItem<SubagentChatTranscriptItem>,
    ): ReactNode => (
      <div className={`${POSTHOG_REPLAY_BLOCK_CLASS} flex flex-col gap-2`}>
        {item.blocks.map((block, index) => (
          <ChatBlockRenderer
            key={`${item.key}:${getDisplayBlockKey(block, index)}`}
            block={block}
            streaming={streaming}
            originChatTabId={originChatTabId}
            originMessageId={item.displayMessage.id}
            stripAgentCitations
            preserveLineBreaks={item.displayMessage.role === 'user'}
          />
        ))}
      </div>
    ),
    [originChatTabId, streaming],
  );
  // The task and message bubbles render with the shared Markdown, so their
  // images get the chat's own rule: never a network path, a paired
  // computer's only over HTTPS or inline (CAN-9485), and no remote image,
  // paired or not, in a local-only build.
  const target = useContext(ChatMarkdownFileTargetContext);
  const paired = target !== null && isPairedComputerId(target.projectId);
  const remoteImages = useRemoteImagesAllowed();
  const allowsImage = useCallback(
    (src: string): boolean =>
      !isNetworkPathImageSource(src) &&
      (!paired || isRemoteContentImageSource(src)) &&
      (remoteImages || !/^https?:/i.test(src.trimStart())),
    [paired, remoteImages],
  );
  return (
    <MarkdownImageSourcePolicyProvider value={allowsImage}>
      <SubagentTranscriptRows
        items={items}
        renderContent={renderContent}
        receivingContext={receivingContext}
      />
    </MarkdownImageSourcePolicyProvider>
  );
});
