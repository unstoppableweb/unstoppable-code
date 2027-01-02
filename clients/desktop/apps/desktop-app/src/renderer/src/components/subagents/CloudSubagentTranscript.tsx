import { Fragment, memo, useCallback, useMemo, type JSX } from 'react';
import {
  buildSubagentChatTranscript,
  type SubagentNode,
  type SubagentTree,
} from '@canopy/agent-transcript';
import type { DelegatedAgentCallBlock } from '@canopy/agent-transcript/types';
import type { TranscriptReadSource } from '@canopy/app-core';
import { DelegationChildPages, isStreamBackedDelegation } from '@canopy/ui-app';
import {
  SubagentRunDivider,
  type AgentSentReceivingContext,
} from '@canopy/ui-shared';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { ChatBlockRenderer } from '@/components/chat/ChatBlockRenderer';
import {
  renderDelegationChildBlock,
  renderDelegationChildRows,
} from '@/components/chat/delegation-child-row-renderer';
import { getDisplayBlockKey } from '@/components/chat/display-block-keys';
import type { DisplayBlock } from '@/components/chat/types';
import type { ChatMessage } from '@/stores/chatStore';
import { SubagentChatTranscript } from './SubagentChatTranscript';
import type { SubagentHostScope } from './subagent-scope';

export interface CloudSubagentTranscriptProps {
  readonly scope: SubagentHostScope;
  readonly rootChatId: string;
  readonly tree: SubagentTree;
  readonly node: SubagentNode;
  readonly rootMessages: readonly ChatMessage[];
  readonly epoch: number;
  readonly streaming: boolean;
  readonly receivingContext: AgentSentReceivingContext;
}

function ownCardsByRun(
  messages: readonly ChatMessage[],
  delegationId: string,
): ReadonlyMap<number, DelegatedAgentCallBlock> {
  const cards = new Map<number, DelegatedAgentCallBlock>();
  for (const message of messages)
    for (const block of message.blocks)
      if (
        block.type === 'delegated_agent_call' &&
        block.delegationId === delegationId
      )
        cards.set(block.runGeneration, block);
  return cards;
}

function CloudRunPages({
  source,
  card,
  runGeneration,
  finalText,
  epoch,
  streaming,
  rootChatId,
}: {
  readonly source: TranscriptReadSource;
  readonly card: DelegatedAgentCallBlock;
  readonly runGeneration: number;
  readonly finalText: string | undefined;
  readonly epoch: number;
  readonly streaming: boolean;
  readonly rootChatId: string;
}): JSX.Element {
  const renderSubBlock = useCallback(
    (block: DisplayBlock, index: number): JSX.Element => (
      <ChatBlockRenderer
        key={getDisplayBlockKey(block, index)}
        block={block}
        streaming={streaming}
        originChatTabId={rootChatId}
        stripAgentCitations
      />
    ),
    [rootChatId, streaming],
  );
  return (
    <div className="contents" data-role="assistant">
      <DelegationChildPages
        source={source}
        delegationId={card.delegationId}
        runGeneration={runGeneration}
        hint={{
          epoch,
          ...(card.streamRevision !== undefined
            ? { streamRevision: card.streamRevision }
            : {}),
        }}
        v2Available={true}
        {...(finalText !== undefined ? { finalText } : {})}
        renderRows={(entries, shown) =>
          renderDelegationChildRows(entries, card, renderSubBlock, shown)
        }
        renderBlock={(entry, row) =>
          renderDelegationChildBlock(entry, row, renderSubBlock)
        }
      />
      {finalText !== undefined ? (
        <div className={`${POSTHOG_REPLAY_BLOCK_CLASS} flex flex-col gap-2`}>
          <ChatBlockRenderer
            block={{ type: 'text', text: finalText }}
            streaming={streaming}
            originChatTabId={rootChatId}
            stripAgentCitations
          />
        </div>
      ) : null}
    </div>
  );
}

export const CloudSubagentTranscript = memo(function CloudSubagentTranscript({
  scope,
  rootChatId,
  tree,
  node,
  rootMessages,
  epoch,
  streaming,
  receivingContext,
}: CloudSubagentTranscriptProps): JSX.Element | null {
  const cards = useMemo(
    () => ownCardsByRun(rootMessages, node.id),
    [node.id, rootMessages],
  );
  const source = useMemo<TranscriptReadSource>(
    () => ({
      scope: {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: rootChatId,
      },
    }),
    [rootChatId, scope.projectId, scope.worktreeId],
  );
  const runs = useMemo(() => {
    const latestCard = Array.from(cards.values()).reduce<
      DelegatedAgentCallBlock | undefined
    >(
      (latest, card) =>
        latest === undefined || card.runGeneration > latest.runGeneration
          ? card
          : latest,
      undefined,
    );
    return Array.from(new Set(node.runs.map((run) => run.runGeneration)))
      .sort((left, right) => left - right)
      .flatMap((runGeneration) => {
        const ownCard = cards.get(runGeneration);
        const card = ownCard ?? latestCard;
        if (card === undefined) return [];
        const run = node.runs.find(
          (candidate) => candidate.runGeneration === runGeneration,
        );
        const items = buildSubagentChatTranscript({
          tree,
          node,
          rootMessages,
          runs: [
            {
              runGeneration,
              ...(run?.agentBlockId !== undefined
                ? { agentBlockId: run.agentBlockId }
                : {}),
            },
          ],
        }).items;
        return [{ runGeneration, card, finalText: ownCard?.finalText, items }];
      });
  }, [cards, node, rootMessages, tree]);
  if (node.kind !== 'managed' || runs.length === 0) return null;
  return (
    <>
      {runs.map(({ runGeneration, card, finalText, items }, index) => (
        <Fragment key={runGeneration}>
          {index > 0 ? (
            <SubagentRunDivider runGeneration={runGeneration} />
          ) : null}
          <div
            data-testid="cloud-subagent-run"
            data-run-generation={runGeneration}
            className="contents"
          >
            <SubagentChatTranscript
              items={items}
              originChatTabId={rootChatId}
              receivingContext={receivingContext}
              streaming={streaming}
            />
            {isStreamBackedDelegation(card.transcriptStore) ? (
              <CloudRunPages
                source={source}
                card={card}
                runGeneration={runGeneration}
                finalText={finalText}
                epoch={epoch}
                streaming={streaming}
                rootChatId={rootChatId}
              />
            ) : null}
          </div>
        </Fragment>
      ))}
    </>
  );
});
