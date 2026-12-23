import type { TurnFileRecord } from '../../turn-files';
import * as gitFacts from '../worker/git-facts';
import * as canopyCore from '../index';
import { CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS } from '../core/chat/history-archive';
import {
  CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
  CoreIntegrationCredentialSetParamsSchema,
  CoreIntegrationCredentialClearParamsSchema,
  CoreIntegrationCredentialResultSchema,
} from '../core/integration/credential';
import {
  CORE_INTEGRATION_RESOURCE_KINDS,
  CoreIntegrationSchema,
  LINEAR_INTEGRATION_ID,
} from '../core/integration/operations';
import { CoreRuntimeDescriptorSchema } from '../core/runtime/runtime';
import { CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS } from '../core/workEntry/lifecycle';
import {
  CORE_SIDEBAR_GROUP_ERROR_CODES,
  CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS,
  CORE_SIDEBAR_GROUP_QUERY_DEFINITIONS,
  CORE_SIDEBAR_GROUP_QUERY_ERROR_CODES,
  CORE_SIDEBAR_GROUP_READ_GRANT,
} from '../core/sidebar/groups';
import {
  CoreWorkspaceRepoRulesComposeParamsSchema,
  CoreWorkspaceRepoRulesPresenceParamsSchema,
} from '../core/workspace/repo-rules';
import {
  CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  CORE_FEEDBACK_QUERY_DEFINITIONS,
  CoreFeedbackSubmitParamsSchema,
  CoreFeedbackTurnUpdateParamsSchema,
} from '../core/feedback';
import {
  CONFIG_DOCUMENT_DROPPED_KEYS,
  CONFIG_DOCUMENT_PROTECTED_KEYS,
  CONFIG_DOCUMENT_REFUSED_KEYS,
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
  CORE_CONFIG_EVENT_FAMILY,
  CORE_CONFIG_EVENT_NAMES,
  CORE_CONFIG_INVALIDATED_EVENT,
  CoreConfigCommittedPayloadSchema,
  CoreConfigInvalidatedPayloadSchema,
} from '../core/config/document';
import {
  CONFIG_GRANTS,
  CORE_CONFIG_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_QUERY_DEFINITIONS,
} from '../core/config/operations';
import {
  WORKER_AGENT_TURN_CONTROL_ERROR_CODES,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  WorkerAgentTurnControlParamsSchema,
  WorkerAgentTurnControlResultSchema,
  WorkerAgentTurnSteerAdmissionSchema,
  WorkerAgentTurnSteerParamsSchema,
  WorkerAgentTurnSteerResultSchema,
} from '../worker/agent-turn-control';
import {
  WORKER_AGENT_HARNESSES,
  WORKER_AGENT_RUN_STREAM_DEFINITIONS,
  WORKER_AGENT_TURN_LAUNCH_LIMITS,
  WorkerAgentSubagentEventSchema,
  WorkerAgentSubagentEventsParamsSchema,
  WorkerAgentSubagentLaunchSchema,
  WorkerAgentSubagentRunParamsSchema,
} from '../worker/agent-turns';
import {
  CHAT_INPUT_DELIVERY_FAILURES,
  CHAT_INPUT_REFUSALS,
} from '../../remote-control/shell/input-delivery';
import { z } from 'zod';
import type { CanopyQueryDefinition } from '../definitions';
import {
  CLOUD_SPEECH_MODELS,
  VOICE_DELIVERY_CUES,
  renderCloudSpeechText,
  withoutStageDirections,
  type CloudSpeechModel,
} from '../core/voice/speech';
import { VoiceAgentReplySchema } from '../core/voice/conversation';
import {
  CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
  PIPELINE_EXECUTION_GRANTS,
} from '../core/pipeline/execution-reads';

import {
  WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
  CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
  CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
  WORKER_GIT_REPOSITORY_CREATION_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION,
  canopyOperationAcceptsHostExecution,
  WORKER_GIT_COMMAND_ONLY_GRANTS,
  CANOPY_QUERY_DEFINITIONS,
  composeCanopyOperationEnvelopes,
  CANOPY_INSTRUCTION_DEFINITIONS,
  CANOPY_STREAM_DEFINITIONS,
  chatInitiatedIsLive,
  CANOPY_CALLER_MAX_GRANTS,
  CANOPY_ALLOWLIST_MAX_NAMES,
  CoreRuntimeInitializeResultSchema,
  CanopyCallerDescriptorSchema,
  CanopyErrorPayloadSchema,
  CANOPY_JSON_VALUE_SCHEMA_MARKER,
  CanopyJsonValueSchema,
  CanopyRequestMetadataSchema,
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
  CANOPY_HOST_RESERVED_METADATA,
  composeCanopyQueryRegistries,
  composeCanopyInstructionRegistries,
  composeCanopyStreamRegistries,
  defineCanopyCommand,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
  CanopyStreamCursorSchema,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  type CanopyQueryHandlerMap,
  type CanopyQueryName,
  type CanopyQueryParams,
  type CanopyQueryResult,
  type CanopyInstructionName,
  type CorePlaneQueryName,
  type WorkerPlaneQueryName,
  type CanopyWorkspaceScope,
  COST_GRANTS,
  PIPELINE_GRANTS,
  COST_INSTRUCTION_DEFINITIONS,
  COST_QUERY_DEFINITIONS,
  CostRefreshRequestSchema,
  CostIndexRefreshParamsSchema,
  CostScopeGetResultSchema,
  CostScopeRequestSchema,
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_RECORD_LIFECYCLE_INSTRUCTION_DEFINITIONS,
} from '..';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
} from '../core';
import {
  CoreChatQueueSummarySchema,
  CoreChatSnapshotGetResultSchema,
} from '../core/chat/snapshot';
import {
  CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS,
} from '../core/catalog/plugin-shared';
import {
  CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS,
} from '../core/catalog/claude-mods';
import {
  CORE_CHAT_SCOPE_GRANTS,
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SCOPE_MAX_ENTRIES,
  CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES,
  CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS,
} from '../core/chat/scope';
import {
  CORE_APPROVAL_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_REQUEST_EVENTS_GRANT_OFFER_REVISION,
  CORE_APPROVAL_REQUEST_LIST_GRANT_OFFER_REVISION,
  CORE_APPROVAL_REQUEST_RESPOND_GRANT_OFFER_REVISION,
  CORE_APPROVAL_QUERY_DEFINITIONS,
  CORE_APPROVAL_STREAM_DEFINITIONS,
  CoreApprovalGrantOfferSchema,
  CoreApprovalListedRequestSchema,
  CoreApprovalNegotiatedListedRequestSchema,
  CoreApprovalNegotiatedRequestEventsItemSchema,
  CoreApprovalNegotiatedRequestSchema,
  CoreApprovalRequestEventsParamsSchema,
  CoreApprovalRequestListParamsSchema,
  CoreApprovalRequestSchema,
  CoreApprovalSecretInputSchema,
  listedRequestsForEarlierReader,
  refuseEarlierRespond,
  requestEventForEarlierReader,
} from '../core/approval/operations';
import {
  CORE_CLIENT_REQUEST_INSTRUCTION_DEFINITIONS,
  CORE_CLIENT_REQUEST_KINDS,
  CORE_CLIENT_REQUEST_STREAM_DEFINITIONS,
} from '../core/client/requests';
import {
  CoreChatQueueEntryCancelParamsSchema,
  CoreChatQueueEntryForceParamsSchema,
  CoreChatQueueEntryUpdateParamsSchema,
} from '../core/chat/commands-messaging';
import {
  CORE_CHAT_SCOPE_READ_ONLY_CODE,
  CoreChatScopeReadOnlySchema,
} from '../core/chat/read-only';
import { CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS } from '../core/chat/transfer';
import { CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS } from '../core/chat/visual';
import { CoreWorktreeListResultSchema } from '../core/worktree/reads';
import {
  CoreChatTranscriptPageParamsSchema,
  CoreChatTranscriptPageResultSchema,
  CoreChatTranscriptSearchParamsSchema,
  CoreChatTranscriptSearchResultSchema,
  CoreChatToolOutputReadParamsSchema,
  CoreChatToolOutputReadResultSchema,
  CoreChatContentReadParamsSchema,
  CoreChatContentReadResultSchema,
  CoreChatTranscriptBlocksPageParamsSchema,
  CoreChatTranscriptBlocksPageResultSchema,
  CoreChatTranscriptBlocksPageErrorSchema,
  CoreChatTranscriptBoundedBlocksPageResultSchema,
  TRANSCRIPT_BOUNDED_BLOCK_PAGE_BYTES,
} from '../core';
import {
  WORKER_INSTRUCTION_DEFINITIONS,
  WORKER_QUERY_DEFINITIONS,
  WorkerFilesystemDirectoryListParamsSchema,
  WorkerFilesystemDirectoryListResultSchema,
  WorkerFilesystemRootsListParamsSchema,
  WorkerFilesystemRootsListResultSchema,
  WorkerScriptExecutionGroupMembersResultSchema,
} from '../worker';

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <
    Value,
  >() => Value extends Right ? 1 : 2
    ? true
    : false;
type Expect<Value extends true> = Value;

type _QueryNamesAreExact = Expect<
  Equal<
    CanopyQueryName,
    | 'worker.agent.provider.platform.get'
    | 'worker.agent.provider.list'
    | 'worker.agent.usageLimits.get'
    | 'worker.filesystem.roots.list'
    | 'worker.filesystem.directory.list'
    | 'worker.filesystem.file.read'
    | 'worker.filesystem.search'
    | 'worker.git.branch.list'
    | 'worker.git.executable.get'
    | 'worker.git.remote.get'
    | 'worker.git.worktree.health.get'
    | 'worker.git.diff.get'
    | 'worker.script.execution.get'
    | 'worker.script.execution.groupMembers'
    | 'worker.script.execution.list'
    | 'worker.filesystem.link.resolve'
    | 'worker.pipeline.execution.get'
    | 'worker.pipeline.execution.list'
    | 'worker.codeGraph.buildQueue.get'
    | 'worker.codeGraph.status.get'
    | 'worker.codeGraph.query'
    | 'worker.codeGraph.snapshot.export'
    | 'worker.codeGraph.languages.validate'
    | 'worker.operation.receipt.get'
    | 'core.chat.snapshot.get'
    | 'core.chat.list'
    | 'core.chat.locate'
    | 'core.chat.archive.get'
    | 'core.chat.queue.snapshot.get'
    | 'core.chat.session.contextUsage.get'
    | 'core.chat.sessions.active.list'
    | 'core.chat.transientRetry.snapshot.get'
    | 'core.chat.archives.list'
    | 'core.chat.history.list'
    | 'core.chat.directory.list'
    | 'core.workspace.list'
    | 'core.workspace.get'
    | 'core.workspace.sharedMultiRepo.prepare'
    | 'core.workspace.sharedMultiRepo.getCreation'
    | 'core.workspace.sharedMultiRepo.listCreations'
    | 'core.chat.transcript.page'
    | 'core.chat.transcript.search'
    | 'core.chat.toolOutput.read'
    | 'core.chat.content.read'
    | 'core.chat.transcript.blocks.page'
    | 'core.chat.visual.read'
    | 'core.chat.attachmentPreview.read'
    | 'core.chat.attachmentPreview.bytes'
    | 'core.chat.transfer.list'
    | 'core.chat.send.receipt'
    | 'core.workspace.instructions.get'
    | 'core.workspace.item.get'
    | 'core.workspace.item.list'
    | 'core.workspace.repoRules.scan'
    | 'core.workspace.repoRules.preview'
    | 'core.workspace.repoRules.status'
    | 'core.workspace.repoRules.check'
    | 'core.workspace.repoRules.compose'
    | 'core.workspace.repoRules.presence'
    | 'core.worktree.list'
    | 'core.worktree.get'
    | 'core.ledger.entries.search'
    | 'core.ledger.entry.get'
    | 'core.ledger.owners.list'
    | 'core.ledger.changes.list'
    | 'core.ledger.rollups.list'
    | 'core.ledger.workSummary.get'
    | 'core.cost.scope.get'
    | 'core.cost.chat.get'
    | 'core.cost.pipelineRun.get'
    | 'core.bots.list'
    | 'core.bots.get'
    | 'core.bots.settings.get'
    | 'core.bots.triggers.get'
    | 'core.bots.proposals.get'
    | 'core.bots.archive.progress'
    | 'core.bots.monitors.list'
    | 'core.bots.heldTasks.list'
    | 'core.bots.share.inspectImport'
    | 'core.bots.sharedUpdates.check'
    | 'core.bots.sharedUpdates.review'
    | 'core.update.status.get'
    | 'core.dictation.model.status.get'
    | 'core.voice.model.status.get'
    | 'core.voice.speech.availability.get'
    | 'core.search.catalog'
    | 'core.search.query'
    | 'core.annotation.document.get'
    | 'core.annotation.thread.get'
    | 'core.annotation.thread.list'
    | 'core.script.definition.list'
    | 'core.script.definition.get'
    | 'core.initiatedWork.source.list'
    | 'core.initiatedWork.source.get'
    | 'core.pipeline.definition.list'
    | 'core.pipeline.definition.get'
    | 'core.pipeline.definition.validate'
    | 'core.pipeline.definition.receipt.get'
    | 'core.pipeline.definition.metadata.read'
    | 'core.operation.get'
    | 'core.operation.list'
    | 'core.execution.status.get'
    | 'core.observability.audit.list'
    | 'core.observability.audit.transcript.get'
    | 'core.observability.usage.query'
    | 'core.observability.summary.get'
    // CAN-4114.
    | 'core.summary.get'
    | 'core.integration.get'
    | 'core.integration.list'
    | 'core.integration.resource.list'
    | 'core.integration.resource.get'
    | 'core.integration.githubCli.status.read'
    | 'core.pullRequest.get'
    | 'core.pullRequest.list'
    | 'core.pullRequest.mergeQueue.get'
    | 'core.pullRequest.referencePreview.scope'
    | 'core.pullRequest.referencePreview.origin'
    | 'core.pullRequest.referencePreview.read'
    | 'core.terminal.settings.get'
    | 'core.config.usageDataPolicy.get'
  >
>;
type _WorkerNamesAreExact = Expect<
  Equal<
    WorkerPlaneQueryName,
    | 'worker.agent.provider.platform.get'
    | 'worker.agent.provider.list'
    | 'worker.agent.usageLimits.get'
    | 'worker.filesystem.roots.list'
    | 'worker.filesystem.directory.list'
    | 'worker.filesystem.file.read'
    | 'worker.filesystem.search'
    | 'worker.git.branch.list'
    | 'worker.git.executable.get'
    | 'worker.git.remote.get'
    | 'worker.git.worktree.health.get'
    | 'worker.git.diff.get'
    | 'worker.script.execution.get'
    | 'worker.script.execution.groupMembers'
    | 'worker.script.execution.list'
    | 'worker.filesystem.link.resolve'
    | 'worker.pipeline.execution.get'
    | 'worker.pipeline.execution.list'
    | 'worker.codeGraph.buildQueue.get'
    | 'worker.codeGraph.status.get'
    | 'worker.codeGraph.query'
    | 'worker.codeGraph.snapshot.export'
    | 'worker.codeGraph.languages.validate'
    | 'worker.operation.receipt.get'
  >
>;
type _CoreNamesAreExact = Expect<
  Equal<
    CorePlaneQueryName,
    | 'core.chat.snapshot.get'
    | 'core.chat.send.receipt'
    | 'core.chat.list'
    | 'core.chat.locate'
    | 'core.chat.archive.get'
    | 'core.chat.queue.snapshot.get'
    | 'core.chat.session.contextUsage.get'
    | 'core.chat.sessions.active.list'
    | 'core.chat.transientRetry.snapshot.get'
    | 'core.chat.archives.list'
    | 'core.chat.history.list'
    | 'core.chat.directory.list'
    | 'core.workspace.list'
    | 'core.workspace.get'
    | 'core.workspace.sharedMultiRepo.prepare'
    | 'core.workspace.sharedMultiRepo.getCreation'
    | 'core.workspace.sharedMultiRepo.listCreations'
    | 'core.chat.transcript.page'
    | 'core.chat.transcript.search'
    | 'core.chat.toolOutput.read'
    | 'core.chat.content.read'
    | 'core.chat.transcript.blocks.page'
    | 'core.chat.visual.read'
    | 'core.chat.attachmentPreview.read'
    | 'core.chat.attachmentPreview.bytes'
    | 'core.chat.transfer.list'
    | 'core.ledger.entries.search'
    | 'core.ledger.entry.get'
    | 'core.ledger.owners.list'
    | 'core.ledger.changes.list'
    | 'core.ledger.rollups.list'
    | 'core.ledger.workSummary.get'
    | 'core.cost.scope.get'
    | 'core.cost.chat.get'
    | 'core.cost.pipelineRun.get'
    | 'core.bots.list'
    | 'core.bots.get'
    | 'core.bots.settings.get'
    | 'core.bots.triggers.get'
    | 'core.bots.proposals.get'
    | 'core.bots.archive.progress'
    | 'core.bots.monitors.list'
    | 'core.bots.heldTasks.list'
    | 'core.bots.share.inspectImport'
    | 'core.bots.sharedUpdates.check'
    | 'core.bots.sharedUpdates.review'
    | 'core.update.status.get'
    | 'core.dictation.model.status.get'
    | 'core.voice.model.status.get'
    | 'core.voice.speech.availability.get'
    | 'core.search.catalog'
    | 'core.search.query'
    | 'core.annotation.document.get'
    | 'core.annotation.thread.get'
    | 'core.annotation.thread.list'
    | 'core.script.definition.list'
    | 'core.script.definition.get'
    | 'core.initiatedWork.source.list'
    | 'core.initiatedWork.source.get'
    | 'core.pipeline.definition.list'
    | 'core.pipeline.definition.get'
    | 'core.pipeline.definition.validate'
    | 'core.pipeline.definition.receipt.get'
    | 'core.pipeline.definition.metadata.read'
    | 'core.operation.get'
    | 'core.operation.list'
    | 'core.execution.status.get'
    | 'core.observability.audit.list'
    | 'core.observability.audit.transcript.get'
    | 'core.observability.usage.query'
    | 'core.observability.summary.get'
    // CAN-4114.
    | 'core.summary.get'
    | 'core.integration.get'
    | 'core.integration.list'
    | 'core.integration.resource.list'
    | 'core.integration.resource.get'
    | 'core.integration.githubCli.status.read'
    | 'core.pullRequest.get'
    | 'core.pullRequest.list'
    | 'core.pullRequest.mergeQueue.get'
    | 'core.pullRequest.referencePreview.scope'
    | 'core.pullRequest.referencePreview.origin'
    | 'core.pullRequest.referencePreview.read'
    | 'core.terminal.settings.get'
    | 'core.config.usageDataPolicy.get'
    | 'core.workspace.instructions.get'
    | 'core.workspace.item.get'
    | 'core.workspace.item.list'
    | 'core.workspace.repoRules.scan'
    | 'core.workspace.repoRules.preview'
    | 'core.workspace.repoRules.status'
    | 'core.workspace.repoRules.check'
    | 'core.workspace.repoRules.compose'
    | 'core.workspace.repoRules.presence'
    | 'core.worktree.list'
    | 'core.worktree.get'
  >
>;
type _CostRefreshInstructionIsRegistered = Expect<
  Equal<
    Extract<CanopyInstructionName, 'core.cost.index.refresh'>,
    'core.cost.index.refresh'
  >
>;
type _RootsParamsAreMapped = Expect<
  Equal<
    CanopyQueryParams<'worker.filesystem.roots.list'>,
    { scope: CanopyWorkspaceScope; catalogRevision?: string | undefined }
  >
>;
type CompileTimeAssertions = [
  _QueryNamesAreExact,
  _WorkerNamesAreExact,
  _CoreNamesAreExact,
  _CostRefreshInstructionIsRegistered,
  _RootsParamsAreMapped,
];
const compileTimeAssertions: CompileTimeAssertions = [
  true,
  true,
  true,
  true,
  true,
];
void compileTimeAssertions;

const typedHandlers: Pick<
  CanopyQueryHandlerMap<{ requestId: string }>,
  | 'worker.filesystem.roots.list'
  | 'worker.filesystem.directory.list'
  | 'worker.filesystem.file.read'
  | 'worker.filesystem.search'
  | 'worker.filesystem.link.resolve'
  | 'core.chat.snapshot.get'
  | 'core.chat.list'
  | 'core.chat.locate'
  | 'core.chat.directory.list'
  | 'core.chat.transcript.page'
  | 'core.chat.transcript.search'
  | 'core.chat.toolOutput.read'
  | 'core.chat.content.read'
  | 'core.chat.transcript.blocks.page'
  | 'core.chat.visual.read'
  | 'core.chat.attachmentPreview.read'
  | 'core.chat.transfer.list'
> = {
  'core.chat.snapshot.get': (params) => ({
    workspaceId: params.scope.workspaceId,
    worktreeId: params.scope.worktreeId,
    revision: 0,
    tabs: { activeTabId: '', items: [] },
    archives: [],
    runtimeByChatId: {},
    queue: [],
  }),
  'core.chat.list': () => ({ items: [], nextCursor: null }),
  'core.chat.locate': () => ({ worktreeId: null, archivedInWorktreeId: null }),
  'core.chat.directory.list': () => ({ live: [], archivedChatIds: [] }),
  'core.chat.transcript.page': () => ({
    messages: [],
    totalMessages: 0,
    transcriptRevision: 0,
  }),
  'core.chat.transcript.search': () => ({ matches: [], totalCount: 0 }),
  'core.chat.transfer.list': () => ({ transfers: [], nextCursor: null }),
  'core.chat.toolOutput.read': () => ({ text: '', byteLength: 0 }),
  'core.chat.content.read': () => ({ text: '', byteLength: 0 }),
  'core.chat.transcript.blocks.page': () => ({
    messageId: 'message-1',
    firstBlockOrdinal: 0,
    blocks: [],
    blockCount: 0,
    transcriptRevision: 0,
  }),
  'core.chat.visual.read': () => ({
    data: '',
    offset: 0,
    length: 0,
    byteLength: 0,
    sha256: '0'.repeat(64),
  }),
  'core.chat.attachmentPreview.read': () => ({
    mediaType: 'image/png',
    data: 'iVBORw0KGgo=',
    byteLength: 8,
  }),
  'worker.filesystem.roots.list': (params, context) =>
    Promise.resolve({
      roots: [
        {
          fileRootId: `${context.requestId}:${params.scope.workspaceId}`,
          name: 'Workspace',
          kind: 'workspace-root',
        },
      ],
    }),
  'worker.filesystem.directory.list': (params) => ({
    entries: [
      {
        name: params.relativePath || 'src',
        relativePath: params.relativePath,
        kind: 'directory',
        isIgnored: false,
        isIndexExcluded: false,
        isSymlink: false,
        hasChildren: true,
      },
    ],
  }),
  'worker.filesystem.file.read': (params) => ({
    fileRootId: params.fileRootId,
    relativePath: params.relativePath,
    name: 'a.ts',
    contentKind: 'text',
    encoding: 'utf8',
    content: '',
    sizeBytes: 0,
    returnedBytes: 0,
    truncated: false,
    modifiedAt: '2026-10-24T00:00:00.000Z',
    version: '0:0',
  }),
  'worker.filesystem.search': (params) => ({
    matches: [
      {
        fileRootId: params.fileRootId,
        path: 'src/a.ts',
        kind: 'file',
        name: 'a.ts',
        isIgnored: false,
      },
    ],
    nextCursor: null,
    truncated: false,
  }),
  'worker.filesystem.link.resolve': (params) => ({
    fileRootId: params.base?.fileRootId ?? 'repo',
    relativePath: 'docs/guide.md',
    name: 'guide.md',
    kind: 'file',
  }),
};
void typedHandlers;

const rootResult: CanopyQueryResult<'worker.filesystem.roots.list'> = {
  roots: [
    {
      fileRootId: 'workspace-root',
      name: 'Workspace',
      kind: 'workspace-root',
    },
  ],
};
void rootResult;

describe('core chat read DTOs', () => {
  const scope = {
    workspaceId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: 'chat-1',
  };
  const files: TurnFileRecord[] = [
    { path: '/private/report.md', state: 'ready' },
  ];
  it.each([
    ['turn', { files }],
    ['continuation', { continuations: { first: {}, second: { files } } }],
    ['empty continuation files', { continuations: { reload: { files: [] } } }],
    ['malformed turn', null],
    ['malformed continuation map', { continuations: [] }],
    ['malformed continuation', { continuations: { reload: [] } }],
  ])('refuses %s in a transcript page result', (_label, turn) => {
    expect(
      CoreChatTranscriptPageResultSchema.safeParse({
        messages: [],
        totalMessages: 2,
        transcriptRevision: 2,
        turns: [turn],
      }).success,
    ).toBe(false);
  });

  it('serializes each request and result and rejects unknown request fields', () => {
    const pairs = [
      [
        CoreChatTranscriptPageParamsSchema,
        { scope },
        CoreChatTranscriptPageResultSchema,
        { messages: [], totalMessages: 0, transcriptRevision: 1 },
      ],
      [
        CoreChatTranscriptSearchParamsSchema,
        { scope, query: 'hello' },
        CoreChatTranscriptSearchResultSchema,
        { matches: [], totalCount: 0 },
      ],
      [
        CoreChatToolOutputReadParamsSchema,
        {
          scope,
          messageId: 'message-1',
          toolUseId: 'tool-1',
          reference: {
            version: 1,
            artifactId: `sha256-v1-${'a'.repeat(64)}`,
            byteLength: 4,
            sha256: 'a'.repeat(64),
            encoding: 'utf-8',
            mediaType: 'text/plain',
          },
          offset: 0,
          limit: 4,
        },
        CoreChatToolOutputReadResultSchema,
        { text: 'test', byteLength: 4 },
      ],
      [
        CoreChatContentReadParamsSchema,
        {
          scope,
          messageId: 'message-1',
          blockOrdinal: 0,
          field: 'text',
          offset: 0,
          limit: 4,
        },
        CoreChatContentReadResultSchema,
        { text: 'test', byteLength: 4 },
      ],
      [
        CoreChatTranscriptBlocksPageParamsSchema,
        { scope, messageId: 'message-1', limit: 1 },
        CoreChatTranscriptBlocksPageResultSchema,
        {
          messageId: 'message-1',
          firstBlockOrdinal: 0,
          blocks: [],
          blockCount: 0,
          transcriptRevision: 1,
        },
      ],
    ] as const;
    for (const [paramsSchema, params, resultSchema, result] of pairs) {
      expect(paramsSchema.parse(JSON.parse(JSON.stringify(params)))).toEqual(
        params,
      );
      expect(resultSchema.parse(JSON.parse(JSON.stringify(result)))).toEqual(
        result,
      );
      expect(
        paramsSchema.safeParse({ ...params, absolutePath: '/private' }).success,
      ).toBe(false);
    }
    expect(
      CoreChatTranscriptPageResultSchema.safeParse({
        messages: [
          {
            id: 'message-1',
            role: 'assistant',
            timestamp: 1,
            blocks: [],
            absolutePath: '/private',
          },
        ],
        totalMessages: 1,
        transcriptRevision: 1,
      }).success,
    ).toBe(false);
    expect(
      CoreChatTranscriptPageResultSchema.safeParse({
        messages: [
          {
            id: 'message-1',
            role: 'assistant',
            timestamp: 1,
            blocks: [{ type: 'text', text: '/Users/alice/project/file.ts' }],
          },
        ],
        totalMessages: 1,
        transcriptRevision: 1,
      }).success,
    ).toBe(true);
    for (const block of [
      { type: 'image', path: '/Users/alice/private.png', alt: 'image' },
      { type: 'compaction_info', transcriptPath: '/Users/alice/raw.jsonl' },
      { type: 'revert_info', attachmentPath: '/Users/alice/revert.md' },
    ]) {
      expect(
        CoreChatTranscriptPageResultSchema.safeParse({
          messages: [
            {
              id: 'message-1',
              role: 'assistant',
              timestamp: 1,
              blocks: [block],
            },
          ],
          totalMessages: 1,
          transcriptRevision: 1,
        }).success,
      ).toBe(false);
    }
    expect(
      CoreChatTranscriptPageResultSchema.safeParse({
        messages: [
          {
            id: 'hidden-1',
            role: 'system',
            timestamp: 1,
            blocks: [],
            hidden: true,
          },
        ],
        totalMessages: 1,
        transcriptRevision: 1,
      }).success,
    ).toBe(false);
    for (const invalidScope of [
      { ...scope, workspaceId: '../outside' },
      { ...scope, workspaceId: 'a'.repeat(257) },
    ]) {
      expect(
        CoreChatTranscriptPageParamsSchema.safeParse({ scope: invalidScope })
          .success,
      ).toBe(false);
      expect(
        CoreChatTranscriptSearchParamsSchema.safeParse({
          scope: invalidScope,
          query: 'hello',
        }).success,
      ).toBe(false);
    }
    for (const invalid of [
      { scope, turnId: 'turn-1' },
      { scope, view: 'turns', turnId: '../bad' },
      { scope, archivedContainerId: 'another-worktree' },
      { scope, archivedContainerId: scope.worktreeId, standaloneHistory: true },
    ]) {
      expect(
        CoreChatTranscriptPageParamsSchema.safeParse(invalid).success,
      ).toBe(false);
    }
  });

  it('preserves run truncation only when true on target-aware read results', () => {
    const page = {
      messages: [],
      totalMessages: 0,
      transcriptRevision: 1,
      runTruncated: true,
    };
    const pageResult = CoreChatTranscriptPageResultSchema.safeParse(page);
    expect(pageResult.success).toBe(true);
    if (pageResult.success) {
      expect(pageResult.data).toMatchObject({ runTruncated: true });
    }
    expect(
      CoreChatTranscriptPageResultSchema.safeParse({
        ...page,
        runTruncated: false,
      }).success,
    ).toBe(false);

    const contentRange = {
      text: 'x',
      byteLength: 1,
      runTruncated: true,
    };
    const contentResult =
      CoreChatContentReadResultSchema.safeParse(contentRange);
    expect(contentResult.success).toBe(true);
    if (contentResult.success) {
      expect(contentResult.data).toMatchObject({ runTruncated: true });
    }
    expect(
      CoreChatContentReadResultSchema.safeParse({
        ...contentRange,
        runTruncated: false,
      }).success,
    ).toBe(false);

    const blockPage = {
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [],
      blockCount: 0,
      transcriptRevision: 1,
      runTruncated: true,
    };
    const blockPageResult =
      CoreChatTranscriptBlocksPageResultSchema.safeParse(blockPage);
    expect(blockPageResult.success).toBe(true);
    if (blockPageResult.success) {
      expect(blockPageResult.data).toMatchObject({ runTruncated: true });
    }
    expect(
      CoreChatTranscriptBlocksPageResultSchema.safeParse({
        ...blockPage,
        runTruncated: false,
      }).success,
    ).toBe(false);
  });

  it('rejects malformed tool-output references, ranges, and scopes', () => {
    const valid = {
      scope,
      messageId: 'message-1',
      toolUseId: 'tool-1',
      reference: {
        version: 1,
        artifactId: `sha256-v1-${'a'.repeat(64)}`,
        byteLength: 4,
        sha256: 'a'.repeat(64),
        encoding: 'utf-8',
        mediaType: 'text/plain',
      },
      offset: 0,
      limit: 4,
    };
    for (const invalid of [
      { ...valid, scope: { worktreeId: 'worktree-1', chatId: 'chat-1' } },
      { ...valid, scope: { ...scope, workspaceId: '../outside' } },
      { ...valid, reference: { ...valid.reference, artifactId: 'other' } },
      { ...valid, offset: 5 },
      { ...valid, standaloneHistory: true, archivedContainerId: 'worktree-1' },
      { ...valid, archivedContainerId: 'other-worktree' },
    ])
      expect(
        CoreChatToolOutputReadParamsSchema.safeParse(invalid).success,
      ).toBe(false);
  });

  it('binds each row read target to the scope chat', () => {
    const primaryTarget = { kind: 'primary', chatId: scope.chatId } as const;
    const delegationTarget = {
      kind: 'delegation',
      chatId: scope.chatId,
      delegationId: 'delegation-1',
      runGeneration: 0,
    } as const;
    const otherTargets = [
      { ...primaryTarget, chatId: 'chat-2' },
      { ...delegationTarget, chatId: 'chat-2' },
    ];
    const baseToolOutput = {
      scope,
      messageId: 'message-1',
      toolUseId: 'tool-1',
      reference: {
        version: 1,
        artifactId: `sha256-v1-${'a'.repeat(64)}`,
        byteLength: 4,
        sha256: 'a'.repeat(64),
        encoding: 'utf-8',
        mediaType: 'text/plain',
      },
      offset: 0,
      limit: 4,
    };
    const baseContent = {
      scope,
      messageId: 'message-1',
      blockOrdinal: 0,
      field: 'text',
      offset: 0,
      limit: 4,
    };
    const baseBlocksPage = { scope, messageId: 'message-1', limit: 1 };

    for (const target of [primaryTarget, delegationTarget]) {
      expect(
        CoreChatTranscriptPageParamsSchema.safeParse({ scope, target }).success,
      ).toBe(true);
      expect(
        CoreChatTranscriptSearchParamsSchema.safeParse({
          scope,
          target,
          query: 'hello',
        }).success,
      ).toBe(true);
      expect(
        CoreChatToolOutputReadParamsSchema.safeParse({
          ...baseToolOutput,
          target,
        }).success,
      ).toBe(true);
      expect(
        CoreChatContentReadParamsSchema.safeParse({ ...baseContent, target })
          .success,
      ).toBe(true);
      expect(
        CoreChatTranscriptBlocksPageParamsSchema.safeParse({
          ...baseBlocksPage,
          target,
        }).success,
      ).toBe(true);
    }

    for (const target of otherTargets) {
      expect(
        CoreChatTranscriptPageParamsSchema.safeParse({ scope, target }).success,
      ).toBe(false);
      expect(
        CoreChatTranscriptSearchParamsSchema.safeParse({
          scope,
          target,
          query: 'hello',
        }).success,
      ).toBe(false);
      expect(
        CoreChatToolOutputReadParamsSchema.safeParse({
          ...baseToolOutput,
          target,
        }).success,
      ).toBe(false);
      expect(
        CoreChatContentReadParamsSchema.safeParse({ ...baseContent, target })
          .success,
      ).toBe(false);
      expect(
        CoreChatTranscriptBlocksPageParamsSchema.safeParse({
          ...baseBlocksPage,
          target,
        }).success,
      ).toBe(false);
    }
  });

  it('pages delegation transcripts only by a bounded opaque cursor', () => {
    const delegationTarget = {
      kind: 'delegation',
      chatId: scope.chatId,
      delegationId: 'delegation-1',
      runGeneration: 0,
    } as const;
    const delegationPage = { scope, target: delegationTarget };

    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        ...delegationPage,
        cursor: 'x',
      }).success,
    ).toBe(true);
    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        ...delegationPage,
        cursor: 'opaque-cursor',
      }).success,
    ).toBe(true);
    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        ...delegationPage,
        cursor: 'x'.repeat(2048),
      }).success,
    ).toBe(true);
    for (const invalid of [
      { ...delegationPage, cursor: '' },
      { ...delegationPage, cursor: 'x'.repeat(2049) },
      { ...delegationPage, before: 0 },
      { ...delegationPage, transcriptRevision: 0 },
      { ...delegationPage, view: 'turns' },
    ]) {
      expect(
        CoreChatTranscriptPageParamsSchema.safeParse(invalid).success,
      ).toBe(false);
    }

    const primaryTarget = { kind: 'primary', chatId: scope.chatId } as const;
    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({ scope, cursor: 'opaque' })
        .success,
    ).toBe(false);
    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        scope,
        target: primaryTarget,
        cursor: 'opaque',
      }).success,
    ).toBe(false);
    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({ scope, before: 3 })
        .success,
    ).toBe(true);
    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        scope,
        target: primaryTarget,
        before: 3,
        transcriptRevision: 4,
      }).success,
    ).toBe(true);
    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        scope,
        view: 'turns',
        turnId: 'turn-1',
      }).success,
    ).toBe(true);
    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        scope,
        turnId: 'turn-1',
      }).success,
    ).toBe(false);
  });

  it('bounds stored message-content reads in bytes and validates the body field', () => {
    const base = {
      scope,
      messageId: 'message-1',
      blockOrdinal: 0,
      field: 'text',
      offset: 0,
      limit: 4,
    };
    for (const field of [
      'output',
      'input',
      'text',
      'partialText',
      'finalText',
    ]) {
      expect(
        CoreChatContentReadParamsSchema.safeParse({ ...base, field }).success,
      ).toBe(true);
    }
    expect(
      CoreChatContentReadParamsSchema.safeParse({ ...base, field: 'path' })
        .success,
    ).toBe(false);
    for (const limit of [4, 65_536])
      expect(
        CoreChatContentReadParamsSchema.safeParse({ ...base, limit }).success,
      ).toBe(true);
    expect(
      CoreChatContentReadParamsSchema.safeParse({ ...base, offset: 3 }).success,
    ).toBe(true);
    for (const invalid of [
      { ...base, offset: -1 },
      { ...base, offset: 1.5 },
      { ...base, limit: 3 },
      { ...base, limit: 65_537 },
      { ...base, limit: 4.5 },
    ])
      expect(CoreChatContentReadParamsSchema.safeParse(invalid).success).toBe(
        false,
      );
  });

  it('pages logical transcript blocks with exclusive position or cursor', () => {
    const base = { scope, messageId: 'message-1' };
    for (const limit of [1, 512])
      expect(
        CoreChatTranscriptBlocksPageParamsSchema.safeParse({
          ...base,
          firstBlockOrdinal: 0,
          limit,
        }).success,
      ).toBe(true);
    expect(
      CoreChatTranscriptBlocksPageParamsSchema.safeParse({
        ...base,
        cursor: 'opaque-cursor',
        limit: 1,
      }).success,
    ).toBe(true);
    for (const invalid of [
      { ...base, limit: 0 },
      { ...base, limit: 513 },
      { ...base, limit: 1.5 },
      { ...base, firstBlockOrdinal: 0, cursor: 'opaque-cursor', limit: 1 },
    ])
      expect(
        CoreChatTranscriptBlocksPageParamsSchema.safeParse(invalid).success,
      ).toBe(false);
  });

  it('opts into logical field reads and bounded block pages', () => {
    const content = {
      scope,
      messageId: 'message-1',
      blockOrdinal: 0,
      field: 'output',
      offset: 0,
      limit: 4,
    };
    for (const fieldSource of ['stored', 'logical'])
      expect(
        CoreChatContentReadParamsSchema.safeParse({ ...content, fieldSource })
          .success,
      ).toBe(true);
    expect(
      CoreChatContentReadParamsSchema.safeParse({
        ...content,
        fieldSource: 'inline',
      }).success,
    ).toBe(false);
    const blocks = { scope, messageId: 'message-1', limit: 1 };
    expect(
      CoreChatTranscriptBlocksPageParamsSchema.safeParse({
        ...blocks,
        projection: 'bounded-v1',
      }).success,
    ).toBe(true);
    expect(
      CoreChatTranscriptBlocksPageParamsSchema.safeParse({
        ...blocks,
        projection: 'bounded-v2',
      }).success,
    ).toBe(false);
    expect(
      CoreChatTranscriptBlocksPageErrorSchema.safeParse({
        kind: 'failed_precondition',
        message: 'Stale cursor',
        code: 'core.chat.transcript.blocks.page.staleCursor',
        retry: { kind: 'never' },
      }).success,
    ).toBe(true);
  });

  describe('bounded block pages', () => {
    const page = {
      projection: 'bounded-v1',
      messageId: 'message-1',
      firstBlockOrdinal: 2,
      blockCount: 5,
      transcriptRevision: 3,
    } as const;
    const text = (ordinal: number): Record<string, unknown> => ({
      kind: 'block',
      ordinal,
      block: { type: 'text', text: `block ${ordinal}` },
    });
    const parse = (value: object): boolean =>
      CoreChatTranscriptBoundedBlocksPageResultSchema.safeParse(value).success;

    it('names consecutive ordinals and continues exactly where they end', () => {
      expect(
        parse({
          ...page,
          entries: [text(2), text(3)],
          nextBlockOrdinal: 4,
          cursor: 'next',
        }),
      ).toBe(true);
      // The last page ends at the row's block count, without a cursor.
      expect(parse({ ...page, entries: [text(2), text(3), text(4)] })).toBe(
        true,
      );
      // Only a page at the row's end may be empty.
      expect(parse({ ...page, firstBlockOrdinal: 5, entries: [] })).toBe(true);
      for (const invalid of [
        {
          ...page,
          entries: [text(2), text(4)],
          nextBlockOrdinal: 4,
          cursor: 'c',
        },
        { ...page, entries: [text(3)], nextBlockOrdinal: 3, cursor: 'c' },
        { ...page, entries: [text(2)], nextBlockOrdinal: 4, cursor: 'c' },
        { ...page, entries: [text(2)], cursor: 'c' },
        { ...page, entries: [text(2)], nextBlockOrdinal: 3 },
        { ...page, entries: [text(2)] },
        { ...page, entries: [], nextBlockOrdinal: 2, cursor: 'c' },
        {
          ...page,
          entries: [text(2), text(3), text(4)],
          nextBlockOrdinal: 5,
          cursor: 'c',
        },
        { ...page, firstBlockOrdinal: 4, entries: [text(4), text(5)] },
      ])
        expect(parse(invalid)).toBe(false);
    });

    it('previews and notices consume one ordinal without storage details', () => {
      const end = { ...page, firstBlockOrdinal: 4 };
      expect(
        parse({
          ...end,
          entries: [
            {
              kind: 'preview',
              ordinal: 4,
              block: {
                type: 'tool_result',
                toolUseId: 'call-1',
                output: 'preview',
                isError: false,
              },
              omittedFields: ['output'],
            },
          ],
        }),
      ).toBe(true);
      expect(
        parse({
          ...end,
          entries: [
            {
              kind: 'notice',
              ordinal: 4,
              reason: 'tooLarge',
              blockType: 'thinking',
            },
          ],
        }),
      ).toBe(true);
      for (const entry of [
        // A body reference never crosses, even beside its preview.
        {
          kind: 'preview',
          ordinal: 4,
          block: {
            type: 'tool_result',
            output: 'preview',
            fullOutputRef: { byteLength: 9 },
          },
          omittedFields: ['output'],
        },
        // An omitted field must be a field of the previewed block.
        {
          kind: 'preview',
          ordinal: 4,
          block: { type: 'text', text: 'preview' },
          omittedFields: ['output'],
        },
        {
          kind: 'preview',
          ordinal: 4,
          block: { type: 'text', text: 'preview' },
          omittedFields: ['text', 'text'],
        },
        { kind: 'block', ordinal: 4, block: { type: 'image', path: 'a.png' } },
        {
          kind: 'block',
          ordinal: 4,
          block: { type: 'text', text: 'x', absolutePath: '/Users/a/b' },
        },
        { kind: 'notice', ordinal: 4, reason: 'missing' },
        { kind: 'notice', ordinal: 4, reason: 'unsupported', blockType: 'A b' },
      ])
        expect(parse({ ...end, entries: [entry] })).toBe(false);
    });

    it('fits the byte budget, measured on the serialized page', () => {
      const entry = (length: number): Record<string, unknown> => ({
        kind: 'block',
        ordinal: 4,
        block: { type: 'text', text: '"'.repeat(length) },
      });
      const end = { ...page, firstBlockOrdinal: 4 };
      // Escaping doubles each quote, so the serialized size decides.
      expect(
        parse({
          ...end,
          entries: [entry(TRANSCRIPT_BOUNDED_BLOCK_PAGE_BYTES / 2 - 200)],
        }),
      ).toBe(true);
      expect(
        parse({
          ...end,
          entries: [entry(TRANSCRIPT_BOUNDED_BLOCK_PAGE_BYTES / 2)],
        }),
      ).toBe(false);
    });

    it('is a result of the block page operation beside the raw shape', () => {
      expect(
        CoreChatTranscriptBlocksPageResultSchema.safeParse({
          ...page,
          firstBlockOrdinal: 4,
          entries: [text(4)],
        }).success,
      ).toBe(true);
    });
  });

  it('enforces worktree archive scope for transcript row reads', () => {
    const toolOutput = {
      scope,
      messageId: 'message-1',
      toolUseId: 'tool-1',
      reference: {
        version: 1,
        artifactId: `sha256-v1-${'a'.repeat(64)}`,
        byteLength: 4,
        sha256: 'a'.repeat(64),
        encoding: 'utf-8',
        mediaType: 'text/plain',
      },
      offset: 0,
      limit: 4,
    };
    const content = {
      scope,
      messageId: 'message-1',
      blockOrdinal: 0,
      field: 'text',
      offset: 0,
      limit: 4,
    };
    const blocks = { scope, messageId: 'message-1', limit: 1 };

    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        scope,
        archivedContainerId: scope.worktreeId,
      }).success,
    ).toBe(true);
    expect(
      CoreChatToolOutputReadParamsSchema.safeParse({
        ...toolOutput,
        archivedContainerId: scope.worktreeId,
      }).success,
    ).toBe(true);
    expect(
      CoreChatContentReadParamsSchema.safeParse({
        ...content,
        archivedContainerId: scope.worktreeId,
      }).success,
    ).toBe(true);
    expect(
      CoreChatTranscriptBlocksPageParamsSchema.safeParse({
        ...blocks,
        archivedContainerId: scope.worktreeId,
      }).success,
    ).toBe(true);

    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        scope,
        archivedContainerId: 'another-worktree',
      }).success,
    ).toBe(false);
    expect(
      CoreChatToolOutputReadParamsSchema.safeParse({
        ...toolOutput,
        archivedContainerId: 'another-worktree',
      }).success,
    ).toBe(false);
    expect(
      CoreChatContentReadParamsSchema.safeParse({
        ...content,
        archivedContainerId: 'another-worktree',
      }).success,
    ).toBe(false);
    expect(
      CoreChatTranscriptBlocksPageParamsSchema.safeParse({
        ...blocks,
        archivedContainerId: 'another-worktree',
      }).success,
    ).toBe(false);

    expect(
      CoreChatTranscriptPageParamsSchema.safeParse({
        scope,
        archivedContainerId: scope.worktreeId,
        standaloneHistory: true,
      }).success,
    ).toBe(false);
    expect(
      CoreChatToolOutputReadParamsSchema.safeParse({
        ...toolOutput,
        archivedContainerId: scope.worktreeId,
        standaloneHistory: true,
      }).success,
    ).toBe(false);
    expect(
      CoreChatContentReadParamsSchema.safeParse({
        ...content,
        archivedContainerId: scope.worktreeId,
        standaloneHistory: true,
      }).success,
    ).toBe(false);
    expect(
      CoreChatTranscriptBlocksPageParamsSchema.safeParse({
        ...blocks,
        archivedContainerId: scope.worktreeId,
        standaloneHistory: true,
      }).success,
    ).toBe(false);
  });

  it('rejects host-local paths in blocks pages but allows authored path text', () => {
    const result = {
      messageId: 'message-1',
      firstBlockOrdinal: 0,
      blocks: [],
      blockCount: 0,
      transcriptRevision: 1,
    };
    for (const block of [
      { absolutePath: '/Users/alice/project/file.ts' },
      { attachmentPath: '/Users/alice/private.txt' },
      { attachmentPaths: ['/Users/alice/private.txt'] },
      { attachmentPromptContexts: [{ attachmentPath: '/Users/alice/file' }] },
      { type: 'image', path: '/Users/alice/private.png' },
      { type: 'compaction_info', transcriptPath: '/Users/alice/raw.jsonl' },
    ]) {
      expect(
        CoreChatTranscriptBlocksPageResultSchema.safeParse({
          ...result,
          blocks: [block],
        }).success,
      ).toBe(false);
    }
    expect(
      CoreChatTranscriptBlocksPageResultSchema.safeParse({
        ...result,
        blocks: [{ type: 'text', text: 'See /Users/alice/project/file.ts' }],
      }).success,
    ).toBe(true);
  });
});

