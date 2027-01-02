import type { AgentHostReadAttempt } from '@canopy/core-client';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  CanopyQueryHandlerMap,
  CanopyQueryParams,
  CanopyQueryRequestMetadata,
  CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import type { DataRootSpellings } from './daemon-chat-pushed-file-paths';
import type { readHostedTurnSettings } from './daemon-chat-hosted-turn-settings';
import type { StoredAttachmentsRead } from './daemon-chat-stored-attachments';

export type RoutedChatQueryName =
  | 'core.chat.attachmentPreview.bytes'
  | 'core.chat.snapshot.get'
  | 'core.chat.list'
  | 'core.chat.transcript.search'
  | 'core.chat.transcript.page'
  | 'core.chat.transcript.blocks.page'
  | 'core.chat.content.read'
  | 'core.chat.toolOutput.read'
  | 'core.chat.visual.read'
  | 'core.chat.directory.list'
  | 'core.chat.send.receipt';

type ChatStateQueryName =
  | 'core.chat.snapshot.get'
  | 'core.chat.list'
  | 'core.chat.transcript.search'
  | 'core.chat.transcript.page'
  | 'core.chat.transcript.blocks.page';

export type ChatStateQueries = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  ChatStateQueryName
>;

export type DaemonChatRead<Name extends RoutedChatQueryName> = (
  params: CanopyQueryParams<Name>,
  attempt: AgentHostReadAttempt,
  signal?: AbortSignal,
  metadata?: CanopyQueryRequestMetadata,
) => Promise<CanopyQueryResult<Name>>;

export interface DaemonChatReads {
  readonly snapshot: DaemonChatRead<'core.chat.snapshot.get'>;
  readonly list: DaemonChatRead<'core.chat.list'>;
  readonly transcriptSearch?: DaemonChatRead<'core.chat.transcript.search'>;
  readonly transcriptPage: DaemonChatRead<'core.chat.transcript.page'>;
  readonly transcriptBlocksPage: DaemonChatRead<'core.chat.transcript.blocks.page'>;
}

export interface ChatStateReadRoute {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatReads;
  readonly storedSettings?: typeof readHostedTurnSettings;
  readonly storedAttachments?: StoredAttachmentsRead;
  readonly dataRoots?: () => Promise<DataRootSpellings>;
}

export type ChatScopeGuard = <T>(
  scope: { projectId: string; worktreeId: string },
  run: () => Promise<T>,
) => Promise<T>;

export type DaemonChatReadTable<Name extends RoutedChatQueryName> = {
  readonly [N in Name]: DaemonChatRead<N>;
};

type ChatContentQueryName =
  | 'core.chat.content.read'
  | 'core.chat.toolOutput.read'
  | 'core.chat.visual.read'
  | 'core.chat.directory.list'
  | 'core.chat.send.receipt';

export type ChatContentQueries = Pick<
  CanopyQueryHandlerMap<CanopyHandlerContext>,
  ChatContentQueryName
>;

export interface DaemonChatContentReads {
  readonly contentRead: DaemonChatRead<'core.chat.content.read'>;
  readonly toolOutputRead: DaemonChatRead<'core.chat.toolOutput.read'>;
  readonly visualRead: DaemonChatRead<'core.chat.visual.read'>;
  readonly directoryList: DaemonChatRead<'core.chat.directory.list'>;
  readonly sendReceipt: DaemonChatRead<'core.chat.send.receipt'>;
}

export interface ChatContentReadRoute {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatContentReads;
}

export interface ChatContentReadCapture {
  readonly toolOutput?: (
    result: CanopyQueryResult<'core.chat.toolOutput.read'>,
  ) => void;
}
