import { join } from 'node:path';
import { isDelegatedAgentCallBlock } from '@canopy/agent-transcript';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';

export const FORMAT_4_ONLY_CONTENT = ['child stream', 'block pages'] as const;
export type Format4OnlyContent = (typeof FORMAT_4_ONLY_CONTENT)[number];

type Scope = { readonly projectId: string; readonly worktreeId: string };
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type Message = Extract<Mutation, { type: 'message.upserted' }>['message'];

export interface Format4Chat {
  readonly repository: ChatStateV2Repository;
  readonly scope: Scope;
  readonly chatId: string;
  readonly directory: string;
}

const DELEGATION_ID = 'restored-delegate';
const CARD_ID = `delegated-agent-${DELEGATION_ID}`;
const CHILD_ID = `${CARD_ID}:child-1`;
const PAGED_ID = 'paged-answer';
const target = (
  chatId: string,
): {
  kind: 'delegation';
  chatId: string;
  delegationId: string;
  runGeneration: number;
} => ({
  kind: 'delegation',
  chatId,
  delegationId: DELEGATION_ID,
  runGeneration: 1,
});
const PAGES = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(300));

export const FORMAT_4_ONLY_TEXT: Readonly<
  Record<Format4OnlyContent, readonly string[]>
> = {
  'child stream': ['done by the delegate'],
  'block pages': PAGES,
};

const delegateCard: Message = {
  id: CARD_ID,
  role: 'assistant',
  timestamp: 2,
  blocks: [
    {
      type: 'delegated_agent_call',
      transcriptStore: 'chat-stream-v2',
      agentBlockId: CARD_ID,
      delegationId: DELEGATION_ID,
      runGeneration: 1,
      sequence: 1,
      status: 'completed',
      outputTruncated: false,
      parentHarnessId: 'claude',
      parentTurnId: 'parent-turn',
      parentToolCallId: 'parent-call',
      createdAt: 2,
      requestedModelId: 'sonnet',
      selectedModelId: 'sonnet',
      runtimeModelId: '',
      targetHarnessId: '',
      description: 'A delegated task',
      prompt: 'Do the task',
      executionMode: 'background',
    },
  ],
};

export function runningBackgroundDelegate(): Message {
  const [block] = delegateCard.blocks;
  if (block.type !== 'delegated_agent_call')
    throw new Error('Missing delegate card');
  const fields = { ...block };
  delete fields.transcriptStore;
  return { ...delegateCard, blocks: [{ ...fields, status: 'running' }] };
}

const INVALID_FIXTURE = 'Invalid format 4 test fixture';

function assertStorableCard(): void {
  if (!delegateCard.blocks.every(isDelegatedAgentCallBlock))
    throw new Error(
      `${INVALID_FIXTURE}: the delegate card in format4-archive-fixtures.ts is not a valid stored block (isDelegatedAgentCallBlock)`,
    );
}

export async function addFormat4OnlyContent(
  content: Format4OnlyContent,
  { repository, scope, chatId, directory }: Format4Chat,
): Promise<void> {
  if (content === 'child stream') {
    assertStorableCard();
    await repository.openChildStream(scope, target(chatId));
    await repository.commitChildStream(scope, target(chatId), 'delegate-rows', [
      {
        id: CHILD_ID,
        role: 'assistant',
        timestamp: 3,
        blocks: [
          { type: 'text', text: FORMAT_4_ONLY_TEXT['child stream'].join('') },
        ],
        parentBlockId: CARD_ID,
        delegationSequence: 0,
        itemRevision: 0,
        final: true,
      },
    ]);
  }
  const { ChatTranscriptArtifacts } =
    await import('@canopy/core-runtime/node/chat/storage/chat-transcript-artifacts');
  await repository.transactWith(
    scope,
    async () => {
      if (content === 'child stream')
        return [{ type: 'message.upserted', chatId, message: delegateCard }];
      const message = await new ChatTranscriptArtifacts(
        join(directory, 'transcripts'),
        false,
        { rowTargetBytes: 512 },
      ).externalize(
        chatId,
        {
          id: PAGED_ID,
          role: 'assistant',
          timestamp: 4,
          blocks: PAGES.map((text) => ({ type: 'text', text })),
        },
        undefined,
        { kind: 'format4', final: true },
      );
      if (!message.blocksRef)
        throw new Error(
          `${INVALID_FIXTURE}: the message was not stored as block pages`,
        );
      return [{ type: 'message.upserted', chatId, message }];
    },
    {
      source: 'provider',
      mutationId: `add-${content}`,
      chatIds: [chatId],
    },
  );
}

export async function readFormat4OnlyContent(
  content: Format4OnlyContent,
  { repository, scope, chatId, directory }: Format4Chat,
): Promise<readonly string[] | undefined> {
  let message: Message | undefined;
  if (content === 'child stream') {
    const card = await repository.readStoredParentMessage(
      scope,
      chatId,
      delegateCard.id,
    );
    const stream = await repository.getChildStreamState(scope, target(chatId));
    if (!card || !stream) return undefined;
    message = await repository.getChildStreamMessage(
      scope,
      target(chatId),
      CHILD_ID,
      stream.streamRevision,
    );
  } else {
    const { ChatTranscriptArtifacts } =
      await import('@canopy/core-runtime/node/chat/storage/chat-transcript-artifacts');
    const stored = await repository.readStoredParentMessage(
      scope,
      chatId,
      PAGED_ID,
    );
    if (!stored?.blocksRef) return undefined;
    message = await new ChatTranscriptArtifacts(
      join(directory, 'transcripts'),
      true,
    ).expandBlocks(chatId, stored);
  }
  return message?.blocks.map((block) =>
    block.type === 'text' ? block.text : block.type,
  );
}