describe('chat scope lifecycle contract (CAN-9176)', () => {
  const scope = { projectId: 'p', worktreeId: 'w' };
  const key = { _meta: { idempotencyKey: 'k1' } };
  const stagedSource = { kind: 'staging', projectId: 'p', stagingId: 's1' };

  const VALID_PARAMS: Record<string, Record<string, unknown>> = {
    'core.chat.scope.flush': { scope },
    'core.chat.scope.capture': {
      scope,
      destination: { kind: 'staging', projectId: 'p' },
      ...key,
    },
    'core.chat.scope.import': { scope, source: stagedSource, ...key },
    'core.chat.scope.copy': {
      source: scope,
      destination: { projectId: 'p', worktreeId: 'w2' },
      chats: [{ chatId: 'c1' }],
      ...key,
    },
    'core.chat.scope.deletion.begin': {
      scope,
      fence: 'storage',
      ttlMs: 60_000,
      ...key,
    },
    'core.chat.scope.deletion.complete': { fenceId: 'f1', wipe: true, ...key },
    'core.chat.scope.deletion.abort': { fenceId: 'f1', ...key },
    'core.chat.scope.importTabs': {
      scope,
      tabs: [{ id: 't1', title: 'T', createdAt: 'c', messages: [] }],
      ...key,
    },
    'core.chat.scope.split': {
      source: scope,
      targets: [
        {
          destination: { projectId: 'p2', worktreeId: 'w2' },
          chatIds: ['c1'],
        },
      ],
      ...key,
    },
    'core.chat.scope.split.undo': {
      source: scope,
      recoveryLocation: {
        kind: 'splitRecovery',
        projectId: 'p',
        recoveryId: 'r1',
      },
      mode: 'discard',
      ...key,
    },
    // CAN-6995: the workflow assistant Library archive's plan.
    'core.chat.scope.workflowArchive': {
      sourceScopeId: 'wf-0a1b2c3d-1111-4111-8111-000000000001',
      ...key,
    },
  };

  const definitions = CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS;

  it('defines the eight scope operations with their grants and idempotency', () => {
    expect(Object.keys(definitions).sort()).toEqual(
      Object.keys(VALID_PARAMS).sort(),
    );
    expect(CORE_CHAT_SCOPE_GRANTS.host).toBe('core.chat.host');
    for (const [name, definition] of Object.entries(definitions)) {
      expect(definition.plane).toBe('core');
      expect(definition.placement).toBe('core-only');
      if (name === 'core.chat.scope.flush') {
        // Its own grant: core.chat.write neither admits flush nor comes
        // with it (CAN-9176 S15).
        expect(definition.requiredGrants).toEqual(['core.chat.flush']);
        expect(definition.idempotency).toBe('inherent');
      } else {
        // The destructive operations need their own grant; core.chat.write,
        // which windows and the bridge hold, never admits them.
        expect(definition.requiredGrants).toEqual(['core.chat.host']);
        expect(definition.idempotency).toBe('keyed');
      }
    }
  });

  it('accepts no host path, storage bytes, callback or tab file', () => {
    for (const [name, { params }] of Object.entries(definitions)) {
      const valid = VALID_PARAMS[name];
      expect(params.safeParse(valid).success).toBe(true);
      for (const extra of [
        { destinationPath: '/tmp/x' },
        { sourcePath: '/tmp/x' },
        { bytes: 'AAAA' },
        { tabsFile: { version: 1, tabs: [], activeTabId: '' } },
        { archivesFile: { version: 1, archived: [] } },
      ])
        expect(params.safeParse({ ...valid, ...extra }).success).toBe(false);
      expect(
        Object.keys(params.shape).filter((field) =>
          /(Path|Dir|Root|File|Bytes)$/.test(field),
        ),
      ).toEqual([]);
    }
  });

  it('captures only into host-minted locations', () => {
    const { params, result } = definitions['core.chat.scope.capture'];
    for (const destination of [
      { kind: 'archivedContainer', projectId: 'p', containerId: 'c' },
      { kind: 'splitRecovery', projectId: 'p' },
      { kind: 'staging', projectId: 'p' },
    ])
      expect(params.safeParse({ scope, destination, ...key }).success).toBe(
        true,
      );
    for (const destination of [
      { kind: 'path', path: '/tmp/x' },
      { kind: 'staging', projectId: 'p', stagingId: 's1' },
      { kind: 'splitRecovery', projectId: 'p', recoveryId: 'r1' },
      { kind: 'standaloneHistory', projectId: 'p', chatId: 'c' },
    ])
      expect(params.safeParse({ scope, destination, ...key }).success).toBe(
        false,
      );
    expect(
      result.safeParse({
        location: stagedSource,
        capturedChatIds: ['c1'],
        capturedArchiveIds: [],
      }).success,
    ).toBe(true);
    expect(
      result.safeParse({
        location: { kind: 'staging', projectId: 'p' },
        capturedChatIds: [],
        capturedArchiveIds: [],
      }).success,
    ).toBe(false);
  });

  it('imports only from locations named by opaque ids', () => {
    const { params } = definitions['core.chat.scope.import'];
    for (const source of [
      { kind: 'archivedContainer', projectId: 'p', containerId: 'c' },
      { kind: 'splitRecovery', projectId: 'p', recoveryId: 'r1' },
      stagedSource,
      { kind: 'standaloneHistory', projectId: 'p', chatId: 'c' },
    ])
      expect(params.safeParse({ scope, source, ...key }).success).toBe(true);
    for (const source of [
      { kind: 'staging', projectId: 'p' },
      { kind: 'staging', projectId: 'p', stagingId: '../escape' },
      { kind: 'staging', projectId: 'p', stagingId: '..' },
      { ...stagedSource, path: '/tmp/x' },
    ])
      expect(params.safeParse({ scope, source, ...key }).success).toBe(false);
  });

  it('imports prepared tabs under a tab count and byte cap, with unique ids and a written active tab (CAN-9908)', () => {
    const { params, result } = definitions['core.chat.scope.importTabs'];
    const tab = (
      tabId: string,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      id: tabId,
      title: tabId,
      createdAt: '2026-12-18T00:00:00.000Z',
      messages: [{ id: `${tabId}-m1`, role: 'user', blocks: [] }],
      ...extra,
    });
    const tabs = (count: number): Record<string, unknown>[] =>
      Array.from({ length: count }, (_, index) => tab(`t${index}`));
    const parse = (fields: Record<string, unknown>): boolean =>
      params.safeParse({ scope, tabs: [tab('t1')], ...key, ...fields }).success;
    // The rest of a tab is the host reducer's; only its identity is typed.
    expect(parse({ tabs: [tab('t1', { providerType: 'codex' })] })).toBe(true);
    expect(parse({ activeTabId: 't1' })).toBe(true);
    expect(parse({ tabs: tabs(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS) })).toBe(
      true,
    );
    for (const fields of [
      { tabs: [] },
      { tabs: tabs(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS + 1) },
      { tabs: [tab('t1'), tab('t1')] },
      { activeTabId: 't2' },
      { tabs: [{ title: 'T', createdAt: 'c', messages: [] }] },
      { tabs: [tab('t1', { messages: [{ role: 'user' }] })] },
      { _meta: {} },
    ])
      expect(parse(fields)).toBe(false);
    // Two-byte characters: under the cap by string length, over it in UTF-8.
    const half = 'é'.repeat(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_BYTES / 2);
    expect(parse({ tabs: [tab('t1', { title: half })] })).toBe(false);
    expect(
      result.safeParse({ outcome: 'applied', importedChatIds: ['t1'] }).success,
    ).toBe(true);
    expect(
      result.safeParse({
        outcome: 'applied',
        importedChatIds: tabs(CORE_CHAT_SCOPE_IMPORT_TABS_MAX_TABS + 1).map(
          ({ id }) => id,
        ),
      }).success,
    ).toBe(false);
  });

  it('bounds core.chat.scope.split and core.chat.scope.split.undo (CAN-9908)', () => {
    const splitDef = definitions['core.chat.scope.split'];
    const undoDef = definitions['core.chat.scope.split.undo'];
    const dest = { projectId: 'p2', worktreeId: 'w2' };
    const recoveryLocation = {
      kind: 'splitRecovery' as const,
      projectId: 'p',
      recoveryId: 'r1',
    };
    const sha = 'a'.repeat(64);
    expect(
      splitDef.params.safeParse({
        source: scope,
        targets: [
          {
            destination: dest,
            chatIds: ['c1'],
            archiveIds: ['a1'],
            checkoutPathRewrite: { fromPrefix: '/old/r', toPrefix: '/new/r' },
            attachmentNames: ['pic.png'],
            attachmentDirRewrite: { fromDir: '/src/att', toDir: '/dst/att' },
          },
        ],
        hardDeleteChatIds: ['c2'],
        ...key,
      }).success,
    ).toBe(true);
    for (const bad of [
      {
        source: scope,
        targets: [{ destination: scope, chatIds: ['c1'] }],
        ...key,
      },
      {
        source: scope,
        targets: [
          { destination: dest, chatIds: ['c1'] },
          { destination: dest, chatIds: ['c2'] },
        ],
        ...key,
      },
      {
        source: scope,
        targets: [{ destination: dest, chatIds: ['c1'] }],
        hardDeleteChatIds: ['c1'],
        ...key,
      },
      {
        source: scope,
        targets: [{ destination: dest, attachmentNames: ['../escape.png'] }],
        ...key,
      },
      {
        source: scope,
        targets: [{ destination: dest, attachmentNames: ['sub/file.png'] }],
        ...key,
      },
    ])
      expect(splitDef.params.safeParse(bad).success).toBe(false);

    expect(
      undoDef.params.safeParse({
        source: scope,
        recoveryLocation,
        destinations: [
          {
            destination: dest,
            migratedChatIds: ['c1'],
            migratedArchiveIds: ['a1'],
            chatBaselines: [
              { chatId: 'c1', tabSha256: sha, questionsSha256: sha },
            ],
            archiveBaselines: [{ chatId: 'a1', entrySha256: sha }],
          },
        ],
        discardRecovery: true,
        ...key,
      }).success,
    ).toBe(true);
    expect(
      undoDef.params.safeParse({
        source: scope,
        recoveryLocation,
        mode: 'discard',
        restoreChatIds: ['c1'],
        ...key,
      }).success,
    ).toBe(false);
    expect(
      undoDef.result.safeParse({
        outcome: 'applied',
        restoredChatIds: ['c1'],
        restoredArchiveIds: [],
        prunedDestinations: [
          {
            destination: dest,
            removedChatIds: ['c1'],
            removedArchiveIds: [],
            preserved: false,
          },
        ],
        preservedDestinations: [],
        discardedRecovery: true,
      }).success,
    ).toBe(true);
    expect(
      undoDef.result.safeParse({
        outcome: 'applied',
        restoredChatIds: ['c1'],
        restoredArchiveIds: [],
        prunedDestinations: [
          {
            destination: dest,
            removedChatIds: [],
            removedArchiveIds: [],
            preserved: true,
          },
        ],
        preservedDestinations: [dest],
        discardedRecovery: false,
        recoveryCleanupPending: true,
      }).success,
    ).toBe(true);

    // CAN-9908 F4: undo bounds distinct entries across restoreChatIds/restoreArchiveIds
    // and destinations, so a valid 5,001- or 10,000-entry split round-trips through
    // target undo without double-counting the same IDs, while 10,001 distinct fail.
    for (const count of [5_001, 10_000]) {
      const ids = Array.from({ length: count }, (_, idx) => `c-${idx}`);
      expect(
        splitDef.params.safeParse({
          source: scope,
          targets: [{ destination: dest, chatIds: ids }],
          ...key,
        }).success,
      ).toBe(true);
      expect(
        undoDef.params.safeParse({
          source: scope,
          recoveryLocation,
          restoreChatIds: ids,
          destinations: [
            {
              destination: dest,
              migratedChatIds: ids,
              migratedArchiveIds: [],
              chatBaselines: [],
            },
          ],
          discardRecovery: false,
          ...key,
        }).success,
      ).toBe(true);
    }
    expect(
      undoDef.params.safeParse({
        source: scope,
        recoveryLocation,
        restoreChatIds: Array.from({ length: 5_001 }, (_, idx) => `r-${idx}`),
        destinations: [
          {
            destination: dest,
            migratedChatIds: Array.from(
              { length: 5_000 },
              (_, idx) => `d-${idx}`,
            ),
            migratedArchiveIds: [],
            chatBaselines: [],
          },
        ],
        discardRecovery: false,
        ...key,
      }).success,
    ).toBe(false);
  });

  it('bounds the deletion fence lifetime', () => {
    const name = 'core.chat.scope.deletion.begin';
    const { params } = definitions[name];
    const valid = VALID_PARAMS[name];
    for (const ttlMs of [0, 999, 900_001, 1.5])
      expect(params.safeParse({ ...valid, ttlMs }).success).toBe(false);
    const withoutTtl = Object.fromEntries(
      Object.entries(valid).filter(([field]) => field !== 'ttlMs'),
    );
    expect(params.safeParse(withoutTtl).success).toBe(false);
    expect(Object.keys(definitions)).not.toContain(
      'core.chat.scope.deletion.renew',
    );
    expect(
      definitions['core.chat.scope.deletion.begin'].result.safeParse({
        fenceId: 'f1',
        expiresAt: '2026-12-05T00:00:00.000Z',
      }).success,
    ).toBe(true);
  });

  it('copies by id only, with no fork or rewrite mode', () => {
    const { params } = definitions['core.chat.scope.copy'];
    const valid = VALID_PARAMS['core.chat.scope.copy'];
    expect(params.safeParse({ ...valid, removeFromSource: true }).success).toBe(
      true,
    );
    for (const extra of [
      { purpose: 'fork' },
      { purpose: 'move' },
      { relocateAttachments: true },
      { chats: [{ chatId: 'c1', throughMessageId: 'm1' }] },
      { destination: scope },
      { chats: [{ chatId: 'c1' }, { chatId: 'c2', destinationChatId: 'c1' }] },
      { archives: [{ chatId: 'a1' }, { chatId: 'a1' }] },
    ])
      expect(params.safeParse({ ...valid, ...extra }).success).toBe(false);
    expect(
      params.safeParse({
        ...valid,
        chats: [{ chatId: 'c1' }, { chatId: 'c1', destinationChatId: 'c2' }],
      }).success,
    ).toBe(true);
  });

  it('refuses an oversized scope before any write, never as internal', () => {
    const tooLarge = {
      kind: 'resource_exhausted',
      message: 'The scope is too large.',
      code: 'core.chat.scope.tooLarge',
      retry: { kind: 'never' },
    };
    for (const [name, definition] of Object.entries(definitions))
      expect(definition.error.safeParse(tooLarge).success).toBe(
        name !== 'core.chat.scope.flush',
      );
    const removedChatIds = (count: number): string[] =>
      Array.from({ length: count }, (_, index) => `c${index}`);
    const { result } = definitions['core.chat.scope.deletion.complete'];
    for (const [count, ok] of [
      [CORE_CHAT_SCOPE_MAX_ENTRIES, true],
      [CORE_CHAT_SCOPE_MAX_ENTRIES + 1, false],
    ] as const)
      expect(
        result.safeParse({
          outcome: 'applied',
          removedChatIds: removedChatIds(count),
        }).success,
      ).toBe(ok);
  });

  it('refuses a read-only scope on every operation but flush', () => {
    const refusal = {
      kind: 'failed_precondition',
      message: 'This chat is read-only.',
      code: 'core.chat.scopeReadOnly',
      details: { reason: 'format_pending', retryable: true },
      retry: { kind: 'never' },
    };
    for (const [name, definition] of Object.entries(definitions))
      expect(definition.error.safeParse(refusal).success).toBe(
        name !== 'core.chat.scope.flush',
      );
  });

  it('keeps a queue discard that did not reach storage readable by every keyed v1 scope operation, though only a deletion complete emits it (CAN-9199 CQ-2c-0 follow-up)', () => {
    // Narrowing a v1 error schema would break a reader on the older build;
    // the daemon raises the code from a deletion complete alone.
    const notDiscarded = {
      kind: 'internal',
      message: "The chat scope's queued messages were not discarded.",
      code: 'core.chat.scope.queueNotDiscarded',
      retry: { kind: 'never' },
    };
    for (const [name, definition] of Object.entries(definitions))
      expect(definition.error.safeParse(notDiscarded).success).toBe(
        name !== 'core.chat.scope.flush',
      );
  });

  it('completes a deletion fence with or without a wipe, never by default', () => {
    const { params } = definitions['core.chat.scope.deletion.complete'];
    for (const wipe of [true, false])
      expect(params.safeParse({ fenceId: 'f1', wipe, ...key }).success).toBe(
        true,
      );
    expect(params.safeParse({ fenceId: 'f1', ...key }).success).toBe(false);
  });

  it('keeps the instructions out of the composed core registry', () => {
    for (const name of Object.keys(VALID_PARAMS)) {
      expect(Object.keys(CORE_INSTRUCTION_DEFINITIONS)).not.toContain(name);
      expect(Object.keys(CANOPY_INSTRUCTION_DEFINITIONS)).not.toContain(name);
    }
  });
});

const compileTimeDefinition = defineCanopyQuery({
  error: CanopyErrorPayloadSchema,
  plane: 'worker',
  domain: 'filesystem',
  version: 1,
  placement: 'target-selectable',
  idempotency: 'inherent',
  requiredGrants: ['worker.filesystem.read'],
  params: z.strictObject({}),
  result: z.looseObject({}),
});

function assertInvalidDefinitionsFailToCompile(): void {
  defineCanopyQuery({
    error: CanopyErrorPayloadSchema,
    plane: 'worker',
    domain: 'filesystem',
    version: 1,
    placement: 'target-selectable',
    idempotency: 'inherent',
    // @ts-expect-error a worker definition cannot require a core-owned grant
    requiredGrants: ['core.filesystem.read'],
    params: z.strictObject({}),
    result: z.looseObject({}),
  });

  defineCanopyQuery({
    error: CanopyErrorPayloadSchema,
    plane: 'worker',
    domain: 'filesystem',
    version: 1,
    // @ts-expect-error a worker definition cannot declare core-only placement
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['worker.filesystem.read'],
    params: z.strictObject({}),
    result: z.looseObject({}),
  });

  defineCanopyQueryRegistry('worker', {
    // @ts-expect-error definition-site registry keys cannot double a plane prefix
    'worker.worker.filesystem.read': compileTimeDefinition,
  });
}
void assertInvalidDefinitionsFailToCompile;

function withRuntimeProperty<Value extends object>(
  value: Value,
  property: keyof Value,
  replacement: unknown,
): Value {
  const copy = { ...value };
  Object.defineProperty(copy, property, {
    configurable: true,
    enumerable: true,
    value: replacement,
  });
  return copy;
}

function runtimeQueryRegistry(
  name: string,
  definition: typeof compileTimeDefinition,
): { 'worker.filesystem.read': typeof compileTimeDefinition } {
  const registry = { 'worker.filesystem.read': definition };
  return new Proxy(registry, {
    ownKeys: (): string[] => [name],
    getOwnPropertyDescriptor: (_target, key): PropertyDescriptor | undefined =>
      key === name
        ? {
            configurable: true,
            enumerable: true,
            value: definition,
          }
        : undefined,
    get: (_target, key): typeof compileTimeDefinition | undefined =>
      key === name ? definition : undefined,
  });
}

describe("an orphaned run's group members stay with the user (CAN-6601)", () => {
  it('lists each member by PID, start and executable name only, never its arguments', () => {
    const member =
      WorkerScriptExecutionGroupMembersResultSchema.shape.members.element;
    expect(Object.keys(member.shape).sort()).toEqual([
      'carriesRunId',
      'command',
      'pid',
      'startIdentity',
      'startedAt',
    ]);
    expect(() =>
      member.parse({
        pid: 2,
        startIdentity: 'darwin:v1:2:1',
        startedAt: '2026-11-13T00:00:00.000Z',
        command: 'sleep',
        carriesRunId: true,
        args: ['--token', 'x'],
      }),
    ).toThrow();
  });
});

