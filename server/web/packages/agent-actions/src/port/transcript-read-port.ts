import type {
  CanopyQueryName,
  CoreChatContentReadResult,
  CoreChatTranscriptBoundedBlocksPageResult,
  CoreChatTranscriptPageResult,
} from '@canopy/protocol/canopy-core';
import type {
  AgentTranscriptReadTarget,
  TranscriptReadActionOf,
} from '../families/transcript-read/actions';
import type { AgentActionCall } from '../surface/family';

export const AGENT_TRANSCRIPT_READ_OPERATIONS = {
  page: 'core.chat.transcript.page',
  content: 'core.chat.content.read',
  blocks: 'core.chat.transcript.blocks.page',
} as const satisfies Record<'page' | 'content' | 'blocks', CanopyQueryName>;

export type AgentTranscriptPageInput = Omit<
  TranscriptReadActionOf<'chat.transcript.page'>,
  'type'
>;
export type AgentTranscriptContentInput = Omit<
  TranscriptReadActionOf<'chat.content.read'>,
  'type'
>;
export type AgentTranscriptBlocksInput = Omit<
  TranscriptReadActionOf<'chat.transcript.blocks.page'>,
  'type'
> & {
  projection: 'bounded-v1';
};

export interface AgentTranscriptReadOwner {
  readonly scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly entryId?: string;
  readonly archivedContainerId?: string;
  readonly standaloneHistory?: true;
}

export interface AgentTranscriptReadPort<H> {
  authorizeOwner(
    target: AgentTranscriptReadTarget,
    call: AgentActionCall<H>,
  ): Promise<AgentTranscriptReadOwner>;
  page(
    input: AgentTranscriptPageInput,
    owner: AgentTranscriptReadOwner,
    call: AgentActionCall<H>,
  ): Promise<CoreChatTranscriptPageResult>;
  content(
    input: AgentTranscriptContentInput,
    owner: AgentTranscriptReadOwner,
    call: AgentActionCall<H>,
  ): Promise<CoreChatContentReadResult>;
  blocks(
    input: AgentTranscriptBlocksInput,
    owner: AgentTranscriptReadOwner,
    call: AgentActionCall<H>,
  ): Promise<CoreChatTranscriptBoundedBlocksPageResult>;
}