describe('universal Canopy query registry', () => {
  it('accepts only portable pending approval and TODO projections', () => {
    const result = {
      workspaceId: 'workspace-1',
      worktreeId: 'worktree-1',
      revision: 1,
      tabs: { activeTabId: '', items: [] },
      archives: [],
      runtimeByChatId: {},
      queue: [],
      pendingApprovals: [{ id: 'approval-1' }],
      todos: [{ id: 'todo-1' }],
    };
    expect(CoreChatSnapshotGetResultSchema.safeParse(result).success).toBe(
      true,
    );
    expect(
      CoreChatSnapshotGetResultSchema.parse({
        ...result,
        futureField: 'ignored',
        tabs: { ...result.tabs, hostPath: '/private/worktree' },
      }),
    ).toEqual(result);
    expect(
      CoreChatSnapshotGetResultSchema.safeParse({
        ...result,
        pendingApprovals: [(): undefined => undefined],
      }).success,
    ).toBe(false);
    expect(
      CoreChatSnapshotGetResultSchema.safeParse({
        ...result,
        todos: [new Date()],
      }).success,
    ).toBe(false);
  });

  it('carries a worktree row identity beside its ID', () => {
    const item = {
      worktreeId: 'salmon',
      workspaceId: 'workspace-1',
      name: 'Feature',
      uuid: '0b8f4a52-6c1e-5d3a-9f2b-7c4d1e8a6b30',
      displayName: 'salmon',
      state: 'ready',
      baseBranch: null,
      branch: 'feature',
      createdAt: '2026-11-04T00:00:00.000Z',
    };
    const page = { items: [item], nextCursor: null };
    expect(CoreWorktreeListResultSchema.parse(page)).toEqual(page);
    const legacy: Partial<typeof item> = { ...item };
    delete legacy.uuid;
    delete legacy.displayName;
    expect(
      CoreWorktreeListResultSchema.safeParse({ ...page, items: [legacy] })
        .success,
    ).toBe(true);
    for (const invalid of [{ uuid: '' }, { displayName: '' }]) {
      expect(
        CoreWorktreeListResultSchema.safeParse({
          ...page,
          items: [{ ...item, ...invalid }],
        }).success,
      ).toBe(false);
    }
  });

  it('publishes closed core and worker registries with exact metadata', () => {
    expect(Object.keys(CORE_QUERY_DEFINITIONS)).toEqual([
      'core.chat.send.receipt',
      'core.chat.snapshot.get',
      'core.chat.list',
      'core.chat.locate',
      'core.chat.directory.list',
      'core.chat.transcript.page',
      'core.chat.transcript.search',
      'core.chat.toolOutput.read',
      'core.chat.content.read',
      'core.chat.transcript.blocks.page',
      'core.chat.visual.read',
      'core.chat.attachmentPreview.read',
      'core.chat.attachmentPreview.bytes',
      'core.chat.transfer.list',
      'core.chat.history.list',
      'core.chat.archives.list',
      'core.chat.archive.get',
      'core.chat.queue.snapshot.get',
      'core.chat.sessions.active.list',
      'core.chat.session.contextUsage.get',
      'core.chat.transientRetry.snapshot.get',
      'core.workspace.list',
      'core.workspace.get',
      'core.workspace.sharedMultiRepo.prepare',
      'core.workspace.sharedMultiRepo.getCreation',
      'core.workspace.sharedMultiRepo.listCreations',
      'core.workspace.instructions.get',
      'core.workspace.item.get',
      'core.workspace.item.list',
      'core.workspace.repoRules.scan',
      'core.workspace.repoRules.preview',
      'core.workspace.repoRules.status',
      'core.workspace.repoRules.check',
      'core.workspace.repoRules.compose',
      'core.workspace.repoRules.presence',
      'core.script.definition.list',
      'core.script.definition.get',
      'core.worktree.list',
      'core.worktree.get',
      'core.initiatedWork.source.list',
      'core.initiatedWork.source.get',
      'core.ledger.entries.search',
      'core.ledger.entry.get',
      'core.ledger.owners.list',
      'core.ledger.changes.list',
      'core.ledger.rollups.list',
      'core.ledger.workSummary.get',
      'core.cost.scope.get',
      'core.cost.chat.get',
      'core.cost.pipelineRun.get',
      'core.bots.list',
      'core.bots.get',
      'core.bots.archive.progress',
      'core.bots.monitors.list',
      // CAN-10290.
      'core.bots.heldTasks.list',
      // CAN-9529.
      'core.bots.sharedUpdates.check',
      'core.bots.sharedUpdates.review',
      // CAN-9910.
      'core.bots.settings.get',
      // CAN-10646.
      'core.bots.triggers.get',
      'core.bots.proposals.get',
      'core.bots.share.inspectImport',
      // CAN-5899.
      'core.update.status.get',
      // CAN-7231.
      'core.dictation.model.status.get',
      'core.voice.speech.availability.get',
      // CAN-8467.
      'core.voice.model.status.get',
      // CAN-4114.
      'core.summary.get',
      'core.search.catalog',
      'core.search.query',
      'core.annotation.document.get',
      'core.annotation.thread.get',
      'core.annotation.thread.list',
      'core.pipeline.definition.list',
      'core.pipeline.definition.get',
      'core.pipeline.definition.validate',
      'core.pipeline.definition.receipt.get',
      'core.pipeline.definition.metadata.read',
      'core.operation.get',
      'core.operation.list',
      'core.execution.status.get',
      'core.observability.audit.list',
      'core.observability.audit.transcript.get',
      'core.observability.usage.query',
      'core.observability.summary.get',
      'core.integration.get',
      'core.integration.list',
      'core.integration.resource.list',
      'core.integration.resource.get',
      'core.integration.githubCli.status.read',
      'core.pullRequest.get',
      'core.pullRequest.list',
      'core.pullRequest.mergeQueue.get',
      'core.pullRequest.referencePreview.scope',
      'core.pullRequest.referencePreview.origin',
      'core.pullRequest.referencePreview.read',
      'core.terminal.settings.get',
      'core.config.usageDataPolicy.get',
    ]);
    expect(
      CORE_QUERY_DEFINITIONS['core.pullRequest.mergeQueue.get'],
    ).toMatchObject({
      kind: 'query',
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.read'],
    });
    expect(
      CORE_INSTRUCTION_DEFINITIONS['core.pullRequest.merge'],
    ).toMatchObject({
      kind: 'instruction',
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.pullRequest.lifecycle.write'],
    });
    expect(Object.keys(WORKER_QUERY_DEFINITIONS)).toEqual([
      'worker.agent.provider.list',
      'worker.agent.provider.platform.get',
      'worker.agent.usageLimits.get',
      'worker.filesystem.roots.list',
      'worker.filesystem.directory.list',
      'worker.filesystem.file.read',
      'worker.filesystem.search',
      'worker.filesystem.link.resolve',
      'worker.git.branch.list',
      'worker.git.executable.get',
      'worker.git.remote.get',
      'worker.git.worktree.health.get',
      'worker.git.diff.get',
      'worker.script.execution.get',
      // CAN-6601: an orphaned run's group members, for a group Force stop.
      'worker.script.execution.groupMembers',
      'worker.script.execution.list',
      'worker.pipeline.execution.get',
      'worker.pipeline.execution.list',
      'worker.codeGraph.buildQueue.get',
      'worker.codeGraph.status.get',
      'worker.codeGraph.query',
      'worker.codeGraph.snapshot.export',
      'worker.codeGraph.languages.validate',
      'worker.operation.receipt.get',
    ]);
    expect(CANOPY_QUERY_DEFINITIONS).toEqual({
      ...CORE_QUERY_DEFINITIONS,
      ...WORKER_QUERY_DEFINITIONS,
    });

    for (const name of [
      'core.chat.transcript.page',
      'core.chat.transcript.search',
      'core.chat.toolOutput.read',
      'core.chat.content.read',
      'core.chat.transcript.blocks.page',
      'core.chat.visual.read',
      'core.chat.attachmentPreview.read',
    ] as const) {
      expect(CORE_QUERY_DEFINITIONS[name]).toMatchObject({
        kind: 'query',
        plane: 'core',
        domain: 'chat',
        version: 1,
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: ['core.chat.read'],
      });
    }
    expect(
      CORE_QUERY_DEFINITIONS['core.workspace.instructions.get'],
    ).toMatchObject({
      kind: 'query',
      plane: 'core',
      domain: 'workspace',
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.read'],
    });
    expect(
      CANOPY_INSTRUCTION_DEFINITIONS['core.workspace.instructions.update'],
    ).toMatchObject({
      kind: 'instruction',
      plane: 'core',
      domain: 'workspace',
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.write'],
    });
    for (const name of [
      'core.workspace.item.get',
      'core.workspace.item.list',
    ] as const) {
      expect(CORE_QUERY_DEFINITIONS[name]).toMatchObject({
        kind: 'query',
        plane: 'core',
        domain: 'workspace',
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: ['core.workspace.read'],
      });
    }
    for (const name of [
      'core.workspace.item.import',
      'core.workspace.item.upsert',
      'core.workspace.item.delete',
    ] as const) {
      expect(CANOPY_INSTRUCTION_DEFINITIONS[name]).toMatchObject({
        kind: 'instruction',
        plane: 'core',
        domain: 'workspace',
        placement: 'core-only',
        idempotency: 'keyed',
        requiredGrants: ['core.workspace.write'],
      });
    }
    for (const name of [
      'core.workspace.repoRules.scan',
      'core.workspace.repoRules.preview',
      'core.workspace.repoRules.status',
      'core.workspace.repoRules.check',
      'core.workspace.repoRules.compose',
      'core.workspace.repoRules.presence',
    ] as const) {
      expect(CORE_QUERY_DEFINITIONS[name]).toMatchObject({
        kind: 'query',
        plane: 'core',
        domain: 'workspace',
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: ['core.workspace.read'],
      });
    }
    // CAN-9912: compose takes identifiers only; the core resolves paths.
    const compose = CoreWorkspaceRepoRulesComposeParamsSchema;
    expect(
      compose.safeParse({ workspaceId: 'ws-1', worktreeId: 'wt-1' }).success,
    ).toBe(true);
    expect(
      compose.safeParse({
        workspaceId: 'ws-1',
        worktreeId: 'wt-1',
        selectedRepoId: 'repo-a',
      }).success,
    ).toBe(true);
    for (const params of [
      { workspaceId: 'ws-1' },
      { workspaceId: 'ws-1', worktreeId: 'wt-1', cwd: '/tmp/checkout' },
      { workspaceId: 'ws-1', worktreeId: 'wt-1', selectedRepoId: '../x' },
      {
        workspaceId: 'ws-1',
        worktreeId: 'wt-1',
        selectedRepoId: '__workspace_root__',
      },
    ])
      expect(compose.safeParse(params).success).toBe(false);
    // CAN-9912: presence takes a scan's identifiers and answers one boolean.
    expect(
      CoreWorkspaceRepoRulesPresenceParamsSchema.safeParse({
        workspaceId: 'ws-1',
        worktreeId: 'wt-1',
      }).success,
    ).toBe(true);
    expect(
      CoreWorkspaceRepoRulesPresenceParamsSchema.safeParse({
        workspaceId: 'ws-1',
        root: '/tmp/checkout',
      }).success,
    ).toBe(false);
    expect(
      CANOPY_INSTRUCTION_DEFINITIONS['core.workspace.repoRules.apply'],
    ).toMatchObject({
      kind: 'instruction',
      plane: 'core',
      domain: 'workspace',
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: ['core.workspace.write'],
    });
    for (const name of [
      'core.script.definition.list',
      'core.script.definition.get',
    ] as const) {
      expect(CORE_QUERY_DEFINITIONS[name]).toMatchObject({
        kind: 'query',
        plane: 'core',
        domain: 'script',
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: ['core.script.read'],
      });
    }
    for (const name of [
      'core.script.definition.upsert',
      'core.script.definition.delete',
    ] as const) {
      expect(CANOPY_INSTRUCTION_DEFINITIONS[name]).toMatchObject({
        kind: 'instruction',
        plane: 'core',
        domain: 'script',
        placement: 'core-only',
        idempotency: 'keyed',
        requiredGrants: ['core.script.write'],
      });
    }

    for (const name of [
      'core.workspace.sharedMultiRepo.prepare',
      'core.workspace.sharedMultiRepo.getCreation',
      'core.workspace.sharedMultiRepo.listCreations',
    ] as const) {
      expect(CORE_QUERY_DEFINITIONS[name]).toMatchObject({
        kind: 'query',
        plane: 'core',
        domain: 'workspace',
        version: 1,
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: ['core.workspace.read'],
      });
    }

    expect(
      CANOPY_INSTRUCTION_DEFINITIONS['core.workspace.sharedMultiRepo.create'],
    ).toMatchObject({
      kind: 'instruction',
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.write'],
    });

    // The receipt lookup declares no grant of its own: its handler requires
    // every grant of the instruction it looks up (CAN-4733), and it answers
    // from the worker that holds the receipts.
    expect(
      WORKER_QUERY_DEFINITIONS['worker.operation.receipt.get'],
    ).toMatchObject({
      kind: 'query',
      plane: 'worker',
      domain: 'operation',
      version: 1,
      placement: 'worker-only',
      idempotency: 'inherent',
      requiredGrants: [],
    });

    // The seal is a write: an instruction with no grant of its own, whose
    // handler requires the sealed instruction's grants and refuses one gated
    // only by read grants (CAN-4733).
    expect(
      WORKER_INSTRUCTION_DEFINITIONS['worker.operation.receipt.seal'],
    ).toMatchObject({
      kind: 'instruction',
      plane: 'worker',
      domain: 'operation',
      version: 1,
      placement: 'worker-only',
      idempotency: 'inherent',
      requiredGrants: [],
    });

    for (const [name, definition] of Object.entries(WORKER_QUERY_DEFINITIONS)) {
      if (name === 'worker.operation.receipt.get') continue;
      const domain = name.split('.')[1];
      expect(definition).toMatchObject({
        kind: 'query',
        plane: 'worker',
        domain,
        version: 1,
        placement: 'target-selectable',
        idempotency: 'inherent',
        requiredGrants: [
          name === 'worker.agent.usageLimits.get'
            ? 'worker.agent.usage.read'
            : `worker.${domain}.read`,
        ],
      });
    }
  });

  it('strictly validates requests at every nesting level', () => {
    expect(
      WorkerFilesystemRootsListParamsSchema.parse({
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
      }),
    ).toEqual({
      scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
    });
    expect(
      WorkerFilesystemRootsListParamsSchema.parse({
        scope: {
          authorityId: 'primary-authority',
          targetId: 'worker-target',
        },
      }),
    ).toEqual({
      scope: {
        authorityId: 'primary-authority',
        targetId: 'worker-target',
      },
    });

    const invalidRootsRequests = [
      {
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
        principalId: 'spoofed',
      },
      { scope: { unexpectedScopeId: 'spoofed' } },
      {
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
        grants: ['worker.filesystem.read'],
      },
      {
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
        placement: 'worker-only',
      },
    ];
    for (const request of invalidRootsRequests) {
      expect(
        WorkerFilesystemRootsListParamsSchema.safeParse(request).success,
      ).toBe(false);
    }

    expect(
      WorkerFilesystemDirectoryListParamsSchema.safeParse({
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
        fileRootId: 'workspace-root',
        relativePath: '',
        clientInstanceId: 'spoofed',
      }).success,
    ).toBe(false);
    expect(
      WorkerFilesystemDirectoryListParamsSchema.safeParse({
        scope: {},
        fileRootId: 'r'.repeat(513),
        relativePath: '',
      }).success,
    ).toBe(false);
    expect(
      WorkerFilesystemRootsListResultSchema.safeParse({
        roots: [
          {
            fileRootId: 'r'.repeat(513),
            name: 'Repository',
            kind: 'git-repo',
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      WorkerFilesystemDirectoryListParamsSchema.parse({
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
        fileRootId: 'workspace-root',
        relativePath: '',
      }),
    ).toEqual({
      scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
      fileRootId: 'workspace-root',
      relativePath: '',
    });
    expect(
      WorkerFilesystemDirectoryListParamsSchema.safeParse({
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
        fileRootId: 'workspace-root',
        relativePath: '',
        hostPath: '/spoofed/target',
      }).success,
    ).toBe(false);
  });

  it('bounds optional catalog revisions on both filesystem queries', () => {
    for (const name of [
      'worker.filesystem.roots.list',
      'worker.filesystem.directory.list',
    ] as const) {
      const definition = CANOPY_QUERY_DEFINITIONS[name];
      const params = {
        scope: {},
        ...(name.includes('directory')
          ? { fileRootId: 'repo', relativePath: '' }
          : {}),
      };
      const result = name.includes('directory')
        ? { entries: [] }
        : { roots: [] };
      expect(definition.params.safeParse(params).success).toBe(true);
      expect(definition.result.safeParse(result).success).toBe(true);
      for (const revision of ['', 'a'.repeat(129), 7, null]) {
        expect(
          definition.params.safeParse({ ...params, catalogRevision: revision })
            .success,
        ).toBe(false);
        expect(
          definition.result.safeParse({ ...result, catalogRevision: revision })
            .success,
        ).toBe(false);
      }
      expect(
        definition.params.safeParse({
          ...params,
          catalogRevision: 'a'.repeat(128),
        }).success,
      ).toBe(true);
      expect(
        definition.params.safeParse({
          ...params,
          catalogRevision: 'r',
          unexpected: true,
        }).success,
      ).toBe(false);
    }
  });

  it('registers core.cost DTOs as closed contracts with only the read grant', () => {
    expect(Object.keys(COST_QUERY_DEFINITIONS).sort()).toEqual([
      'core.cost.chat.get',
      'core.cost.pipelineRun.get',
      'core.cost.scope.get',
    ]);
    expect(Object.keys(COST_INSTRUCTION_DEFINITIONS)).toEqual([
      'core.cost.index.refresh',
    ]);
    const request: CanopyQueryParams<'core.cost.scope.get'> = {
      scope: { kind: 'entry', projectId: 'project', worktreeId: 'entry' },
    };
    expect(CostScopeRequestSchema.parse(request)).toEqual(request);
    expect(
      CostScopeRequestSchema.safeParse({ ...request, untrusted: true }).success,
    ).toBe(false);
    expect(
      CostScopeRequestSchema.safeParse({
        scope: {
          kind: 'entry',
          projectId: 'project',
          worktreeId: 'entry',
          hostPath: '/not-a-DTO-field',
        },
      }).success,
    ).toBe(false);
    expect(
      CostRefreshRequestSchema.safeParse({
        scope: { kind: 'retained', projectId: 'project', containerId: 'c1' },
        trigger: 'manual',
      }).success,
    ).toBe(true);

    const totals = {
      usd: 0,
      bySource: {
        chat: 0,
        pipeline: 0,
        subagents: 0,
        delegations: 0,
        background: 0,
      },
      byBilling: {
        subscription: 0,
        ai_credits: 0,
        account_proxy: 0,
        api_key: 0,
        org_gateway: 0,
        local: 0,
        unknown: 0,
      },
      tokens: {
        input: 0,
        output: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningOutputTokens: 0,
      },
      notPricedCount: 0,
      hasEstimate: false,
    };
    const scopePayload = {
      scope: request.scope,
      updatedAt: null,
      building: false,
      retentionDays: 7,
      totals,
      chats: [],
      pipelineRuns: [],
      hasCodexEstimate: false,
    };
    const scopeResult: CanopyQueryResult<'core.cost.scope.get'> = scopePayload;
    expect(CostScopeGetResultSchema.parse(scopeResult)).toEqual(scopeResult);
    expect(
      CostScopeGetResultSchema.safeParse({
        ...scopePayload,
        futureField: true,
      }).success,
    ).toBe(false);
    expect(
      CostScopeGetResultSchema.safeParse({
        status: 'ok',
        value: scopePayload,
      }).success,
    ).toBe(false);
    // A chat the account proxy served names its accounts (CAN-4021).
    const proxyAccount = {
      accountKey: 'proxy:conn-1:a1f3c2d4a1f3c2d4',
      label: 'sam@example.com',
      provider: 'claude',
      turnShare: 1.5,
      requestCount: 4,
      usd: 0.25,
      notPricedCount: 0,
    };
    const proxyScope = {
      ...scopePayload,
      chats: [
        {
          chatId: 'chat-1',
          label: 'Chat',
          state: 'open',
          totals,
          turnCount: 2,
          lastActivityAt: '2026-10-08T12:00:00.000Z',
          running: false,
          models: [],
          proxyAccounts: [proxyAccount],
        },
      ],
    };
    expect(CostScopeGetResultSchema.parse(proxyScope)).toEqual(proxyScope);
    expect(
      CostScopeGetResultSchema.safeParse({
        ...proxyScope,
        chats: [
          {
            ...proxyScope.chats[0],
            proxyAccounts: [{ ...proxyAccount, email: 'sam@example.com' }],
          },
        ],
      }).success,
    ).toBe(false);

    for (const definition of Object.values(COST_QUERY_DEFINITIONS)) {
      expect(definition).toMatchObject({
        plane: 'core',
        domain: 'cost',
        version: 1,
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: [COST_GRANTS.read],
      });
      expect(definition.requiredGrants).toEqual(['core.cost.read']);
    }
    const refresh = COST_INSTRUCTION_DEFINITIONS['core.cost.index.refresh'];
    expect(refresh).toMatchObject({
      plane: 'core',
      domain: 'cost',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [COST_GRANTS.read],
    });
    expect(
      refresh.params.safeParse({
        scope: { kind: 'entry', projectId: 'project', worktreeId: 'worktree' },
        trigger: 'manual',
      }).success,
    ).toBe(false);
    expect(
      CostIndexRefreshParamsSchema.safeParse({
        scope: { kind: 'entry', projectId: 'project', worktreeId: 'worktree' },
        trigger: 'manual',
        _meta: { idempotencyKey: 'cost-refresh-1' },
      }).success,
    ).toBe(true);
    expect(refresh.requiredGrants).toEqual(['core.cost.read']);
    expect(Object.keys(CORE_INSTRUCTION_DEFINITIONS)).toContain(
      'core.cost.index.refresh',
    );
  });

  it('keeps a root mountPath only when it is workspace-relative', () => {
    const root = { fileRootId: 'repo-1', name: 'repo', kind: 'git-repo' };
    for (const mountPath of ['', 'repos/repo-1', 'sibling']) {
      expect(
        WorkerFilesystemRootsListResultSchema.parse({
          roots: [{ ...root, mountPath }],
        }).roots[0],
      ).toEqual({ ...root, mountPath });
    }
    // Missing means no translation: the root's paths are the workspace's.
    expect(
      WorkerFilesystemRootsListResultSchema.parse({ roots: [root] }).roots[0],
    ).not.toHaveProperty('mountPath');
    for (const mountPath of [
      '/vercel/sandbox/repos/repo-1',
      '../outside',
      'repos/../..',
      'repos/./repo-1',
      'repos//repo-1',
      'repos/repo-1/',
      'C:\\repo',
      7,
    ]) {
      expect(
        WorkerFilesystemRootsListResultSchema.safeParse({
          roots: [{ ...root, mountPath }],
        }).success,
      ).toBe(false);
    }
  });

  it('retains additive fields at the result and row levels', () => {
    expect(
      WorkerFilesystemRootsListResultSchema.parse({
        roots: [
          {
            fileRootId: 'repo-1',
            name: 'repo',
            kind: 'git-repo',
            hostPath: '/must-not-cross-the-portable-boundary',
            futureRootField: { supported: true },
          },
        ],
        nextRootCursor: 'cursor',
      }),
    ).toEqual({
      roots: [
        {
          fileRootId: 'repo-1',
          name: 'repo',
          kind: 'git-repo',
          futureRootField: { supported: true },
        },
      ],
      nextRootCursor: 'cursor',
    });

    expect(
      WorkerFilesystemDirectoryListResultSchema.parse({
        entries: [
          {
            name: 'index.ts',
            relativePath: 'src/index.ts',
            hostPath: '/must-not-cross-the-portable-boundary/index.ts',
            kind: 'file',
            isIgnored: false,
            isIndexExcluded: false,
            isSymlink: false,
            hasChildren: false,
            futureEntryField: 1,
          },
        ],
        snapshotVersion: 2,
      }),
    ).toMatchObject({
      entries: [{ futureEntryField: 1 }],
      snapshotVersion: 2,
    });
    expect(
      WorkerFilesystemDirectoryListResultSchema.parse({
        entries: [
          {
            name: 'index.ts',
            relativePath: 'src/index.ts',
            hostPath: '/must-not-cross-the-portable-boundary/index.ts',
            kind: 'file',
            isIgnored: false,
            isIndexExcluded: false,
            isSymlink: false,
            hasChildren: false,
          },
        ],
      }).entries[0],
    ).not.toHaveProperty('hostPath');
  });

  it('rejects non-JSON-safe additive filesystem result fields', () => {
    const root = {
      fileRootId: 'repo-1',
      name: 'repo',
      kind: 'git-repo',
    } as const;
    const entry = {
      name: 'index.ts',
      relativePath: 'src/index.ts',
      kind: 'file',
      isIgnored: false,
      isIndexExcluded: false,
      isSymlink: false,
      hasChildren: false,
    } as const;

    expect(
      WorkerFilesystemRootsListResultSchema.safeParse({
        roots: [{ ...root, futureRootField: new Date() }],
      }).success,
    ).toBe(false);
    expect(
      WorkerFilesystemRootsListResultSchema.safeParse({
        roots: [root],
        futureResultField: new Map(),
      }).success,
    ).toBe(false);
    expect(
      WorkerFilesystemDirectoryListResultSchema.safeParse({
        entries: [{ ...entry, futureEntryField: new Error('nope') }],
      }).success,
    ).toBe(false);
    expect(
      WorkerFilesystemDirectoryListResultSchema.safeParse({
        entries: [entry],
        futureResultField: () => undefined,
      }).success,
    ).toBe(false);
  });

  it('validates additive fields without capping normal directory listings', () => {
    const entries = Array.from({ length: 300 }, (_, index) => ({
      name: `file-${index}.ts`,
      relativePath: `src/file-${index}.ts`,
      kind: 'file' as const,
      isIgnored: false,
      isIndexExcluded: false,
      isSymlink: false,
      hasChildren: false,
      futureEntryField: { sequence: index },
    }));

    const result = WorkerFilesystemDirectoryListResultSchema.parse({
      entries,
      futureResultField: { snapshotVersion: 2 },
    });
    expect(result.entries).toHaveLength(300);
    expect(result.entries[299]).toMatchObject({
      relativePath: 'src/file-299.ts',
    });
    expect(result.futureResultField).toEqual({ snapshotVersion: 2 });
  });

  it('enforces registry name, metadata, grant, placement, and uniqueness invariants', () => {
    const invalidRegistries = [
      ['core.filesystem.read', compileTimeDefinition],
      ['worker.session.read', compileTimeDefinition],
      [
        'worker.filesystem.read',
        withRuntimeProperty(compileTimeDefinition, 'requiredGrants', [
          'core.filesystem.read',
        ]),
      ],
      [
        'worker.filesystem.read',
        withRuntimeProperty(compileTimeDefinition, 'placement', 'core-only'),
      ],
      ['worker.worker.filesystem.read', compileTimeDefinition],
    ] as const;

    for (const [name, invalidDefinition] of invalidRegistries) {
      expect(() =>
        defineCanopyQueryRegistry('worker', {
          ...runtimeQueryRegistry(name, invalidDefinition),
        }),
      ).toThrow();
    }

    const first = defineCanopyQueryRegistry('worker', {
      'worker.filesystem.read': compileTimeDefinition,
    });
    const duplicate = { ...first };
    expect(() => composeCanopyQueryRegistries(first, duplicate)).toThrow(
      /duplicate/i,
    );
  });
});

describe('worker.agent.subagent.run portable launch and subagent events (CAN-9114)', () => {
  const launch = {
    format: 'canopy.agent-subagent-launch.v1',
    cwdRootId: 'root-1',
    repoId: null,
    surface: 'worktree-chat',
    executionHarness: WORKER_AGENT_HARNESSES[0],
    delegation: {
      delegationId: 'delegation-1',
      runGeneration: 1,
      launchKey: 'launch-1',
      depth: 0,
      parentTurnId: 'message-1',
      parentDelegationId: null,
      parentRunGeneration: null,
      toolCallId: 'call-1',
    },
    task: {
      description: 'Check the failing tests',
      name: null,
      executionMode: 'background',
      contextPolicy: 'task_only',
      isolation: 'shared_worktree',
      writePaths: ['src/a.ts', 'docs'],
      allowNestedDelegation: false,
    },
    model: {
      selectedModelId: 'model-a',
      runtimeModelId: 'model-a',
      thinkingLevel: null,
      fastMode: null,
    },
    route: {
      routeId: 'route-1',
      runnerRegistrationId: 'registration-1',
      runtimeKind: 'local',
      runtimeVersion: '1',
      adapterVersion: '1',
      assignmentRevision: 'assignment-1',
      policyRevision: 'policy-1',
      capabilitySnapshotHash: 'snapshot-1',
      capabilityGeneration: 0,
    },
    agent: {
      artifactId: 'artifact-1',
      formatVersion: 2,
      manifestHash: 'manifest-1',
    },
    approval: { mode: 'auto', policyRevision: 2, admissionId: 'admission-1' },
    session: { providerSessionId: null },
    executionContext: null,
    billing: { routes: [{ kind: 'ai_credits', routeId: 'billing-1' }] },
    effectivePermission: 'read-only',
    prompt: { blocks: [{ type: 'text', text: 'Run the tests and report.' }] },
  };
  const parses = (value: unknown): boolean =>
    WorkerAgentSubagentLaunchSchema.safeParse(value).success;
  const without = (record: object, key: string): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(record).filter(([member]) => member !== key),
    );
  const params = {
    subagentRunId: 'subagent-run-1',
    delegationId: 'delegation-1',
    runGeneration: 1,
    harnessId: 'local-harness',
    scope: { workspaceId: 'w', worktreeId: 't', chatId: 'c' },
  };

  it('parses a full launch, unset members as null, and params with or without it', () => {
    expect(parses(launch)).toBe(true);
    expect(WorkerAgentSubagentRunParamsSchema.safeParse(params).success).toBe(
      true,
    );
    expect(
      WorkerAgentSubagentRunParamsSchema.safeParse({
        ...params,
        materializationId: null,
        launch,
      }).success,
    ).toBe(true);
    expect(
      parses({ ...launch, model: without(launch.model, 'fastMode') }),
    ).toBe(false);
  });

  it("names the run's own delegation id and generation, which start at 1", () => {
    const runParams = (value: object): boolean =>
      WorkerAgentSubagentRunParamsSchema.safeParse(value).success;
    expect(
      runParams({
        ...params,
        launch: {
          ...launch,
          delegation: { ...launch.delegation, delegationId: 'delegation-2' },
        },
      }),
    ).toBe(false);
    expect(
      runParams({
        ...params,
        launch: {
          ...launch,
          delegation: { ...launch.delegation, runGeneration: 2 },
        },
      }),
    ).toBe(false);
    expect(runParams({ ...params, runGeneration: 0 })).toBe(false);
  });

  it('refuses write paths that start at home or carry a control character', () => {
    for (const writePath of ['~/notes', '~', 'a\u0001b', 'a\tb', 'a\u007fb']) {
      expect(
        parses({
          ...launch,
          task: { ...launch.task, writePaths: [writePath] },
        }),
      ).toBe(false);
    }
  });

  it('is data only: it survives structuredClone, and a function-valued member fails', () => {
    expect(parses(structuredClone(launch))).toBe(true);
    expect(
      parses({
        ...launch,
        approval: { ...launch.approval, admissionId: () => 'admission-1' },
      }),
    ).toBe(false);
  });

  it('refuses host paths, keys, locators and inline approval rules', () => {
    expect(parses({ ...launch, cwd: '/Users/someone/repo' })).toBe(false);
    for (const writePath of [
      '/etc/passwd',
      'C:/x',
      'a/../../b',
      'a\\b',
      '..',
    ]) {
      expect(
        parses({
          ...launch,
          task: { ...launch.task, writePaths: [writePath] },
        }),
      ).toBe(false);
    }
    expect(
      parses({ ...launch, agent: { ...launch.agent, artifactId: '/a/b' } }),
    ).toBe(false);
    expect(
      parses({ ...launch, agent: { ...launch.agent, path: '/a/b' } }),
    ).toBe(false);
    expect(parses({ ...launch, agent: null })).toBe(true);
    expect(
      parses({
        ...launch,
        route: { ...launch.route, authAccountKey: 'account-key' },
      }),
    ).toBe(false);
    expect(
      parses({
        ...launch,
        billing: { routes: [{ kind: 'ai_credits', routeId: 'b', url: 'x' }] },
      }),
    ).toBe(false);
    expect(
      parses({ ...launch, approval: { ...launch.approval, rules: [] } }),
    ).toBe(false);
    expect(
      parses({ ...launch, approval: without(launch.approval, 'mode') }),
    ).toBe(false);
    expect(parses({ ...launch, effectivePermission: 'write' })).toBe(false);
  });

  it('crosses capabilities only as materializationId, never beside the Agent', () => {
    const capability = {
      artifactId: 'artifact-2',
      formatVersion: 3,
      manifestHash: 'manifest-2',
    };
    expect(parses({ ...launch, capabilityOverlay: capability })).toBe(false);
    expect(
      parses({
        ...launch,
        agent: { ...launch.agent, capabilities: ['plugin-a'] },
      }),
    ).toBe(false);
    expect(
      parses({ ...launch, agent: { ...launch.agent, formatVersion: 3 } }),
    ).toBe(false);
  });

  it('names a delegated parent exactly when the lineage is nested', () => {
    expect(
      parses({ ...launch, delegation: { ...launch.delegation, depth: 1 } }),
    ).toBe(false);
    expect(
      parses({
        ...launch,
        delegation: {
          ...launch.delegation,
          parentDelegationId: 'parent-1',
          parentRunGeneration: 2,
        },
      }),
    ).toBe(false);
    expect(
      parses({
        ...launch,
        delegation: {
          ...launch.delegation,
          depth: 1,
          parentTurnId: null,
          parentDelegationId: 'parent-1',
          parentRunGeneration: 2,
        },
      }),
    ).toBe(true);
    const nested = (depth: number): boolean =>
      parses({
        ...launch,
        delegation: {
          ...launch.delegation,
          depth,
          parentTurnId: null,
          parentDelegationId: 'parent-1',
          parentRunGeneration: 2,
        },
      });
    expect(nested(9)).toBe(true);
    expect(nested(10)).toBe(false);
  });

  it('streams delegation events with bounded opaque payloads', () => {
    expect(Object.keys(WORKER_AGENT_RUN_STREAM_DEFINITIONS).sort()).toEqual([
      'worker.agent.subagent.events',
      'worker.agent.turn.events',
    ]);
    expect(
      WorkerAgentSubagentEventsParamsSchema.safeParse({
        subagentRunId: 'subagent-run-1',
        cursor: null,
      }).success,
    ).toBe(true);
    expect(
      WorkerAgentSubagentEventsParamsSchema.safeParse({
        subagentRunId: 'subagent-run-1',
        turnRunId: 'turn-run-1',
      }).success,
    ).toBe(false);
    const event = {
      subagentRunId: 'subagent-run-1',
      sequence: 0,
      kind: 'delegation',
      format: 'canopy.delegation-event.v1',
      payload: { event: { type: 'started' } },
    };
    expect(WorkerAgentSubagentEventSchema.safeParse(event).success).toBe(true);
    expect(
      WorkerAgentSubagentEventSchema.safeParse({
        ...event,
        payload: { text: 'x'.repeat(1_048_577) },
      }).success,
    ).toBe(false);
    expect(
      WorkerAgentSubagentEventSchema.safeParse({
        subagentRunId: 'subagent-run-1',
        sequence: 1,
        kind: 'terminal',
        outcome: 'completed',
      }).success,
    ).toBe(true);
  });
});

describe('common request and error contracts', () => {
  // CAN-9905 LG-3a: main forwards each core.ledger.* query to core-daemon
  // with its caller binding in `_meta`, so a Ledger query's size-limited
  // (preprocessed) params must still admit request metadata.
  it('admits request metadata on every Ledger query envelope', () => {
    const ledgerQueries = Object.keys(CANOPY_QUERY_DEFINITIONS).filter((name) =>
      name.startsWith('core.ledger.'),
    );
    expect(ledgerQueries).toContain('core.ledger.entries.search');
    const request = (
      name: string,
      _meta: Record<string, unknown>,
    ): Record<string, unknown> => ({
      jsonrpc: '2.0',
      id: 0,
      method: name,
      params: { _meta },
    });
    for (const name of ledgerQueries) {
      const envelopes = composeCanopyOperationEnvelopes(
        name,
        CANOPY_QUERY_DEFINITIONS[name as CanopyQueryName],
      );
      const parsed = envelopes.request.safeParse(
        request(name, { ledgerCallerBinding: '{"binding":{}}' }),
      );
      const metaRefused = parsed.success
        ? false
        : parsed.error.issues.some(
            (issue) =>
              issue.code === 'unrecognized_keys' &&
              issue.keys.includes('_meta'),
          );
      expect({ name, metaRefused }).toEqual({ name, metaRefused: false });
    }
    const search = composeCanopyOperationEnvelopes(
      'core.ledger.entries.search',
      CANOPY_QUERY_DEFINITIONS['core.ledger.entries.search'],
    );
    expect(
      search.request.safeParse(
        request('core.ledger.entries.search', {
          ledgerCallerBinding: '{"binding":{}}',
        }),
      ).success,
    ).toBe(true);
    expect(
      search.request.safeParse(
        request('core.ledger.entries.search', { requestId: 'nope' }),
      ).success,
    ).toBe(false);
  });

  it('keeps trusted caller data separate and strict', () => {
    const caller = {
      principalId: 'principal',
      clientInstanceId: 'desktop:1',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['worker.filesystem.read'],
    };
    expect(CanopyCallerDescriptorSchema.parse(caller)).toEqual(caller);
    expect(
      CanopyCallerDescriptorSchema.safeParse({ ...caller, placement: 'worker' })
        .success,
    ).toBe(false);

    const metadata = {
      idempotencyKey: 'request-key',
      deadlineAt: '2026-08-21T15:00:00.000Z',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00',
      tracestate: 'vendor=value',
    };
    expect(CanopyRequestMetadataSchema.parse(metadata)).toEqual(metadata);
    expect(
      CanopyRequestMetadataSchema.safeParse({ ...metadata, requestId: 'nope' })
        .success,
    ).toBe(false);

    // CAN-4733: the report-only dispatch tag is host-reserved metadata that
    // only instructions carry; queries and streams refuse it.
    expect(CANOPY_HOST_RESERVED_METADATA).toEqual([
      'dispatchId',
      'hookExecutionContext',
      'repositorySelectionPath',
      'temporaryRepositorySelection',
      'pluginDefaultsPreimage',
      'expectedCloudAccountId',
      'ledgerCallerBinding',
      'sourceChangeSelection',
      'archivePublication',
    ]);
    expect(
      CanopyRequestMetadataSchema.safeParse({ dispatchId: 'tag' }).success,
    ).toBe(true);
    expect(
      CanopyUnkeyedInstructionRequestMetadataSchema.safeParse({
        dispatchId: 'tag',
      }).success,
    ).toBe(true);
    expect(
      CanopyQueryRequestMetadataSchema.safeParse({ dispatchId: 'tag' }).success,
    ).toBe(false);
    // CAN-4413: the hook execution context a desktop peer sends with a hook
    // save is host-reserved the same way: a string or null on instructions.
    for (const hookExecutionContext of ['personal', null])
      expect(
        CanopyRequestMetadataSchema.safeParse({ hookExecutionContext }).success,
      ).toBe(true);
    for (const hookExecutionContext of ['', 'x'.repeat(513), 42])
      expect(
        CanopyRequestMetadataSchema.safeParse({ hookExecutionContext }).success,
      ).toBe(false);
    expect(
      CanopyQueryRequestMetadataSchema.safeParse({
        hookExecutionContext: 'personal',
      }).success,
    ).toBe(false);
    // CAN-9912: the repository selection path a desktop peer sends with
    // core.workspace.repository.add is host-reserved on instructions only.
    expect(
      CanopyRequestMetadataSchema.safeParse({
        repositorySelectionPath: '/repos/demo',
      }).success,
    ).toBe(true);
    for (const repositorySelectionPath of ['', 'x'.repeat(4097), 42, null])
      expect(
        CanopyRequestMetadataSchema.safeParse({ repositorySelectionPath })
          .success,
      ).toBe(false);
    expect(
      CanopyQueryRequestMetadataSchema.safeParse({
        repositorySelectionPath: '/repos/demo',
      }).success,
    ).toBe(false);
    const temporaryRepositorySelection = {
      grantId: '4a058c41-6e62-4887-96f6-c9ba897139f3',
      proposedId: 'temp',
      repos: [{ name: 'Repo', path: '/repos/demo' }],
    };
    expect(
      CanopyRequestMetadataSchema.safeParse({ temporaryRepositorySelection })
        .success,
    ).toBe(true);
    expect(
      CanopyQueryRequestMetadataSchema.safeParse({
        temporaryRepositorySelection,
      }).success,
    ).toBe(false);
    for (const repos of [
      [],
      Array(201).fill(temporaryRepositorySelection.repos[0]),
      [{ name: 'Repo', path: 'x'.repeat(4097) }],
    ])
      expect(
        CanopyRequestMetadataSchema.safeParse({
          temporaryRepositorySelection: {
            ...temporaryRepositorySelection,
            repos,
          },
        }).success,
      ).toBe(false);

    // CAN-9912: only host-prepared instructions may carry a manifest preimage.
    const pluginDefaultsPreimage = 'abcdef0123456789'.repeat(4);
    expect(
      CanopyRequestMetadataSchema.safeParse({ pluginDefaultsPreimage }).success,
    ).toBe(true);
    expect(
      CanopyUnkeyedInstructionRequestMetadataSchema.safeParse({
        pluginDefaultsPreimage,
      }).success,
    ).toBe(true);
    for (const invalidPreimage of [
      '',
      'a'.repeat(63),
      'a'.repeat(65),
      'G'.repeat(64),
      42,
      null,
    ])
      expect(
        CanopyRequestMetadataSchema.safeParse({
          pluginDefaultsPreimage: invalidPreimage,
        }).success,
      ).toBe(false);
    expect(
      CanopyQueryRequestMetadataSchema.safeParse({ pluginDefaultsPreimage })
        .success,
    ).toBe(false);
    // CAN-9911: main's expected cloud account binds daemon cloud calls on
    // reads and instructions alike; it is a bounded, non-empty string.
    for (const schema of [
      CanopyRequestMetadataSchema,
      CanopyUnkeyedInstructionRequestMetadataSchema,
      CanopyQueryRequestMetadataSchema,
    ]) {
      expect(
        schema.safeParse({ expectedCloudAccountId: 'account-1' }).success,
      ).toBe(true);
      for (const invalid of ['', 'x'.repeat(257), 42, null])
        expect(
          schema.safeParse({ expectedCloudAccountId: invalid }).success,
        ).toBe(false);
    }
  });

  it('bounds an initialize allowlist by CANOPY_ALLOWLIST_MAX_NAMES, past the old 1024 (CAN-6995)', () => {
    expect(CANOPY_ALLOWLIST_MAX_NAMES).toBe(8192);
    const operations =
      CoreRuntimeInitializeResultSchema.shape.capabilities.shape.operations;
    const names = (count: number): string[] =>
      Array.from({ length: count }, (_, i) => `core.capCheck.op${i}`);
    for (const count of [1035, CANOPY_ALLOWLIST_MAX_NAMES]) {
      const parsed = operations.safeParse(names(count));
      expect(parsed.success).toBe(true);
      expect(parsed.data).toHaveLength(count);
    }
    expect(
      operations.safeParse(names(CANOPY_ALLOWLIST_MAX_NAMES + 1)).success,
    ).toBe(false);
  });

  it('bounds caller grants by CANOPY_CALLER_MAX_GRANTS, past the old 256 (CAN-9907)', () => {
    expect(CANOPY_CALLER_MAX_GRANTS).toBe(1024);
    const caller = (count: number): Record<string, unknown> => ({
      principalId: 'local-user',
      clientInstanceId: 'desktop:1',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: Array.from(
        { length: count },
        (_, i) => `core.capCheck.grant${i}`,
      ),
    });
    for (const count of [257, CANOPY_CALLER_MAX_GRANTS]) {
      const parsed = CanopyCallerDescriptorSchema.safeParse(caller(count));
      expect(parsed.success).toBe(true);
      expect(new Set(parsed.data?.grants).size).toBe(count);
    }
    expect(
      CanopyCallerDescriptorSchema.safeParse(
        caller(CANOPY_CALLER_MAX_GRANTS + 1),
      ).success,
    ).toBe(false);
  });

  it('carries a host-set dispatch tag principal only as a bounded optional field (CAN-7201)', () => {
    const caller = {
      principalId: 'local-user',
      clientInstanceId: 'desktop:1',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: [],
    };
    expect(CanopyCallerDescriptorSchema.parse(caller)).toEqual(caller);
    const tagged = { ...caller, dispatchTagPrincipal: 'local-desktop' };
    expect(CanopyCallerDescriptorSchema.parse(tagged)).toEqual(tagged);
    for (const dispatchTagPrincipal of ['', 'x'.repeat(10_000), 42, null])
      expect(
        CanopyCallerDescriptorSchema.safeParse({
          ...caller,
          dispatchTagPrincipal,
        }).success,
      ).toBe(false);
    expect(
      CanopyRequestMetadataSchema.safeParse({
        dispatchTagPrincipal: 'local-desktop',
      }).success,
    ).toBe(false);
  });

  it('round-trips stable errors and rejects non-JSON details', () => {
    const payload = {
      kind: 'permission_denied',
      message: 'The caller does not have the required grant.',
      code: 'worker.filesystem.grantMissing',
      details: {
        operation: 'worker.filesystem.directory.list',
        requiredGrants: ['worker.filesystem.read'],
      },
      retry: { kind: 'after_refresh', resource: 'caller-grants', delayMs: 10 },
    };
    const parsed = CanopyErrorPayloadSchema.parse(payload);
    expect(
      CanopyErrorPayloadSchema.parse(JSON.parse(JSON.stringify(parsed))),
    ).toEqual(payload);

    for (const details of [
      new Date(),
      new Error('nope'),
      new Map([['key', 'value']]),
      new Set(['value']),
      1n,
      (): undefined => undefined,
    ]) {
      expect(
        CanopyErrorPayloadSchema.safeParse({
          kind: 'internal',
          message: 'Failure',
          details,
          retry: { kind: 'never' },
        }).success,
      ).toBe(false);
    }

    expect(
      CanopyErrorPayloadSchema.safeParse({
        kind: 'internal',
        message: 'Failure',
        details: { oversized: 'x'.repeat(32_769) },
        retry: { kind: 'never' },
      }).success,
    ).toBe(false);
  });

  it('registers core queries, chat instructions and events, and aliases command to instruction', () => {
    expect(Object.keys(CORE_QUERY_DEFINITIONS).sort()).toEqual([
      'core.annotation.document.get',
      'core.annotation.thread.get',
      'core.annotation.thread.list',
      'core.bots.archive.progress',
      'core.bots.get',
      'core.bots.heldTasks.list',
      'core.bots.list',
      'core.bots.monitors.list',
      'core.bots.proposals.get',
      'core.bots.settings.get',
      'core.bots.share.inspectImport',
      'core.bots.sharedUpdates.check',
      'core.bots.sharedUpdates.review',
      'core.bots.triggers.get',
      'core.chat.archive.get',
      'core.chat.archives.list',
      'core.chat.attachmentPreview.bytes',
      'core.chat.attachmentPreview.read',
      'core.chat.content.read',
      'core.chat.directory.list',
      'core.chat.history.list',
      'core.chat.list',
      'core.chat.locate',
      'core.chat.queue.snapshot.get',
      'core.chat.send.receipt',
      'core.chat.session.contextUsage.get',
      'core.chat.sessions.active.list',
      'core.chat.snapshot.get',
      'core.chat.toolOutput.read',
      'core.chat.transcript.blocks.page',
      'core.chat.transcript.page',
      'core.chat.transcript.search',
      'core.chat.transfer.list',
      'core.chat.transientRetry.snapshot.get',
      'core.chat.visual.read',
      'core.config.usageDataPolicy.get',
      'core.cost.chat.get',
      'core.cost.pipelineRun.get',
      'core.cost.scope.get',
      'core.dictation.model.status.get',
      'core.execution.status.get',
      'core.initiatedWork.source.get',
      'core.initiatedWork.source.list',
      'core.integration.get',
      'core.integration.githubCli.status.read',
      'core.integration.list',
      'core.integration.resource.get',
      'core.integration.resource.list',
      'core.ledger.changes.list',
      'core.ledger.entries.search',
      'core.ledger.entry.get',
      'core.ledger.owners.list',
      'core.ledger.rollups.list',
      'core.ledger.workSummary.get',
      'core.observability.audit.list',
      'core.observability.audit.transcript.get',
      'core.observability.summary.get',
      'core.observability.usage.query',
      'core.operation.get',
      'core.operation.list',
      'core.pipeline.definition.get',
      'core.pipeline.definition.list',
      'core.pipeline.definition.metadata.read',
      'core.pipeline.definition.receipt.get',
      'core.pipeline.definition.validate',
      'core.pullRequest.get',
      'core.pullRequest.list',
      'core.pullRequest.mergeQueue.get',
      'core.pullRequest.referencePreview.origin',
      'core.pullRequest.referencePreview.read',
      'core.pullRequest.referencePreview.scope',
      'core.script.definition.get',
      'core.script.definition.list',
      'core.search.catalog',
      'core.search.query',
      // CAN-4114.
      'core.summary.get',
      'core.terminal.settings.get',
      'core.update.status.get',
      'core.voice.model.status.get',
      'core.voice.speech.availability.get',
      'core.workspace.get',
      'core.workspace.instructions.get',
      'core.workspace.item.get',
      'core.workspace.item.list',
      'core.workspace.list',
      'core.workspace.repoRules.check',
      'core.workspace.repoRules.compose',
      'core.workspace.repoRules.presence',
      'core.workspace.repoRules.preview',
      'core.workspace.repoRules.scan',
      'core.workspace.repoRules.status',
      'core.workspace.sharedMultiRepo.getCreation',
      'core.workspace.sharedMultiRepo.listCreations',
      'core.workspace.sharedMultiRepo.prepare',
      'core.worktree.get',
      'core.worktree.list',
    ]);
    expect(Object.keys(CANOPY_INSTRUCTION_DEFINITIONS).sort()).toEqual([
      'core.annotation.document.append',
      'core.annotation.document.dismiss',
      'core.annotation.document.save',
      'core.annotation.thread.reply',
      'core.bots.archive',
      'core.bots.create',
      'core.bots.delete',
      'core.bots.monitors.notify',
      'core.bots.monitors.start',
      'core.bots.monitors.stop',
      'core.bots.pins.set',
      'core.bots.placement.pins.set',
      'core.bots.placement.update',
      'core.bots.proposals.answer',
      'core.bots.proposals.create',
      'core.bots.settings.save',
      'core.bots.share.deletion',
      'core.bots.share.import',
      'core.bots.share.publish',
      'core.bots.share.state',
      'core.bots.share.stop',
      'core.bots.sharedUpdates.apply',
      'core.bots.sharedUpdates.dismiss',
      'core.bots.unarchive',
      'core.bots.update',
      'core.chat.archive',
      'core.chat.botDecision.override',
      'core.chat.create',
      'core.chat.delete',
      'core.chat.fork',
      'core.chat.message.send',
      'core.chat.queue.entry.cancel',
      'core.chat.queue.entry.force',
      'core.chat.queue.entry.update',
      'core.chat.resetToPoint',
      'core.chat.session.destroy',
      'core.chat.transientRetry.cancel',
      'core.chat.turn.cancel',
      'core.chat.turn.launch',
      'core.chat.turn.resume',
      'core.chat.update',
      'core.cost.index.refresh',
      'core.dictation.model.install',
      'core.dictation.model.install.cancel',
      'core.dictation.model.remove',
      'core.integration.credential.clear',
      'core.integration.credential.set',
      'core.integration.credential.validate',
      'core.integration.sourceRepository.star',
      'core.ledger.entry.add',
      'core.ledger.entry.update',
      'core.ledger.summary.publish',
      'core.operation.cancel',
      'core.pipeline.definition.delete',
      'core.pipeline.definition.duplicate',
      // CAN-5076: curated imports and share installs.
      'core.pipeline.definition.import',
      'core.pipeline.definition.metadata.update',
      'core.pipeline.definition.receipt.recordRecovered',
      'core.pipeline.definition.receipt.unpin',
      // CAN-7524: a user definition's share link.
      'core.pipeline.definition.remote.clear',
      'core.pipeline.definition.remote.set',
      'core.pipeline.definition.setEnabled',
      'core.pipeline.definition.upsert',
      'core.pullRequest.close',
      'core.pullRequest.create',
      'core.pullRequest.labels.replace',
      'core.pullRequest.merge',
      'core.pullRequest.reopen',
      'core.pullRequest.reviewers.request',
      'core.pullRequest.update',
      'core.script.definition.delete',
      'core.script.definition.upsert',
      // CAN-4114.
      'core.summary.regenerate',
      // CAN-9905: Claude Code terminal launch & settlement.
      'core.terminal.claude.launch',
      'core.terminal.claude.launch.settle',
      'core.terminal.settings.update',
      // CAN-5899.
      'core.update.apply',
      'core.update.apply.cancel',
      'core.update.check',
      'core.update.download',
      // CAN-8468.
      'core.voice.agent.reply',
      'core.voice.handoff.answer',
      'core.voice.handoff.follow',
      'core.voice.handoff.report',
      // CAN-8467.
      'core.voice.model.install',
      'core.voice.model.install.cancel',
      'core.voice.model.remove',
      'core.workspace.instructions.update',
      'core.workspace.item.delete',
      'core.workspace.item.import',
      'core.workspace.item.upsert',
      'core.workspace.repoRules.apply',
      'core.workspace.sharedMultiRepo.create',
      // CAN-4149; CAN-4150 adds the snapshot import, CAN-5089 builds.cancel.
      'worker.codeGraph.build',
      'worker.codeGraph.build.cancel',
      'worker.codeGraph.buildQueue.update',
      'worker.codeGraph.builds.cancel',
      'worker.codeGraph.snapshot.import',
      // CAN-5518: create/save instructions admitted to the composed registry.
      'worker.filesystem.directory.create',
      // CAN-5502: entry instructions admitted to the composed registry.
      'worker.filesystem.entry.copy',
      'worker.filesystem.entry.delete',
      'worker.filesystem.entry.move',
      'worker.filesystem.file.write',
      // CAN-4108: the composed git branch-write instructions; CAN-5516 adds
      // branch delete and rename.
      'worker.git.branch.create',
      'worker.git.branch.delete',
      'worker.git.branch.rename',
      'worker.git.checkout',
      'worker.git.commit',
      // CAN-5517.
      'worker.git.fetch',
      'worker.git.merge',
      'worker.git.pull',
      'worker.git.push',
      'worker.git.worktree.add',
      'worker.git.worktree.prune',
      'worker.git.worktree.remove',
      'worker.operation.receipt.seal',
      'worker.pipeline.advisor.run',
      'worker.pipeline.execution.cancel',
      // CAN-4141: the recovery controls.
      'worker.pipeline.execution.resume',
      'worker.pipeline.execution.retry',
      'worker.pipeline.execution.start',
      'worker.pipeline.hostRequest.respond',
      'worker.pipeline.matrixJob.retry',
      'worker.pipeline.matrixVariant.cancel',
      'worker.pipeline.recovery.checkpoint',
      'worker.pipeline.recovery.sweep',
      // CAN-4143.
      'worker.script.execute',
      'worker.script.execution.cancel',
      'worker.script.execution.clear',
      'worker.script.execution.stop',
    ]);
    expect(Object.keys(CANOPY_STREAM_DEFINITIONS)).toEqual([
      'core.chat.events',
      'core.operation.events',
      'core.execution.status.events',
      'core.observability.audit.events',
      'core.update.events',
      'core.bots.events',
      'worker.filesystem.watch',
      'worker.pipeline.execution.events',
      'worker.pipeline.hostRequests',
    ]);
    expect(defineCanopyCommand).toBe(defineCanopyInstruction);
    const instruction = defineCanopyInstruction({
      plane: 'core',
      domain: 'example',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.example.write'],
      params: z.strictObject({}),
      result: z.strictObject({}),
      error: CanopyErrorPayloadSchema,
    });
    const registry = defineCanopyInstructionRegistry('core', {
      'core.example.write': instruction,
    });
    expect(composeCanopyInstructionRegistries(registry)).toEqual(registry);
    expect(() =>
      composeCanopyInstructionRegistries(registry, registry),
    ).toThrow('Duplicate');
    expect(() =>
      defineCanopyInstructionRegistry('core', {
        'core.example.write': withRuntimeProperty(instruction, 'kind', 'query'),
      }),
    ).toThrow('kind instruction');
  });

  // CAN-10760: a client keeps attaching to a later runtime.
  it('reads a runtime descriptor that names a custody only a later runtime knows', () => {
    const descriptor = {
      runtimeId: 'runtime',
      hostId: 'local',
      authorityId: null,
      profile: 'core',
      daemonEpoch: 'epoch',
      protocolVersions: [1],
      state: 'ready',
    };
    for (const agentCustody of ['desktop', 'daemon', 'a-later-mode'])
      expect(
        CoreRuntimeDescriptorSchema.parse({ ...descriptor, agentCustody }),
      ).toEqual({ ...descriptor, agentCustody });
    expect(CoreRuntimeDescriptorSchema.parse(descriptor)).toEqual(descriptor);
  });

  it('keeps handler-less transport definitions out of the dispatched registries', () => {
    expect(Object.keys(CORE_TRANSPORT_QUERY_DEFINITIONS)).toEqual([
      'core.runtime.initialize',
      'core.runtime.health.get',
      'core.runtime.manifest.get',
    ]);
    expect(Object.keys(CORE_TRANSPORT_INSTRUCTION_DEFINITIONS)).toEqual([
      'core.client.lease.acquire',
      'core.client.lease.renew',
      'core.client.lease.release',
      'core.client.capabilities.register',
      'core.events.ack',
      'core.events.unsubscribe',
    ]);
    expect(Object.keys(CORE_TRANSPORT_STREAM_DEFINITIONS)).toEqual([
      'core.runtime.events',
      'core.events.subscribe',
    ]);
    // Composing proves the names are disjoint from the dispatched registries.
    expect(() =>
      composeCanopyQueryRegistries(
        CANOPY_QUERY_DEFINITIONS,
        CORE_TRANSPORT_QUERY_DEFINITIONS,
      ),
    ).not.toThrow();
    expect(() =>
      composeCanopyInstructionRegistries(
        CANOPY_INSTRUCTION_DEFINITIONS,
        CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
      ),
    ).not.toThrow();
    expect(() =>
      composeCanopyStreamRegistries(
        CANOPY_STREAM_DEFINITIONS,
        CORE_TRANSPORT_STREAM_DEFINITIONS,
      ),
    ).not.toThrow();
    expect(
      CORE_TRANSPORT_QUERY_DEFINITIONS['core.runtime.initialize']
        .requiredGrants,
    ).toEqual([]);
    const acquire =
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.acquire'];
    expect(acquire.idempotency).toBe('keyed');
    const params = {
      clientInstanceId: 'client-1',
      interfaceKind: 'cli',
      label: 'CLI',
      interactive: true,
      foreground: true,
      renewalIntervalMs: 15_000,
    };
    expect(acquire.params.safeParse(params).success).toBe(false);
    expect(
      acquire.params.safeParse({ ...params, _meta: { idempotencyKey: 'k1' } })
        .success,
    ).toBe(true);
    expect(
      acquire.params.safeParse({
        ...params,
        interfaceKind: 'worker',
        _meta: { idempotencyKey: 'k1' },
      }).success,
    ).toBe(false);
  });

  it('requires the fields of each chat change variant', () => {
    const item = {
      schemaVersion: 1,
      eventId: 'event-1',
      occurredAt: '2026-09-30T19:00:00Z',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      baseRevision: 0,
      revision: 1,
      changes: [{ type: 'tab.removed' }],
    };
    const schema = CANOPY_STREAM_DEFINITIONS['core.chat.events'].item;
    expect(schema.safeParse(item).success).toBe(false);
    expect(
      schema.safeParse({
        ...item,
        changes: [{ type: 'tab.removed', tabId: 'tab-1' }],
      }).success,
    ).toBe(true);
  });

  it('requires an explicit chat event scope and rejects host paths in blocks', () => {
    const stream = CANOPY_STREAM_DEFINITIONS['core.chat.events'];
    expect(stream.params.safeParse({}).success).toBe(false);
    expect(stream.params.safeParse({ scope: 'all' }).success).toBe(true);
    expect(
      stream.params.safeParse({
        scope: { projectId: 'project-1', worktreeId: 'worktree-1' },
      }).success,
    ).toBe(true);
    const item = {
      schemaVersion: 1,
      eventId: 'event-1',
      occurredAt: '2026-09-30T19:00:00Z',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      baseRevision: 0,
      revision: 1,
      changes: [
        {
          type: 'message.upserted',
          chatId: 'tab-1',
          message: {
            id: 'message-1',
            role: 'user',
            timestamp: 1,
            blocks: [
              { type: 'image', path: '/private/image.png', alt: 'image' },
            ],
          },
        },
      ],
    };
    expect(stream.item.safeParse(item).success).toBe(false);
    item.changes[0].message.blocks[0].path = '';
    expect(stream.item.safeParse(item).success).toBe(false);
    const portableImage = { type: 'image', alt: 'image' };
    expect(
      stream.item.safeParse({
        ...item,
        changes: [
          {
            ...item.changes[0],
            message: { ...item.changes[0].message, blocks: [portableImage] },
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('validates stream cursors and kind metadata', () => {
    expect(
      CanopyStreamCursorSchema.safeParse({ daemonEpoch: 'epoch', sequence: 0 })
        .success,
    ).toBe(true);
    expect(
      CanopyStreamCursorSchema.safeParse({ daemonEpoch: 'epoch', sequence: -1 })
        .success,
    ).toBe(false);
    expect(
      CanopyStreamCursorSchema.safeParse({
        daemonEpoch: 'epoch',
        sequence: 0,
        extra: true,
      }).success,
    ).toBe(false);
    const stream = defineCanopyStream({
      plane: 'core',
      domain: 'example',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.example.read'],
      params: z.strictObject({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      item: z.strictObject({ value: z.string() }),
      end: z.strictObject({
        cursor: CanopyStreamCursorSchema,
        outcome: z.enum(['completed', 'cancelled', 'error']),
        error: CanopyErrorPayloadSchema.nullable(),
      }),
      error: CanopyErrorPayloadSchema,
    });
    const registry = defineCanopyStreamRegistry('core', {
      'core.example.events': stream,
    });
    expect(composeCanopyStreamRegistries(registry)).toEqual(registry);
    expect(() => composeCanopyStreamRegistries(registry, registry)).toThrow(
      'Duplicate',
    );
    expect(() =>
      defineCanopyStreamRegistry('core', {
        'core.example.events': withRuntimeProperty(
          stream,
          'idempotency',
          'keyed',
        ),
      }),
    ).toThrow('inherently idempotent');
  });
});

describe('pipeline owner reads', () => {
  // Interface grants are narrowed to the grants their operations require, so
  // a required owner read grant would hand renderers an owner override.
  it('are required by no operation', () => {
    const required = [
      ...Object.values(CANOPY_QUERY_DEFINITIONS),
      ...Object.values(CANOPY_INSTRUCTION_DEFINITIONS),
      ...Object.values(CANOPY_STREAM_DEFINITIONS),
    ].flatMap((definition) => definition.requiredGrants);
    expect(required).not.toContain(PIPELINE_GRANTS.ownerRead);
  });
});

describe('core.integration.sourceRepository.star', () => {
  const definition =
    CANOPY_INSTRUCTION_DEFINITIONS['core.integration.sourceRepository.star'];

  it('requires only the star grant and is inherently idempotent', () => {
    expect(definition).toMatchObject({
      kind: 'instruction',
      plane: 'core',
      domain: 'integration',
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.integration.star'],
    });
  });

  it('accepts no params, so a caller cannot name a repository', () => {
    expect(definition.params.safeParse({}).success).toBe(true);
    expect(
      definition.params.safeParse({ owner: 'someone', repo: 'elsewhere' })
        .success,
    ).toBe(false);
  });
});

describe('integration credential write-only wire contract (CAN-5815)', () => {
  it('bounds secrets and generation CAS, allows both credential kinds, and rejects authority injection', () => {
    for (const credentialKind of ['github.pat', 'linear.apiToken']) {
      expect(
        CoreIntegrationCredentialSetParamsSchema.safeParse({
          credentialKind,
          secret: 'x',
        }).success,
      ).toBe(true);
      expect(
        CoreIntegrationCredentialSetParamsSchema.safeParse({
          credentialKind,
          secret: 'x'.repeat(16384),
          expectedLegacyGeneration: 'a'.repeat(64),
        }).success,
      ).toBe(true);
      for (const secret of ['', 'x'.repeat(16385), null])
        expect(
          CoreIntegrationCredentialSetParamsSchema.safeParse({
            credentialKind,
            secret,
          }).success,
        ).toBe(false);
      expect(
        CoreIntegrationCredentialSetParamsSchema.safeParse({
          credentialKind,
          secret: 'x',
          source: { brandId: 'peer', build: 'stable' },
        }).success,
      ).toBe(false);
      expect(
        CoreIntegrationCredentialClearParamsSchema.safeParse({
          credentialKind,
          secret: 'x',
        }).success,
      ).toBe(false);
    }
    for (const expectedLegacyGeneration of [
      '',
      'A'.repeat(64),
      'a'.repeat(63),
      'a'.repeat(65),
    ])
      expect(
        CoreIntegrationCredentialSetParamsSchema.safeParse({
          credentialKind: 'github.pat',
          secret: 'x',
          expectedLegacyGeneration,
        }).success,
      ).toBe(false);
    expect(
      CoreIntegrationCredentialSetParamsSchema.shape.secret.meta(),
    ).toMatchObject({ writeOnly: true });
  });
  it('returns only r1 presence, requires the grant, and retains keyed set and inherent clear', () => {
    const set =
      CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS[
        'core.integration.credential.set'
      ];
    const clear =
      CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS[
        'core.integration.credential.clear'
      ];
    expect(set.idempotency).toBe('keyed');
    expect(clear.idempotency).toBe('inherent');
    for (const definition of [set, clear])
      expect(definition.requiredGrants).toEqual(['core.integration.write']);
    for (const configured of [true, false]) {
      expect(
        CoreIntegrationCredentialResultSchema.parse({
          credentialKind: 'github.pat',
          configured,
        }),
      ).toEqual({ credentialKind: 'github.pat', configured });
      expect(
        CoreIntegrationCredentialResultSchema.safeParse({
          credentialKind: 'github.pat',
          configured,
          secret: 'x',
        }).success,
      ).toBe(false);
    }
    for (const [definition, suffix] of [
      [set, 'writeFailed'],
      [clear, 'removeFailed'],
    ] as const) {
      for (const code of ['storageUnavailable', suffix])
        expect(
          definition.error.safeParse({
            kind: 'unavailable',
            code: `core.integration.credential.${code}`,
            message: 'redacted',
            retry: { kind: 'never' },
          }).success,
        ).toBe(true);
    }
  });
});

describe('MCP account connections (CAN-9911)', () => {
  it('keeps the MCP account endpoint pin on the proven daemon hop and typed secrets out of results', () => {
    const method = 'core.integration.mcpAccount.connect';
    const daemon =
      canopyCore.CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS[method];
    const desktop =
      canopyCore.CORE_INTEGRATION_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS[method];
    expect(daemon.requiredGrants).toEqual(['core.catalog.mcpAccount.write']);
    const params = {
      _meta: { idempotencyKey: 'one', expectedCloudAccountId: 'acct-1' },
      configId: 'default',
      serverKey: 'curated',
      endpointUrl: 'https://mcp.example.com/',
      oauthClient: { clientId: 'client', clientSecret: 'typed-secret' },
    };
    const pinned = {
      ...params,
      oauthClient: {
        ...params.oauthClient,
        tokenEndpoint: 'https://auth.example.com/token',
      },
    };
    expect(desktop.params.safeParse(params).success).toBe(true);
    expect(desktop.params.safeParse(pinned).success).toBe(false);
    expect(daemon.params.safeParse(params).success).toBe(false);
    expect(daemon.params.safeParse(pinned).success).toBe(true);
    expect(
      daemon.params.safeParse({ ...pinned, bearerToken: 'token' }).success,
    ).toBe(false);
    expect(
      daemon.params.safeParse({ ...pinned, headers: { key: 'value' } }).success,
    ).toBe(false);
    expect(
      daemon.result.safeParse({
        authorizationUrl: 'https://auth.example.com/',
        ...params.oauthClient,
      }).success,
    ).toBe(false);
    expect(
      JSON.stringify(canopyCore.mcpAccountConnectFingerprint(params)),
    ).not.toContain('typed-secret');
  });
});

describe('Linear integration protocol (CAN-4178)', () => {
  const linear = {
    integrationId: LINEAR_INTEGRATION_ID,
    kind: 'linear',
    accountLabel: 'Ada',
    state: 'connected',
    capabilities: [],
    revision: 0,
  };

  it('reports only whether a Linear credential is stored, never any part of it', () => {
    expect(LINEAR_INTEGRATION_ID).toBe('linear');
    for (const linearCredential of [
      { storedCredential: true },
      { storedCredential: false },
    ])
      expect(
        CoreIntegrationSchema.safeParse({ ...linear, linearCredential })
          .success,
      ).toBe(true);
    for (const linearCredential of [
      {},
      { storedCredential: 'present' },
      { storedCredential: true, tokenHint: '…f4k3' },
      { storedCredential: true, token: 'lin_api_f4k3' },
    ])
      expect(
        CoreIntegrationSchema.safeParse({ ...linear, linearCredential })
          .success,
      ).toBe(false);
  });

  it('lists Linear team keys as a resource kind', () => {
    expect(CORE_INTEGRATION_RESOURCE_KINDS).toContain('team');
  });

  it('reads one resource, with typed Linear issue preview fields', () => {
    const definition =
      CANOPY_QUERY_DEFINITIONS['core.integration.resource.get'];
    expect(definition).toMatchObject({
      kind: 'query',
      plane: 'core',
      domain: 'integration',
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.integration.read'],
    });
    expect(
      definition.params.safeParse({
        integrationId: 'linear',
        resourceId: 'CAN-1',
      }).success,
    ).toBe(true);
    expect(
      definition.params.safeParse({ integrationId: 'linear' }).success,
    ).toBe(false);
    // A Linear link names its workspace; core must not answer it from another.
    expect(
      definition.params.safeParse({
        integrationId: 'linear',
        resourceId: 'CAN-1',
        workspaceSlug: 'acme',
      }).success,
    ).toBe(true);
    for (const workspaceSlug of ['Acme', '', 'a'.repeat(65), '-acme'])
      expect(
        definition.params.safeParse({
          integrationId: 'linear',
          resourceId: 'CAN-1',
          workspaceSlug,
        }).success,
      ).toBe(false);
    const issue = {
      integrationId: 'linear',
      resourceId: 'CAN-1',
      kind: 'issue',
      name: 'Fix the thing',
      locator: 'https://linear.app/acme/issue/CAN-1/fix-the-thing',
      capabilities: [],
      updatedAt: '2026-11-19T00:00:00.000Z',
    };
    const linearIssue = {
      description: 'An excerpt.',
      status: 'In Progress',
      statusType: 'started',
      assignee: 'Ada',
      assigneeAvatarUrl: 'https://example.com/a.png',
      project: null,
    };
    expect(definition.result.safeParse(issue).success).toBe(true);
    expect(definition.result.safeParse({ ...issue, linearIssue }).success).toBe(
      true,
    );
    // The opaque scope of the credential that served the read, so a cache
    // keyed by an older scope can refuse the answer.
    expect(
      definition.result.safeParse({
        ...issue,
        linearIssue,
        credentialScope: 'a'.repeat(64),
      }).success,
    ).toBe(true);
    for (const credentialScope of ['', 'a'.repeat(129)])
      expect(
        definition.result.safeParse({ ...issue, credentialScope }).success,
      ).toBe(false);
    // Linear caps titles at 512 code points; emoji take two UTF-16 units.
    expect(
      definition.result.safeParse({
        ...issue,
        name: `${'x'.repeat(511)}😀`,
        linearIssue,
      }).success,
    ).toBe(true);
    for (const bad of [
      { ...issue, extra: true },
      { ...issue, linearIssue: { ...linearIssue, statusType: 'done' } },
      {
        ...issue,
        linearIssue: { ...linearIssue, assigneeAvatarUrl: 'http://x.test/a' },
      },
    ])
      expect(definition.result.safeParse(bad).success).toBe(false);
    // Each code with its documented kind. The schema checks the code only,
    // so a mispaired kind still parses; the catalog page is the authority.
    for (const [code, kind] of [
      ['core.integration.notFound', 'not_found'],
      ['core.integration.notAuthenticated', 'failed_precondition'],
      ['core.integration.resource.notFound', 'not_found'],
    ])
      expect(
        definition.error.safeParse({
          kind,
          code,
          message: 'redacted',
          retry: { kind: 'never' },
        }).success,
      ).toBe(true);
  });

  it('validates a candidate Linear token without echoing it', () => {
    const definition =
      CANOPY_INSTRUCTION_DEFINITIONS['core.integration.credential.validate'];
    expect(definition).toMatchObject({
      kind: 'instruction',
      plane: 'core',
      domain: 'integration',
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.integration.write'],
    });
    expect(
      definition.params.safeParse({
        credentialKind: 'linear.apiToken',
        secret: 'x'.repeat(16384),
      }).success,
    ).toBe(true);
    for (const params of [
      { credentialKind: 'linear.apiToken' },
      { credentialKind: 'linear.apiToken', secret: '' },
      { credentialKind: 'linear.apiToken', secret: 'x'.repeat(16385) },
      { credentialKind: 'github.pat', secret: 'x' },
      { credentialKind: 'linear.apiToken', secret: 'x', baseUrl: 'https://x' },
    ])
      expect(definition.params.safeParse(params).success).toBe(false);
    for (const result of [
      { valid: true, displayName: 'Ada' },
      { valid: false, errorKind: 'unauthorized' },
      { valid: false, errorKind: 'unreachable' },
      { valid: false, errorKind: 'invalid' },
    ])
      expect(definition.result.safeParse(result).success).toBe(true);
    for (const result of [
      { valid: true, displayName: '' },
      { valid: false, errorKind: 'rate_limited' },
      { valid: true, secret: 'x' },
      { valid: false },
      { valid: true, errorKind: 'unauthorized' },
    ])
      expect(definition.result.safeParse(result).success).toBe(false);
  });

  it('validates Cloud and gateway keys with their own bounds and verdict fields (CAN-8608)', () => {
    const definition =
      CANOPY_INSTRUCTION_DEFINITIONS['core.integration.credential.validate'];
    for (const params of [
      // Without a secret the host probes the stored key.
      { credentialKind: 'canopyCloud.apiKey' },
      { credentialKind: 'canopyCloud.apiKey', secret: 'x' },
      { credentialKind: 'canopyCloud.apiKey', secret: 'x'.repeat(16384) },
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: 'o',
        baseUrl: 'https://gateway.example.test',
        secret: 'x'.repeat(16384),
      },
      // The gateway answers these itself, after its policy check.
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: 'o'.repeat(512),
        baseUrl: 'x'.repeat(2048),
        secret: '',
      },
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: 'o',
        baseUrl: 'http://gateway.example.test',
        secret: '   ',
      },
    ])
      expect(definition.params.safeParse(params).success).toBe(true);
    for (const params of [
      { credentialKind: 'canopyCloud.apiKey', secret: '' },
      { credentialKind: 'canopyCloud.apiKey', secret: 'x'.repeat(16385) },
      { credentialKind: 'canopyCloud.apiKey', secret: 42 },
      { credentialKind: 'canopyCloud.apiKey', organizationId: 'o' },
      {
        credentialKind: 'modelGateway.apiKey',
        baseUrl: 'https://gateway.example.test',
        secret: 'x',
      },
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: '',
        baseUrl: 'https://gateway.example.test',
        secret: 'x',
      },
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: 'o'.repeat(513),
        baseUrl: 'https://gateway.example.test',
        secret: 'x',
      },
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: 'o',
        baseUrl: 'x'.repeat(2049),
        secret: 'x',
      },
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: 'o',
        baseUrl: 'https://gateway.example.test',
        secret: 'x'.repeat(16385),
      },
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: 'o',
        baseUrl: 'https://gateway.example.test',
      },
      {
        credentialKind: 'modelGateway.apiKey',
        organizationId: 'o',
        baseUrl: 'https://gateway.example.test',
        secret: 7,
      },
      { credentialKind: 'github.pat', secret: 'x' },
    ])
      expect(definition.params.safeParse(params).success).toBe(false);
    for (const result of [
      { valid: true, missingCapabilities: ['teams-v1'] },
      {
        valid: true,
        missingCapabilities: [
          'pipelines-crud-v1',
          'account-v1',
          'organizations-v1',
          'teams-v1',
        ],
      },
    ])
      expect(definition.result.safeParse(result).success).toBe(true);
    for (const result of [
      { valid: true, missingCapabilities: [] },
      { valid: true, missingCapabilities: ['unknown-v1'] },
      {
        valid: true,
        missingCapabilities: [
          'teams-v1',
          'teams-v1',
          'teams-v1',
          'teams-v1',
          'teams-v1',
        ],
      },
      { valid: false, errorKind: 'invalid', missingCapabilities: ['teams-v1'] },
      { valid: true, account: { id: 'a' } },
      { valid: true, organizations: [] },
    ])
      expect(definition.result.safeParse(result).success).toBe(false);
    for (const [code, kind] of [
      ['core.integration.credential.storageUnavailable', 'unavailable'],
      ['core.integration.credential.outsideAccountPolicy', 'permission_denied'],
      ['core.integration.credential.providerUnreachable', 'unavailable'],
    ])
      expect(
        definition.error.safeParse({
          kind,
          code,
          message: 'redacted',
          retry: { kind: 'never' },
        }).success,
      ).toBe(true);
    expect(
      definition.error.safeParse({
        kind: 'permission_denied',
        code: 'core.integration.credential.accountChanged',
        message: 'redacted',
        retry: { kind: 'never' },
      }).success,
    ).toBe(false);
  });
});

describe('chat queue entry revisions (CAN-4112)', () => {
  const base = {
    scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
    commandId: 'command-1',
    _meta: { idempotencyKey: 'command-1' },
    chatId: 'chat-1',
    entryId: 'queue-1',
  };

  it.each([
    ['cancel', CoreChatQueueEntryCancelParamsSchema, base],
    [
      'update',
      CoreChatQueueEntryUpdateParamsSchema,
      { ...base, mutation: { kind: 'steer' } },
    ],
    ['force', CoreChatQueueEntryForceParamsSchema, base],
  ] as const)(
    'queue entry operations accept an optional positive entry revision (%s)',
    (_name, schema, params) => {
      expect(schema.safeParse({ ...params, entryRevision: 1 }).success).toBe(
        true,
      );
      expect(schema.safeParse({ ...params, entryRevision: 0 }).success).toBe(
        false,
      );
      expect(schema.safeParse({ ...params, entryRevision: 1.5 }).success).toBe(
        false,
      );
      expect(schema.safeParse(params).success).toBe(true);
    },
  );

  it("force takes Send now's options only at revision 2 (CAN-6924)", () => {
    const parse = (params: object): boolean =>
      CoreChatQueueEntryForceParamsSchema.safeParse({ ...base, ...params })
        .success;
    expect(parse({ interruptTurnId: 'turn-1', revision: 2 })).toBe(true);
    expect(parse({ settings: 'kept', revision: 2 })).toBe(true);
    expect(parse({ revision: 2 })).toBe(true);
    expect(parse({ interruptTurnId: 'turn-1' })).toBe(false);
    expect(parse({ settings: 'kept' })).toBe(false);
    expect(parse({ settings: 'changed', revision: 2 })).toBe(false);
  });

  it('the lock mutation is strict', () => {
    const parse = (mutation: unknown): boolean =>
      CoreChatQueueEntryUpdateParamsSchema.safeParse({ ...base, mutation })
        .success;
    expect(parse({ kind: 'lock', locked: true })).toBe(true);
    expect(parse({ kind: 'lock', locked: true, extra: 1 })).toBe(false);
    expect(parse({ kind: 'lock' })).toBe(false);
  });

  it('keeps queue entry revisions in the snapshot summary', () => {
    expect(
      CoreChatQueueSummarySchema.parse({
        chatId: 'chat-1',
        entries: [
          { id: 'queue-1', origin: 'desktop', enqueuedAtMs: 1, revision: 3 },
        ],
      }).entries[0]?.revision,
    ).toBe(3);
  });
});

describe('worker.git.merge wire contract (CAN-5884)', () => {
  const definition = CANOPY_INSTRUCTION_DEFINITIONS['worker.git.merge'];
  const params = {
    scope: { workspaceId: 'ws', worktreeId: 'wt' },
    sourceBranch: 'feature/one',
    baseBranch: 'main',
  };
  it('has no idempotency key and preserves a typed conflict outcome', () => {
    expect(definition.idempotency).toBe('none');
    expect(definition.requiredGrants).toEqual(['worker.git.write']);
    expect(definition.params.safeParse(params).success).toBe(true);
    expect(
      definition.params.safeParse({
        ...params,
        _meta: { idempotencyKey: 'key' },
      }).success,
    ).toBe(false);
    expect(definition.result.safeParse({ outcome: 'conflict' }).success).toBe(
      true,
    );
    expect(
      definition.result.safeParse({
        outcome: 'merged',
        mergeCommitHash: 'a'.repeat(40),
      }).success,
    ).toBe(true);
  });
  it.each(['', '--abort', 'a\0b'])(
    'rejects a non-branch argument %p',
    (branch) => {
      expect(
        definition.params.safeParse({ ...params, sourceBranch: branch })
          .success,
      ).toBe(false);
      expect(
        definition.params.safeParse({ ...params, baseBranch: branch }).success,
      ).toBe(false);
    },
  );
});

describe('turn steer and turn control (CAN-9115)', () => {
  it('turn steer and control are keyed worker instructions for a run by its id (CAN-9115)', () => {
    for (const name of [
      'worker.agent.turn.steer',
      'worker.agent.turn.control',
    ] as const) {
      const definition =
        WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS[name];
      expect(definition.kind).toBe('instruction');
      expect(definition.plane).toBe('worker');
      expect(definition.placement).toBe('target-selectable');
      expect(definition.idempotency).toBe('keyed');
      expect(definition.requiredGrants).toEqual(['worker.agent.execute']);
    }
    expect(WORKER_AGENT_TURN_CONTROL_ERROR_CODES).toEqual([
      'worker.agent.runNotFound',
      'worker.agent.steeringUnavailable',
      'worker.agent.steeringGenerationStale',
      'worker.agent.controlRevisionStale',
      'worker.agent.idempotencyKeyReused',
    ]);
  });

  it('a steer is strict and carries its pairing fence only as an opaque id (CAN-9115)', () => {
    const steer = {
      turnRunId: 'run',
      attemptId: 'attempt',
      userMessageId: 'message',
      text: 'also check the tests',
      expected: {
        generation: 'g1',
        target: { sessionId: 'session', turnId: 'turn' },
      },
      handoff: { expectedTurnId: 'turn', fenceId: 'fence' },
    };
    const parse = (value: unknown): boolean =>
      WorkerAgentTurnSteerParamsSchema.safeParse(value).success;
    expect(parse(steer)).toBe(true);
    expect(parse({ ...steer, expected: { generation: 'g1' } })).toBe(true);
    expect(parse({ ...steer, handoff: undefined })).toBe(true);
    expect(parse({ ...steer, text: '' })).toBe(false);
    expect(parse({ ...steer, cwd: '/tmp/x' })).toBe(false);
    expect(
      parse({
        ...steer,
        handoff: { expectedTurnId: 'turn', fenceId: { canHandoff: true } },
      }),
    ).toBe(false);
    expect(
      parse({
        ...steer,
        text: 'x'.repeat(WORKER_AGENT_TURN_LAUNCH_LIMITS.promptTextChars + 1),
      }),
    ).toBe(false);
  });

  it('a steer answers the delivery admission with only fixed refusal and failure text (CAN-9115)', () => {
    const result = (value: unknown): boolean =>
      WorkerAgentTurnSteerResultSchema.safeParse(value).success;
    const refusal = {
      code: 'turn-id-mismatch',
      summary: CHAT_INPUT_REFUSALS['turn-id-mismatch'],
    };
    const failure = {
      class: CHAT_INPUT_DELIVERY_FAILURES['steer-timeout'].class,
      code: 'steer-timeout',
      summary: CHAT_INPUT_DELIVERY_FAILURES['steer-timeout'].summary,
    };
    expect(
      result({ kind: 'accepted', attemptId: 'a', providerTurnId: 'turn' }),
    ).toBe(true);
    expect(
      result({
        kind: 'rejected',
        attemptId: 'a',
        reason: 'turn-id-mismatch',
        fallback: 'ordinary',
        refusal,
      }),
    ).toBe(true);
    expect(
      result({ kind: 'unknown', attemptId: 'a', reason: 'timeout', failure }),
    ).toBe(true);
    expect(result({ kind: 'pending', attemptId: 'a' })).toBe(true);
    expect(
      result({
        kind: 'rejected',
        attemptId: 'a',
        reason: 'x',
        refusal: { ...refusal, summary: 'provider said: turn 7 is gone' },
      }),
    ).toBe(false);
    expect(
      result({
        kind: 'rejected',
        attemptId: 'a',
        reason: 'x',
        refusal: { code: 'made-up', summary: 'x' },
      }),
    ).toBe(false);
    expect(
      result({
        kind: 'unknown',
        attemptId: 'a',
        reason: 'x',
        failure: { ...failure, class: 'restart' },
      }),
    ).toBe(false);
    expect(
      WorkerAgentTurnSteerAdmissionSchema.safeParse({
        kind: 'pending',
        attemptId: 'a',
      }).success,
    ).toBe(false);
  });

  it('turn control stops, interrupts, withdraws or changes approval mode, and nothing else (CAN-9115)', () => {
    const params = (control: unknown): boolean =>
      WorkerAgentTurnControlParamsSchema.safeParse({
        turnRunId: 'run',
        control,
      }).success;
    expect(params({ kind: 'stop', userMessageId: 'message' })).toBe(true);
    expect(
      params({ kind: 'stop', userMessageId: 'message', fence: 'handle' }),
    ).toBe(true);
    expect(
      params({
        kind: 'stop',
        userMessageId: 'message',
        fence: { turnId: 't', turnEpoch: 2 },
      }),
    ).toBe(false);
    expect(params({ kind: 'interrupt' })).toBe(true);
    expect(params({ kind: 'withdraw', attemptId: 'attempt' })).toBe(true);
    expect(
      params({ kind: 'approvalMode', mode: 'ask', authorityRevision: 3 }),
    ).toBe(true);
    expect(
      params({ kind: 'approvalMode', mode: 'yolo', authorityRevision: 3 }),
    ).toBe(false);
    expect(
      params({ kind: 'approvalMode', mode: 'ask', authorityRevision: -1 }),
    ).toBe(false);
    expect(params({ kind: 'setModel', model: 'x' })).toBe(false);
    expect(params({ kind: 'interrupt', reason: 'x' })).toBe(false);

    const result = (value: unknown): boolean =>
      WorkerAgentTurnControlResultSchema.safeParse(value).success;
    expect(result({ kind: 'stop', outcome: 'stop_requested' })).toBe(true);
    expect(result({ kind: 'stop', outcome: 'turn_not_active' })).toBe(true);
    expect(result({ kind: 'stop', outcome: 'stopped' })).toBe(false);
    expect(
      result({
        kind: 'withdraw',
        withdrawal: { kind: 'withdrawn', attemptId: 'a', evidenceId: 'e' },
      }),
    ).toBe(true);
    expect(
      result({
        kind: 'withdraw',
        withdrawal: { kind: 'unconfirmed', attemptId: 'a', reason: 'timeout' },
      }),
    ).toBe(true);
    expect(
      result({
        kind: 'withdraw',
        withdrawal: { kind: 'withdrawn', attemptId: 'a' },
      }),
    ).toBe(false);
    expect(result({ kind: 'approvalMode', mode: 'full-access' })).toBe(true);
  });
});

describe('core.pullRequest.list additive title query (CAN-5891)', () => {
  const definition = CORE_QUERY_DEFINITIONS['core.pullRequest.list'];
  const list = {
    integrationId: null,
    repositoryId: 'repo',
    states: ['open'],
    cursor: null,
    limit: 50,
  };
  it('keeps an omitted query absent and accepts bounded raw title text', () => {
    expect(definition.params.parse(list)).toEqual(list);
    expect(definition.params.parse({ ...list, query: 'fix login' })).toEqual({
      ...list,
      query: 'fix login',
    });
    expect(
      definition.params.safeParse({ ...list, query: 'x'.repeat(100) }).success,
    ).toBe(true);
  });
  it.each([null, 1, '', 'x'.repeat(101)])(
    'rejects a malformed title query (%s)',
    (query) => {
      expect(definition.params.safeParse({ ...list, query }).success).toBe(
        false,
      );
    },
  );
});

describe('retired desktop-only Git primitives (CAN-5931, CAN-9912)', () => {
  // CAN-9912 L6 (Rulings 13:58 and 13:51): file revert and snapshot restore
  // are the daemon's checkout writes alone, as repository shadows and turn
  // refs before them; no binding-scoped primitive is left to stage.
  it.each([
    ['worker.git.file.revert', 'worker.git.checkout.file.revert'],
    ['worker.git.snapshot.restore', 'worker.git.checkout.snapshot.restore'],
    ['worker.git.turnRef.persist', 'worker.git.checkout.turnRef.persist'],
    ['worker.git.repoShadow.ensure', 'worker.git.checkout.repoShadow.ensure'],
  ])('%s is defined nowhere; %s is the checkout write', (retired, twin) => {
    expect(Object.hasOwn(CANOPY_INSTRUCTION_DEFINITIONS, retired)).toBe(false);
    expect(
      Object.hasOwn(WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS, retired),
    ).toBe(false);
    expect(
      Object.hasOwn(WORKER_GIT_CHECKOUT_WRITE_INSTRUCTION_DEFINITIONS, twin) ||
        Object.hasOwn(WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS, twin),
    ).toBe(true);
  });
});

describe('repository shadow single writer contract (CAN-9912)', () => {
  const definitions = WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS;
  const pins = CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS;
  const scope = { workspaceId: 'ws-1' };
  it('takes recorded repository scopes, never a host path, age or binding', () => {
    const ensure = definitions['worker.git.checkout.repoShadow.ensure'];
    expect(
      ensure.params.safeParse({ scope, purpose: 'discovery' }).success,
    ).toBe(true);
    for (const extra of [
      { repoPath: '/host/repo' },
      { bindingId: '00000000-0000-4000-8000-000000000001' },
      { maxAgeMs: 0 },
    ])
      expect(
        ensure.params.safeParse({ scope, purpose: 'index', ...extra }).success,
      ).toBe(false);
    expect(
      ensure.params.safeParse({
        scope: { ...scope, worktreeId: 'wt-1' },
        purpose: 'index',
      }).success,
    ).toBe(false);
    for (const definition of Object.values(definitions))
      expect(definition.requiredGrants).toEqual(['worker.git.write']);
  });
  it('pins over the owner-only grant with an explicit repository id and opaque ids', () => {
    const acquire = pins['core.repoShadow.pin.acquire'];
    const params = {
      workspaceId: 'ws-1',
      repoId: '__workspace_root__',
      mode: 'force',
    };
    expect(acquire.params.safeParse(params).success).toBe(true);
    for (const extra of [
      { path: '/x' },
      { ttlMs: 1 },
      { ownerToken: 'x' },
      { environment: {} },
    ])
      expect(acquire.params.safeParse({ ...params, ...extra }).success).toBe(
        false,
      );
    expect(
      acquire.params.safeParse({ workspaceId: 'ws-1', mode: 'force' }).success,
    ).toBe(false);
    const leaseId = 'a'.repeat(64);
    expect(
      acquire.result.safeParse({
        leaseId,
        path: `repo-shadows/${'b'.repeat(16)}/checkout`,
        headSha: 'c'.repeat(40),
        expiresAt: 1,
      }).success,
    ).toBe(true);
    expect(
      acquire.result.safeParse({
        leaseId,
        path: '/abs/repo-shadows/x/checkout',
        headSha: 'c'.repeat(40),
        expiresAt: 1,
      }).success,
    ).toBe(false);
    expect(
      pins['core.repoShadow.pin.renew'].params.safeParse({
        leaseId: 'not-hex',
      }).success,
    ).toBe(false);
    for (const definition of Object.values(pins)) {
      expect(definition.placement).toBe('core-only');
      expect(definition.idempotency).toBe('none');
      expect(definition.requiredGrants).toEqual(['core.repoShadow.pin']);
    }
  });
});

describe('repository shadow single writer contract (CAN-9912)', () => {
  const definitions = WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS;
  const pins = CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS;
  const scope = { workspaceId: 'ws-1' };
  it('takes recorded repository scopes, never a host path, age or binding', () => {
    const ensure = definitions['worker.git.checkout.repoShadow.ensure'];
    expect(
      ensure.params.safeParse({ scope, purpose: 'discovery' }).success,
    ).toBe(true);
    for (const extra of [
      { repoPath: '/host/repo' },
      { bindingId: '00000000-0000-4000-8000-000000000001' },
      { maxAgeMs: 0 },
    ])
      expect(
        ensure.params.safeParse({ scope, purpose: 'index', ...extra }).success,
      ).toBe(false);
    expect(
      ensure.params.safeParse({
        scope: { ...scope, worktreeId: 'wt-1' },
        purpose: 'index',
      }).success,
    ).toBe(false);
    for (const definition of Object.values(definitions))
      expect(definition.requiredGrants).toEqual(['worker.git.write']);
  });
  it('pins over the owner-only grant with an explicit repository id and opaque ids', () => {
    const acquire = pins['core.repoShadow.pin.acquire'];
    const params = {
      workspaceId: 'ws-1',
      repoId: '__workspace_root__',
      mode: 'force',
    };
    expect(acquire.params.safeParse(params).success).toBe(true);
    for (const extra of [
      { path: '/x' },
      { ttlMs: 1 },
      { ownerToken: 'x' },
      { environment: {} },
    ])
      expect(acquire.params.safeParse({ ...params, ...extra }).success).toBe(
        false,
      );
    expect(
      acquire.params.safeParse({ workspaceId: 'ws-1', mode: 'force' }).success,
    ).toBe(false);
    const leaseId = 'a'.repeat(64);
    expect(
      acquire.result.safeParse({
        leaseId,
        path: `repo-shadows/${'b'.repeat(16)}/checkout`,
        headSha: 'c'.repeat(40),
        expiresAt: 1,
      }).success,
    ).toBe(true);
    expect(
      acquire.result.safeParse({
        leaseId,
        path: '/abs/repo-shadows/x/checkout',
        headSha: 'c'.repeat(40),
        expiresAt: 1,
      }).success,
    ).toBe(false);
    expect(
      pins['core.repoShadow.pin.renew'].params.safeParse({
        leaseId: 'not-hex',
      }).success,
    ).toBe(false);
    for (const definition of Object.values(pins)) {
      expect(definition.placement).toBe('core-only');
      expect(definition.idempotency).toBe('none');
      expect(definition.requiredGrants).toEqual(['core.repoShadow.pin']);
    }
  });
});

describe('same-host repository creation contract (CAN-4096)', () => {
  const definitions = WORKER_GIT_REPOSITORY_CREATION_INSTRUCTION_DEFINITIONS;
  const bindingId = '00000000-0000-4000-8000-000000000001';
  it('defines exactly initialize and clone, outside the composed registry', () => {
    expect(Object.keys(definitions).sort()).toEqual([
      'worker.git.repository.clone',
      'worker.git.repository.initialize',
    ]);
    for (const name of Object.keys(definitions)) {
      expect(Object.hasOwn(CANOPY_INSTRUCTION_DEFINITIONS, name)).toBe(false);
      expect(canopyOperationAcceptsHostExecution(name)).toBe(true);
    }
  });
  it.each(Object.entries(definitions))(
    '%s takes only a binding, under the write grant, unkeyed',
    (_name, definition) => {
      expect(definition.placement).toBe('worker-only');
      expect(definition.idempotency).toBe('none');
      expect(definition.requiredGrants).toEqual(['worker.git.write']);
      expect(definition.params.safeParse({ bindingId }).success).toBe(true);
      for (const params of [
        {},
        { bindingId: '' },
        { bindingId: 'not-a-uuid' },
        { bindingId, _meta: {} },
        { bindingId, destination: '/host' },
        { bindingId, url: 'https://example.com/repo.git' },
      ]) {
        expect(definition.params.safeParse(params).success).toBe(false);
      }
      expect(definition.result.safeParse({}).success).toBe(true);
      expect(definition.result.safeParse({ path: '/host' }).success).toBe(
        false,
      );
    },
  );
  it.each([
    ['worker.git.repository.callerRefused', true],
    ['worker.git.repository.bindingUnavailable', true],
    ['worker.git.localMutation.bindingUnavailable', false],
  ] as const)('error code %s is declared: %s', (code, declared) => {
    const refusal = {
      kind: 'permission_denied',
      message: 'refused',
      code,
      retry: { kind: 'never' },
    };
    for (const definition of Object.values(definitions)) {
      expect(definition.error.safeParse(refusal).success).toBe(declared);
    }
  });
});

describe('worktree Git writes (CAN-5940)', () => {
  it.each([
    'worker.git.worktree.add',
    'worker.git.worktree.remove',
    'worker.git.worktree.prune',
  ] as const)(
    '%s is unkeyed and accepts no host path or params metadata',
    (name) => {
      const definition =
        WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS[name];
      const params =
        name === 'worker.git.worktree.add'
          ? {
              scope: { workspaceId: 'workspace', worktreeId: 'reserved' },
              branch: 'topic',
            }
          : {
              scope: {
                workspaceId: 'workspace',
                ...(name === 'worker.git.worktree.remove'
                  ? { worktreeId: 'task' }
                  : {}),
              },
            };
      expect(definition.params.safeParse(params).success).toBe(true);
      expect(
        definition.params.safeParse({ ...params, _meta: {} }).success,
      ).toBe(false);
      expect(
        definition.params.safeParse({ ...params, repoPath: '/host' }).success,
      ).toBe(false);
      expect(definition.idempotency).toBe('none');
      // CAN-7197: their own grant only; worker.git.write never admits them.
      expect(definition.requiredGrants).toEqual(['worker.git.worktree.write']);
    },
  );

  it('is the only family that requires worker.git.worktree.write', () => {
    expect(
      Object.entries(CANOPY_INSTRUCTION_DEFINITIONS)
        .filter(([, definition]) =>
          definition.requiredGrants.some(
            (grant) => grant === 'worker.git.worktree.write',
          ),
        )
        .map(([name]) => name)
        .sort(),
    ).toEqual([
      'worker.git.worktree.add',
      'worker.git.worktree.prune',
      'worker.git.worktree.remove',
    ]);
    // Callers that derive grants from definitions leave it out.
    expect([...WORKER_GIT_COMMAND_ONLY_GRANTS]).toEqual([
      'worker.git.worktree.write',
    ]);
  });
});

/** CAN-9221: add revision 3 carries the folder the caller expects, as a check only. */
describe('worker.git.worktree.add revision 3 (CAN-9221)', () => {
  const add =
    WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS[
      'worker.git.worktree.add'
    ];
  const base = {
    scope: { workspaceId: 'workspace', worktreeId: 'reserved' },
    branch: 'topic',
  };

  it('keeps revision 2 and 3 requests valid under the current revision', () => {
    // CAN-10710: revision 5 is current (see the revision 5 block below).
    expect(WORKER_GIT_WORKTREE_ADD_SCHEMA_REVISION).toBe(5);
    for (const params of [
      { ...base, revision: 2, startPoint: 'main' },
      { ...base, revision: 3, startPoint: 'main' },
      { ...base, revision: 3, expectedCheckoutName: 'reserved' },
      { ...base, revision: 3, expectedCheckoutName: `a${'-'.repeat(255)}` },
    ])
      expect(add.params.safeParse(params).success).toBe(true);
  });

  it('refuses an expected checkout name that is not one path segment under the checkout-name rule, and an unknown revision', () => {
    for (const params of [
      { ...base, revision: 3, expectedCheckoutName: '' },
      { ...base, revision: 3, expectedCheckoutName: 7 },
      { ...base, revision: 3, expectedCheckoutName: '..' },
      { ...base, revision: 3, expectedCheckoutName: '../reserved' },
      { ...base, revision: 3, expectedCheckoutName: 'a/b' },
      { ...base, revision: 3, expectedCheckoutName: 'a\\b' },
      {
        ...base,
        revision: 3,
        expectedCheckoutName: '/data/worktrees/reserved',
      },
      { ...base, revision: 3, expectedCheckoutName: 'Reserved' },
      { ...base, revision: 3, expectedCheckoutName: `a${'-'.repeat(256)}` },
      { ...base, revision: 6 },
    ])
      expect(add.params.safeParse(params).success).toBe(false);
  });
});

/**
 * CAN-10536: revision 4's answer says whether the add made its branch. The
 * result stays closed: `created` is its only new field, and optional, since a
 * host answers it only to a revision 4 request.
 */
describe('worker.git.worktree.add revision 4 (CAN-10536)', () => {
  const add =
    WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS[
      'worker.git.worktree.add'
    ];
  const base = {
    scope: { workspaceId: 'workspace', worktreeId: 'reserved' },
    branch: 'topic',
  };

  it('accepts revision 4 with or without a mode or an expected checkout name', () => {
    for (const params of [
      { ...base, revision: 4 },
      { ...base, revision: 4, startPoint: 'main' },
      { ...base, revision: 4, existingBranch: { namespace: 'local' } },
      { ...base, revision: 4, expectedCheckoutName: 'reserved' },
    ])
      expect(add.params.safeParse(params).success).toBe(true);
  });

  it('answers an optional boolean `created` beside the branch, and nothing else', () => {
    for (const result of [
      { branch: 'topic' },
      { branch: 'topic', created: true },
      { branch: 'topic', created: false },
    ])
      expect(add.result.safeParse(result).success).toBe(true);
    for (const result of [
      { branch: 'topic', created: 'yes' },
      { branch: 'topic', created: true, reused: false },
      { created: true },
    ])
      expect(add.result.safeParse(result).success).toBe(false);
  });
});

/**
 * CAN-10710: `forceAtTip` is a cancelled create's delete: `branch -D` only
 * while the branch still points at `tip`, so Git's own refusal keeps a branch
 * any worktree uses. A branch moved since answers
 * `worker.git.branch.headChanged`.
 */
describe('worker.git.branch.delete forceAtTip (CAN-10710)', () => {
  const base = { scope: { workspaceId: 'workspace' }, branch: 'topic' };
  const parses = (deletion: unknown): boolean =>
    canopyCore.WorkerGitBranchDeleteParamsSchema.safeParse({
      ...base,
      deletion,
    }).success;

  it('takes a full object id as its tip, and nothing else', () => {
    expect(parses({ kind: 'forceAtTip', tip: 'a'.repeat(40) })).toBe(true);
    expect(parses({ kind: 'forceAtTip', tip: 'b'.repeat(64) })).toBe(true);
    for (const deletion of [
      { kind: 'forceAtTip' },
      { kind: 'forceAtTip', tip: 'a'.repeat(39) },
      { kind: 'forceAtTip', tip: 'HEAD' },
      { kind: 'forceAtTip', tip: 'a'.repeat(40), force: true },
    ])
      expect(parses(deletion)).toBe(false);
  });

  it('answers a branch moved since with headChanged', () => {
    expect(canopyCore.WORKER_GIT_BRANCH_DELETE_ERROR_CODES).toContain(
      'worker.git.branch.headChanged',
    );
  });
});

/**
 * CAN-10710: revision 5's answer adds the commit a made branch starts at, so
 * a cancelled create deletes the branch only while it still points there.
 * The result stays closed: `commit` is a full object id, and optional, since
 * a host answers it only to a revision 5 request and only when it read one.
 */
describe('worker.git.worktree.add revision 5 (CAN-10710)', () => {
  const add =
    WORKER_GIT_WORKTREE_WRITE_INSTRUCTION_DEFINITIONS[
      'worker.git.worktree.add'
    ];
  const base = {
    scope: { workspaceId: 'workspace', worktreeId: 'reserved' },
    branch: 'topic',
  };

  it('accepts revision 5 with or without a mode or an expected checkout name', () => {
    for (const params of [
      { ...base, revision: 5 },
      { ...base, revision: 5, startPoint: 'main' },
      { ...base, revision: 5, existingBranch: { namespace: 'origin' } },
      { ...base, revision: 5, expectedCheckoutName: 'reserved' },
    ])
      expect(add.params.safeParse(params).success).toBe(true);
  });

  it('answers an optional full object id as `commit`, and nothing else', () => {
    for (const result of [
      { branch: 'topic', created: true, commit: 'a'.repeat(40) },
      { branch: 'topic', created: true, commit: 'b'.repeat(64) },
      { branch: 'topic', created: true },
      { branch: 'topic', created: false },
    ])
      expect(add.result.safeParse(result).success).toBe(true);
    for (const result of [
      { branch: 'topic', created: true, commit: 'a'.repeat(39) },
      { branch: 'topic', created: true, commit: 'A'.repeat(40) },
      { branch: 'topic', created: true, commit: 'HEAD' },
      { branch: 'topic', created: true, commit: `${'a'.repeat(40)}^{commit}` },
      { branch: 'topic', created: true, commit: 7 },
    ])
      expect(add.result.safeParse(result).success).toBe(false);
  });
});

describe('core.chat.events revision 4 chat.initiated (CAN-4174)', () => {
  const definition = CANOPY_STREAM_DEFINITIONS['core.chat.events'];
  const initiated = {
    type: 'chat.initiated',
    chatId: 'chat-1',
    userMessageId: 'message-1',
    origin: {
      kind: 'automation',
      sourceId: 'automation-1',
      occurrenceKey: 'execution-1',
    },
    presentation: 'focus',
    acceptedAt: '2026-11-16T12:00:00.000Z',
  };
  const item = {
    schemaVersion: 1,
    eventId: 'event-1',
    occurredAt: '2026-11-16T12:00:00.000Z',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    baseRevision: 0,
    revision: 1,
    changes: [initiated],
  };

  it('is a revision 4 change of the existing stream, carrying ids, an origin and a hint only', () => {
    expect(
      definition.params.safeParse({ scope: 'all', revision: 4 }).success,
    ).toBe(true);
    expect(definition.item.safeParse(item).success).toBe(true);
    for (const presentation of ['open_window', 'foreground', undefined])
      expect(
        definition.item.safeParse({
          ...item,
          changes: [{ ...initiated, presentation }],
        }).success,
      ).toBe(false);
    expect(
      definition.item.safeParse({
        ...item,
        changes: [{ ...initiated, origin: { kind: 'automation' } }],
      }).success,
    ).toBe(false);
  });

  it('is live intent only for a client attached at or before its acceptance', () => {
    // A batch replayed to a client that attached later is history: no reaction.
    expect(chatInitiatedIsLive(initiated, '2026-11-16T12:00:00.001Z')).toBe(
      false,
    );
    expect(chatInitiatedIsLive(initiated, '2026-11-16T12:00:00.000Z')).toBe(
      true,
    );
    expect(chatInitiatedIsLive(initiated, '2026-11-16T11:59:59.999Z')).toBe(
      true,
    );
    expect(
      chatInitiatedIsLive(
        { acceptedAt: 'not a time' },
        '2026-11-16T12:00:00.000Z',
      ),
    ).toBe(false);
  });
});

describe('core.chat.events revision 5 agent_work.changed (CAN-6746)', () => {
  const definition = CANOPY_STREAM_DEFINITIONS['core.chat.events'];
  const changed = {
    type: 'agent_work.changed',
    chatId: 'chat-1',
    wakeParked: { reason: 'wake_limit', since: '2026-11-18T12:00:00.000Z' },
    backgroundWork: {
      liveTaskCount: 1,
      capExpiresAt: '2026-11-18T13:00:00.000Z',
      warnAt: '2026-11-18T12:55:00.000Z',
      extendable: true,
    },
  };
  const item = (change: Record<string, unknown>): Record<string, unknown> => ({
    schemaVersion: 1,
    eventId: 'event-1',
    occurredAt: '2026-11-18T12:00:00.000Z',
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    baseRevision: 0,
    revision: 1,
    changes: [change],
  });

  it("is a revision 5 change carrying the chat's paused wake turns and background work, as core.chat.agentWork.get reads them", () => {
    expect(
      definition.params.safeParse({ scope: 'all', revision: 5 }).success,
    ).toBe(true);
    expect(definition.item.safeParse(item(changed)).success).toBe(true);
    expect(
      definition.item.safeParse(
        item({ ...changed, wakeParked: null, backgroundWork: null }),
      ).success,
    ).toBe(true);
    // Both are always sent: a missing one is not "unchanged".
    for (const field of ['wakeParked', 'backgroundWork']) {
      const missing: Record<string, unknown> = { ...changed };
      delete missing[field];
      expect(definition.item.safeParse(item(missing)).success).toBe(false);
    }
    expect(
      definition.item.safeParse(
        item({ ...changed, backgroundWork: { liveTaskCount: 1 } }),
      ).success,
    ).toBe(false);
  });
});

it('takes chat effort from the transferred manifest, never an inspection or import override', () => {
  const target = { transferId: 'export-1', workspaceId: 'project' };
  const inspect =
    CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS[
      'core.chat.transfer.import.inspect'
    ];
  const apply =
    CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS['core.chat.transfer.import'];
  const request = { ...target, _meta: { idempotencyKey: 'import-1' } };
  expect(inspect.params.parse(target)).toEqual(target);
  expect(apply.params.parse(request)).toEqual(request);
  for (const override of [
    { thinkingLevel: 'persistent' },
    { modelConfig: { thinkingLevel: 'persistent' } },
  ]) {
    expect(inspect.params.safeParse({ ...target, ...override }).success).toBe(
      false,
    );
    expect(apply.params.safeParse({ ...request, ...override }).success).toBe(
      false,
    );
  }
});

describe('read-only chat scopes (CAN-6995 S6c-1)', () => {
  const READ_ONLY_REASONS = [
    { reason: 'format_pending', retryable: true },
    { reason: 'newer_format', retryable: false },
    { reason: 'unreadable', retryable: false },
  ] as const;

  const refusal = (details: unknown): unknown => ({
    kind: 'failed_precondition',
    code: CORE_CHAT_SCOPE_READ_ONLY_CODE,
    message: 'This chat is read-only.',
    details,
    retry: { kind: 'never' },
  });

  const WRITES: readonly (readonly [string, z.ZodType])[] = [
    [
      'core.chat.create',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.create'].error,
    ],
    [
      'core.chat.update',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.update'].error,
    ],
    [
      'core.chat.archive',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.archive'].error,
    ],
    [
      'core.chat.delete',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.delete'].error,
    ],
    ['core.chat.fork', CANOPY_INSTRUCTION_DEFINITIONS['core.chat.fork'].error],
    [
      'core.chat.message.send',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.message.send'].error,
    ],
    [
      'core.chat.queue.entry.cancel',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.cancel'].error,
    ],
    [
      'core.chat.queue.entry.update',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.update'].error,
    ],
    [
      'core.chat.queue.entry.force',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.force'].error,
    ],
    [
      'core.chat.turn.resume',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.turn.resume'].error,
    ],
    [
      'core.chat.session.destroy',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.session.destroy'].error,
    ],
    [
      'core.chat.transientRetry.cancel',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.transientRetry.cancel'].error,
    ],
    [
      'core.chat.resetToPoint',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.resetToPoint'].error,
    ],
    [
      'core.chat.botDecision.override',
      CANOPY_INSTRUCTION_DEFINITIONS['core.chat.botDecision.override'].error,
    ],
    [
      'core.terminal.claude.launch',
      CANOPY_INSTRUCTION_DEFINITIONS['core.terminal.claude.launch'].error,
    ],
    [
      'core.terminal.claude.launch.settle',
      CANOPY_INSTRUCTION_DEFINITIONS['core.terminal.claude.launch.settle']
        .error,
    ],
    [
      'core.chat.visual.stage',
      CORE_CHAT_VISUAL_STAGE_INSTRUCTION_DEFINITIONS['core.chat.visual.stage']
        .error,
    ],
    [
      'core.chat.transfer.import',
      CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS['core.chat.transfer.import']
        .error,
    ],
  ];

  it.each(WRITES)(
    '%s refuses a write to a read-only scope with each typed reason',
    (_name, error) => {
      for (const details of READ_ONLY_REASONS)
        expect(error.safeParse(refusal(details)).success).toBe(true);
    },
  );

  it('ties each reason to one retryable value and refuses any other reason', () => {
    for (const details of READ_ONLY_REASONS)
      expect(CoreChatScopeReadOnlySchema.parse(details)).toEqual(details);
    for (const details of [
      { reason: 'format_pending', retryable: false },
      { reason: 'newer_format', retryable: true },
      { reason: 'unreadable', retryable: true },
      { reason: 'io', retryable: true },
      { reason: 'legacy_migration', retryable: true },
      { reason: 'format_pending' },
      { reason: 'format_pending', retryable: true, path: '/tmp/x' },
    ])
      expect(CoreChatScopeReadOnlySchema.safeParse(details).success).toBe(
        false,
      );
  });

  it('carries the reason on the scope snapshot, and its absence means writable', () => {
    const snapshot = CANOPY_QUERY_DEFINITIONS['core.chat.snapshot.get'].result;
    const result = {
      workspaceId: 'workspace-1',
      worktreeId: 'worktree-1',
      revision: 1,
      tabs: { activeTabId: '', items: [] },
      archives: [],
      runtimeByChatId: {},
      queue: [],
    };
    expect(snapshot.safeParse(result).success).toBe(true);
    for (const readOnly of READ_ONLY_REASONS)
      expect(snapshot.parse({ ...result, readOnly })).toMatchObject({
        readOnly,
      });
    expect(
      snapshot.safeParse({
        ...result,
        readOnly: { reason: 'newer_format', retryable: true },
      }).success,
    ).toBe(false);
  });
});

describe('core.feedback.* contract (CAN-4171 B2)', () => {
  const rate = CORE_FEEDBACK_INSTRUCTION_DEFINITIONS['core.feedback.turn.rate'];
  const update =
    CORE_FEEDBACK_INSTRUCTION_DEFINITIONS['core.feedback.turn.update'];
  const remove =
    CORE_FEEDBACK_INSTRUCTION_DEFINITIONS['core.feedback.turn.delete'];
  const submit = CORE_FEEDBACK_INSTRUCTION_DEFINITIONS['core.feedback.submit'];
  const list = CORE_FEEDBACK_QUERY_DEFINITIONS['core.feedback.turn.list'];
  // The rating the CAN-4171 capture golden sends.
  const RATE = {
    clientUserMessageId: 'msg-1-1795150000000',
    clientChatId: 'chat-golden',
    rating: 'down',
    provider: 'claude',
    model: 'claude-golden',
    eventType: 'worktree_chat',
    chatMode: 'canopy',
    projectId: 'project-golden',
    worktreeId: 'worktree-golden',
  };
  const FEEDBACK_ID = '2d0b9e3a-4f5c-4a7b-8c8d-9e0f1a2b3c4d';
  const MEMORY = {
    kind: 'memory_fact',
    organizationExternalId: '11111111-1111-4111-8111-111111111111',
    searchId: '22222222-2222-4222-8222-222222222222',
    factId: '33333333-3333-4333-8333-333333333333',
  };
  // The catalog renders a union as oneOf, so at most one branch may match.
  const matchingBranches = (
    schema: { options: readonly z.ZodType[] },
    value: unknown,
  ): number =>
    schema.options.filter((option) => option.safeParse(value).success).length;

  it('defines the five operations with their kinds, idempotency and grants, outside the shared registries', () => {
    expect(Object.keys(CORE_FEEDBACK_INSTRUCTION_DEFINITIONS).sort()).toEqual([
      'core.feedback.submit',
      'core.feedback.turn.delete',
      'core.feedback.turn.rate',
      'core.feedback.turn.update',
    ]);
    expect(Object.keys(CORE_FEEDBACK_QUERY_DEFINITIONS)).toEqual([
      'core.feedback.turn.list',
    ]);
    for (const definition of [rate, update, remove]) {
      expect(definition.kind).toBe('instruction');
      expect(definition.idempotency).toBe('inherent');
      expect(definition.requiredGrants).toEqual(['core.feedback.write']);
    }
    expect(submit.idempotency).toBe('keyed');
    expect(submit.requiredGrants).toEqual(['core.feedback.write']);
    expect(list.kind).toBe('query');
    expect(list.idempotency).toBe('inherent');
    expect(list.requiredGrants).toEqual(['core.feedback.read']);
    for (const name of [
      ...Object.keys(CORE_FEEDBACK_INSTRUCTION_DEFINITIONS),
      ...Object.keys(CORE_FEEDBACK_QUERY_DEFINITIONS),
    ]) {
      expect(name in CANOPY_INSTRUCTION_DEFINITIONS).toBe(false);
      expect(name in CANOPY_QUERY_DEFINITIONS).toBe(false);
    }
    // Only the standard error kinds: no typed code crosses.
    for (const definition of [rate, update, remove, list])
      expect(
        definition.error.safeParse({
          kind: 'unavailable',
          message: 'redacted',
          code: 'core.feedback.anything',
          retry: { kind: 'same_request' },
        }).success,
      ).toBe(false);
    expect(
      submit.error.safeParse({
        kind: 'unavailable',
        message: 'redacted',
        retry: { kind: 'same_idempotency_key' },
      }).success,
    ).toBe(true);
  });

  it('accepts the golden rating and refuses bad ratings, ids and caller authority in turn.rate params', () => {
    expect(rate.params.parse(RATE)).toEqual(RATE);
    expect(
      rate.params.safeParse({
        clientUserMessageId: 'm',
        clientChatId: 'c',
        rating: 'up',
      }).success,
    ).toBe(true);
    for (const bad of [
      { ...RATE, rating: 'meh' },
      { ...RATE, clientUserMessageId: '' },
      { ...RATE, clientUserMessageId: 'x'.repeat(129) },
      { ...RATE, clientChatId: '' },
      { ...RATE, accountId: 'account-a' },
      { ...RATE, apiKey: 'fake' },
      { ...RATE, workOwner: { kind: 'organization', id: 'org' } },
    ])
      expect(rate.params.safeParse(bad).success).toBe(false);
  });

  it('answers recorded or queued from turn.rate, with the id only once recorded', () => {
    for (const result of [
      { recorded: true, queued: false, feedbackId: FEEDBACK_ID },
      { recorded: false, queued: true },
      { recorded: false, queued: false },
    ])
      expect(rate.result.parse(result)).toEqual(result);
    // A queued rating has no hosted id yet: neither an empty nor a real one.
    for (const feedbackId of ['', FEEDBACK_ID])
      expect(
        rate.result.safeParse({ recorded: false, queued: true, feedbackId })
          .success,
      ).toBe(false);
    expect(
      rate.result.safeParse({ recorded: true, queued: true }).success,
    ).toBe(false);
  });

  it('needs a shared reason or a bounded comment in turn.update, and an optional id', () => {
    for (const params of [
      { clientUserMessageId: 'm', reason: 'got-stuck' },
      { clientUserMessageId: 'm', comment: 'x'.repeat(4000) },
      {
        clientUserMessageId: 'm',
        feedbackId: FEEDBACK_ID,
        reason: 'other',
        comment: 'note',
      },
    ])
      expect(update.params.safeParse(params).success).toBe(true);
    for (const params of [
      { clientUserMessageId: 'm' },
      { clientUserMessageId: 'm', feedbackId: FEEDBACK_ID },
      { clientUserMessageId: 'm', reason: 'wrong-answer' },
      { clientUserMessageId: 'm', comment: 'x'.repeat(4001) },
      { clientUserMessageId: 'm', reason: 'other', expectedRevision: 1 },
    ])
      expect(update.params.safeParse(params).success).toBe(false);
    for (const params of [
      { clientUserMessageId: 'm', reason: 'other', comment: 'note' },
      { clientUserMessageId: 'm', comment: 'note' },
    ])
      expect(matchingBranches(CoreFeedbackTurnUpdateParamsSchema, params)).toBe(
        1,
      );
    expect(update.result.parse({ recorded: false, queued: true })).toEqual({
      recorded: false,
      queued: true,
    });
  });

  it('clears by message id in turn.delete', () => {
    expect(remove.params.safeParse({ clientUserMessageId: 'm' }).success).toBe(
      true,
    );
    expect(
      remove.params.safeParse({
        clientUserMessageId: 'm',
        feedbackId: FEEDBACK_ID,
      }).success,
    ).toBe(true);
    expect(remove.params.safeParse({ feedbackId: FEEDBACK_ID }).success).toBe(
      false,
    );
    expect(remove.result.parse({ cleared: true })).toEqual({ cleared: true });
  });

  it('lists rows without comment text in turn.list, a queued row without an id', () => {
    expect(list.params.safeParse({ clientChatId: 'chat' }).success).toBe(true);
    for (const params of [
      {},
      { clientChatId: 'chat', cursor: 'x' },
      { clientChatId: 'chat', limit: 10 },
    ])
      expect(list.params.safeParse(params).success).toBe(false);
    const at = '2026-11-19T00:00:00.000Z';
    const queued = {
      clientUserMessageId: 'msg-1',
      rating: 'down',
      reason: 'got-stuck',
      hasComment: true,
      createdAt: at,
      updatedAt: at,
    };
    const recorded = {
      feedbackId: FEEDBACK_ID,
      clientUserMessageId: 'msg-2',
      rating: 'up',
      hasComment: false,
      createdAt: at,
      updatedAt: at,
    };
    expect(list.result.parse({ feedback: [queued, recorded] })).toEqual({
      feedback: [queued, recorded],
    });
    for (const row of [
      { ...queued, feedbackId: '' },
      { ...recorded, comment: 'text' },
    ])
      expect(list.result.safeParse({ feedback: [row] }).success).toBe(false);
  });

  it('takes memory_fact feedback only in submit, with a rating or a comment, and answers recorded', () => {
    for (const params of [
      { ...MEMORY, rating: 'like' },
      { ...MEMORY, comment: 'stale' },
      { ...MEMORY, rating: 'dislike', comment: 'x'.repeat(2000) },
    ])
      expect(submit.params.safeParse(params).success).toBe(true);
    for (const params of [
      MEMORY,
      { ...MEMORY, rating: 'up' },
      { ...MEMORY, comment: 'x'.repeat(2001) },
      { ...MEMORY, organizationExternalId: 'not-a-uuid', rating: 'like' },
      { ...MEMORY, searchId: 'search-1', rating: 'like' },
      { ...MEMORY, factId: 'fact-1', rating: 'like' },
      { ...MEMORY, comment: '   ' },
      { ...MEMORY, rating: 'like', comment: ' ' },
      { ...MEMORY, kind: 'product', rating: 'like' },
      { ...MEMORY, rating: 'like', title: 'Bug' },
      { ...MEMORY, rating: 'like', diagnosticsArtifactId: 'artifact' },
    ])
      expect(submit.params.safeParse(params).success).toBe(false);
    expect(submit.result.parse({ recorded: false })).toEqual({
      recorded: false,
    });
    for (const params of [
      { ...MEMORY, rating: 'like', comment: 'stale' },
      { ...MEMORY, comment: 'stale' },
    ])
      expect(matchingBranches(CoreFeedbackSubmitParamsSchema, params)).toBe(1);
    // A duplicate submission answers the original row, so the client converges.
    const original = {
      recorded: false,
      feedback: {
        rating: 'dislike',
        comment: 'stale',
        createdAt: '2026-11-19T00:00:00.000Z',
      },
    };
    expect(submit.result.parse(original)).toEqual(original);
    for (const feedback of [{}, { rating: 'up', createdAt: 'now' }])
      expect(
        submit.result.safeParse({ recorded: true, feedback }).success,
      ).toBe(false);
  });
});

describe('core.config preferences document contract (CAN-7926)', () => {
  const queries = CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS;
  const instructions = CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS;
  const get = queries['core.config.document.get'];
  const legacy = queries['core.config.legacyClientLocal.get'];
  const update = instructions['core.config.document.update'];
  const ownerUpdate = instructions['core.config.document.ownerUpdate'];
  const acknowledge = instructions['core.config.loadError.acknowledge'];
  const REVISION = `sha256:${'a'.repeat(64)}`;
  const KEYED = { _meta: { idempotencyKey: 'save-1' } };
  const AT = '2026-11-25T00:00:00.000Z';
  const LOAD_ERROR = {
    timestamp: AT,
    reason: 'parse',
    backedUp: true,
    restored: true,
  };
  const DOCUMENT = {
    revision: REVISION,
    value: { theme: 'dark', usageData: { chats: true } },
    enforcedPaths: [],
    loadError: null,
  };

  it('defines five desktop-only operations with their grants, outside every composed registry', () => {
    expect(Object.keys(queries).sort()).toEqual([
      'core.config.document.get',
      'core.config.legacyClientLocal.get',
    ]);
    expect(Object.keys(instructions).sort()).toEqual([
      'core.config.document.migrateNotificationOffer',
      'core.config.document.ownerUpdate',
      'core.config.document.update',
      'core.config.loadError.acknowledge',
    ]);
    for (const definition of [get, legacy]) {
      expect(definition.kind).toBe('query');
      expect(definition.requiredGrants).toEqual([CONFIG_GRANTS.read]);
    }
    expect(update.idempotency).toBe('keyed');
    expect(update.requiredGrants).toEqual(['core.config.document.write']);
    expect(ownerUpdate.idempotency).toBe('keyed');
    expect(ownerUpdate.requiredGrants).toEqual(['core.config.document.own']);
    // The notice belongs to the app shell: the owner path (T29).
    expect(acknowledge.idempotency).toBe('inherent');
    expect(acknowledge.requiredGrants).toEqual(['core.config.document.own']);
    expect(Object.keys(CORE_CONFIG_QUERY_DEFINITIONS)).toEqual([
      'core.config.get',
    ]);
    expect(Object.keys(CORE_CONFIG_INSTRUCTION_DEFINITIONS)).toEqual([
      'core.config.update',
    ]);
    for (const [name, definition] of [
      ...Object.entries(queries),
      ...Object.entries(instructions),
    ]) {
      expect(definition.placement).toBe('core-only');
      // Writes never reuse the per-namespace write grant.
      expect(definition.requiredGrants).not.toContain(CONFIG_GRANTS.write);
      for (const registry of [
        CANOPY_QUERY_DEFINITIONS,
        CANOPY_INSTRUCTION_DEFINITIONS,
        CORE_CONFIG_QUERY_DEFINITIONS,
        CORE_CONFIG_INSTRUCTION_DEFINITIONS,
      ])
        expect(name in registry).toBe(false);
    }
  });

  it('refuses or drops every protected key on the open path, and names them once', () => {
    expect(CONFIG_DOCUMENT_REFUSED_KEYS).toEqual([
      'approvalDefaults',
      'claudeModAdmissions',
      'claudeModsDisabled',
      'accountProxyConnection',
      'copilotAccount',
      'cursorEnabled',
    ]);
    expect(CONFIG_DOCUMENT_DROPPED_KEYS).toEqual([
      'suggestions',
      'copilotEnabled',
      'copilotVaultSelection',
      'disabledInstalledItems',
      'parkedCodexPlugins',
      'pendingInstalledItemUninstalls',
      'nativeProviderAccounts',
      'globalApprovalRules',
      'accountProxyLocalRoutingStrategy',
      'terminalSettingsRevision',
      'appAdvisorBotMode',
    ]);
    expect(new Set(CONFIG_DOCUMENT_PROTECTED_KEYS).size).toBe(17);
    expect(
      update.error.safeParse({
        kind: 'invalid_argument',
        message: 'protected',
        code: 'core.config.protectedKey',
        retry: { kind: 'never' },
      }).success,
    ).toBe(true);
    // The owner path runs no save rule, but it refuses a change to a key
    // only a core-daemon module writes (CAN-9909), and reports that refusal.
    expect(
      ownerUpdate.error.safeParse({
        kind: 'invalid_argument',
        message: 'protected',
        code: 'core.config.protectedKey',
        retry: { kind: 'never' },
      }).success,
    ).toBe(true);
    expect(
      update.result.parse({ ...DOCUMENT, dropped: ['suggestions'] }).dropped,
    ).toEqual(['suggestions']);
    expect(update.result.safeParse(DOCUMENT).success).toBe(false);
    expect(ownerUpdate.result.parse(DOCUMENT)).toEqual(DOCUMENT);
  });

  it('takes a non-empty keyed patch with an optional content revision', () => {
    for (const definition of [update, ownerUpdate]) {
      for (const params of [
        { ...KEYED, patch: { theme: 'dark' } },
        {
          ...KEYED,
          patch: { approvalDefaults: {} },
          expectedRevision: REVISION,
        },
      ])
        expect(definition.params.safeParse(params).success).toBe(true);
      for (const params of [
        { ...KEYED, patch: {} },
        { patch: { theme: 'dark' } },
        { ...KEYED, patch: { __error: {} } },
        { ...KEYED, patch: { Theme: 'dark' } },
        { ...KEYED, patch: { theme: 'dark' }, expectedRevision: 3 },
        { ...KEYED, patch: { theme: 'dark' }, expectedRevision: 'sha256:A' },
        { ...KEYED, patch: { theme: 'dark' }, namespace: 'agent' },
        {
          ...KEYED,
          patch: Object.fromEntries(
            Array.from({ length: 1025 }, (_, index) => [`key${index}`, 1]),
          ),
        },
      ])
        expect(definition.params.safeParse(params).success).toBe(false);
    }
  });

  it('reads the document with a content revision and a path-free load error', () => {
    expect(get.params.safeParse({}).success).toBe(true);
    expect(get.params.safeParse({ namespace: 'git' }).success).toBe(false);
    expect(get.result.parse(DOCUMENT)).toEqual(DOCUMENT);
    expect(
      get.result.parse({ ...DOCUMENT, loadError: LOAD_ERROR }).loadError,
    ).toEqual(LOAD_ERROR);
    for (const result of [
      { ...DOCUMENT, revision: 7 },
      { ...DOCUMENT, loadError: undefined },
      { ...DOCUMENT, loadError: { ...LOAD_ERROR, reason: 'missing' } },
    ])
      expect(get.result.safeParse(result).success).toBe(false);
  });

  it('reads legacy client-local values as read, missing or pending', () => {
    for (const result of [
      { kind: 'read', values: { theme: 'dark' } },
      { kind: 'missing' },
      { kind: 'pending', served: {} },
    ])
      expect(legacy.result.parse(result)).toEqual(result);
    for (const result of [
      { kind: 'read' },
      { kind: 'missing', values: {} },
      { kind: 'pending', values: {} },
      { kind: 'absent' },
    ])
      expect(legacy.result.safeParse(result).success).toBe(false);
  });

  it('acknowledges the named load error only', () => {
    expect(acknowledge.params.safeParse({ timestamp: AT }).success).toBe(true);
    expect(acknowledge.params.safeParse({}).success).toBe(false);
    expect(
      acknowledge.result.parse({ acknowledged: false, loadError: LOAD_ERROR }),
    ).toEqual({ acknowledged: false, loadError: LOAD_ERROR });
  });

  it('defines committed and invalidated events in the core.config family', () => {
    expect(CORE_CONFIG_EVENT_FAMILY).toBe('core.config');
    expect(CORE_CONFIG_EVENT_NAMES).toEqual([
      CORE_CONFIG_COMMITTED_EVENT,
      CORE_CONFIG_INVALIDATED_EVENT,
    ]);
    expect(CORE_CONFIG_COMMITTED_EVENT).toBe('core.config.committed');
    expect(CORE_CONFIG_INVALIDATED_EVENT).toBe('core.config.invalidated');
    const committed = {
      commit: 'preferences:1',
      previousRevision: REVISION,
      revision: `sha256:${'b'.repeat(64)}`,
      keys: ['theme'],
    };
    expect(CoreConfigCommittedPayloadSchema.parse(committed)).toEqual(
      committed,
    );
    expect(
      CoreConfigCommittedPayloadSchema.safeParse({ ...committed, revision: 2 })
        .success,
    ).toBe(false);
    expect(
      CoreConfigInvalidatedPayloadSchema.parse({ reason: 'recovered' }),
    ).toEqual({ reason: 'recovered' });
    expect(
      CoreConfigInvalidatedPayloadSchema.safeParse({ reason: 'applied' })
        .success,
    ).toBe(false);
  });
});

describe('Work Entry and sidebar-group writes, spec-first (CAN-4727 L7a)', () => {
  const workEntry = CORE_WORK_ENTRY_INSTRUCTION_DEFINITIONS;
  const sidebar = CORE_SIDEBAR_GROUP_INSTRUCTION_DEFINITIONS;
  const refusal = (code: string): Record<string, unknown> => ({
    kind: 'conflict',
    message: 'refused',
    code,
    details: { currentRevision: 'wer1-abc' },
    retry: { kind: 'after_refresh', resource: 'core.workEntry' },
  });
  const customBotProject = 'bot--01j9zx8k3m4n5p6q7r8s9t0v1w';

  it('keeps every write keyed, grant-gated and core-only, outside every composed registry', () => {
    for (const [grant, definitions] of [
      ['core.workEntry.write', workEntry],
      ['core.sidebar.write', sidebar],
    ] as const)
      for (const [name, definition] of Object.entries(definitions)) {
        expect(definition).toMatchObject({
          kind: 'instruction',
          plane: 'core',
          version:
            name === 'core.workEntry.create' || name === 'core.workEntry.delete'
              ? 2
              : 1,
          placement: 'core-only',
          idempotency: 'keyed',
          requiredGrants: [grant],
        });
        expect(Object.hasOwn(CANOPY_INSTRUCTION_DEFINITIONS, name)).toBe(false);
        expect(Object.hasOwn(CANOPY_QUERY_DEFINITIONS, name)).toBe(false);
        expect(canopyOperationAcceptsHostExecution(name)).toBe(false);
      }
  });

  it("carries today's Work Entry requests and refuses host paths and unknown fields", () => {
    const create = workEntry['core.workEntry.create'].params;
    expect(create.safeParse({ workspaceId: 'cowork-1' }).success).toBe(true);
    expect(
      create.safeParse({
        workspaceId: 'bot--b1',
        entryId: 'entry-1',
        title: '  ',
        sidebarItemGroupId: 'grp-1',
      }).success,
    ).toBe(true);
    for (const params of [
      {},
      { workspaceId: 'Cowork' },
      { workspaceId: 'cowork-1', path: '/host' },
      { workspaceId: 'cowork-1', sidebarItemGroupId: 'group-1' },
      { workspaceId: 'cowork-1', createdBy: 'bot' },
    ])
      expect(create.safeParse(params).success).toBe(false);
    // Delete and archive never remove these scopes, so create never makes them.
    for (const [workspaceId, entryId] of [
      [customBotProject, 'home'],
      ['app-advisor', 'global'],
    ])
      expect(create.safeParse({ workspaceId, entryId }).success).toBe(false);
    for (const [workspaceId, entryId] of [
      [customBotProject, 'task-01j9zx8k3m4n5p6q7r8s9t0v1w'],
      [customBotProject, 'global'],
      [customBotProject, 'home-2'],
      ['app-advisor', 'home'],
      ['app-advisor', 'global-2'],
      ['cowork-1', 'home'],
      ['cowork-1', 'global'],
      ['bot--b1', 'home'],
      [`${customBotProject}0`, 'home'],
    ])
      expect(create.safeParse({ workspaceId, entryId }).success).toBe(true);

    const update = workEntry['core.workEntry.update'].params;
    const target = { workspaceId: 'cowork-1', entryId: 'entry-1' };
    const edit = { ...target, title: 'T', status: 'done', pinned: false };
    expect(update.parse(edit)).toEqual(edit);
    expect(update.safeParse({ ...edit, hasUserChanges: true }).success).toBe(
      false,
    );
    expect(update.safeParse({ ...target, title: null }).success).toBe(true);
    expect(update.safeParse(target).success).toBe(true);
    expect(update.safeParse({ ...target, status: 'archived' }).success).toBe(
      false,
    );
    expect(update.safeParse({ ...target, lastTouchedAt: 'x' }).success).toBe(
      false,
    );

    const reorder = workEntry['core.workEntry.reorder'].params;
    expect(
      reorder.safeParse({ workspaceId: 'app-advisor', entryIds: [] }).success,
    ).toBe(true);
    expect(
      reorder.safeParse({
        workspaceId: 'cowork-1',
        entryIds: ['a', 'b'],
        expectedRevision: 'wer1-0123456789abcdef0123456789abcdef',
      }).success,
    ).toBe(true);
    expect(
      reorder.safeParse({
        workspaceId: 'cowork-1',
        entryIds: ['a'],
        expectedRevision: '',
      }).success,
    ).toBe(false);

    const archive = workEntry['core.workEntry.archive'].params;
    expect(
      archive.safeParse({
        ...target,
        lockAfterArchive: true,
        expectedCreatedAt: '2026-12-01T00:00:00.000Z',
        expectedLastTouchedAt: '2026-12-01T00:00:00.000Z',
      }).success,
    ).toBe(true);
    expect(
      archive.safeParse({ ...target, requireArchivedContainer: false }).success,
    ).toBe(false);
    expect(
      workEntry['core.workEntry.delete'].params.safeParse({
        ...target,
        lockAfterArchive: true,
      }).success,
    ).toBe(true);
  });

  it('answers reorder with its installed revision, null only for an absent Bot registry', () => {
    const result = workEntry['core.workEntry.reorder'].result;
    expect(result.safeParse({ written: false, revision: null }).success).toBe(
      true,
    );
    expect(
      result.safeParse({ written: true, revision: 'wer1-abc' }).success,
    ).toBe(true);
    expect(result.safeParse({ written: true }).success).toBe(false);
    // A write carries the revision it installed; a no-op carries none.
    expect(result.safeParse({ written: true, revision: null }).success).toBe(
      false,
    );
    expect(
      result.safeParse({ written: false, revision: 'wer1-abc' }).success,
    ).toBe(false);
  });

  it('declares the revision conflict on reorder only', () => {
    const revisionConflict = refusal('core.workEntry.revisionConflict');
    const reorderError = workEntry['core.workEntry.reorder'].error;
    expect(reorderError.safeParse(revisionConflict).success).toBe(true);
    // The conflict must hand back the revision to retry with.
    const withoutDetails = Object.fromEntries(
      Object.entries(revisionConflict).filter(([key]) => key !== 'details'),
    );
    for (const invalid of [
      withoutDetails,
      { ...revisionConflict, details: {} },
      { ...revisionConflict, details: { currentRevision: '' } },
      {
        ...revisionConflict,
        details: { currentRevision: 'wer1-abc', extra: true },
      },
      { ...revisionConflict, kind: 'failed_precondition' },
      {
        ...revisionConflict,
        retry: { kind: 'after_refresh', resource: 'core.sidebar' },
      },
      { ...revisionConflict, retry: { kind: 'never' } },
    ])
      expect(reorderError.safeParse(invalid).success).toBe(false);
    for (const name of [
      'core.workEntry.create',
      'core.workEntry.update',
      'core.workEntry.delete',
      'core.workEntry.archive',
    ] as const)
      expect(workEntry[name].error.safeParse(revisionConflict).success).toBe(
        false,
      );
    expect(
      workEntry['core.workEntry.reorder'].error.safeParse({
        ...revisionConflict,
        retry: { kind: 'same_request' },
      }).success,
    ).toBe(false);
  });

  it('declares the folder refusal on create only, and no workspace-index refusal on archive', () => {
    const declared = (
      name: keyof typeof workEntry,
      kind: string,
      code: string,
      details?: Record<string, unknown>,
    ): boolean =>
      workEntry[name].error.safeParse({
        kind,
        message: 'refused',
        code,
        ...(details === undefined ? {} : { details }),
        retry: { kind: 'never' },
      }).success;
    const folder = { folderName: 'Client notes' };
    expect(
      declared(
        'core.workEntry.create',
        'failed_precondition',
        'core.workEntry.folderMissing',
        folder,
      ),
    ).toBe(true);
    expect(
      declared(
        'core.workEntry.update',
        'failed_precondition',
        'core.workEntry.folderMissing',
        folder,
      ),
    ).toBe(false);
    // The refusal names the missing folder.
    for (const details of [undefined, {}, { folderName: '' }])
      expect(
        declared(
          'core.workEntry.create',
          'failed_precondition',
          'core.workEntry.folderMissing',
          details,
        ),
      ).toBe(false);
    // As `CoworkFolderMissingSchema`, the name has no upper bound.
    expect(
      declared(
        'core.workEntry.create',
        'failed_precondition',
        'core.workEntry.folderMissing',
        { folderName: 'x'.repeat(600) },
      ),
    ).toBe(true);
    expect(
      declared(
        'core.workEntry.create',
        'not_found',
        'core.workEntry.folderMissing',
        folder,
      ),
    ).toBe(false);
    // Each workspace refusal in its documented kind and retry.
    for (const payload of [
      {
        kind: 'failed_precondition',
        message: 'refused',
        code: 'core.workEntry.notWorkEntryWorkspace',
        retry: { kind: 'never' },
      },
      {
        kind: 'unavailable',
        message: 'refused',
        code: 'core.workEntry.workspaceUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    ]) {
      expect(
        workEntry['core.workEntry.delete'].error.safeParse(payload).success,
      ).toBe(true);
      expect(
        workEntry['core.workEntry.archive'].error.safeParse(payload).success,
      ).toBe(false);
    }
  });

  it('B-3 accepts named assignment and returns the full existing group', () => {
    const assign = sidebar['core.sidebar.group.assign'];
    expect(assign).toBeDefined();
    const params = {
      scope: { workspaceId: 'project-1' },
      itemId: 'a',
      name: 'Review',
      color: 'neutral',
    };
    expect(assign.params.safeParse(params).success).toBe(true);
    for (const extra of [
      { color: 'invalid' },
      { created: false },
      { name: undefined },
    ])
      expect(assign.params.safeParse({ ...params, ...extra }).success).toBe(
        false,
      );
    expect(
      assign.result.safeParse({
        created: false,
        group: {
          id: 'grp-review',
          name: 'Review',
          color: 'neutral',
          collapsed: true,
          keepWhenEmpty: true,
          memberIds: ['b', 'a'],
        },
      }).success,
    ).toBe(true);
    expect(CORE_SIDEBAR_GROUP_ERROR_CODES['core.sidebar.group.assign']).toEqual(
      [
        ...CORE_SIDEBAR_GROUP_ERROR_CODES['core.sidebar.group.create'],
        'core.sidebar.groupNameRequired',
      ],
    );
  });

  it('keeps group collapse out and admits at most one move anchor', () => {
    const scope = { workspaceId: 'project-1' };
    const update = sidebar['core.sidebar.group.update'].params;
    expect(
      update.safeParse({ scope, groupId: 'grp-1', name: 'Review' }).success,
    ).toBe(true);
    expect(
      update.safeParse({ scope, groupId: 'grp-1', collapsed: true }).success,
    ).toBe(false);
    expect(
      sidebar['core.sidebar.group.create'].params.safeParse({
        scope: { appAdvisor: true },
        itemId: 'entry-1',
      }).success,
    ).toBe(true);
    expect(
      sidebar['core.sidebar.group.create'].params.safeParse({
        scope: { workspaceLocalId: 'project-1' },
        itemId: 'entry-1',
      }).success,
    ).toBe(false);

    const moveItem = sidebar['core.sidebar.group.item.move'].params;
    const item = { scope, itemId: 'wt-1', groupId: null };
    expect(moveItem.safeParse(item).success).toBe(true);
    expect(moveItem.safeParse({ ...item, before: 'grp-2' }).success).toBe(true);
    expect(moveItem.safeParse({ ...item, after: 'wt-2' }).success).toBe(true);
    expect(
      moveItem.safeParse({ ...item, before: 'wt-2', after: 'wt-3' }).success,
    ).toBe(false);
    const moveGroup = sidebar['core.sidebar.group.move'].params;
    expect(
      moveGroup.safeParse({ scope, groupId: 'grp-1', after: 'wt-2' }).success,
    ).toBe(true);
    expect(
      moveGroup.safeParse({
        scope,
        groupId: 'grp-1',
        before: 'wt-2',
        after: 'wt-3',
      }).success,
    ).toBe(false);
  });

  it('answers create with the new group as stored: expanded, one member', () => {
    const result = sidebar['core.sidebar.group.create'].result;
    const group = {
      id: 'grp-1',
      name: 'Review',
      color: 'neutral',
      collapsed: false,
      memberIds: ['entry-1'],
    };
    expect(result.safeParse({ group }).success).toBe(true);
    expect(
      result.safeParse({
        group: { ...group, name: 'Group 2', labelHidden: true },
      }).success,
    ).toBe(true);
    for (const invalid of [
      { ...group, collapsed: true },
      { ...group, memberIds: [] },
      { ...group, memberIds: ['entry-1', 'entry-2'] },
      { ...group, keepWhenEmpty: true },
      { ...group, emptyAnchorId: 'entry-2' },
    ])
      expect(result.safeParse({ group: invalid }).success).toBe(false);
  });

  it('declares the commit-time pairing refusal on every group write', () => {
    const callerRefused = {
      kind: 'permission_denied',
      message: 'refused',
      code: 'core.sidebar.callerRefused',
      retry: { kind: 'never' },
    };
    for (const name of Object.keys(sidebar) as (keyof typeof sidebar)[])
      expect(sidebar[name].error.safeParse(callerRefused).success).toBe(true);
  });

  it('keeps every rule in the published JSON Schema: no refinements', () => {
    // The catalog's JSON Schema drops zod refinements, so a refined rule
    // would hold at runtime but not for a client validating the catalog.
    const refinedNodes = (schema: z.ZodType): string[] => {
      const found: string[] = [];
      z.toJSONSchema(schema, {
        io: 'input',
        unrepresentable: 'any',
        override: ({ zodSchema }): void => {
          const def = zodSchema._zod.def;
          // The catalog renders a marked JSON value as its own schema.
          if (CANOPY_JSON_VALUE_SCHEMA_MARKER in zodSchema) return;
          if (def.type === 'custom') found.push(def.type);
          for (const check of def.checks ?? [])
            if (check._zod.def.check === 'custom') found.push(def.type);
        },
      });
      return found;
    };
    // The probe sees refinements and custom schemas wherever they sit.
    expect(
      refinedNodes(
        z.union([
          z.strictObject({ a: z.number().refine(() => true) }),
          z.strictObject({ b: z.string() }).superRefine((): void => {}),
          z.strictObject({ c: z.custom<string>(() => true) }),
          z.strictObject({ d: CanopyJsonValueSchema }),
        ]),
      ).sort(),
    ).toEqual(['custom', 'number', 'object']);
    for (const definition of [
      ...Object.values(workEntry),
      ...Object.values(sidebar),
      ...Object.values(CORE_SIDEBAR_GROUP_QUERY_DEFINITIONS),
    ])
      for (const schema of [
        definition.params,
        definition.result,
        definition.error,
      ])
        expect(refinedNodes(schema)).toEqual([]);
  });

  it('defines core.sidebar.group.list query contract and bounds (CAN-9905)', () => {
    const list =
      CORE_SIDEBAR_GROUP_QUERY_DEFINITIONS['core.sidebar.group.list'];
    expect(list.kind).toBe('query');
    expect(list.requiredGrants).toEqual([CORE_SIDEBAR_GROUP_READ_GRANT]);
    expect(CORE_SIDEBAR_GROUP_READ_GRANT).toBe('core.sidebar.read');
    expect(
      list.params.safeParse({ scope: { workspaceId: 'proj-1' } }).success,
    ).toBe(true);
    expect(list.params.safeParse({ scope: { appAdvisor: true } }).success).toBe(
      true,
    );
    expect(
      list.params.safeParse({
        scope: { workspaceId: 'proj-1' },
        extra: true,
      }).success,
    ).toBe(false);
    const group = {
      id: 'grp-1',
      name: 'Alpha',
      color: 'categorical-1' as const,
      collapsed: false,
      memberIds: ['wt-1'],
    };
    expect(list.result.safeParse({ groups: [group] }).success).toBe(true);
    expect(
      list.result.safeParse({
        groups: Array.from({ length: 101 }, (_, i) => ({
          ...group,
          id: `grp-${i}`,
        })),
      }).success,
    ).toBe(false);
    for (const code of CORE_SIDEBAR_GROUP_QUERY_ERROR_CODES[
      'core.sidebar.group.list'
    ]) {
      expect(
        list.error.safeParse({
          kind: 'unavailable',
          code,
          message: 'refused',
          retry: { kind: 'never' },
        }).success,
      ).toBe(true);
    }
  });
});

describe('worker.terminal.create names its root unless it wakes (CAN-6924)', () => {
  const create = {
    scope: { chatId: 'chat-1' },
    cwdRelativePath: '',
    cols: 80,
    rows: 24,
    kind: 'interactive',
    _meta: { idempotencyKey: 'key-1' },
  };

  it('takes a waking create without a root, and refuses any other, under both revisions', () => {
    for (const [schema, revisions] of [
      [
        WORKER_TERMINAL_INSTRUCTION_DEFINITIONS['worker.terminal.create']
          .params,
        [{}],
      ],
      [
        WORKER_TERMINAL_RECORD_LIFECYCLE_INSTRUCTION_DEFINITIONS[
          'worker.terminal.create'
        ].params,
        [{}, { revision: 2 }],
      ],
    ] as const)
      for (const revision of revisions) {
        const parses = (params: object): boolean =>
          schema.safeParse({ ...create, ...revision, ...params }).success;
        expect(parses({ wake: true })).toBe(true);
        expect(parses({})).toBe(false);
        expect(parses({ wake: false })).toBe(false);
        expect(parses({ cwdRootId: 'root-1' })).toBe(true);
        expect(parses({ cwdRootId: 'root-1', wake: true })).toBe(true);
      }
  });
});

describe('CAN-6803 bounded Git fact contracts', () => {
  const scope = { workspaceId: 'workspace', worktreeId: 'worktree' };

  it('addresses recorded reference repositories without a worktree or host path', () => {
    const reference = { workspaceId: 'workspace', repoId: 'member' };
    const schema = gitFacts.WorkerGitBranchPublicationGetParamsSchema;
    expect(schema.safeParse({ scope: reference }).success).toBe(true);
    expect(schema.safeParse({ scope }).success).toBe(true);
    expect(
      schema.safeParse({ scope: { ...reference, cwd: '/tmp/repo' } }).success,
    ).toBe(false);
  });

  it('accepts bounded ref candidates and rejects revision expressions and options', () => {
    const schema = gitFacts.WorkerGitMergeBaseGetParamsSchema;
    for (const ref of [
      'HEAD',
      'main',
      'origin/topic',
      'refs/heads/topic',
      'a'.repeat(40),
      'b'.repeat(64),
    ]) {
      expect(schema.safeParse({ scope, candidates: [ref] }).success).toBe(true);
    }
    for (const ref of [
      '-main',
      'HEAD~1',
      'HEAD..main',
      'HEAD:path',
      '@{u}',
      'refs/heads/a.lock',
      'a//b',
      'a\n',
    ]) {
      expect(schema.safeParse({ scope, candidates: [ref] }).success).toBe(
        false,
      );
    }
    expect(schema.safeParse({ scope, candidates: [] }).success).toBe(false);
    expect(
      schema.safeParse({ scope, candidates: Array(65).fill('main') }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ scope, candidates: ['a'.repeat(257)] }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ scope, candidates: ['main'], cwd: '/tmp' }).success,
    ).toBe(false);
  });

  it('defines exactly the two fact reads, separate from the reserved status contract', () => {
    expect(
      Object.keys(gitFacts.WORKER_GIT_FACT_QUERY_DEFINITIONS).sort(),
    ).toEqual([
      'worker.git.branch.publication.get',
      'worker.git.mergeBase.get',
    ]);
    for (const definition of Object.values(
      gitFacts.WORKER_GIT_FACT_QUERY_DEFINITIONS,
    )) {
      expect(definition).toMatchObject({
        requiredGrants: ['worker.git.read'],
        idempotency: 'inherent',
      });
    }
  });
});

describe('approval answers grant only offered rules and secrets carry no value (CAN-9137)', () => {
  const respond =
    CORE_APPROVAL_INSTRUCTION_DEFINITIONS['core.approval.request.respond']
      .params;
  const answer = {
    requestId: 'request-1',
    policyRevision: 3,
    decision: 'allow',
    stopTurn: false,
    message: null,
    _meta: { idempotencyKey: 'key-1' },
  };
  const granting = (grantId: string | null, extra: object = {}): object => ({
    ...answer,
    revision: CORE_APPROVAL_REQUEST_RESPOND_GRANT_OFFER_REVISION,
    createRule: null,
    grantId,
    ...extra,
  });
  const parses = (params: object): boolean => respond.safeParse(params).success;

  it('keeps the existing answer and grants a rule only by offered ID at its revision', () => {
    expect(parses({ ...answer, createRule: null })).toBe(true);
    expect(parses({ ...answer, createRule: 'suggested' })).toBe(true);
    expect(parses(granting('grant-1'))).toBe(true);
    expect(parses(granting(null))).toBe(true);
    // A caller never names a scope or target of its own.
    expect(
      parses(
        granting('grant-1', {
          scope: 'global',
          target: { kind: 'tool', toolName: 'Bash' },
        }),
      ),
    ).toBe(false);
    expect(
      parses({
        ...granting(null),
        rule: { scope: 'session', target: { kind: 'tool', toolName: 'Bash' } },
      }),
    ).toBe(false);
    // An ID outside its revision, or beside a suggested rule, is refused.
    expect(parses({ ...answer, createRule: null, grantId: 'grant-1' })).toBe(
      false,
    );
    expect(parses(granting('grant-1', { createRule: 'suggested' }))).toBe(
      false,
    );
  });

  it('negotiates one revision on list, events and respond for offers, secrets and no deadline', () => {
    expect(
      CoreApprovalRequestListParamsSchema.safeParse({
        scope: { workspaceId: 'workspace-1' },
        states: ['pending'],
        cursor: null,
        limit: 50,
        revision: CORE_APPROVAL_REQUEST_LIST_GRANT_OFFER_REVISION,
      }).success,
    ).toBe(true);
    const events = {
      scope: { workspaceId: 'workspace-1' },
      cursor: null,
    };
    expect(
      CoreApprovalRequestEventsParamsSchema.safeParse({
        ...events,
        revision: CORE_APPROVAL_REQUEST_EVENTS_GRANT_OFFER_REVISION,
      }).success,
    ).toBe(true);
    expect(
      CoreApprovalRequestEventsParamsSchema.safeParse({
        ...events,
        revision: 3,
      }).success,
    ).toBe(false);
    const listed = {
      requestId: 'request-1',
      sessionId: 'session-1',
      chatId: 'chat-1',
      turnId: null,
      target: { kind: 'tool', toolName: 'Bash', providerId: null },
      explanation: '',
      policyRevision: 3,
      state: 'pending',
      requestedAt: '2026-12-07T10:00:00.000Z',
      expiresAt: null,
      subagentId: null,
      suggestedRule: null,
      presentation: {
        toolCallId: null,
        details: { kind: 'tool', toolName: 'Bash' },
        explainable: true,
        grantOffers: [
          {
            grantId: 'grant-1',
            scope: 'session',
            target: { kind: 'tool', toolName: 'Bash' },
          },
        ],
        secretInput: {
          kind: 'secret-input',
          secrets: [{ name: 'OPENROUTER_API_KEY', label: 'API key' }],
          reason: null,
        },
      },
    };
    expect(
      CoreApprovalNegotiatedListedRequestSchema.safeParse(listed).success,
    ).toBe(true);
    // The operation's own schema, which earlier readers validate with, keeps a deadline.
    expect(CoreApprovalListedRequestSchema.safeParse(listed).success).toBe(
      false,
    );
  });

  it('offers a rule target only as a path relative to a root, never a host path', () => {
    const offer = (target: object): boolean =>
      CoreApprovalGrantOfferSchema.safeParse({
        grantId: 'grant-1',
        scope: 'session',
        target,
      }).success;
    expect(
      offer({
        kind: 'file-write',
        rootId: 'root-1',
        relativePattern: 'src/**',
      }),
    ).toBe(true);
    expect(
      offer({
        kind: 'browser-upload',
        origin: 'https://example.com',
        location: { rootId: 'root-1', relativePattern: 'uploads/*.png' },
      }),
    ).toBe(true);
    expect(
      offer({ kind: 'browser-upload', origin: 'https://example.com' }),
    ).toBe(true);
    for (const relativePattern of [
      '/ws/w1/repo-a/src/**',
      '\\server\\share',
      'C:\\repo\\src',
      '../outside/**',
      'src/../../etc',
      '~/notes',
      '~',
      'a\u0001b',
      'a\tb',
      'a\u007fb',
      // A line terminator must not hide a parent segment from the check.
      'a\n/../../etc',
      'a\r/../b',
      'a\u2028/../b',
      'a\u2029/../b',
      'a\u2028b',
    ]) {
      expect(
        offer({ kind: 'file-write', rootId: 'root-1', relativePattern }),
      ).toBe(false);
      expect(
        offer({
          kind: 'browser-upload',
          origin: 'https://example.com',
          location: { rootId: 'root-1', relativePattern },
        }),
      ).toBe(false);
    }
    // The host's own rule pattern never crosses as a raw path.
    expect(offer({ kind: 'file-write', path: 'src/**' })).toBe(false);
    expect(
      offer({
        kind: 'browser-upload',
        origin: 'https://example.com',
        path: 'uploads/*.png',
      }),
    ).toBe(false);
  });

  it('never carries a secret value, at runtime or in the published schema', () => {
    const prompt = {
      kind: 'secret-input',
      secrets: [{ name: 'OPENROUTER_API_KEY', label: 'API key' }],
      reason: 'Connect the gateway.',
    };
    expect(CoreApprovalSecretInputSchema.safeParse(prompt).success).toBe(true);
    for (const key of ['value', 'secret', 'secretValue']) {
      expect(
        CoreApprovalSecretInputSchema.safeParse({ ...prompt, [key]: 'sk-1' })
          .success,
      ).toBe(false);
      expect(
        CoreApprovalSecretInputSchema.safeParse({
          ...prompt,
          secrets: [{ ...prompt.secrets[0], [key]: 'sk-1' }],
        }).success,
      ).toBe(false);
    }
    expect(parses({ ...answer, createRule: null, value: 'sk-1' })).toBe(false);
    expect(parses(granting(null, { secret: 'sk-1' }))).toBe(false);

    const published = z.toJSONSchema(CoreApprovalSecretInputSchema, {
      io: 'input',
      unrepresentable: 'any',
    }) as {
      properties: Record<string, { items?: { properties: object } }>;
      additionalProperties: unknown;
    };
    expect(Object.keys(published.properties).sort()).toEqual([
      'kind',
      'reason',
      'secrets',
    ]);
    expect(
      Object.keys(published.properties.secrets.items?.properties ?? {}).sort(),
    ).toEqual(['label', 'name']);
    expect(published.additionalProperties).toBe(false);
  });
});

describe('an earlier approval reader never sees a request with no deadline (CAN-9137)', () => {
  const base = {
    requestId: 'request-1',
    sessionId: 'session-1',
    chatId: 'chat-1',
    turnId: null,
    target: { kind: 'tool' as const, toolName: 'Bash', providerId: null },
    explanation: '',
    policyRevision: 3,
    state: 'pending' as const,
    requestedAt: '2026-12-07T10:00:00.000Z',
    expiresAt: '2026-12-07T10:10:00.000Z' as string | null,
    subagentId: null,
    suggestedRule: null,
  };
  const open = { ...base, requestId: 'request-2', expiresAt: null };
  const presentation = {
    toolCallId: null,
    details: { kind: 'tool' as const, toolName: 'Bash' },
    explainable: true,
  };
  const listResult =
    CORE_APPROVAL_QUERY_DEFINITIONS['core.approval.request.list'].result;
  const streamItem =
    CORE_APPROVAL_STREAM_DEFINITIONS['core.approval.request.events'].item;
  const respond =
    CORE_APPROVAL_INSTRUCTION_DEFINITIONS['core.approval.request.respond'];

  it('keeps the shared request schema non-null and accepts null only at the negotiated revision', () => {
    expect(CoreApprovalRequestSchema.safeParse(open).success).toBe(false);
    expect(respond.result.safeParse(open).success).toBe(false);
    expect(
      streamItem.safeParse({
        kind: 'request',
        request: open,
        occurredAt: base.requestedAt,
      }).success,
    ).toBe(false);
    expect(CoreApprovalNegotiatedRequestSchema.safeParse(open).success).toBe(
      true,
    );
    expect(
      CoreApprovalNegotiatedRequestEventsItemSchema.safeParse({
        kind: 'request',
        request: open,
        occurredAt: base.requestedAt,
      }).success,
    ).toBe(true);
  });

  it('skips a request with no deadline for a list reader at revisions 1 to 3', () => {
    for (const listed of [
      [base, open],
      [
        { ...base, presentation },
        { ...open, presentation },
      ],
      [
        { ...base, presentation: { ...presentation, deferredAt: null } },
        { ...open, presentation: { ...presentation, deferredAt: null } },
      ],
    ]) {
      const requests = listedRequestsForEarlierReader(listed);
      expect(requests.map((request) => request.requestId)).toEqual([
        'request-1',
      ]);
      expect(listResult.safeParse({ requests, nextCursor: null }).success).toBe(
        true,
      );
    }
  });

  it('drops grant offers and a secret prompt for an earlier list reader', () => {
    const [request] = listedRequestsForEarlierReader([
      {
        ...base,
        presentation: {
          ...presentation,
          grantOffers: [
            {
              grantId: 'grant-1',
              scope: 'session',
              target: { kind: 'tool', toolName: 'Bash' },
            },
          ],
          secretInput: {
            kind: 'secret-input',
            secrets: [{ name: 'API_KEY', label: 'API key' }],
            reason: null,
          },
        },
      },
    ]);
    expect(JSON.stringify(request)).toBe(
      JSON.stringify({ ...base, presentation }),
    );
  });

  it('skips a request with no deadline for an events reader without a revision', () => {
    expect(
      requestEventForEarlierReader({
        kind: 'request',
        request: open,
        occurredAt: base.requestedAt,
      }),
    ).toBeNull();
  });

  it('refuses an answer below respond revision 2 to a request with no deadline', () => {
    const params = {
      requestId: open.requestId,
      policyRevision: 3,
      decision: 'allow' as const,
      stopTurn: false,
      message: null,
      createRule: null,
      _meta: { idempotencyKey: 'key-1' },
    };
    const refusal = refuseEarlierRespond(open, params);
    expect(refusal).toMatchObject({ kind: 'failed_precondition' });
    expect(respond.error.safeParse(refusal).success).toBe(true);
    // At the negotiated revision, or with a deadline, the answer goes ahead.
    expect(
      refuseEarlierRespond(open, {
        ...params,
        revision: 2,
        grantId: null,
      }),
    ).toBeNull();
    expect(refuseEarlierRespond(base, params)).toBeNull();
  });

  it('passes a request with a deadline to every earlier reader byte for byte', () => {
    for (const listed of [
      base,
      { ...base, presentation },
      { ...base, presentation: { ...presentation, deferredAt: null } },
    ])
      expect(JSON.stringify(listedRequestsForEarlierReader([listed]))).toBe(
        JSON.stringify([listed]),
      );
    const event = {
      kind: 'request' as const,
      request: base,
      occurredAt: base.requestedAt,
    };
    expect(JSON.stringify(requestEventForEarlierReader(event))).toBe(
      JSON.stringify(event),
    );
    for (const item of [
      {
        kind: 'resolved' as const,
        requestId: 'request-1',
        state: 'allowed' as const,
        occurredAt: base.requestedAt,
      },
      {
        kind: 'policy_invalidated' as const,
        previousRevision: 2,
        revision: 3,
        occurredAt: base.requestedAt,
      },
    ])
      expect(requestEventForEarlierReader(item)).toBe(item);
  });
});

describe('core client requests are cataloged, not served (CAN-9137)', () => {
  const respond =
    CORE_CLIENT_REQUEST_INSTRUCTION_DEFINITIONS['core.client.request.respond'];
  const requests =
    CORE_CLIENT_REQUEST_STREAM_DEFINITIONS['core.client.requests'];
  const events =
    CORE_CLIENT_REQUEST_STREAM_DEFINITIONS['core.client.request.events'];
  const at = '2026-12-05T10:00:00.000Z';

  it('stays out of the dispatched registries until a core serves it', () => {
    expect(Object.keys(CORE_CLIENT_REQUEST_INSTRUCTION_DEFINITIONS)).toEqual([
      'core.client.request.respond',
    ]);
    expect(Object.keys(CORE_CLIENT_REQUEST_STREAM_DEFINITIONS)).toEqual([
      'core.client.requests',
      'core.client.request.events',
    ]);
    // Composing proves the names are disjoint from the dispatched registries.
    expect(() =>
      composeCanopyInstructionRegistries(
        CANOPY_INSTRUCTION_DEFINITIONS,
        CORE_CLIENT_REQUEST_INSTRUCTION_DEFINITIONS,
      ),
    ).not.toThrow();
    expect(() =>
      composeCanopyStreamRegistries(
        CANOPY_STREAM_DEFINITIONS,
        CORE_CLIENT_REQUEST_STREAM_DEFINITIONS,
      ),
    ).not.toThrow();
    for (const definition of [respond, requests, events]) {
      expect(definition.placement).toBe('core-only');
      expect(definition.requiredGrants).toEqual(['core.client.respond']);
    }
    expect(respond.idempotency).toBe('keyed');
    expect(requests.idempotency).toBe('inherent');
    expect(events.idempotency).toBe('inherent');
  });

  it('takes one keyed answer per request and refuses any other shape', () => {
    const answer = {
      requestId: 'request-1',
      outcome: { kind: 'declined', reason: 'user_declined' },
      _meta: { idempotencyKey: 'key-1' },
    };
    const parses = (params: object): boolean =>
      respond.params.safeParse(params).success;
    expect(parses(answer)).toBe(true);
    expect(parses({ ...answer, _meta: {} })).toBe(false);
    expect(parses({ ...answer, leaseId: 'lease-1' })).toBe(false);
    expect(
      parses({
        ...answer,
        outcome: {
          kind: 'completed',
          resultSchemaId: 'schema-1',
          result: { ok: true },
        },
      }),
    ).toBe(true);
    expect(
      parses({
        ...answer,
        outcome: {
          kind: 'failed',
          errorKind: 'cancelled',
          code: 'client.cancelled',
          message: 'closed',
        },
      }),
    ).toBe(true);
    expect(
      parses({ ...answer, outcome: { kind: 'declined', reason: 'timeout' } }),
    ).toBe(false);
    expect(
      parses({ ...answer, outcome: { kind: 'approved', reason: 'ok' } }),
    ).toBe(false);
  });

  it('closes each request kind and each event', () => {
    const request = {
      requestId: 'request-1',
      leaseId: 'lease-1',
      kind: 'presentation',
      payload: {
        kind: 'presentation',
        request: 'show_files',
        resourceRefs: [{ kind: 'artifact', id: 'artifact-1' }],
        message: null,
      },
      createdAt: at,
      deadlineAt: at,
      cancellationToken: 'token-1',
    };
    const item = (value: object): boolean =>
      requests.item.safeParse(value).success;
    expect(item(request)).toBe(true);
    expect(item({ ...request, extra: true })).toBe(false);
    expect(
      item({
        ...request,
        payload: {
          ...request.payload,
          resourceRefs: [{ kind: 'artifact', id: 'a', digest: 'not-hex' }],
        },
      }),
    ).toBe(false);
    expect(
      item({
        ...request,
        kind: 'native_intent',
        payload: {
          kind: 'native_intent',
          intent: 'reveal_file',
          parameters: [{ name: 'path', value: 'notes.md' }],
        },
      }),
    ).toBe(true);
    expect(
      item({
        ...request,
        kind: 'native_intent',
        payload: { kind: 'native_intent', intent: 'run_shell', parameters: [] },
      }),
    ).toBe(false);

    const cancelled = {
      kind: 'cancelled',
      requestId: 'request-1',
      reason: 'lease_lost',
      occurredAt: at,
    };
    expect(events.item.safeParse(cancelled).success).toBe(true);
    expect(
      events.item.safeParse({ ...cancelled, reason: 'expired' }).success,
    ).toBe(false);
    expect(
      events.item.safeParse({
        kind: 'completed',
        requestId: 'request-1',
        duplicate: false,
        occurredAt: at,
      }).success,
    ).toBe(true);
  });

  it('pins each request kind to its own payload, in the published schema too', () => {
    const base = {
      requestId: 'request-1',
      leaseId: 'lease-1',
      createdAt: at,
      deadlineAt: at,
      cancellationToken: 'token-1',
    };
    const payloads = {
      interface_tool: {
        kind: 'interface_tool',
        toolName: 'show_preview',
        argumentsSchemaId: 'args-1',
        resultSchemaId: 'result-1',
        arguments: { path: 'notes.md' },
      },
      native_intent: {
        kind: 'native_intent',
        intent: 'reveal_file',
        parameters: [{ name: 'path', value: 'notes.md' }],
      },
      presentation: {
        kind: 'presentation',
        request: 'focus_chat',
        resourceRefs: [],
        message: null,
      },
    } as const;
    for (const kind of CORE_CLIENT_REQUEST_KINDS)
      expect(
        requests.item.safeParse({ ...base, kind, payload: payloads[kind] })
          .success,
      ).toBe(true);
    expect(
      requests.item.safeParse({
        ...base,
        kind: 'presentation',
        payload: payloads.native_intent,
      }).success,
    ).toBe(false);

    const published = z.toJSONSchema(requests.item, {
      io: 'output',
      unrepresentable: 'any',
    }) as { oneOf?: { properties: { kind: { const?: string } } }[] };
    expect(
      published.oneOf?.map((variant) => variant.properties.kind.const),
    ).toEqual([...CORE_CLIENT_REQUEST_KINDS]);
  });
});

describe('shared-plugin cloud op results are typed (CAN-9911)', () => {
  const ref = {
    type: 'plugin',
    marketplace: { type: 'github', repo: 'owner/repo' },
    plugin_name: 'my-plugin',
  };
  const row = {
    canUpdate: true,
    canDelete: false,
    owner: {
      type: 'team',
      id: 't1',
      name: 'Team',
      organization: { id: 'o1', name: null },
    },
    shareScope: 'team',
    createdBy: { id: 'u1', name: null },
    externalId: 'p-1',
    refKey: 'plugin:github:owner/repo:my-plugin',
    ref,
    name: 'My Plugin',
    description: null,
    marketplaceOrigin: 'github:owner/repo',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    publicShare: null,
  };
  const publicShare = {
    externalId: 'pub-1',
    pinnedRefKey: 'plugin:github:owner/repo:my-plugin',
    upToDate: false,
    sharePath: '/p/pub-1',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const cases: ReadonlyArray<{
    op: string;
    result: z.ZodType;
    valid: unknown;
    malformed: readonly unknown[];
  }> = [
    {
      op: 'core.catalog.plugin.shared.list',
      result:
        CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS[
          'core.catalog.plugin.shared.list'
        ].result,
      valid: { data: [row, { ...row, owner: { type: 'system' } }] },
      malformed: [null, [row], { data: [{ externalId: 'p-1' }] }],
    },
    {
      op: 'core.catalog.plugin.shared.get',
      result:
        CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS[
          'core.catalog.plugin.shared.get'
        ].result,
      valid: { ...row, publicShare },
      malformed: [null, { ...row, owner: { type: 'personal' } }],
    },
    {
      op: 'core.catalog.plugin.shared.create',
      result:
        CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS[
          'core.catalog.plugin.shared.create'
        ].result,
      valid: row,
      malformed: [{ ...row, ref: { type: 'collection' } }, { ok: true }],
    },
    {
      op: 'core.catalog.plugin.shared.update',
      result:
        CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS[
          'core.catalog.plugin.shared.update'
        ].result,
      valid: { ...row, canUpdate: undefined, canDelete: undefined },
      malformed: [
        { ...row, shareScope: 'public' },
        { ...row, ref: { ...ref, plugin_name: '' } },
      ],
    },
    {
      op: 'core.catalog.plugin.shared.delete',
      result:
        CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS[
          'core.catalog.plugin.shared.delete'
        ].result,
      valid: null,
      malformed: [undefined, {}, { success: true }],
    },
    {
      op: 'core.catalog.plugin.shared.publishToPublic',
      result:
        CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS[
          'core.catalog.plugin.shared.publishToPublic'
        ].result,
      valid: { publicShare },
      malformed: [publicShare, { publicShare: { externalId: 'pub-1' } }],
    },
    {
      op: 'core.catalog.plugin.shared.revokePublic',
      result:
        CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS[
          'core.catalog.plugin.shared.revokePublic'
        ].result,
      valid: null,
      malformed: [undefined, { publicShare }],
    },
  ];

  it('covers all seven ops', () => {
    expect(cases.map((c) => c.op).sort()).toEqual(
      [
        ...Object.keys(CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS),
        ...Object.keys(CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS),
      ].sort(),
    );
  });

  it.each(cases)(
    '$op accepts the cloud payload and refuses malformed ones',
    (c) => {
      expect(c.result.safeParse(c.valid).success).toBe(true);
      for (const bad of c.malformed) {
        expect(c.result.safeParse(bad).success).toBe(false);
      }
    },
  );

  it('strips unknown cloud fields instead of refusing a newer server', () => {
    const parsed = CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS[
      'core.catalog.plugin.shared.get'
    ].result.parse({ ...row, futureField: 1 });
    expect(parsed).toEqual(row);
    const nested = CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS[
      'core.catalog.plugin.shared.list'
    ].result.parse({
      data: [
        {
          ...row,
          owner: { ...row.owner, futureField: 1 },
          createdBy: { ...row.createdBy, futureField: 1 },
          ref: {
            ...ref,
            version: 'v2',
            marketplace: { ...ref.marketplace, futureField: 1 },
          },
          publicShare: { ...publicShare, futureField: 1 },
        },
      ],
    });
    expect(nested).toEqual({ data: [{ ...row, publicShare }] });
  });

  it('reads back every ref the cloud accepts, with no catalog length caps', () => {
    // The cloud normalizer has no name or repo length limit, so a stored row
    // with a long name must not fail get, create, update or list.
    const long = {
      ...row,
      ref: { ...ref, plugin_name: 'p'.repeat(300) },
      name: 'n'.repeat(300),
    };
    for (const definition of [
      CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS[
        'core.catalog.plugin.shared.get'
      ],
      CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS[
        'core.catalog.plugin.shared.create'
      ],
      CORE_CATALOG_PLUGIN_SHARED_INSTRUCTION_DEFINITIONS[
        'core.catalog.plugin.shared.update'
      ],
    ]) {
      expect(definition.result.safeParse(long).success).toBe(true);
    }
    expect(
      CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS[
        'core.catalog.plugin.shared.list'
      ].result.safeParse({ data: [long] }).success,
    ).toBe(true);
    for (const skillOrCodex of [
      {
        type: 'skill',
        source: { type: 'builtin', id: 'app' },
        skill_name: 's'.repeat(300),
      },
      {
        type: 'codex_plugin',
        marketplace: { type: 'codex-builtin', id: 'openai-curated' },
        plugin_name: 'codex-security',
      },
    ]) {
      expect(
        CORE_CATALOG_PLUGIN_SHARED_QUERY_DEFINITIONS[
          'core.catalog.plugin.shared.get'
        ].result.safeParse({ ...row, ref: skillOrCodex }).success,
      ).toBe(true);
    }
  });
});

describe('core.catalog.claudeMods.* protocol schemas (CAN-9911)', () => {
  it('accepts valid get/update payloads and rejects unknown fields or host paths', () => {
    const getDef =
      CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS['core.catalog.claudeMods.get'];
    const updateDef =
      CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS[
        'core.catalog.claudeMods.update'
      ];

    expect(
      getDef.params.safeParse({
        admissionEnabled: true,
        pluginId: 'demo@builtin/app',
        claudeConfigDirHash: 'a'.repeat(64),
      }).success,
    ).toBe(true);
    expect(
      getDef.params.safeParse({
        admissionEnabled: true,
        claudeConfigDirHash: '/Users/alice/.claude',
      }).success,
    ).toBe(false);
    expect(
      getDef.params.safeParse({
        admissionEnabled: true,
        unknownField: true,
      }).success,
    ).toBe(false);

    expect(
      updateDef.params.safeParse({
        admissionEnabled: true,
        update: {
          action: 'allow',
          pluginId: 'demo@local',
          contentDigest: `sha256:${'b'.repeat(64)}`,
        },
        claudeConfigDirHash: 'c'.repeat(64),
      }).success,
    ).toBe(true);
    expect(
      updateDef.result.safeParse({
        ok: true,
        state: {
          enabled: true,
          modsDisabled: false,
          authorityUnreadable: false,
        },
      }).success,
    ).toBe(true);
    expect(
      updateDef.result.safeParse({ ok: false, code: 'digest-changed' }).success,
    ).toBe(true);
    expect(
      updateDef.result.safeParse({ ok: false, code: 'not-a-valid-code' })
        .success,
    ).toBe(false);
  });
});

describe('core.pipeline.execution.advisor.{get,list} contract (CAN-9910 P-Adv)', () => {
  const executionQueryDefs: Readonly<
    Record<string, CanopyQueryDefinition | undefined>
  > = CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS;

  function makePortableReport(index: number): Record<string, unknown> {
    return {
      version: 1,
      reportId: `rep-${String(index).padStart(2, '0')}`,
      executionId: 'exec-adv-1',
      kind: index === 1 ? 'initial' : index === 50 ? 'final' : 'periodic',
      generatedAt: `2026-12-12T10:${String(index % 60).padStart(2, '0')}:00.000Z`,
      pipelineStatus: index === 50 ? 'success' : 'running',
      health: {
        status: index === 50 ? 'complete' : 'healthy',
        score: 92,
        summary: `Report ${index}`,
        evidence: ['All steps green'],
        blockers: [],
      },
      eta: {
        status: index === 50 ? 'complete' : 'available',
        confidence: 'high',
        rationale: 'Steady throughput',
      },
      inefficiencies: [],
      summary: `Summary ${index}`,
      recommendations: [],
    };
  }

  function makePortableSnapshot(
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const reports = Array.from({ length: 50 }, (_, index) =>
      makePortableReport(index + 1),
    );
    return {
      version: 1,
      executionId: 'exec-adv-1',
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      thinkingLevel: 'high',
      sdkSessionId: 'sdk-session-1',
      status: 'completed',
      turnCount: 3,
      backoffIndex: 0,
      lastUpdatedAt: '2026-12-12T10:50:00.000Z',
      pipelineStartedAt: '2026-12-12T10:00:00.000Z',
      finalizedCompletedAt: '2026-12-12T10:50:00.000Z',
      reports,
      latestReport: reports[reports.length - 1],
      ...overrides,
    };
  }

  it('registers core.pipeline.execution.advisor.get and .list under core.pipeline.execution.read', () => {
    const getDef = executionQueryDefs['core.pipeline.execution.advisor.get'];
    const listDef = executionQueryDefs['core.pipeline.execution.advisor.list'];

    expect(getDef).toBeDefined();
    expect(listDef).toBeDefined();
    for (const def of [getDef, listDef]) {
      expect(def).toMatchObject({
        kind: 'query',
        plane: 'core',
        domain: 'pipeline',
        version: 1,
        placement: 'core-only',
        idempotency: 'inherent',
        requiredGrants: [PIPELINE_EXECUTION_GRANTS.read],
      });
    }
  });

  it('validates advisor.get and advisor.list params and rejects empty, oversized, or unknown fields', () => {
    const getDef = executionQueryDefs['core.pipeline.execution.advisor.get'];
    const listDef = executionQueryDefs['core.pipeline.execution.advisor.list'];

    expect(getDef).toBeDefined();
    expect(listDef).toBeDefined();
    if (!getDef || !listDef) return;

    expect(getDef.params.safeParse({ executionId: 'exec-adv-1' }).success).toBe(
      true,
    );
    expect(getDef.params.safeParse({ executionId: '' }).success).toBe(false);
    expect(
      getDef.params.safeParse({ executionId: 'x'.repeat(513) }).success,
    ).toBe(false);
    expect(
      getDef.params.safeParse({ executionId: 'exec-adv-1', extra: true })
        .success,
    ).toBe(false);

    expect(listDef.params.safeParse({}).success).toBe(true);
    expect(
      listDef.params.safeParse({ executionIds: ['exec-adv-1', 'exec-adv-2'] })
        .success,
    ).toBe(true);
    expect(listDef.params.safeParse({ executionIds: [''] }).success).toBe(
      false,
    );
    expect(
      listDef.params.safeParse({ executionIds: ['exec-adv-1'], extra: true })
        .success,
    ).toBe(false);
  });

  it('accepts portable advisor snapshot DTOs with 50-report history and optional pipelineStartedAt', () => {
    const getDef = executionQueryDefs['core.pipeline.execution.advisor.get'];
    const listDef = executionQueryDefs['core.pipeline.execution.advisor.list'];

    expect(getDef).toBeDefined();
    expect(listDef).toBeDefined();
    if (!getDef || !listDef) return;

    const full = makePortableSnapshot();
    const withoutStartedAt = makePortableSnapshot();
    Reflect.deleteProperty(withoutStartedAt, 'pipelineStartedAt');

    expect(getDef.result.safeParse({ snapshot: full }).success).toBe(true);
    expect(
      getDef.result.safeParse({ snapshot: withoutStartedAt }).success,
    ).toBe(true);
    expect(getDef.result.safeParse({ snapshot: null }).success).toBe(true);
    expect(
      listDef.result.safeParse({ snapshots: [full, withoutStartedAt] }).success,
    ).toBe(true);
  });

  it('prevents host paths (executionDataDir, stateFilePath) from passing through advisor DTO schemas', () => {
    const getDef = executionQueryDefs['core.pipeline.execution.advisor.get'];
    const listDef = executionQueryDefs['core.pipeline.execution.advisor.list'];

    expect(getDef).toBeDefined();
    expect(listDef).toBeDefined();
    if (!getDef || !listDef) return;

    const withHostPaths = makePortableSnapshot({
      executionDataDir: '/Users/alice/.canopy/pipeline-executions/exec-adv-1',
      stateFilePath: '/Users/alice/.canopy/pipeline-executions/exec-adv-1.json',
    });

    const getParsed = getDef.result.safeParse({ snapshot: withHostPaths });
    if (getParsed.success) {
      const serialized = JSON.stringify(getParsed.data);
      expect(serialized).not.toContain('executionDataDir');
      expect(serialized).not.toContain('stateFilePath');
      expect(serialized).not.toContain('/Users/alice');
    }

    const listParsed = listDef.result.safeParse({ snapshots: [withHostPaths] });
    if (listParsed.success) {
      const serialized = JSON.stringify(listParsed.data);
      expect(serialized).not.toContain('executionDataDir');
      expect(serialized).not.toContain('stateFilePath');
      expect(serialized).not.toContain('/Users/alice');
    }
  });
});

describe('core.chat.history.archive.get is spec-first and closed (CAN-9199 S37)', () => {
  const operation = 'core.chat.history.archive.get';
  const definition = CORE_CHAT_HISTORY_ARCHIVE_QUERY_DEFINITIONS[operation];
  const createdAt = '2026-11-17T01:00:00.000Z';
  const row = (
    blocks: Record<string, unknown>[],
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: 'row',
    role: 'user',
    timestamp: 1,
    blocks,
    ...extra,
  });
  const tab = (
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: 'archived-chat',
    title: 'Archived chat',
    createdAt,
    description: 'Chat about plans',
    messages: [row([{ type: 'text', text: 'Archived prompt' }])],
    ...extra,
  });
  const result = (archived: Record<string, unknown> | null): unknown => ({
    snapshot:
      archived === null
        ? null
        : {
            version: 1,
            projectId: 'standalone-project',
            chatId: 'archived-chat',
            archivedAt: createdAt,
            tab: archived,
          },
    transcriptScope: {
      projectId: 'standalone-project',
      worktreeId: 'home',
      chatId: 'archived-chat',
      standaloneHistory: true,
    },
    summary: 'Summary',
    legacySummaryOnly: false,
  });
  const accepts = (archived: Record<string, unknown> | null): boolean =>
    definition.result.safeParse(result(archived)).success;
  const window = (
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    totalMessages: 1,
    transcriptRevision: 1,
    ...extra,
  });

  it('is a closed core.chat.read query outside every composed registry', () => {
    expect(definition).toMatchObject({
      kind: 'query',
      plane: 'core',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.chat.read'],
    });
    expect(Object.hasOwn(CANOPY_QUERY_DEFINITIONS, operation)).toBe(false);
    const params = { projectId: 'standalone-project', chatId: 'archived-chat' };
    expect(definition.params.parse(params)).toEqual(params);
    for (const invalid of [
      { projectId: 'standalone-project' },
      { ...params, worktreeId: 'home' },
      { ...params, chatId: '' },
    ])
      expect(definition.params.safeParse(invalid).success).toBe(false);
  });

  it('returns a portable tab, a missing archive and a typed invalidState', () => {
    expect(accepts(tab())).toBe(true);
    expect(accepts(null)).toBe(true);
    expect(
      definition.error.safeParse({
        kind: 'failed_precondition',
        code: 'core.chat.history.archive.get.invalidState',
        message: 'The archived chat could not be loaded.',
        retry: { kind: 'never' },
      }).success,
    ).toBe(true);
  });

  it('refuses every host-owned tab field and row, one at a time', () => {
    const image = { type: 'image', alt: 'Shot', dataUrl: 'data:,' };
    const compaction = {
      type: 'compaction_info',
      timestamp: 1,
      provider: 'claude',
      interfaceMode: 'canopy',
      summary: 'Compacted',
    };
    expect(accepts(tab({ messages: [row([image]), row([compaction])] }))).toBe(
      true,
    );
    for (const unportable of [
      // Fields the archive keeps host-side (S39 Run 1).
      tab({ filePath: '/host/chat.md' }),
      tab({ pendingRevertAttachmentPath: '/host/revert.txt' }),
      tab({ providerSessionId: 'provider-session' }),
      tab({ sessionResumeFailure: { kind: 'resume-failed' } }),
      tab({ messages: [row([], { attachmentPaths: ['/host/a.txt'] })] }),
      tab({ messages: [row([{ type: 'text', text: 'x' }], { hidden: true })] }),
      // Turn and continuation deliverables (S39 Run 2 finding 1).
      tab({
        transcriptWindow: window({
          turns: [{ id: 't', files: [{ path: 'rel/out.md' }] }],
        }),
      }),
      tab({
        transcriptWindow: window({
          turns: [
            {
              id: 't',
              continuations: { next: { files: [{ path: 'rel/out.md' }] } },
            },
          ],
        }),
      }),
      // File mention paths (Run 2 finding 2) and MCP recovery rows (finding 3).
      tab({
        messages: [
          row([
            {
              type: 'file_references',
              references: [{ displayPath: 'src/a.ts', kind: 'attachment' }],
            },
          ]),
        ],
      }),
      tab({
        messages: [row([{ type: 'mcp_activation', record: {} }])],
      }),
      // Provider sessions and fallback ids (Run 3 finding 2).
      tab({ messages: [row([{ ...compaction, sessionId: 's' }])] }),
      tab({ messages: [row([{ ...compaction, sourceEventId: 'e' }])] }),
      tab({
        messages: [
          row([
            {
              type: 'text',
              text: 'x',
              sessionResumeFailure: { kind: 'resume-failed' },
            },
          ]),
        ],
      }),
      tab({
        messages: [
          row([{ type: 'text', text: 'x' }], { id: 'postcompact:s:1:d' }),
        ],
      }),
      tab({
        transcriptWindow: window({
          latestHumanMessage: row([{ type: 'text', text: 'x' }], {
            hidden: true,
          }),
        }),
      }),
      // Relative image and compaction paths, a file tab description (finding 5).
      tab({ messages: [row([{ ...image, path: 'rel/shot.png' }])] }),
      tab({
        messages: [row([{ ...compaction, transcriptPath: 'rel/t.jsonl' }])],
      }),
      tab({ kind: 'file', description: 'src/open.ts' }),
    ])
      expect(accepts(unportable)).toBe(false);
  });
});

describe('core.chat.turn.cancel attempt arm (CAN-9909 8-C D4-Stop)', () => {
  const attempt = {
    scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
    messageId: 'm-1',
    eventNamespace: 'initial',
    attemptRef: 'attempt-1',
    admissionGeneration: 1,
    turnRunId: 'run-1',
    stopRequestId: 'stop-1',
  };
  const definition = CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.cancel'];
  const accepts = (params: Record<string, unknown>): boolean =>
    definition.params.safeParse({ chatId: 'chat-1', reason: 'user', ...params })
      .success;

  it('names exactly one of turnId, firstMessage and attempt; the legacy arms are unchanged', () => {
    expect(accepts({ attempt })).toBe(true);
    expect(accepts({ turnId: 'm-1' })).toBe(true);
    expect(accepts({ firstMessage: 'stop' })).toBe(true);
    expect(accepts({})).toBe(false);
    expect(accepts({ attempt, turnId: 'm-1' })).toBe(false);
    expect(accepts({ attempt, firstMessage: 'dismiss' })).toBe(false);
    expect(accepts({ turnId: 'm-1', firstMessage: 'stop' })).toBe(false);
    expect(accepts({ attempt: { ...attempt, stopRequestId: undefined } })).toBe(
      false,
    );
    expect(accepts({ attempt: { ...attempt, extra: 1 } })).toBe(false);
    expect(definition.idempotency).toBe('inherent');
  });

  it('answers attemptStop only from its closed set', () => {
    const summary = {
      chatId: 'chat-1',
      workspaceId: 'ws-1',
      worktreeId: 'wt-1',
      title: 'Chat',
      state: 'idle',
      revision: 3,
      createdAt: '2026-12-14T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
    };
    for (const attemptStop of ['stopped', 'already_settled', 'not_found'])
      expect(
        definition.result.safeParse({ ...summary, attemptStop }).success,
      ).toBe(true);
    expect(definition.result.safeParse(summary).success).toBe(true);
    expect(
      definition.result.safeParse({ ...summary, attemptStop: 'cancelled' })
        .success,
    ).toBe(false);
  });
});

describe('workspace settings and reference repository status on core-daemon (CAN-9912)', () => {
  const settings =
    CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS['core.workspace.settings.get'];
  const instructions = CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS;
  const events =
    CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS[
      'core.workspace.referenceRepo.status.events'
    ];
  it('needs the peer-only local repository read grant, core-only', () => {
    for (const definition of [
      settings,
      events,
      ...Object.values(instructions),
    ]) {
      expect(definition.placement).toBe('core-only');
      expect(definition.idempotency).toBe('inherent');
      expect(definition.requiredGrants).toEqual([
        'core.workspace.localRepository.read',
      ]);
    }
  });
  it('takes ids only, bounded, never a path', () => {
    expect(settings.params.safeParse({ workspaceId: 'ws-1' }).success).toBe(
      true,
    );
    expect(
      settings.params.safeParse({ workspaceId: 'ws-1', repoPath: '/x' })
        .success,
    ).toBe(false);
    const refresh = instructions['core.workspace.referenceRepo.refresh'];
    expect(refresh.params.safeParse({ workspaceId: 'ws-1' }).success).toBe(
      false,
    );
    expect(
      refresh.params.safeParse({ workspaceId: 'ws-1', force: true }).success,
    ).toBe(true);
    const sync = instructions['core.workspace.referenceRepo.tracked.sync'];
    const ids = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `ws-${i}`);
    expect(
      sync.params.safeParse({
        workspaceIds: ids(4096),
        preserveWorkspaceIds: [],
      }).success,
    ).toBe(true);
    expect(
      sync.params.safeParse({
        workspaceIds: ids(4097),
        preserveWorkspaceIds: [],
      }).success,
    ).toBe(false);
    expect(
      sync.params.safeParse({
        workspaceIds: [{ id: 'ws-1', sourceRepoPath: '/x' }],
        preserveWorkspaceIds: [],
      }).success,
    ).toBe(false);
  });
  it('streams the desktop status event shape', () => {
    const status = {
      referenceRepoPath: '/r',
      healthy: false,
      warnings: [{ code: 'shadow-sync-failed', message: 'Shadow sync failed' }],
      lastCheckedAt: '2026-12-14T00:00:00.000Z',
    };
    for (const item of [
      { workspaceId: 'ws-1', status, didUpdateReferenceRepo: false },
      { workspaceId: 'ws-1', status: null, didUpdateReferenceRepo: true },
    ])
      expect(events.item.safeParse(item).success).toBe(true);
    expect(events.item.safeParse({ workspaceId: 'ws-1', status }).success).toBe(
      false,
    );
  });
});

describe('Home baseline file index on core-daemon (CAN-9912 G3)', () => {
  // Read loosely: the red head has no such definition yet.
  const baseline = Reflect.get(
    CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
    'core.workspace.baselineFileIndex.get',
  ) as
    | {
        placement: string;
        idempotency: string;
        requiredGrants: readonly string[];
        params: { safeParse(value: unknown): { success: boolean } };
        result: { safeParse(value: unknown): { success: boolean } };
      }
    | undefined;
  it('is a core-only query on the local repository read, ids only', () => {
    expect(baseline?.placement).toBe('core-only');
    expect(baseline?.idempotency).toBe('inherent');
    expect(baseline?.requiredGrants).toEqual([
      'core.workspace.localRepository.read',
    ]);
    const params = baseline?.params;
    for (const [value, accepted] of [
      [{ workspaceId: 'ws-1' }, true],
      [{ workspaceId: 'ws-1', repoId: 'api', force: true }, true],
      [{ workspaceId: 'ws-1', cursor: 'c-1' }, true],
      [{ workspaceId: 'ws-1', repoPath: '/x' }, false],
      [{ workspaceId: 'ws-1', worktreeId: 'w' }, false],
      [{}, false],
    ] as const)
      expect(params?.safeParse(value).success).toBe(accepted);
  });
  it("pages the desktop index's shape, at most 25,000 files a page", () => {
    const file = {
      relativePath: 'a.ts',
      filename: 'a.ts',
      absolutePath: '/r/a.ts',
      isIgnored: false,
    };
    const page = (files: object[], extra: object = {}): object => ({
      repos: [
        {
          repoId: 'baseline',
          repoName: 'r',
          absolutePath: '/r',
          rootKind: 'git-repo',
          files,
          ...extra,
        },
      ],
      nextCursor: null,
    });
    const result = baseline?.result;
    expect(result?.safeParse(page([file])).success).toBe(true);
    expect(
      result?.safeParse(page(Array.from({ length: 25_001 }, () => file)))
        .success,
    ).toBe(false);
    expect(result?.safeParse(page([file], { truncated: false })).success).toBe(
      false,
    );
    expect(
      result?.safeParse(page([{ ...file, absolutePath: '' }])).success,
    ).toBe(false);
  });
});

describe('Home Cowork file index on core-daemon (CAN-9912 Ruling 08:25)', () => {
  // Read loosely: the red head has no such definition yet.
  const cowork = Reflect.get(
    CORE_WORKSPACE_SETTINGS_QUERY_DEFINITIONS,
    'core.workspace.coworkFileIndex.get',
  ) as
    | {
        placement: string;
        idempotency: string;
        requiredGrants: readonly string[];
        params: { safeParse(value: unknown): { success: boolean } };
        result: { safeParse(value: unknown): { success: boolean } };
      }
    | undefined;
  it('is a core-only query on the local repository read, ids only', () => {
    expect(cowork?.placement).toBe('core-only');
    expect(cowork?.idempotency).toBe('inherent');
    expect(cowork?.requiredGrants).toEqual([
      'core.workspace.localRepository.read',
    ]);
    for (const [value, accepted] of [
      [{ workspaceId: 'ws-1' }, true],
      [{ workspaceId: 'ws-1', cursor: 'c-1' }, true],
      [{ workspaceId: 'ws-1', repoId: 'cowork' }, false],
      [{ workspaceId: 'ws-1', path: '/x' }, false],
      [{}, false],
    ] as const)
      expect(cowork?.params.safeParse(value).success).toBe(accepted);
  });
  it("pages main's one standalone root, at most 25,000 files a page", () => {
    const file = {
      relativePath: '.canopy/notes/a.md',
      filename: 'a.md',
      absolutePath: '/h/.canopy/notes/a.md',
      isIgnored: false,
    };
    const repo = {
      repoId: 'cowork',
      repoName: 'home',
      absolutePath: '/h',
      rootKind: 'standalone',
    };
    const page = (repos: object[]): object => ({ repos, nextCursor: null });
    const result = cowork?.result;
    for (const [value, accepted] of [
      [page([{ ...repo, files: [file] }]), true],
      [page([{ ...repo, files: [] }]), true],
      [page([]), false],
      [
        page([
          { ...repo, files: [] },
          { ...repo, files: [] },
        ]),
        false,
      ],
      [page([{ ...repo, repoId: 'workspace', files: [] }]), false],
      [page([{ ...repo, rootKind: 'git-repo', files: [] }]), false],
      [page([{ ...repo, files: [], truncated: false }]), false],
      [
        page([{ ...repo, files: Array.from({ length: 25_001 }, () => file) }]),
        false,
      ],
    ] as const)
      expect(result?.safeParse(value).success).toBe(accepted);
  });
});

describe('voice delivery cues stay typed until the cloud request', () => {
  // A cue is one of a small allowlist beside clean words. Only a catalog
  // model that maps it renders its markup, at the request; every other
  // reader (captions, the chat, the local voice) gets the words alone.
  const [v4] = CLOUD_SPEECH_MODELS;
  const plain: CloudSpeechModel = { ...v4, deliveryTags: undefined };

  it('renders the documented ElevenLabs tags before the words', () => {
    expect(
      VOICE_DELIVERY_CUES.map((cue) => renderCloudSpeechText(v4, 'Okay.', cue)),
    ).toEqual([
      '[warmly] Okay.',
      '[curious] Okay.',
      '[thoughtful] Okay.',
      '[chuckles] Okay.',
      '[reassuring] Okay.',
    ]);
  });

  it('leaves the words alone without a cue or a capable model', () => {
    // Ordinary brackets are the speaker's words, not a cue.
    expect(renderCloudSpeechText(v4, 'See [1].', undefined)).toBe('See [1].');
    expect(renderCloudSpeechText(plain, 'Okay.', 'amused')).toBe('Okay.');
  });

  it('lets only the typed cue direct a capable model', () => {
    // A direction in the words (a reply read aloud) is dropped; other
    // brackets are the speaker's and stay.
    expect(
      renderCloudSpeechText(
        v4,
        'Sure [Laughs]. (sighs softly) Use [main].',
        undefined,
      ),
    ).toBe('Sure. Use [main].');
    expect(
      withoutStageDirections('He said [sic], see [1] (happy path) (Whisper).'),
    ).toBe('He said [sic], see [1] (happy path) (Whisper).');
    expect(withoutStageDirections('Edit .env [laughs], then (pause).')).toBe(
      'Edit .env, then (pause).',
    );
    expect(renderCloudSpeechText(plain, 'Sure [laughs].', undefined)).toBe(
      'Sure [laughs].',
    );
  });

  it('carries a reply cue on the wire only from the allowlist', () => {
    const reply = { say: 'Fair enough.', handoff: null };
    expect(VoiceAgentReplySchema.parse(reply)).toEqual(reply);
    expect(
      VoiceAgentReplySchema.parse({ ...reply, delivery: 'amused' }).delivery,
    ).toBe('amused');
    for (const delivery of ['[laughs]', 'whispers', ''])
      expect(
        VoiceAgentReplySchema.safeParse({ ...reply, delivery }).success,
      ).toBe(false);
  });
});

describe('execution budget table (CAN-9910 drain D1)', () => {
  const { CANOPY_EXECUTION_BUDGET, canopyOperationExecutionBudget } =
    canopyCore;
  // Every operation the canopy-core module exports through a registry map,
  // with its kinds (as scripts/lib/core-protocol-snapshot.mjs collects them).
  const kinds = new Map<string, Set<unknown>>();
  for (const registry of Object.values(canopyCore)) {
    if (registry === null || typeof registry !== 'object') continue;
    if (Array.isArray(registry) || '_zod' in registry) continue;
    const entries = Object.entries(registry);
    const isDefinition = (value: unknown): value is { kind: unknown } =>
      typeof value === 'object' &&
      value !== null &&
      'kind' in value &&
      ['query', 'instruction', 'stream'].includes(String(value.kind));
    if (entries.length === 0 || !entries.every(([, v]) => isDefinition(v)))
      continue;
    for (const [name, definition] of entries)
      if (isDefinition(definition))
        kinds.set(name, (kinds.get(name) ?? new Set()).add(definition.kind));
  }
  const names = [...CANOPY_EXECUTION_BUDGET.keys()];

  it('lists only defined queries and instructions, never a stream', () => {
    expect(kinds.size).toBeGreaterThan(1000);
    for (const name of names)
      expect([name, [...(kinds.get(name) ?? [])]]).toEqual([
        name,
        [expect.stringMatching(/^(query|instruction)$/)],
      ]);
  });

  it('gives every entry a non-empty reason and a known budget', () => {
    for (const [name, entry] of CANOPY_EXECUTION_BUDGET) {
      expect([name, entry.reason.trim().length > 0]).toEqual([name, true]);
      expect(['exempt', 'bounded']).toContain(entry.budget);
    }
  });

  it('keeps a sorted, reviewed exemption list and defaults to bounded', () => {
    expect(names).toEqual([...names].sort());
    expect(
      names.filter((n) => CANOPY_EXECUTION_BUDGET.get(n)?.budget === 'exempt'),
    ).toEqual([
      'core.agentSharing.import',
      'core.agentSharing.package.analyze',
      'core.agentSharing.package.commit',
      'core.approval.pending.open',
      'core.archive.container.restore',
      'core.catalog.collection.package.install',
      'core.catalog.collection.sharedUpdate.apply',
      'core.catalog.entry.import',
      'core.catalog.entry.publish',
      'core.catalog.entry.upsert',
      'core.catalog.plugin.install',
      'core.catalog.plugin.installBuiltIn',
      'core.catalog.plugin.installExternal',
      'core.catalog.plugin.installForHarnesses',
      'core.catalog.plugin.retryHarnessInstall',
      'core.catalog.pluginMarketplace.add',
      'core.catalog.pluginMarketplace.refresh',
      'core.catalog.pluginMarketplace.update',
      'core.catalog.recommendedPlugins.apply',
      'core.catalog.skill.install',
      'core.catalog.skill.package.install',
      'core.chat.transfer.export',
      'core.chat.transfer.import',
      'core.initiatedWork.hookRun.start',
      'core.integration.cloudAccount.signIn.start',
      'core.memory.chats.learn',
      'core.memory.consolidation.rebuild',
      'core.memory.consolidation.run',
      'core.ollama.install',
      'core.ollama.model.install',
      'core.workspace.import',
      'core.workspace.sourceChanges.apply',
      'core.workspaceRecovery.execute',
      'core.worktree.create',
      'worker.agent.helper.run',
      'worker.agent.provider.antigravityRuntime.discoverModels',
      'worker.agent.provider.antigravityRuntime.install',
      'worker.agent.signIn.run',
      'worker.agent.subagent.run',
      'worker.agent.turn.run',
      'worker.codeGraph.build',
      'worker.codeGraph.snapshot.export',
      'worker.codeGraph.snapshot.import',
      'worker.git.checkout',
      'worker.git.commit',
      'worker.git.fetch',
      'worker.git.merge',
      'worker.git.pull',
      'worker.git.push',
      'worker.git.remote.attach',
      'worker.git.repository.clone',
      'worker.git.worktree.add',
      'worker.script.execute',
    ]);
    // 104 = the exemptions above plus the bounded entries, among them
    // signIn.step (CAN-9905): each Cloud request runs under a deadline,
    // unlike signIn.start, which waits for the person. CAN-9911 L5 adds the
    // Collection and skill package install and Collection shared-update exemptions.
    expect(names).toHaveLength(104);
    expect(
      CANOPY_EXECUTION_BUDGET.get('core.integration.cloudAccount.signIn.step')
        ?.budget,
    ).toBe('bounded');
    for (const name of [
      'core.vault.executionSecret.read',
      'core.vault.executionSecret.reject',
      'core.publication.comment.create',
      'core.publication.comment.list',
      'core.publication.comment.reply',
      'core.publication.comment.update',
      'core.orgProject.links.list',
      'toString',
      '__proto__',
      'constructor',
    ]) {
      // Class A or another ticket's ops (CAN-10311, CAN-10301, CAN-10302).
      expect(names).not.toContain(name);
      expect(canopyOperationExecutionBudget(name)).toBe('bounded');
    }
    expect(canopyOperationExecutionBudget('worker.agent.turn.run')).toBe(
      'exempt',
    );
  });

  it('defines core.orgProject.folder.inspect with proven-peer grant and closed path-free result union (CAN-9912)', () => {
    const def =
      canopyCore.CORE_ORG_PROJECT_FOLDER_INSPECTION_QUERY_DEFINITIONS[
        'core.orgProject.folder.inspect'
      ];
    expect(def.requiredGrants).toEqual([
      canopyCore.CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS.read,
    ]);
    expect(
      def.params.safeParse({ organizationId: 'org-1', path: '/repo' }).success,
    ).toBe(true);
    expect(
      def.params.safeParse({
        organizationId: 'org-1',
        path: '/repo',
        allowInsideDataDir: true,
      }).success,
    ).toBe(false);
    for (const sample of [
      { kind: 'cowork' },
      {
        kind: 'code',
        target: { projectId: 'p1', projectName: 'Repo' },
        repository: { host: 'github.com', owner: 'acme', name: 'repo' },
        personalWorkspaceId: 'ws-1',
      },
      { kind: 'multi-repo', repositoryCount: 2 },
      {
        kind: 'refused',
        reason: 'outside-organization',
        repositories: ['ext'],
      },
    ]) {
      expect(def.result.safeParse(sample).success).toBe(true);
    }
    expect(
      def.result.safeParse({ kind: 'cowork', path: '/secret/host/path' })
        .success,
    ).toBe(false);
    for (const bad of [
      '/etc/passwd',
      'a/b',
      'Tools / experiments',
      'C:\\secret\\repo',
      'C:private-repo',
      'bad\nname',
      '',
    ]) {
      expect(
        def.result.safeParse({
          kind: 'refused',
          reason: 'outside-organization',
          repositories: [bad],
        }).success,
      ).toBe(false);
    }
    const singleSlash = canopyCore.toWireOrgProjectFolderInspectResult({
      kind: 'refused',
      reason: 'outside-organization',
      repositories: ['Tools / experiments'],
    });
    expect(singleSlash).toEqual({
      kind: 'refused',
      reason: 'outside-organization',
    });
    expect(def.result.safeParse(singleSlash).success).toBe(true);

    const strippedOnly = canopyCore.toWireOrgProjectFolderInspectResult({
      kind: 'refused',
      reason: 'outside-organization',
      repositories: [
        'Tools / experiments',
        '/etc/passwd',
        'C:\\secret',
        'C:private-repo',
        '',
      ],
    });
    expect(strippedOnly).toEqual({
      kind: 'refused',
      reason: 'outside-organization',
    });
    expect(def.result.safeParse(strippedOnly).success).toBe(true);

    const mixed = canopyCore.toWireOrgProjectFolderInspectResult({
      kind: 'refused',
      reason: 'outside-organization',
      repositories: ['Tools / experiments', 'ext-repo', 'bad\nname'],
    });
    expect(mixed).toEqual({
      kind: 'refused',
      reason: 'outside-organization',
      repositories: ['ext-repo'],
    });
    expect(def.result.safeParse(mixed).success).toBe(true);
  });

  it('pins core.config.usageDataPolicy.get strict params and additive result fields (CAN-9905)', () => {
    const def =
      canopyCore.CORE_QUERY_DEFINITIONS['core.config.usageDataPolicy.get'];
    expect(def.params.safeParse({}).success).toBe(true);
    expect(
      def.params.safeParse({ custodySignedOutConfirmed: true }).success,
    ).toBe(true);
    expect(def.params.safeParse({ unknownParam: true }).success).toBe(false);

    const additiveResult = {
      preferences: {
        productAnalytics: true,
        sessionReplay: true,
        errorReports: true,
        activeUseSignal: true,
        featureFlagIdentity: true,
        skillSafetyCheck: true,
        futurePreference: true,
      },
      effective: {
        productAnalytics: true,
        sessionReplay: false,
        errorReports: true,
        activeUseSignal: true,
        featureFlagIdentity: true,
        skillSafetyCheck: true,
        futurePreference: false,
      },
      prohibitedBy: {
        sessionReplay: {
          organizationName: 'Acme Corp',
          futureReason: 'org-policy-v2',
        },
        futureFlow: { organizationName: 'Acme Corp' },
      },
      futureMetadata: { revision: 2 },
    };
    const parsed = def.result.safeParse(additiveResult);
    expect(parsed.success).toBe(true);
  });

  it('fits every owner kind served in one worker.pipeline.hostRequests open, still bounded (CAN-9910)', () => {
    // The desktop owner and the daemon bots suites open with the whole
    // served-revisions table: past the cap, the open is refused as invalid
    // and the owner serves none of its kinds.
    const schema = canopyCore.WorkerPipelineHostRequestsParamsSchema;
    const max = canopyCore.WORKER_PIPELINE_HOST_REQUESTS_MAX_SERVES;
    const serves = Object.entries(
      canopyCore.WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
    ).map(([kind, revision]) => ({ kind, revision }));
    expect(serves.length).toBeLessThanOrEqual(max);
    expect(schema.safeParse({ serves }).success).toBe(true);
    const tooMany = Array.from({ length: max + 1 }, (_, index) => ({
      kind: `owner.example.${index}`,
      revision: 1,
    }));
    expect(schema.safeParse({ serves: tooMany }).success).toBe(false);
  });
});

// CAN-10813 (S2-2): MCP OAuth sign-in's wire contracts, inert and peer-only.
describe('core.integration.mcpOAuth wire contracts (CAN-10813)', () => {
  const names = [
    'core.integration.mcpOAuth.signIn.start',
    'core.integration.mcpOAuth.signIn.complete',
    'core.integration.mcpOAuth.signIn.cancel',
    'core.integration.mcpOAuth.token.clear',
    'core.integration.mcpOAuth.status.read',
    'core.integration.mcpOAuth.events',
  ] as const;
  const definitions = {
    ...canopyCore.CORE_INTEGRATION_MCP_OAUTH_QUERY_DEFINITIONS,
    ...canopyCore.CORE_INTEGRATION_MCP_OAUTH_INSTRUCTION_DEFINITIONS,
    ...canopyCore.CORE_INTEGRATION_MCP_OAUTH_STREAM_DEFINITIONS,
  };
  const declared = {
    kind: 'declared',
    definition: {
      id: 'a'.repeat(32),
      name: 'Plugin server',
      description: '',
      type: 'http',
      url: 'https://mcp.example.test/',
      headers: { 'X-Api-Key': 'header' },
      oauth: { clientId: 'client', clientSecret: 'client-secret' },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    config: {
      id: 'default',
      name: 'Default',
      description: '',
      enabled: true,
      envVars: {},
      extraArgs: [],
      extraHeaders: { Authorization: 'extra' },
      authToken: 'auth-token',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  };
  const device = { kind: 'device', serverId: 'abc-1', configId: 'def-2' };

  it('defines exactly the six peer-only, core-only operations under one prefix', () => {
    expect(Object.keys(definitions).sort()).toEqual([...names].sort());
    expect(
      [...canopyCore.CORE_INTEGRATION_MCP_OAUTH_OPERATIONS].sort(),
    ).toEqual([...names].sort());
    expect(canopyCore.CORE_INTEGRATION_MCP_OAUTH_GRANT).toBe(
      'core.integration.mcpOAuth.credential.write',
    );
    for (const [name, definition] of Object.entries(definitions)) {
      expect(
        name.startsWith(canopyCore.CORE_INTEGRATION_MCP_OAUTH_PREFIX),
      ).toBe(true);
      expect(definition).toMatchObject({
        plane: 'core',
        domain: 'integration',
        version: 1,
        placement: 'core-only',
        requiredGrants: [canopyCore.CORE_INTEGRATION_MCP_OAUTH_GRANT],
      });
    }
    const start =
      canopyCore.CORE_INTEGRATION_MCP_OAUTH_INSTRUCTION_DEFINITIONS[
        'core.integration.mcpOAuth.signIn.start'
      ];
    expect(start.idempotency).toBe('keyed');
    expect(start.abandonedRetry).toBe('same_idempotency_key');
    const complete =
      canopyCore.CORE_INTEGRATION_MCP_OAUTH_INSTRUCTION_DEFINITIONS[
        'core.integration.mcpOAuth.signIn.complete'
      ];
    expect(complete.idempotency).toBe('none');
    // The callback code is exchanged once: no error invites a replay.
    const refusal = {
      kind: 'permission_denied',
      message: 'Refused.',
      code: 'core.integration.mcpOAuth.remoteRefused',
    };
    expect(
      complete.error.safeParse({ ...refusal, retry: { kind: 'never' } })
        .success,
    ).toBe(true);
    expect(
      complete.error.safeParse({ ...refusal, retry: { kind: 'same_request' } })
        .success,
    ).toBe(false);
  });

  it('marks every declared secret and the callback code writeOnly, and refuses stored-secret refs', () => {
    expect(
      z.toJSONSchema(canopyCore.VaultMcpOAuthSubjectSchema, {
        io: 'input',
        unrepresentable: 'any',
      }),
    ).toMatchObject({
      oneOf: [
        {},
        {
          properties: {
            definition: {
              properties: {
                headers: { additionalProperties: { writeOnly: true } },
                oauth: { properties: { clientSecret: { writeOnly: true } } },
              },
            },
            config: {
              properties: {
                envVars: { additionalProperties: { writeOnly: true } },
                extraHeaders: { additionalProperties: { writeOnly: true } },
                authToken: { writeOnly: true },
              },
            },
          },
        },
      ],
    });
    expect(
      z.toJSONSchema(
        canopyCore.CoreIntegrationMcpOAuthSignInCompleteParamsSchema,
        { io: 'input' },
      ),
    ).toMatchObject({
      properties: {
        callback: { properties: { code: { writeOnly: true } } },
      },
    });
    const subject = canopyCore.VaultMcpOAuthSubjectSchema;
    expect(subject.safeParse(declared).success).toBe(true);
    const ref = { kind: 'stored-secret', ref: `ssr1_${'c'.repeat(43)}` };
    for (const invalid of [
      {
        ...declared,
        definition: { ...declared.definition, id: 'f'.repeat(31) },
      },
      { ...declared, definition: { ...declared.definition, type: 'command' } },
      {
        ...declared,
        definition: {
          ...declared.definition,
          oauth: { clientId: 'client', clientSecret: ref },
        },
      },
      { ...declared, config: { ...declared.config, authToken: ref } },
      { ...declared, config: { ...declared.config, envVars: { KEY: ref } } },
    ])
      expect(subject.safeParse(invalid).success).toBe(false);
  });

  it('refuses a keyed start that is forced, remote, declared or without a deadline', () => {
    const params = canopyCore.CoreIntegrationMcpOAuthSignInStartParamsSchema;
    const keyed = {
      subject: device,
      proxyPort: 4100,
      keyed: { configurationRevision: 'a'.repeat(64) },
      startDeadlineMs: 1_800_000_000_000,
    };
    expect(params.safeParse(keyed).success).toBe(true);
    expect(params.safeParse({ ...keyed, force: false }).success).toBe(true);
    for (const invalid of [
      { ...keyed, force: true },
      { ...keyed, remote: { session: 'remote-1' } },
      { ...keyed, subject: declared },
      { ...keyed, startDeadlineMs: undefined },
      { ...keyed, keyed: { configurationRevision: 'A'.repeat(64) } },
    ])
      expect(params.safeParse(invalid).success).toBe(false);
    // A plain start takes either subject, a remote session and force.
    for (const valid of [
      { subject: device, proxyPort: 4100, force: true },
      {
        subject: declared,
        proxyPort: 4100,
        remote: { session: 'remote-1' },
        rejectedOAuthTokenRevision: 'b'.repeat(64),
      },
      { subject: device, proxyPort: 1, rejectedOAuthTokenRevision: 'missing' },
    ])
      expect(params.safeParse(valid).success).toBe(true);
    for (const invalid of [
      { subject: device, proxyPort: 0 },
      { subject: device, proxyPort: 4100, remote: { session: '' } },
      { subject: device, proxyPort: 4100, browser: 'external' },
      { subject: device, proxyPort: 4100, rejectedOAuthTokenRevision: 'a/b' },
    ])
      expect(params.safeParse(invalid).success).toBe(false);
  });

  it('fits an access_denied cancellation with a 4,096-character description only once truncated', () => {
    const params = canopyCore.CoreIntegrationMcpOAuthSignInCompleteParamsSchema;
    const result = canopyCore.CoreIntegrationMcpOAuthSignInCompleteResultSchema;
    const callback = {
      error: 'access_denied',
      errorDescription: 'd'.repeat(4096),
    };
    expect(params.safeParse({ flowId: 'A'.repeat(22), callback }).success).toBe(
      true,
    );
    // The flow's message, as core-runtime's sign-in flow composes it.
    const composed = `${callback.error}: ${callback.errorDescription}`;
    const cancelled = { success: false, status: 'cancelled' } as const;
    expect(result.safeParse({ ...cancelled, message: composed }).success).toBe(
      false,
    );
    expect(
      result.safeParse({ ...cancelled, message: composed.slice(0, 4096) })
        .success,
    ).toBe(true);
    expect(
      result.safeParse({ ...cancelled, message: composed.slice(0, 4097) })
        .success,
    ).toBe(false);
  });

  it('keeps every request and item object strict', () => {
    const flowId = 'A'.repeat(22);
    const strict: readonly [z.ZodType, unknown][] = [
      [
        canopyCore.CoreIntegrationMcpOAuthSignInCompleteParamsSchema,
        { flowId, callback: { code: 'c' }, extra: 1 },
      ],
      [
        canopyCore.CoreIntegrationMcpOAuthSignInCompleteParamsSchema,
        { flowId, callback: { code: 'c', state: 'x' } },
      ],
      [
        canopyCore.CoreIntegrationMcpOAuthSignInCompleteParamsSchema,
        {
          flowId,
          callback: {},
          via: { session: 's', controllerDeviceId: 'd' },
        },
      ],
      [
        canopyCore.CoreIntegrationMcpOAuthSignInCancelParamsSchema,
        { flowId, extra: 1 },
      ],
      [
        canopyCore.CoreIntegrationMcpOAuthTokenClearParamsSchema,
        { serverId: 'abc', configId: 'def', extra: 1 },
      ],
      [
        canopyCore.CoreIntegrationMcpOAuthStatusReadParamsSchema,
        {
          subjects: [
            {
              serverId: 'abc',
              configId: 'def',
              binding: {
                upstreamUrl: null,
                clientIdConfigured: false,
                tokenUrlConfigured: false,
                extra: 1,
              },
            },
          ],
        },
      ],
      [
        canopyCore.CoreIntegrationMcpOAuthEventSchema,
        { kind: 'resync', cause: 'overflow' },
      ],
    ];
    for (const [schema, value] of strict)
      expect(schema.safeParse(value).success).toBe(false);
    // The same shapes without the extra key parse.
    expect(
      canopyCore.CoreIntegrationMcpOAuthSignInCompleteParamsSchema.safeParse({
        flowId,
        callback: { code: 'c', iss: 'https://issuer.example.test' },
        via: { session: 's' },
      }).success,
    ).toBe(true);
    expect(
      canopyCore.CoreIntegrationMcpOAuthEventSchema.safeParse({
        kind: 'changed',
        serverId: 'abc',
        configId: 'def',
        reason: 'regranted',
        revision: 'missing',
      }).success,
    ).toBe(true);
    expect(
      canopyCore.CoreIntegrationMcpOAuthTokenClearParamsSchema.safeParse({
        serverId: 'ABC',
        configId: 'def',
      }).success,
    ).toBe(false);
    expect(
      canopyCore.CoreIntegrationMcpOAuthStatusReadParamsSchema.safeParse({
        subjects: [],
      }).success,
    ).toBe(false);
  });
});
