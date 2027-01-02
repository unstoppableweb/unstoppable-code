import { AGENT_SETTINGS_RULES_MAX } from '../../claude-mods';
import { HarnessCompatibilityInputSchema } from '../core/catalog/mcp-curated';
import { AppAdvisorDiscoverySchema } from '../core/appAdvisor/settings-view';
import { z } from 'zod';
import { THINKING_LEVELS } from '../../thinking';
import { CoreOrgProjectConversionErrorCodeSchema } from '../core/orgProject/member-multi-repo-create';
import { BotModeStepBlockSchema } from '../../bots/bot-mode-step-block';
import { PIPELINE_PACKAGE_MAX_FILE_BYTES } from '../../pipelines/package';

import {
  canopyJsonObjectSchemaWithin,
  canopyJsonValueSchemaWithin,
} from '../errors';
import { servedRevisionGated } from '../served-revision-gate';
import { utf8ByteLength } from '../utf8-length';
import { BOT_SHARE_FAILURE_REASONS } from '../../bots/share-desktop';
import {
  BotToolCheckParamsSchema,
  BotToolCheckResultSchema,
  BotToolFactsSchema,
  BotTurnOriginsSchema,
} from '../core/bots/approvals';
import {
  BotTurnContextRequestSchema,
  BotTurnContextSchema,
  BotTurnJoinRequestSchema,
  BotTurnJoinSchema,
  BotTurnRefusalSchema,
} from '../core/bots/turn-context';
import { BotIdSchema } from '../core/bots/record';
import { BotWorkChangeNoticeSchema } from '../core/bots/work-change';
import { BOT_MODE_ORIGINS_MAX } from '../../bots/bot-mode-origins';
import {
  BOT_PROPOSAL_BRIEF_MAX_LENGTH,
  BotHeldTasksListResultSchema,
  BotLegacyMigrationTaskIdSchema,
  BotProposalIdSchema,
  BotProposerSchema,
  BotRoutineUndoIdSchema,
  BotSharedUpdateApplyResultSchema,
  BotSharedUpdateReviewResultSchema,
  BotSharePluginOutcomeSchema,
  BotWakeCheckAutomationIdSchema,
  BotWakeCheckChangeSchema,
  BotBrowserProfileIdSchema,
  BotBrowserProfileNameSchema,
} from '../core/bots/schemas';
import { LedgerErrorDetailsSchema } from '../core/ledger/schemas';
import { CoreChatPairedCreateSeedSchema } from '../core/chat/commands-lifecycle';
import { CoreChatMessageSendAgentSendSchema } from '../core/chat/commands-messaging';
import {
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
  PIPELINE_DEFINITION_EXECUTION_SCOPES,
  PIPELINE_DEFINITION_FORMATS,
  PIPELINE_DEFINITION_SOURCES,
  PIPELINE_DEFINITION_TRIGGER_TYPES,
} from '../core/pipeline/schemas';
import { ExplorerMemoryTargetSchema } from '../core/memory/explorer';
import { PIPELINE_DEFINITION_QUERY_ERROR_CODES } from '../core/pipeline/operations';
import { MemoryTargetSchema } from '../core/memory/maintenance';
import { CatalogPluginHarnessesSchema } from '../core/catalog/snapshot';
import {
  WorktreeRecoveryFinishParamsSchema,
  WorktreeRecoveryFinishResultSchema,
  WorktreeRecoveryResolveParamsSchema,
  WorktreeRecoveryResolveResultSchema,
  WorktreeRecoverySetAsideParamsSchema,
  WorktreeRecoverySetAsideResultSchema,
} from '../core/worktree/recovery';
import { CoreWorktreeSlashCommandsListResultSchema } from '../core/worktree/operations';
import {
  CatalogInvocableInventoryResolveParamsSchema,
  InvocableInventoryEnableRefSchema,
  InvocableInventoryEntrySchema,
  InvocableInventoryProviderSchema,
  InvocableInventorySelectionsSchema,
} from '../core/catalog/invocable-inventory';
import {
  PLAN_DIAGRAM_GENERATE_STATUSES,
  PlanScopeSchema,
} from '../core/plan/schemas';
import {
  REVIEW_GENERATION_STATUSES,
  REVIEW_REQUEST_MAX_THREADS,
  ReviewCommentThreadInputSchema,
  ReviewScopeSchema,
  ReviewStateFailureSchema,
} from '../core/review/schemas';
import { WorkerPipelinePluginSelectionsSchema } from './pipeline-host-values';
import {
  WATCHER_REQUEST_JSON_MAX_BYTES,
  WatcherBotTurnSchema,
  WatcherRecipientSchema,
  WatcherReportSchema,
} from '../core/initiatedWork/watchers';
import {
  AutomationManageAnswerSchema,
  AutomationManageCreateParamsSchema,
  AutomationManageDeleteParamsSchema,
  AutomationManageListParamsSchema,
  AutomationManageApproveSharedPipelineReviewParamsSchema,
  AutomationManageInstallCapabilityPackageParamsSchema,
  AutomationManageInstallSharedParamsSchema,
  AutomationManageMoveScheduleParamsSchema,
  AutomationManageRemoteCallerSchema,
  AutomationManageRemoteCreatorSchema,
  AutomationManageRevisionSchema,
  AutomationManageRunNowParamsSchema,
  AutomationManageSetEnabledParamsSchema,
  AutomationManageUpdateParamsSchema,
} from '../core/automation/manage';
import {
  WORKER_PIPELINE_EVENT_FILES_MAX_BYTES,
  WORKER_PIPELINE_PACKAGE_DIGEST_PATTERN,
  WorkerPipelineModelAliasResolutionsSchema,
  WorkerPipelinePluginCollectionSnapshotsSchema,
  CanopyChildEnvironmentSchema,
} from '../host-execution';

const id = z.string().min(1).max(512);
const model = z.string().min(1).max(512);
const routeSessionId = z.string().min(1).max(3072);
const text = (max: number): z.ZodString => z.string().max(max);
const agentStepReason = z.string().min(1).max(4096);
const botNamedBrowserProfileSchema = z.strictObject({
  profileId: BotBrowserProfileIdSchema,
  displayName: text(256),
  allowEnable: z.boolean(),
});

export const CHAT_CLOSE_OWNER_MAX_CHATS = 1_000;

export const CHAT_CLOSE_OWNER_BLOCK_REASONS = [
  'delegates',
  'background',
  'terminal',
] as const;
export type ChatCloseOwnerBlockReason =
  (typeof CHAT_CLOSE_OWNER_BLOCK_REASONS)[number];
const sharedBotContentHash = z.string().regex(/^[0-9a-f]{64}$/);

const sharedBotOwnerPluginSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('builtin'),
    id,
  }),
  z.strictObject({
    type: z.literal('github'),
    repo: id,
    ref: id.optional(),
  }),
]);

const sharedBotOwnerPluginRevisionSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/)
  .optional();

const sharedBotOwnerPluginRefSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('skill'),
    source: sharedBotOwnerPluginSourceSchema,
    skill_name: id,
  }),
  z.strictObject({
    type: z.literal('plugin'),
    marketplace: sharedBotOwnerPluginSourceSchema,
    plugin_name: id,
    revision: sharedBotOwnerPluginRevisionSchema,
  }),
  z.strictObject({
    type: z.literal('claude_plugin'),
    marketplace: sharedBotOwnerPluginSourceSchema,
    plugin_name: id,
    revision: sharedBotOwnerPluginRevisionSchema,
  }),
  z.strictObject({
    type: z.literal('codex_plugin'),
    marketplace: z.strictObject({
      type: z.literal('codex-builtin'),
      id,
    }),
    plugin_name: id,
  }),
]);
const harness = z.enum(['claude', 'codex']);
const hostPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes('\0'));

export const WORKER_PIPELINE_OWNER_ACTIONS = [
  'owner.model.invocation',
  'owner.model.routing',
  'owner.model.release',
  'owner.model.policy',
  'owner.model.policyRefusal',
  'owner.model.gatewayRoute',
  'owner.turn.preflight',
  'owner.turn.start',
  'owner.turn.read',
  'owner.turn.stop',
  'owner.ledger.open',
  'owner.ledger.subprocessTools',
  'owner.ledger.close',
  'owner.ledger.codexTools',
  'owner.ledger.codexToolAuthorize',
  'owner.ledger.codexToolExecute',
  'owner.ledger.codexToolsDispose',
  'owner.ledger.operation',
  'owner.agentActions.open',
  'owner.agentActions.call',
  'owner.agentStep.open',
  'owner.agentStep.toolCall',
  'owner.agentStep.watch',
  'owner.agentStep.close',
  'owner.agentSettings.note',
  'owner.agentSettings.end',
  'owner.agentSettings.check',
  'owner.claude.modAdmission',
  'owner.claude.displacedLaunch.admit',
  'owner.claude.displacedLaunch.secrets',
  'owner.claude.displacedLaunch.openTools',
  'owner.claude.displacedLaunch.closeTools',
  'owner.model.agentAlias',
  'owner.plan.create',
  'owner.plan.update',
  'owner.mcp.bind',
  'owner.mcp.authorize',
  'owner.mcp.rejected',
  'owner.codex.pluginRefs',
  'owner.codex.plugins',
  'owner.precommit.failure',
  'owner.pipeline.childCapabilities',
  'owner.pipeline.botModeStep',
  'owner.pipeline.childWorkflow',
  'owner.isolatedJob.write',
  'owner.isolatedJob.read',
  'owner.isolatedJob.run',
  'owner.definition.precheck',
  'owner.definition.effects',
  'owner.definition.sources',
  'owner.definition.visibility',
  'owner.bots.provisionPrimary',
  'owner.bots.toolFacts',
  'owner.bots.turnToolCheck',
  'owner.bots.turnHarnessCheck',
  'owner.bots.outsideAgentTurn',
  'owner.bots.turnContext',
  'owner.bots.approvalsChanged',
  'owner.bots.workChanged',
  'owner.bots.turnSession',
  'owner.bots.readPrimary',
  'owner.bots.deliverWatcherMessage',
  'owner.bots.proposerProjects',
  'owner.bots.chatTurn.check',
  'owner.bots.readChatArchived',
  'owner.bots.wakeCheck.read',
  'owner.bots.wakeCheck.write',
  'owner.bots.browserProfile.read',
  'owner.bots.browserProfile.create',
  'owner.bots.taskResult.readTurn',
  'owner.bots.taskResult.readReplyText',
  'owner.bots.taskResult.append',
  'owner.bots.instructions.read',
  'owner.bots.instructions.save',
  'owner.bots.instructions.markChanged',
  'owner.bots.memory.checkAdmission',
  'owner.bots.proposal.checkAdmission',
  'owner.bots.proposal.isUnattendedTurn',
  'owner.bots.proposal.botRunsElevatedRoutine',
  'owner.bots.proposal.plainRoutines',
  'owner.bots.proposal.brief.send',
  'owner.bots.proposal.brief.held',
  'owner.bots.archive.stops',
  'owner.bots.delete.host',
  'owner.bots.legacyMigration.readTaskRowState',
  'owner.bots.legacyMigration.checkTaskRemovable',
  'owner.bots.legacyMigration.readArchivedTask',
  'owner.bots.legacyMigration.ensurePrimary',
  'owner.bots.legacyMigration.archiveWorkEntry',
  'owner.bots.sharedUpdates.seen',
  'owner.bots.sharedUpdates.review',
  'owner.bots.sharedUpdates.apply',
  'owner.bots.heldTasks.list',
  'owner.bots.routineUndo.canResume',
  'owner.bots.routineUndo.restore',
  'owner.bots.share.account',
  'owner.bots.share.read',
  'owner.bots.shareImport.resolvePlugins',
  'owner.bots.shareImport.recordSharedRefs',
  'owner.bots.shareImport.installPlugins',
  'owner.bots.shareImport.createRoutine',
  'owner.bots.shareImport.workflow',
  'owner.memory.chatsLearn.hostState',
  'owner.memory.chatsLearn.checkModel',
  'owner.memory.chatsLearn.extractEvidence',
  'owner.memory.chatsLearn.extractFacts',
  'owner.memory.consolidation.resolveModel',
  'owner.memory.consolidation.runHelper',
  'owner.memory.consolidation.restageImport',
  'owner.catalog.mainFacts',
  'owner.automation.run.execute',
  'owner.w5.liveState.fence',
  'owner.w5.liveState.drain',
  'owner.w5.liveState.release',
  'owner.w5.liveState.commit',
  'owner.watcher.scheduler.tick',
  'owner.automation.manage',
  'owner.watcher.agent.list',
  'owner.watcher.agent.create',
  'owner.watcher.agent.delete',
  'owner.watcher.firingHold.set',
  'owner.watcher.firingHold.release',
  'owner.watcher.delivery.acknowledge',
  'owner.summary.generate',
  'owner.summary.checkAdmission',
  'owner.summary.hasActiveTurns',
  'owner.review.refresh',
  'owner.review.pollTick',
  'owner.worktree.recovery.finish',
  'owner.worktree.recovery.resolve',
  'owner.worktree.recovery.setAside',
  'owner.plan.diagram.generate',
  'owner.review.arm',
  'owner.review.comment.upsert',
  'owner.review.comment.reply',
  'owner.multiRepo.setup',
  'owner.multiRepo.memberStep',
  'owner.chat.modelChange.prepare',
  'owner.chat.modelChange.apply',
  'owner.chat.close.prepare',
  'owner.chat.close.revokeSecrets',
  'owner.chat.close.teardown',
  'owner.chat.close.handback',
  'owner.chat.backgroundWork.read',
  'owner.chat.agentSend.check',
  'owner.chat.pairedCreate.check',
  'owner.operation.cancel',
  'owner.pipeline.run.end',
] as const;
export type WorkerPipelineOwnerAction =
  (typeof WORKER_PIPELINE_OWNER_ACTIONS)[number];

export const WORKER_PIPELINE_LOCAL_OWNER_ACTIONS = [
  'owner.claude.modAdmission',
  'owner.claude.displacedLaunch.admit',
  'owner.claude.displacedLaunch.secrets',
  'owner.claude.displacedLaunch.openTools',
  'owner.claude.displacedLaunch.closeTools',
  'owner.mcp.bind',
  'owner.mcp.authorize',
  'owner.mcp.rejected',
  'owner.codex.pluginRefs',
  'owner.codex.plugins',
  'owner.agentActions.open',
  'owner.agentActions.call',
] as const satisfies readonly WorkerPipelineOwnerAction[];
export type WorkerPipelineLocalOwnerAction =
  (typeof WORKER_PIPELINE_LOCAL_OWNER_ACTIONS)[number];

export const WORKER_PIPELINE_OWNER_SCOPES = [
  'core:pipeline-definitions',
  'core:operation-ledger',
  'core:bots',
  'core:memory',
  'core:memory-consolidation',
  'core:catalog',
  'core:automation',
  'core:w5',
  'core:watchers',
  'core:summary',
  'core:review',
  'core:worktree-recovery',
  'core:plan',
  'core:multi-repo',
  'core:chat-model-change',
  'core:chat-close',
  'core:chat-agent-send',
  'core:chat-paired-create',
  'core:pipeline-cancel',
] as const;
export type WorkerPipelineOwnerScope =
  (typeof WORKER_PIPELINE_OWNER_SCOPES)[number];

const OWNER_SCOPES: ReadonlySet<string> = new Set(WORKER_PIPELINE_OWNER_SCOPES);

export function isWorkerPipelineOwnerScope(
  executionId: string,
): executionId is WorkerPipelineOwnerScope {
  return OWNER_SCOPES.has(executionId);
}

export const WORKER_PIPELINE_RESERVED_EXECUTION_ID_PREFIX = 'core:';

export const WORKER_PIPELINE_OWNER_SCOPE_PENDING_MAX = 64;

export const WORKER_PIPELINE_OWNER_SERVED_REVISIONS = Object.freeze({
  'owner.claude.modAdmission': 2,
  'owner.claude.displacedLaunch.admit': 1,
  'owner.claude.displacedLaunch.secrets': 1,
  'owner.claude.displacedLaunch.openTools': 1,
  'owner.claude.displacedLaunch.closeTools': 1,
  'owner.plan.create': 2,
  'owner.plan.update': 2,
  'owner.definition.precheck': 3,
  'owner.definition.effects': 4,
  'owner.definition.sources': 1,
  'owner.definition.visibility': 1,
  'owner.bots.provisionPrimary': 1,
  'owner.bots.toolFacts': 2,
  'owner.bots.turnToolCheck': 1,
  'owner.bots.turnHarnessCheck': 1,
  'owner.bots.outsideAgentTurn': 1,
  'owner.bots.turnContext': 3,
  'owner.bots.approvalsChanged': 1,
  'owner.bots.workChanged': 1,
  'owner.bots.turnSession': 1,
  'owner.bots.readPrimary': 1,
  'owner.bots.deliverWatcherMessage': 2,
  'owner.bots.proposerProjects': 1,
  'owner.bots.chatTurn.check': 2,
  'owner.bots.readChatArchived': 1,
  'owner.bots.wakeCheck.read': 1,
  'owner.bots.wakeCheck.write': 1,
  'owner.bots.browserProfile.read': 1,
  'owner.bots.browserProfile.create': 1,
  'owner.bots.taskResult.readTurn': 1,
  'owner.bots.taskResult.readReplyText': 1,
  'owner.bots.taskResult.append': 1,
  'owner.bots.instructions.read': 1,
  'owner.bots.instructions.save': 1,
  'owner.bots.instructions.markChanged': 1,
  'owner.bots.memory.checkAdmission': 1,
  'owner.bots.proposal.checkAdmission': 1,
  'owner.bots.proposal.isUnattendedTurn': 1,
  'owner.bots.proposal.botRunsElevatedRoutine': 1,
  'owner.bots.proposal.plainRoutines': 1,
  'owner.bots.proposal.brief.send': 1,
  'owner.bots.proposal.brief.held': 1,
  'owner.bots.archive.stops': 1,
  'owner.bots.delete.host': 2,
  'owner.bots.legacyMigration.readTaskRowState': 1,
  'owner.bots.legacyMigration.checkTaskRemovable': 1,
  'owner.bots.legacyMigration.readArchivedTask': 1,
  'owner.bots.legacyMigration.ensurePrimary': 1,
  'owner.bots.legacyMigration.archiveWorkEntry': 1,
  'owner.bots.sharedUpdates.seen': 1,
  'owner.bots.sharedUpdates.review': 1,
  'owner.bots.sharedUpdates.apply': 1,
  'owner.bots.heldTasks.list': 1,
  'owner.bots.routineUndo.canResume': 1,
  'owner.bots.routineUndo.restore': 1,
  'owner.bots.share.account': 1,
  'owner.bots.share.read': 1,
  'owner.bots.shareImport.resolvePlugins': 1,
  'owner.bots.shareImport.recordSharedRefs': 1,
  'owner.bots.shareImport.installPlugins': 1,
  'owner.bots.shareImport.createRoutine': 1,
  'owner.bots.shareImport.workflow': 1,
  'owner.memory.chatsLearn.hostState': 1,
  'owner.memory.chatsLearn.checkModel': 1,
  'owner.memory.chatsLearn.extractEvidence': 1,
  'owner.memory.chatsLearn.extractFacts': 1,
  'owner.memory.consolidation.resolveModel': 2,
  'owner.memory.consolidation.runHelper': 2,
  'owner.memory.consolidation.restageImport': 1,
  'owner.catalog.mainFacts': 4,
  'owner.pipeline.botModeStep': 1,
  'owner.pipeline.childWorkflow': 2,
  'owner.turn.preflight': 1,
  'owner.turn.start': 1,
  'owner.turn.read': 1,
  'owner.turn.stop': 1,
  'owner.automation.run.execute': 2,
  'owner.w5.liveState.fence': 1,
  'owner.w5.liveState.drain': 1,
  'owner.w5.liveState.release': 1,
  'owner.w5.liveState.commit': 1,
  'owner.watcher.scheduler.tick': 1,
  'owner.automation.manage': 6,
  'owner.watcher.agent.list': 2,
  'owner.watcher.agent.create': 2,
  'owner.watcher.agent.delete': 1,
  'owner.watcher.firingHold.set': 1,
  'owner.watcher.firingHold.release': 1,
  'owner.watcher.delivery.acknowledge': 1,
  'owner.summary.generate': 1,
  'owner.summary.checkAdmission': 1,
  'owner.summary.hasActiveTurns': 1,
  'owner.review.refresh': 1,
  'owner.review.pollTick': 1,
  'owner.worktree.recovery.finish': 1,
  'owner.worktree.recovery.resolve': 1,
  'owner.worktree.recovery.setAside': 1,
  'owner.plan.diagram.generate': 1,
  'owner.review.arm': 1,
  'owner.review.comment.upsert': 1,
  'owner.review.comment.reply': 1,
  'owner.multiRepo.setup': 1,
  'owner.multiRepo.memberStep': 1,
  'owner.chat.modelChange.prepare': 2,
  'owner.chat.modelChange.apply': 1,
  'owner.chat.close.prepare': 1,
  'owner.chat.close.revokeSecrets': 3,
  'owner.chat.close.teardown': 1,
  'owner.chat.close.handback': 1,
  'owner.chat.backgroundWork.read': 1,
  'owner.chat.agentSend.check': 1,
  'owner.chat.pairedCreate.check': 1,
  'owner.operation.cancel': 1,
  'owner.pipeline.run.end': 1,
} as const satisfies Partial<Record<WorkerPipelineOwnerAction, number>>);

const OWNER_SERVED_REVISION_BY_ACTION = new Map<string, number>(
  Object.entries(WORKER_PIPELINE_OWNER_SERVED_REVISIONS),
);

export function workerPipelineOwnerRequestRevision(request: {
  readonly action: string;
  readonly op?: unknown;
  readonly phase?: unknown;
  readonly ownerKey?: unknown;
  readonly target?: unknown;
  readonly invocableChat?: {
    readonly enableRef?: unknown;
    readonly tab?: unknown;
  };
  readonly advisorDiscovery?: unknown;
  readonly cutoffMs?: unknown;
  readonly closeId?: unknown;
  readonly invocableResolve?: { readonly tab?: unknown };
  readonly request?: unknown;
  readonly home?: unknown;
  readonly sessionId?: unknown;
  readonly content?: unknown;
  readonly ask?: unknown;
  readonly sharesText?: unknown;
  readonly question?: unknown;
  readonly botTurn?: unknown;
  readonly message?: unknown;
}): number | undefined {
  if (
    request.action === 'owner.watcher.agent.list' ||
    request.action === 'owner.watcher.agent.create'
  )
    return request.botTurn === undefined ? 1 : 2;
  if (
    request.action === 'owner.plan.create' ||
    request.action === 'owner.plan.update'
  )
    return typeof request.content === 'string' &&
      utf8ByteLength(request.content) >
        WORKER_PIPELINE_OWNER_PLAN_CONTENT_REVISION_1_MAX_BYTES
      ? 2
      : undefined;
  if (request.action === 'owner.claude.modAdmission')
    return request.home !== undefined || request.sessionId !== undefined
      ? 2
      : undefined;
  if (request.action === 'owner.chat.close.revokeSecrets') {
    if (request.closeId !== undefined) return 3;
    return request.cutoffMs === undefined ? 1 : 2;
  }
  if (request.action === 'owner.chat.modelChange.prepare')
    return request.ask === 'paired' ? 2 : 1;
  if (request.action === 'owner.bots.chatTurn.check')
    return request.sharesText === true ? 2 : 1;
  if (request.action === 'owner.bots.deliverWatcherMessage') {
    const { message } = request;
    return typeof message === 'object' &&
      message !== null &&
      'remoteInput' in message &&
      message.remoteInput !== undefined
      ? 2
      : 1;
  }
  if (request.action === 'owner.automation.manage') {
    const manage =
      typeof request.request === 'object' && request.request !== null
        ? request.request
        : undefined;
    const op = manage && 'op' in manage ? manage.op : undefined;
    const remote =
      manage !== undefined && 'caller' in manage && manage.caller !== undefined;
    if (op === 'create' && remote) return 6;
    if (op === 'update') return 4;
    if (op === 'setEnabled' || remote) return 3;
    return op === 'installShared' ||
      op === 'installCapabilityPackage' ||
      op === 'approveSharedPipelineReview'
      ? 2
      : 1;
  }
  if (request.action === 'owner.definition.effects') {
    if (request.phase === 'finish' || request.phase === 'rollback') return 4;
    if (request.op === 'setEnabled') return 3;
    return request.op === 'import' || request.ownerKey !== undefined ? 2 : 1;
  }
  if (request.action === 'owner.definition.precheck') {
    if (request.op === 'remoteSet' || request.op === 'remoteClear') return 3;
    return request.ownerKey !== undefined ? 2 : 1;
  }
  if (
    request.action === 'owner.memory.consolidation.resolveModel' ||
    request.action === 'owner.memory.consolidation.runHelper'
  ) {
    const { target } = request;
    const bot =
      typeof target === 'object' &&
      target !== null &&
      'scope' in target &&
      target.scope === 'bot';
    return bot ? 2 : 1;
  }
  if (request.action === 'owner.catalog.mainFacts' && request.advisorDiscovery)
    return 3;
  if (request.action === 'owner.catalog.mainFacts') {
    if (
      request.invocableChat?.tab !== undefined ||
      request.invocableResolve?.tab !== undefined
    )
      return 4;
    return request.invocableResolve !== undefined ||
      request.invocableChat?.enableRef !== undefined
      ? 2
      : 1;
  }
  if (request.action === 'owner.pipeline.childWorkflow') {
    const { question } = request;
    const placed =
      typeof question === 'object' &&
      question !== null &&
      (('ask' in question && question.ask === 'worktree') ||
        ('place' in question && question.place !== undefined) ||
        ('workspaceId' in question && question.workspaceId !== undefined));
    return placed ? 2 : 1;
  }
  return OWNER_SERVED_REVISION_BY_ACTION.get(request.action);
}

const MODEL_CHANGE_PAIRED_GOLDEN =
  'apps/core-daemon/src/__tests__/chat-host-lifecycle-route-suite.ts :: never asks a model-change owner below revision 2 whether its guard is paired';

const SHARE_LINK_PRECHECK_GOLDEN =
  'apps/core-daemon/src/__tests__/pipeline-definition-owner-import.test.ts :: never sends a share link precheck to an owner serving definition prechecks below revision 3';

export const WORKER_PIPELINE_DISPLACED_LAUNCH_SITES = [
  'workflow_step',
  'agent_resume',
] as const;

export const WORKER_PIPELINE_DISPLACED_LAUNCH_REFUSALS = [
  'host_approval_unavailable',
  'claude_config_unresolved',
  'session_id_ambiguous',
  'host_gate_unavailable',
] as const;

export const WORKER_PIPELINE_OWNER_DEFINITION_OPS = [
  'upsert',
  'delete',
  'duplicate',
] as const;

export const WORKER_PIPELINE_OWNER_DEFINITION_SOURCES = [
  'project',
  'curated',
  'shared',
] as const;

export const WORKER_PIPELINE_OWNER_DEFINITION_ROWS_MAX = 4096;

export const WORKER_PIPELINE_ROUTE_ID_PATTERN = /^route_[A-Za-z0-9_-]{8,128}$/;
const routeId = z.string().regex(WORKER_PIPELINE_ROUTE_ID_PATTERN);

export const WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES = 1024 * 1024;

const toolJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES,
);
const toolSpec = canopyJsonValueSchemaWithin(65_536);

export const WORKER_PIPELINE_OWNER_AGENT_ACTION_TOOL_KEYS = [
  'search_actions',
  'dispatch_action',
] as const;
export type WorkerPipelineOwnerAgentActionToolKey =
  (typeof WORKER_PIPELINE_OWNER_AGENT_ACTION_TOOL_KEYS)[number];
const agentActionToolKey = z.enum(WORKER_PIPELINE_OWNER_AGENT_ACTION_TOOL_KEYS);

export const WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT =
  'Posting a code review as the GitHub App is unavailable for this workflow step. Nothing was posted, so posting another way is safe.';

export const WORKER_PIPELINE_OWNER_AGENT_ACTION_OUTCOME_UNKNOWN_TEXT =
  'The GitHub App review may already be posted: its answer was lost. Do not post this review again another way.';

export const WORKER_PIPELINE_OWNER_LEDGER_OPERATIONS = [
  'core.ledger.entries.search',
  'core.ledger.entry.get',
  'core.ledger.owners.list',
  'core.ledger.entry.add',
  'core.ledger.entry.update',
] as const;
export type WorkerPipelineOwnerLedgerOperation =
  (typeof WORKER_PIPELINE_OWNER_LEDGER_OPERATIONS)[number];

export const WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES = 1024 * 1024;
const ledgerJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
);

export const WORKER_PIPELINE_OWNER_PLAN_CONTENT_REVISION_1_MAX_BYTES =
  1024 * 1024;
export const WORKER_PIPELINE_OWNER_PLAN_CONTENT_MAX_BYTES =
  WORKER_PIPELINE_EVENT_FILES_MAX_BYTES;

const OWNER_PLAN_ENCODED_MAX_BYTES = 6 * 1024 * 1024;

export function isKeepableWorkerPipelinePlan(content: string): boolean {
  const bytes = utf8ByteLength(content);
  return (
    bytes <= WORKER_PIPELINE_OWNER_PLAN_CONTENT_REVISION_1_MAX_BYTES ||
    (bytes <= WORKER_PIPELINE_OWNER_PLAN_CONTENT_MAX_BYTES &&
      utf8ByteLength(JSON.stringify(content)) <= OWNER_PLAN_ENCODED_MAX_BYTES)
  );
}

export const WORKER_PIPELINE_TURN_HARNESSES = [
  'cursor',
  'copilot',
  'opencode',
  'antigravity',
] as const;
export type WorkerPipelineTurnHarness =
  (typeof WORKER_PIPELINE_TURN_HARNESSES)[number];
export const WORKER_PIPELINE_TURN_REQUEST_MAX_BYTES = 8 * 1024 * 1024;
export const WORKER_PIPELINE_TURN_READ_MAX_CHARS = 256 * 1024;
const turnTextPart = z.union([
  z.string().max(WORKER_PIPELINE_TURN_REQUEST_MAX_BYTES),
  z.strictObject({
    secret: id,
    escaped: z.number().int().min(1).max(2).optional(),
  }),
]);
export type WorkerPipelineTurnTextPart = z.output<typeof turnTextPart>;
const turnText = z
  .array(turnTextPart)
  .max(WORKER_PIPELINE_TURN_REQUEST_MAX_BYTES);

const planContent = z
  .string()
  .refine(isKeepableWorkerPipelinePlan, 'The plan exceeds its limit.');

export const WORKER_PIPELINE_OWNER_MOD_LIST_MAX = 1024;
const modPluginId = z.string().min(1).max(512);
const modList = <T extends z.ZodType>(item: T): z.ZodArray<T> =>
  z.array(item).max(WORKER_PIPELINE_OWNER_MOD_LIST_MAX);

const ClaudeModAdmissionContextSchema = z.strictObject({
  enabled: z.boolean(),
  claudeConfigDir: hostPath.optional(),
  authority: z.enum(['ok', 'absent', 'unreadable']),
  admissions: modList(
    z.strictObject({
      pluginId: modPluginId,
      contentDigest: z.string().min(1).max(256),
      admittedAt: z.string().min(1).max(64),
    }),
  ),
  modsDisabled: z.boolean(),
  ambientPlugins: modList(
    z.strictObject({
      pluginId: modPluginId,
      installPath: hostPath.nullable(),
      notLoaded: z.literal(true).optional(),
      installListUnreadable: z.literal(true).optional(),
    }),
  ),
  sessionModIds: modList(modPluginId).optional(),
});

const agentModelId = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.startsWith('agent_model_'));

export const WORKER_PIPELINE_MCP_ROUTE_REF_PATTERN =
  /^mcpr1_[A-Za-z0-9_-]{22}$/;
export const WORKER_PIPELINE_MCP_GRANT_ID_PATTERN = /^mcpg1_[A-Za-z0-9_-]{22}$/;
export const WORKER_PIPELINE_MCP_REFUSALS = Object.freeze([
  'stale_route',
  'no_credential',
] as const);
export type WorkerPipelineMcpRefusal =
  (typeof WORKER_PIPELINE_MCP_REFUSALS)[number];
export const WORKER_PIPELINE_MCP_REFUSED_PATTERN = /^[a-z][a-z_]{0,31}$/;
export const WORKER_PIPELINE_MCP_CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;
const mcpRouteRef = z.string().regex(WORKER_PIPELINE_MCP_ROUTE_REF_PATTERN);
const mcpGrantId = z.string().regex(WORKER_PIPELINE_MCP_GRANT_ID_PATTERN);

export const WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES = 65_536;
export const WORKER_PIPELINE_OWNER_CODEX_PLUGIN_ITEMS_MAX = 1024;
export const WORKER_PIPELINE_OWNER_CODEX_PLUGIN_WARNINGS_MAX = 256;
export const WORKER_PIPELINE_OWNER_CODEX_PLUGIN_WARNING_MAX = 4096;

const routingContext = {
  allowNoNativeAuthFallback: z.boolean().optional(),
  checkpointProxyQuota: z.boolean().optional(),
  requiredAccountProxyConnectionId: id.optional(),
};

export const WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX = 1_048_576;

const childWorkflowDocument = z
  .string()
  .min(1)
  .max(WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX);
const childWorkflowReference = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes('\0'));
const childWorkflowResource = z.uuid();
const childWorkflowFile = z.strictObject({ cwd: hostPath, filePath: hostPath });
const childWorkflowLocator = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('stored'),
    source: z.enum(['bundled', 'user', 'curated']),
    value: childWorkflowReference,
    contentHash: id.optional(),
  }),
  z.strictObject({ type: z.literal('file'), value: hostPath }),
  z.strictObject({ type: z.literal('shared'), value: childWorkflowReference }),
]);
const childWorkflowAuthor = z.strictObject({
  chat: z.strictObject({ projectId: id, worktreeId: id, chatId: id }),
  recordedAt: z.string().min(1).max(64),
  botModeOrigins: z
    .union([
      z.literal('floor'),
      z.array(z.string().min(1).max(256)).max(BOT_MODE_ORIGINS_MAX),
    ])
    .optional(),
});

export const WorkerPipelineChildWorkflowPlaceSchema = z.strictObject({
  scope: z.enum(['global', 'directory', 'worktree']),
  workspaceId: id.nullable(),
  worktreeId: id.nullable(),
  cwd: hostPath,
  repoPath: hostPath.optional(),
});
export type WorkerPipelineChildWorkflowPlace = z.infer<
  typeof WorkerPipelineChildWorkflowPlaceSchema
>;

export const WorkerPipelineChildWorkflowQuestionSchema = z.discriminatedUnion(
  'ask',
  [
    z.strictObject({
      ask: z.literal('parent'),
      pipelineId: childWorkflowReference.optional(),
      cwd: hostPath.optional(),
      pipelineFileDir: hostPath.optional(),
      pipelineSource: childWorkflowFile.optional(),
      workspaceId: id.nullable().optional(),
    }),
    z.strictObject({
      ask: z.literal('resolve'),
      reference: childWorkflowReference,
      resource: childWorkflowResource.optional(),
      file: childWorkflowFile.optional(),
    }),
    z.strictObject({
      ask: z.literal('target'),
      scope: z.enum(['global', 'directory', 'worktree']),
      reference: childWorkflowReference,
      resource: childWorkflowResource,
      file: childWorkflowFile.optional(),
      cwd: hostPath,
      repoPath: hostPath.optional(),
      place: WorkerPipelineChildWorkflowPlaceSchema.optional(),
    }),
    z.strictObject({
      ask: z.literal('start'),
      childExecutionId: z.uuid(),
      pipelineId: childWorkflowReference,
      locator: childWorkflowLocator.optional(),
      document: childWorkflowDocument,
      place: WorkerPipelineChildWorkflowPlaceSchema.optional(),
    }),
    z.strictObject({
      ask: z.literal('worktree'),
      workspaceId: id,
      worktreeId: id,
    }),
  ],
);
export type WorkerPipelineChildWorkflowQuestion = z.infer<
  typeof WorkerPipelineChildWorkflowQuestionSchema
>;

export const WorkerPipelineChildWorkflowAnswerSchema = z.discriminatedUnion(
  'ask',
  [
    z.strictObject({
      ask: z.literal('parent'),
      resource: childWorkflowResource.nullable(),
    }),
    z.strictObject({
      ask: z.literal('resolve'),
      child: z
        .strictObject({
          document: childWorkflowDocument,
          pipelineId: childWorkflowReference,
          pipelineFileDir: hostPath.optional(),
          locator: childWorkflowLocator.optional(),
          agentAuthor: childWorkflowAuthor.optional(),
        })
        .nullable(),
    }),
    z.strictObject({ ask: z.literal('target') }),
    z.strictObject({
      ask: z.literal('start'),
      pluginCollectionSnapshots:
        WorkerPipelinePluginCollectionSnapshotsSchema.optional(),
      modelAliasResolutions:
        WorkerPipelineModelAliasResolutionsSchema.optional(),
      env: CanopyChildEnvironmentSchema.optional(),
    }),
    z.strictObject({
      ask: z.literal('worktree'),
      worktreeId: id,
      path: hostPath,
    }),
  ],
);
export type WorkerPipelineChildWorkflowAnswer = z.infer<
  typeof WorkerPipelineChildWorkflowAnswerSchema
>;

export const WorkerPipelineBotModeStepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('run') }),
  z.strictObject({ kind: z.literal('process') }),
  z.strictObject({ kind: z.literal('composite') }),
  z.strictObject({ kind: z.literal('pipeline') }),
  z.strictObject({
    kind: z.literal('host'),
    action: z.string().min(1).max(256),
  }),
]);
export type WorkerPipelineBotModeStep = z.infer<
  typeof WorkerPipelineBotModeStepSchema
>;

export const WORKER_PIPELINE_OWNER_BOT_MODE_MESSAGE_MAX = 1024;

export const WORKER_PIPELINE_OWNER_PRECOMMIT_REPOS_MAX = 64;
export const WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX = 16_384;

const precommitRepository = z.strictObject({
  repoId: text(512).optional(),
  repoName: text(512).optional(),
  relativePath: text(4096).optional(),
  branchName: text(512).optional(),
  error: text(WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX),
  precommitFailureError: text(WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX),
  repoPath: hostPath.optional(),
  commitMessage: text(WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX).optional(),
});

export const WORKER_PIPELINE_ISOLATED_JOB_CHUNK_MAX_BYTES = 2 * 1024 * 1024;
export const WORKER_PIPELINE_ISOLATED_JOB_PAYLOAD_MAX_BYTES = 96 * 1024 * 1024;
export const WORKER_PIPELINE_ISOLATED_JOB_VARIANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const variantId = z
  .string()
  .regex(WORKER_PIPELINE_ISOLATED_JOB_VARIANT_ID_PATTERN);
const isolatedJobSide = z.enum(['request', 'outcome']);
const isolatedJobPayload = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteSize: z
    .number()
    .int()
    .min(1)
    .max(WORKER_PIPELINE_ISOLATED_JOB_PAYLOAD_MAX_BYTES),
});
const isolatedJobOffset = z
  .number()
  .int()
  .min(0)
  .max(WORKER_PIPELINE_ISOLATED_JOB_PAYLOAD_MAX_BYTES);
const isolatedJobChunk = z
  .string()
  .max(Math.ceil(WORKER_PIPELINE_ISOLATED_JOB_CHUNK_MAX_BYTES / 3) * 4)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);
const sideNamesVariant = (value: {
  side: 'request' | 'outcome';
  variantId?: string;
}): boolean => (value.side === 'request') === (value.variantId !== undefined);

const definitionOrigin = z.strictObject({
  source: z.enum(PIPELINE_DEFINITION_SOURCES),
  definitionId: id,
});

const definitionSourceDocument = z.strictObject({
  name: text(4096),
  description: text(65_536),
  icon: text(4096),
  format: z.enum(PIPELINE_DEFINITION_FORMATS),
  text: z.string().max(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH),
  checksum: text(256).optional(),
});

const definitionReadScope = z.strictObject({
  workspaceId: id.optional(),
  worktreeId: id.optional(),
  repoId: id.optional(),
});

const definitionSourceEntry = z.strictObject({
  source: z.enum(PIPELINE_DEFINITION_SOURCES),
  definitionId: id,
  name: text(4096),
  description: text(65_536),
  icon: text(4096),
  readonly: z.boolean(),
  revision: z.number().int().min(0),
  owner: id.nullable(),
  createdAt: text(64).nullable(),
  updatedAt: text(64).nullable(),
  triggerTypes: z
    .array(z.enum(PIPELINE_DEFINITION_TRIGGER_TYPES))
    .max(16)
    .optional(),
  executionScopes: z
    .array(z.enum(PIPELINE_DEFINITION_EXECUTION_SCOPES))
    .max(16)
    .optional(),
  checksum: text(256).optional(),
});

const definitionPin = z.strictObject({
  definitionId: id,
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
});

const ChatLearningWorkOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: id,
  }),
]);

const ChatLearningRoleSchema = z.enum(['user', 'assistant']);

const ChatLearningChatRefFields = {
  projectId: id,
  worktreeId: id,
  chatId: id,
};

const MemoryConsolidationRestageImportEntrySchema = z.strictObject({
  fileHash: z.string().min(1).max(128),
  importedAt: z.string().min(1).max(64),
  checkedAt: z.string().min(1).max(64).optional(),
  stagedAs: z.string().min(1).max(512),
  repo: z.string().min(1).max(512).optional(),
  workspaceId: id.optional(),
  modified: z.string().min(1).max(64).optional(),
  consolidatedAt: z.string().min(1).max(64).optional(),
  sourceTool: z.enum(['claude-code', 'codex']).optional(),
  noteId: z.string().min(1).max(128).optional(),
  retiredAt: z.string().min(1).max(64).optional(),
});

export const WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX = 4096;
export const WORKER_PIPELINE_CATALOG_FACTS_CONNECTIONS_MAX = 1024;
const catalogFactName = z.string().max(512);
const catalogFactDescription = z.string().max(4096);

export const WorkerPipelineCatalogConnectorScopeSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('org-project'),
      organizationId: id,
      orgProjectId: id,
    }),
    z.strictObject({
      kind: z.literal('org-workspace'),
      organizationId: id.optional(),
    }),
    z.strictObject({ kind: z.literal('personal') }),
  ],
);

export const WorkerPipelineCatalogOrganizationLayerSchema = z.strictObject({
  layer: WorkerPipelinePluginSelectionsSchema,
  allowed: z.strictObject({
    organizationId: id,
    selections: WorkerPipelinePluginSelectionsSchema,
  }),
});

export const WorkerPipelineCatalogSnapshotFactsSchema = z.strictObject({
  skills: z
    .array(
      z.strictObject({
        sourceId: id,
        skillName: id,
        name: catalogFactName,
        description: catalogFactDescription,
        source: catalogFactName,
        builtIn: z.literal(true).optional(),
      }),
    )
    .max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX),
  plugins: z
    .array(
      z.strictObject({
        marketplaceId: id,
        pluginName: id,
        name: catalogFactName,
        description: catalogFactDescription,
        marketplaceName: catalogFactName,
        harnessCompatibility: HarnessCompatibilityInputSchema.optional(),
        claudeSupported: z.boolean(),
        codexSupported: z.boolean(),
        facts: z
          .strictObject({
            description: catalogFactDescription,
            harnesses: CatalogPluginHarnessesSchema,
          })
          .optional(),
      }),
    )
    .max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX),
  accountMcpServers: z
    .array(
      z.strictObject({
        serverId: id,
        configId: id,
        serverName: catalogFactName,
        configName: catalogFactName,
        connectionId: id,
        connectionState: z.enum([
          'connected',
          'reauth_required',
          'not_connected',
        ]),
        accountIsDefault: z.boolean().optional(),
        connectionKind: z.literal('CURATED').optional(),
        connectionEnabled: z.boolean().optional(),
      }),
    )
    .max(WORKER_PIPELINE_CATALOG_FACTS_CONNECTIONS_MAX),
  allowedCollectionIds: z.array(id).max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX),
  codexDisabledPluginRefs: z
    .array(z.strictObject({ marketplaceId: id, pluginName: id }))
    .max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX),
});

export const WorkerPipelineCatalogChatTabSchema = z.strictObject({
  id,
  pluginSelections: WorkerPipelinePluginSelectionsSchema.optional(),
  disabledGlobalPluginSelections: WorkerPipelinePluginSelectionsSchema.pick({
    collectionIds: true,
    skillRefs: true,
    pluginRefs: true,
    mcpServerRefs: true,
  })
    .partial()
    .optional(),
  inheritedPluginDefaultsVersion: z.number().int().min(0).optional(),
});

export const WorkerPipelineCatalogComposerChatSchema = z.strictObject({
  id,
  kind: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(512).optional(),
  providerType: z.string().min(1).max(64).optional(),
  executionHarness: z.string().min(1).max(64).optional(),
  started: z.boolean(),
  selectedRepoId: id.optional(),
  pluginSelections: canopyJsonValueSchemaWithin(262_144).optional(),
  disabledGlobalPluginSelections:
    canopyJsonValueSchemaWithin(65_536).optional(),
  inheritedPluginDefaultsVersion: z.number().int().min(0).optional(),
  discovery: z
    .strictObject({
      providerType: z.string().min(1).max(64).optional(),
      skippedMods: z
        .array(
          z.strictObject({
            pluginId: z.string().min(1).max(512),
            reason: z.string().min(1).max(128),
          }),
        )
        .max(512)
        .optional(),
    })
    .optional(),
});
export type WorkerPipelineCatalogComposerChat = z.infer<
  typeof WorkerPipelineCatalogComposerChatSchema
>;
const catalogChatTabRow = WorkerPipelineCatalogComposerChatSchema;

export const WORKER_PIPELINE_INVOCABLE_SKILL_REFS_MAX = 20_000;
const invocableSkillRef = z.strictObject({
  sourceId: catalogFactName.min(1),
  skillName: catalogFactName.min(1),
});

export const WorkerPipelineCatalogInvocableChatSchema = z.strictObject({
  localSelections: WorkerPipelinePluginSelectionsSchema.optional(),
  enabledLocalSelections: WorkerPipelinePluginSelectionsSchema.optional(),
  provider: InvocableInventoryProviderSchema,
  discoveryProviderType: z.string().min(1).max(64).optional(),
  discovery: CoreWorktreeSlashCommandsListResultSchema.optional(),
  skippedMods: z
    .array(
      z.strictObject({
        pluginId: catalogFactName.min(1),
        reason: catalogFactDescription,
      }),
    ) // prettier-ignore
    .max(512)
    .optional(),
  extraDisabledPluginRefs: z
    .array(
      z.strictObject({
        marketplaceId: catalogFactName.min(1),
        pluginName: catalogFactName.min(1),
      }),
    ) // prettier-ignore
    .max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX),
});

const CatalogAccountConnectionSchema = z.strictObject({
  id,
  serverKey: id,
  configId: id,
  kind: z.enum(['CURATED', 'CUSTOM']),
  isDefault: z.boolean().optional(),
});

const W5_LIVE_STATE_HOLDER_ID = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const W5_LIVE_STATE_WORKTREE = z.strictObject({
  workspaceId: id,
  worktreeId: id,
});

export const WORKER_PIPELINE_OWNER_REQUEST_MEMBERS = [
  z.strictObject({
    action: z.literal('owner.model.invocation'),
    harness,
    model: model.optional(),
    routeSessionId: routeSessionId.optional(),
    ...routingContext,
  }),
  z.strictObject({
    action: z.literal('owner.model.routing'),
    provider: harness,
    model: model.optional(),
    routeSessionId: routeSessionId.optional(),
    ...routingContext,
  }),
  z.strictObject({
    action: z.literal('owner.model.release'),
    routeSessionId,
  }),
  z
    .strictObject({
      action: z.literal('owner.model.policy'),
      check: z.enum(['blocked', 'active']),
      modelId: model.optional(),
    })
    .refine(
      (value) => (value.check === 'blocked') === (value.modelId !== undefined),
    ),
  z.strictObject({
    action: z.literal('owner.model.policyRefusal'),
    modelId: model,
  }),
  z.strictObject({
    action: z.literal('owner.model.gatewayRoute'),
    modelId: model,
  }),
  z.strictObject({ action: z.literal('owner.turn.preflight') }),
  z.strictObject({
    action: z.literal('owner.turn.start'),
    turnId: z.uuid(),
    harness: z.enum(WORKER_PIPELINE_TURN_HARNESSES),
    model,
    cwd: hostPath,
    policyRoot: hostPath.nullable().optional(),
    prompt: turnText,
    systemPrompt: turnText.optional(),
    schema: turnText.optional(),
    environment: z
      .array(z.strictObject({ name: id, value: turnText }))
      .max(4096),
    secretNames: z.array(id).max(4096),
    resumeSessionId: id.optional(),
    thinkingLevel: z.enum(THINKING_LEVELS).optional(),
    totalTimeoutMs: z.number().positive(),
    budgetStartedAt: z.number().int().positive(),
    permissionPreset: z.enum(['none', 'read_only', 'dangerous_all', 'plan']),
    childId: id.optional(),
    ledgerAttemptKey: id.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.turn.read'),
    turnId: z.uuid(),
    offset: z.number().int().min(0),
  }),
  z.strictObject({
    action: z.literal('owner.turn.stop'),
    turnId: z.uuid(),
  }),
  z.strictObject({
    action: z.literal('owner.ledger.open'),
    pipelineId: id.optional(),
    pipelineName: text(1024).optional(),
    physicalJobId: id,
    logicalJobId: id,
    jobName: text(1024),
    stepId: id,
    stepName: text(1024),
    attempt: z.number().int().min(0),
    iteration: z.number().int().min(0),
    resumedAgentSessionId: id.optional(),
    predecessorAgentSessionId: id.optional(),
    checkpointId: id.optional(),
    harness: z.enum(['claude', 'codex', 'opencode']),
    model: model.optional(),
    thinkingEffort: text(64).optional(),
    permissionPreset: z.string().min(1).max(64),
  }),
  z.strictObject({
    action: z.literal('owner.ledger.subprocessTools'),
    attemptKey: id,
    cwd: hostPath.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.ledger.close'),
    attemptKey: id,
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('settled') }),
      z.strictObject({
        kind: z.literal('paused'),
        checkpointId: id,
        pausedAt: z.iso.datetime({ offset: true }),
      }),
    ]),
  }),
  z.strictObject({
    action: z.literal('owner.ledger.codexTools'),
    attemptKey: id,
    cwd: hostPath.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.ledger.codexToolAuthorize'),
    toolsKey: id,
    threadId: id,
    call: toolJson,
  }),
  z.strictObject({
    action: z.literal('owner.ledger.codexToolExecute'),
    toolsKey: id,
    threadId: id,
    call: toolJson,
  }),
  z.strictObject({
    action: z.literal('owner.ledger.codexToolsDispose'),
    toolsKey: id,
  }),
  z.strictObject({
    action: z.literal('owner.ledger.operation'),
    attemptKey: id,
    cwd: hostPath.optional(),
    operation: z.enum(WORKER_PIPELINE_OWNER_LEDGER_OPERATIONS),
    params: ledgerJson,
  }),
  z.strictObject({
    action: z.literal('owner.agentActions.open'),
    attemptKey: id,
    cwd: hostPath.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.agentActions.call'),
    toolsKey: id,
    key: agentActionToolKey,
    arguments: toolJson,
    invocationId: id,
  }),
  z.strictObject({
    action: z.literal('owner.agentStep.open'),
    model,
    cwd: hostPath,
    planMode: z.boolean(),
    structuredOutput: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('owner.agentStep.toolCall'),
    stepKey: id,
    toolName: id,
    toolInput: toolJson,
    toolUseId: id,
    cwd: hostPath,
  }),
  z.strictObject({
    action: z.literal('owner.agentStep.watch'),
    stepKey: id,
  }),
  z.strictObject({
    action: z.literal('owner.agentStep.close'),
    stepKey: id,
    cancelled: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('owner.agentSettings.note'),
    folder: hostPath,
    pid: z.number().int().positive(),
    contained: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('owner.agentSettings.end'),
    noteId: id,
    commands: z.enum(['nothing ran', 'over', 'running']),
  }),
  z.strictObject({
    action: z.literal('owner.agentSettings.check'),
    folder: hostPath,
    reader: z.literal('codex').optional(),
  }),
  z.strictObject({
    action: z.literal('owner.claude.modAdmission'),
    cwd: hostPath,
    settingSources: z.array(z.enum(['user', 'project', 'local'])).max(3),
    claudeConfigDir: hostPath.optional(),
    home: hostPath.optional(),
    sessionId: id.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.claude.displacedLaunch.admit'),
    site: z.enum(WORKER_PIPELINE_DISPLACED_LAUNCH_SITES),
    cwd: hostPath,
    fullAccess: z.boolean(),
    planMode: z.boolean(),
    sessionId: id.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.claude.displacedLaunch.secrets'),
    launchKey: id,
  }),
  z.strictObject({
    action: z.literal('owner.claude.displacedLaunch.openTools'),
    launchKey: id,
    cwd: hostPath,
  }),
  z.strictObject({
    action: z.literal('owner.claude.displacedLaunch.closeTools'),
    toolsKey: id,
  }),
  z.strictObject({
    action: z.literal('owner.model.agentAlias'),
    agentId: agentModelId,
    projectId: id.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.plan.create'),
    content: planContent,
    initial: z.literal(true).optional(),
  }),
  z.strictObject({
    action: z.literal('owner.plan.update'),
    planId: id,
    content: planContent.optional(),
    approve: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('owner.mcp.bind'),
    marketplaceId: id,
    pluginName: id,
    serverName: z.string().min(1).max(256),
    contentHash: z.string().regex(WORKER_PIPELINE_MCP_CONTENT_HASH_PATTERN),
  }),
  z.strictObject({
    action: z.literal('owner.mcp.authorize'),
    routeRef: mcpRouteRef,
  }),
  z.strictObject({
    action: z.literal('owner.mcp.rejected'),
    grantId: mcpGrantId,
  }),
  z.strictObject({
    action: z.literal('owner.codex.pluginRefs'),
    selections: canopyJsonValueSchemaWithin(
      WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES,
    ),
  }),
  z.strictObject({
    action: z.literal('owner.codex.plugins'),
    routeSessionId,
    selections: canopyJsonValueSchemaWithin(
      WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES,
    ).optional(),
    package: z
      .strictObject({
        digest: z.string().regex(WORKER_PIPELINE_PACKAGE_DIGEST_PATTERN),
        resourceIds: z
          .array(id)
          .min(1)
          .max(WORKER_PIPELINE_OWNER_CODEX_PLUGIN_ITEMS_MAX),
      })
      .optional(),
  }),
  z.strictObject({
    action: z.literal('owner.precommit.failure'),
    nested: z.literal(true).optional(),
    repositories: z
      .array(precommitRepository)
      .min(1)
      .max(WORKER_PIPELINE_OWNER_PRECOMMIT_REPOS_MAX),
  }),
  z.strictObject({
    action: z.literal('owner.pipeline.childCapabilities'),
    childExecutionId: id,
    document: z.string().min(1).max(WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX),
  }),
  z
    .strictObject({
      action: z.literal('owner.isolatedJob.write'),
      side: isolatedJobSide,
      variantId: variantId.optional(),
      payload: isolatedJobPayload,
      offset: isolatedJobOffset,
      chunk: isolatedJobChunk,
    })
    .refine(sideNamesVariant, 'Only the request side names its variant.'),
  z
    .strictObject({
      action: z.literal('owner.isolatedJob.read'),
      side: isolatedJobSide,
      variantId: variantId.optional(),
      offset: isolatedJobOffset,
    })
    .refine(
      (value) => (value.side === 'outcome') === (value.variantId !== undefined),
      'Only the outcome side names its variant.',
    ),
  z.strictObject({
    action: z.literal('owner.isolatedJob.run'),
    variantId,
    commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    request: isolatedJobPayload,
    logicalJobId: id,
  }),
  z
    .strictObject({
      action: z.literal('owner.definition.precheck'),
      op: servedRevisionGated(
        z.enum([
          ...WORKER_PIPELINE_OWNER_DEFINITION_OPS,
          'remoteSet',
          'remoteClear',
        ]),
        {
          remoteSet: { revision: 3, golden: SHARE_LINK_PRECHECK_GOLDEN },
          remoteClear: { revision: 3, golden: SHARE_LINK_PRECHECK_GOLDEN },
        },
      ),
      definitionId: id.nullable(),
      remoteId: id.optional(),
      origin: definitionOrigin.optional(),
      scope: z.strictObject({
        workspaceId: id.optional(),
        worktreeId: id.optional(),
      }),
      ownerKey: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
    })
    .refine(
      (value) =>
        (value.op === 'duplicate' || value.op === 'remoteClear') ===
          (value.definitionId === null) &&
        (value.op === 'duplicate') === (value.origin !== undefined) &&
        (value.op === 'remoteClear') === (value.remoteId !== undefined),
      'Only a copy names its source, only a copy or a share link clear names no definition, and only a share link clear names its share.',
    ),
  z
    .strictObject({
      action: z.literal('owner.definition.effects'),
      op: servedRevisionGated(
        z.enum([
          ...WORKER_PIPELINE_OWNER_DEFINITION_OPS,
          'import',
          'setEnabled',
          'reconcile',
        ]),
        {
          setEnabled: {
            revision: 3,
            golden:
              'apps/core-daemon/src/__tests__/pipeline-definition-owner-import.test.ts :: never sends a setEnabled effect to an owner serving definition effects below revision 3',
          },
        },
      ),
      phase: servedRevisionGated(
        z.enum([
          'beforeCommit',
          'afterCommit',
          'reconcile',
          'finish',
          'rollback',
        ]),
        {
          finish: {
            revision: 4,
            golden:
              "apps/core-daemon/src/__tests__/pipeline-definition-owner-import.test.ts :: never sends a copy's finish or rollback to an owner serving definition effects below revision 4",
          },
          rollback: {
            revision: 4,
            golden:
              "apps/core-daemon/src/__tests__/pipeline-definition-owner-import.test.ts :: never sends a copy's finish or rollback to an owner serving definition effects below revision 4",
          },
        },
      ),
      definitionId: id.nullable(),
      origin: definitionOrigin.optional(),
      ownerKey: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
      ownerRequired: z.literal(true).optional(),
      enabled: z.boolean().optional(),
    })
    .refine(
      (value) =>
        (value.op === 'reconcile') === (value.phase === 'reconcile') &&
        (value.op === 'reconcile') === (value.definitionId === null) &&
        (value.op === 'duplicate') === (value.origin !== undefined) &&
        (value.op === 'setEnabled') === (value.enabled !== undefined) &&
        (value.ownerRequired === undefined || value.ownerKey !== undefined) &&
        ((value.phase !== 'finish' && value.phase !== 'rollback') ||
          value.op === 'duplicate') &&
        (value.phase !== 'finish' || value.ownerKey !== undefined),
      'Only a reconcile names no definition, only a copy names its source, only a setEnabled names a state, a required owner names its key, and only a copy is finished, by its key, or rolled back.',
    ),
  z.strictObject({
    action: z.literal('owner.definition.sources'),
    source: z.enum(WORKER_PIPELINE_OWNER_DEFINITION_SOURCES),
    definitionId: id.optional(),
    scope: definitionReadScope,
    query: text(1024).optional(),
    projectDiscovery: z.literal('bounded').optional(),
    owner: id.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.definition.visibility'),
    definitions: z
      .array(definitionOrigin)
      .max(WORKER_PIPELINE_OWNER_DEFINITION_ROWS_MAX),
    scope: definitionReadScope,
  }),
  z.strictObject({
    action: z.literal('owner.bots.provisionPrimary'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.toolFacts'),
    chat: BotToolFactsSchema.shape.chat,
    turn: BotTurnOriginsSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.turnToolCheck'),
    ...BotToolCheckParamsSchema.shape,
    turn: BotTurnOriginsSchema,
    approvalMode: z.enum(['ask', 'auto', 'full-access']),
    cwd: z.string().min(1).max(4_096).optional(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.turnHarnessCheck'),
    chat: BotToolFactsSchema.shape.chat,
    harness: z.enum(['codex', 'antigravity']),
    turn: BotTurnOriginsSchema,
    approvalMode: z.enum(['ask', 'auto', 'full-access']),
  }),
  z.strictObject({
    action: z.literal('owner.bots.outsideAgentTurn'),
    chat: BotToolFactsSchema.shape.chat,
    messageId: text(512),
    connectionId: text(128),
    limits: z.enum(['none', 'held']).optional(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.turnContext'),
    turn: z.union([BotTurnContextRequestSchema, BotTurnJoinRequestSchema]),
  }),
  z.strictObject({
    action: z.literal('owner.bots.approvalsChanged'),
    chat: BotToolFactsSchema.shape.chat,
  }),
  z.strictObject({
    action: z.literal('owner.bots.turnSession'),
    chat: BotToolFactsSchema.shape.chat,
    providerSessionId: id,
  }),
  z.strictObject({
    action: z.literal('owner.bots.workChanged'),
    botId: BotIdSchema,
    change: BotWorkChangeNoticeSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.readPrimary'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.deliverWatcherMessage'),
    message: z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: z.string().min(1).max(256),
      userMessageId: id,
      text: text(1_048_576),
      hiddenContextText: text(1_048_576),
      watcherFired: z.strictObject({
        kind: z.string().min(1).max(128),
      }),
      remoteInput: z.boolean().optional(),
    }),
  }),
  z.strictObject({
    action: z.literal('owner.bots.proposerProjects'),
    proposer: BotProposerSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.chatTurn.check'),
    chat: z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: z.string().min(1).max(256),
    }),
    sharesText: z.literal(true).optional(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.readChatArchived'),
    proposer: BotProposerSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.wakeCheck.read'),
    automationId: BotWakeCheckAutomationIdSchema,
    botId: BotIdSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.wakeCheck.write'),
    change: BotWakeCheckChangeSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.browserProfile.read'),
    profileId: BotBrowserProfileIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.browserProfile.create'),
    operationId: BotBrowserProfileIdSchema.max(200),
    displayName: BotBrowserProfileNameSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.taskResult.readTurn'),
    source: z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: z.string().min(1).max(256),
    }),
    userMessageId: id,
  }),
  z.strictObject({
    action: z.literal('owner.bots.taskResult.readReplyText'),
    source: z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: z.string().min(1).max(256),
    }),
    replyId: id,
  }),
  z.strictObject({
    action: z.literal('owner.bots.taskResult.append'),
    task: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('bot'),
        botId: BotIdSchema,
        taskId: id,
        chatId: z.string().min(1).max(256),
      }),
      z.strictObject({
        kind: z.literal('project'),
        projectId: id,
        taskId: id,
        chatId: z.string().min(1).max(256),
      }),
    ]),
    source: z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: z.string().min(1).max(256),
    }),
    destination: z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: z.string().min(1).max(256),
    }),
    messageId: id,
    text: text(1_048_576),
    timestamp: z.number(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.instructions.read'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.instructions.save'),
    botId: BotIdSchema,
    content: text(1_048_576),
    revision: text(512),
  }),
  z.strictObject({
    action: z.literal('owner.bots.instructions.markChanged'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.sharedUpdates.seen'),
    botId: BotIdSchema,
    contentHash: sharedBotContentHash,
  }),
  z.strictObject({
    action: z.literal('owner.bots.sharedUpdates.review'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.sharedUpdates.apply'),
    botId: BotIdSchema,
    expectedLatestContentHash: sharedBotContentHash,
  }),
  z.strictObject({
    action: z.literal('owner.bots.heldTasks.list'),
  }),
  z.strictObject({
    action: z.literal('owner.bots.routineUndo.canResume'),
    botId: BotIdSchema,
    routineId: text(256).min(1),
  }),
  z.strictObject({
    action: z.literal('owner.bots.routineUndo.restore'),
    entry: z.strictObject({
      undoId: BotRoutineUndoIdSchema,
      chatId: id,
      botId: BotIdSchema,
      routineId: text(256).min(1),
      appliedAt: text(64).min(1),
      undo: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('create'),
          definitionSha256: sharedBotContentHash,
        }),
        z.strictObject({
          kind: z.literal('pause'),
          definitionSha256: sharedBotContentHash,
        }),
        z.strictObject({
          kind: z.literal('update'),
          definitionSha256: sharedBotContentHash,
          before: z.strictObject({
            name: z.string().min(1).optional(),
            enabled: z.boolean().optional(),
            schedule: canopyJsonObjectSchemaWithin(64 * 1024).optional(),
            action: canopyJsonObjectSchemaWithin(256 * 1024).optional(),
          }),
        }),
      ]),
    }),
  }),
  z.strictObject({
    action: z.literal('owner.bots.share.account'),
  }),
  z.strictObject({
    action: z.literal('owner.bots.share.read'),
    botId: BotIdSchema,
    source: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('public'),
        externalId: text(512).min(1),
        linkId: text(512).min(1).optional(),
      }),
      z.strictObject({
        kind: z.literal('shared'),
        sharedBotId: text(512).min(1),
      }),
    ]),
  }),
  z.strictObject({
    action: z.literal('owner.bots.shareImport.resolvePlugins'),
    refs: z.array(sharedBotOwnerPluginRefSchema).max(4096),
  }),
  z.strictObject({
    action: z.literal('owner.bots.shareImport.recordSharedRefs'),
    refs: z.array(sharedBotOwnerPluginRefSchema).max(4096),
  }),
  z.strictObject({
    action: z.literal('owner.bots.shareImport.installPlugins'),
    refs: z.array(sharedBotOwnerPluginRefSchema).max(4096),
  }),
  z.strictObject({
    action: z.literal('owner.bots.shareImport.createRoutine'),
    request: canopyJsonObjectSchemaWithin(256 * 1024),
    key: z.strictObject({
      importKey: text(256).min(1),
      sharedRoutineId: text(256).min(1),
      turnOn: z.literal(true).optional(),
    }),
  }),
  z.strictObject({
    action: z.literal('owner.bots.shareImport.workflow'),
    call: z.discriminatedUnion('op', [
      z.strictObject({
        op: z.literal('hasRoutine'),
        key: z.strictObject({
          importKey: text(256).min(1),
          sharedRoutineId: text(256).min(1),
        }),
      }),
      z.strictObject({
        op: z.literal('readPipeline'),
        pipelineId: text(256).min(1),
      }),
      z.strictObject({
        op: z.literal('savePipeline'),
        pipelineId: text(256).min(1),
        name: text(512).min(1),
        rawContent: text(PIPELINE_PACKAGE_MAX_FILE_BYTES),
      }),
      z.strictObject({
        op: z.literal('claimPipeline'),
        key: z.strictObject({
          importKey: text(256).min(1),
          sharedRoutineId: text(256).min(1),
        }),
        pipelineId: text(256).min(1),
      }),
    ]),
  }),
  z.strictObject({
    action: z.literal('owner.bots.memory.checkAdmission'),
    generation: z.uuid(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.proposal.checkAdmission'),
    admissionToken: z.string().min(1).max(128),
  }),
  z.strictObject({
    action: z.literal('owner.bots.proposal.isUnattendedTurn'),
    proposer: BotProposerSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.proposal.botRunsElevatedRoutine'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.proposal.plainRoutines'),
    botId: BotIdSchema,
    holdId: z.uuid(),
    op: z.enum(['hold', 'release']),
  }),
  z.strictObject({
    action: z.literal('owner.bots.proposal.brief.send'),
    brief: z.strictObject({
      proposalId: BotProposalIdSchema,
      proposer: BotProposerSchema,
      botId: BotIdSchema,
      text: z.string().max(BOT_PROPOSAL_BRIEF_MAX_LENGTH),
      ids: z.strictObject({
        commandId: id,
        userMessageId: id,
      }),
    }),
  }),
  z.strictObject({
    action: z.literal('owner.bots.proposal.brief.held'),
    brief: z.strictObject({
      proposalId: BotProposalIdSchema,
      proposer: BotProposerSchema,
      botId: BotIdSchema,
      text: z.string().max(BOT_PROPOSAL_BRIEF_MAX_LENGTH),
      ids: z.strictObject({
        commandId: id,
        userMessageId: id,
      }),
    }),
  }),
  z.strictObject({
    action: z.literal('owner.bots.archive.stops'),
    botId: BotIdSchema,
    step: z.enum(['begin', 'count', 'stop', 'commit', 'rollback', 'end']),
    index: z.number().int().min(0).max(31),
    refuseRunningTurns: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.delete.host'),
    botId: BotIdSchema,
    call: z.enum([
      'hasRunningTurns',
      'listTasks',
      'archiveTask',
      'markSchedulesDeleted',
      'clearSchedulesDeletedReason',
      'countArchivedEntries',
      'retentionDays',
      'removeBotFiles',
      'takeDeleteAcceptance',
      'stopForDelete',
    ]),
    entryId: z.string().min(1).max(512).optional(),
    reason: z.string().min(1).max(512).optional(),
    acceptUnreadable: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.readTaskRowState'),
    taskId: BotLegacyMigrationTaskIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.checkTaskRemovable'),
    taskId: BotLegacyMigrationTaskIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.readArchivedTask'),
    taskId: BotLegacyMigrationTaskIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.ensurePrimary'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.archiveWorkEntry'),
    taskId: BotLegacyMigrationTaskIdSchema,
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.memory.chatsLearn.hostState'),
  }),
  z.strictObject({
    action: z.literal('owner.memory.chatsLearn.checkModel'),
    workspaceId: id.optional(),
    workOwner: ChatLearningWorkOwnerSchema,
  }),
  z.strictObject({
    action: z.literal('owner.memory.chatsLearn.extractEvidence'),
    ...ChatLearningChatRefFields,
    allowedUserMessageIds: z.array(id).min(1).max(200),
  }),
  z.strictObject({
    action: z.literal('owner.memory.chatsLearn.extractFacts'),
    scope: z.discriminatedUnion('memory', [
      z.strictObject({ memory: z.literal('user') }),
      z.strictObject({
        memory: z.literal('workspace'),
        workspaceId: id,
      }),
    ]),
    workOwner: ChatLearningWorkOwnerSchema,
    auditContext: z.strictObject(ChatLearningChatRefFields),
    prompt: text(24_000),
  }),
  z.strictObject({
    action: z.literal('owner.memory.consolidation.resolveModel'),
    target: ExplorerMemoryTargetSchema,
  }),
  z.strictObject({
    action: z.literal('owner.memory.consolidation.runHelper'),
    target: ExplorerMemoryTargetSchema,
    purpose: z.enum(['consolidation', 'compaction']),
    model,
    thinkingLevel: text(64),
    modelConfigJson: text(16_384).optional(),
    systemPrompt: text(2_097_152),
    userMessage: text(2_097_152),
    schemaJson: text(131_072),
    resultValidationSchemaJson: text(131_072).optional(),
  }),
  z.strictObject({
    action: z.literal('owner.memory.consolidation.restageImport'),
    target: MemoryTargetSchema,
    sourcePath: hostPath,
    previous: MemoryConsolidationRestageImportEntrySchema,
  }),
  z.strictObject({
    action: z.literal('owner.catalog.mainFacts'),
    advisorDiscovery: z.literal(true).optional(),
    snapshot: z.boolean(),
    accountConnections: z.boolean(),
    organization: z
      .strictObject({
        workspaceId: id,
        connectorScope: WorkerPipelineCatalogConnectorScopeSchema,
      })
      .nullable(),
    chatTabs: z
      .strictObject({ workspaceId: id, worktreeId: id })
      .nullable()
      .optional(),
    invocableChat: z
      .strictObject({
        workspaceId: id,
        worktreeId: id,
        chatId: id,
        enableRef: InvocableInventoryEnableRefSchema.optional(),
        tab: catalogChatTabRow.optional(),
      })
      .optional(),
    invocableResolve: z
      .strictObject({
        workspaceId: id,
        worktreeId: id,
        chatId: id,
        providerType: InvocableInventoryProviderSchema,
        entry: InvocableInventoryEntrySchema,
        selections: InvocableInventorySelectionsSchema,
        tab: catalogChatTabRow.optional(),
      })
      .optional(),
    invocableCompatPrepare: z
      .strictObject({
        marketplaceId: id,
        pluginName: z.string().min(1).max(256),
      })
      .optional(),
    invocableSkillRefs: z
      .array(invocableSkillRef)
      .max(WORKER_PIPELINE_INVOCABLE_SKILL_REFS_MAX)
      .optional(),
  }),
  z.strictObject({
    action: z.literal('owner.pipeline.botModeStep'),
    step: WorkerPipelineBotModeStepSchema,
    origins: z.union([
      z.literal('floor'),
      z.array(z.string().min(1).max(256)).max(BOT_MODE_ORIGINS_MAX),
    ]),
  }),
  z.strictObject({
    action: z.literal('owner.pipeline.childWorkflow'),
    question: WorkerPipelineChildWorkflowQuestionSchema,
  }),
  z.strictObject({
    action: z.literal('owner.automation.run.execute'),
    activityIds: z.array(text(256).min(1)).max(1_000),
    revision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  }),
  z.strictObject({
    action: z.literal('owner.w5.liveState.fence'),
    holderId: W5_LIVE_STATE_HOLDER_ID,
    worktree: W5_LIVE_STATE_WORKTREE,
  }),
  z.strictObject({
    action: z.literal('owner.w5.liveState.drain'),
    holderId: W5_LIVE_STATE_HOLDER_ID,
    worktree: W5_LIVE_STATE_WORKTREE,
  }),
  z.strictObject({
    action: z.literal('owner.w5.liveState.release'),
    holderId: W5_LIVE_STATE_HOLDER_ID,
    worktree: W5_LIVE_STATE_WORKTREE.nullable(),
  }),
  z.strictObject({
    action: z.literal('owner.w5.liveState.commit'),
    holderId: W5_LIVE_STATE_HOLDER_ID,
    worktree: W5_LIVE_STATE_WORKTREE,
  }),
  z.strictObject({
    action: z.literal('owner.watcher.scheduler.tick'),
    watcherIds: z.array(text(256).min(1)).min(1).max(1_000),
    revision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  }),
  z.strictObject({
    action: z.literal('owner.automation.manage'),
    revision: AutomationManageRevisionSchema,
    request: z.discriminatedUnion('op', [
      AutomationManageListParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('list'),
      }),
      AutomationManageCreateParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('create'),
        caller: AutomationManageRemoteCreatorSchema.optional(),
      }),
      AutomationManageDeleteParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('delete'),
        caller: AutomationManageRemoteCallerSchema.optional(),
      }),
      AutomationManageSetEnabledParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('setEnabled'),
        caller: AutomationManageRemoteCallerSchema.optional(),
      }),
      AutomationManageRunNowParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('runNow'),
      }),
      AutomationManageMoveScheduleParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('moveSchedule'),
      }),
      AutomationManageInstallSharedParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('installShared'),
      }),
      AutomationManageInstallCapabilityPackageParamsSchema.omit({
        _meta: true,
      }).extend({
        op: z.literal('installCapabilityPackage'),
      }),
      AutomationManageApproveSharedPipelineReviewParamsSchema.omit({
        _meta: true,
      }).extend({
        op: z.literal('approveSharedPipelineReview'),
      }),
      AutomationManageUpdateParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('update'),
      }),
    ]),
  }),
  z.strictObject({
    action: z.literal('owner.watcher.agent.list'),
    recipient: WatcherRecipientSchema,
    searchJson: z.string().min(2).max(WATCHER_REQUEST_JSON_MAX_BYTES),
    botTurn: z.literal(true).optional(),
  }),
  z.strictObject({
    action: z.literal('owner.watcher.agent.create'),
    recipient: WatcherRecipientSchema,
    request: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('setup'),
        inputJson: z.string().min(2).max(WATCHER_REQUEST_JSON_MAX_BYTES),
      }),
      z.strictObject({
        kind: z.literal('github'),
        inputJson: z.string().min(2).max(WATCHER_REQUEST_JSON_MAX_BYTES),
        repoId: text(512).min(1).optional(),
      }),
      z.strictObject({
        kind: z.literal('command'),
        command: z.string().min(1).max(16_384),
        intervalSeconds: z.number().int().min(5).max(3_600),
        maxAttempts: z.number().int().min(1).max(100),
        repoId: text(512).min(1).optional(),
        followUpInstruction: z.string().max(8_000).optional(),
      }),
      z.strictObject({
        kind: z.literal('wakeup'),
        delaySeconds: z.number().int().min(60).max(3_600),
        followUpInstruction: z.string().max(8_000).optional(),
      }),
    ]),
    createdBy: text(512).min(1).optional(),
    chatTurn: z.boolean(),
    botTurn: WatcherBotTurnSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.watcher.agent.delete'),
    recipient: WatcherRecipientSchema,
    watcherIds: z.array(text(256).min(1)).min(1).max(20),
  }),
  z.strictObject({
    action: z.literal('owner.watcher.firingHold.set'),
    scope: z.enum(['worktree', 'standalone']),
    projectId: text(512).min(1),
    worktreeId: text(512).min(1),
    chatId: text(512).min(1),
  }),
  z.strictObject({
    action: z.literal('owner.watcher.firingHold.release'),
    scope: z.enum(['worktree', 'standalone']),
    projectId: text(512).min(1),
    worktreeId: text(512).min(1),
    chatId: text(512).min(1),
  }),
  z.strictObject({
    action: z.literal('owner.watcher.delivery.acknowledge'),
    watcherId: text(512).min(1),
    deliveryId: text(512).min(1),
    stage: z.enum(['received', 'completed']).optional(),
    ok: z.boolean(),
    error: text(4_096).optional(),
  }),
  z.strictObject({
    action: z.literal('owner.summary.generate'),
    workspaceId: id,
    worktreeId: id,
    mode: z.enum(['incremental', 'full']),
  }),
  z.strictObject({
    action: z.literal('owner.summary.checkAdmission'),
    authorizationCheckId: id,
  }),
  z.strictObject({
    action: z.literal('owner.summary.hasActiveTurns'),
    workspaceId: id,
    worktreeId: id,
  }),
  z.strictObject({
    action: z.literal('owner.review.refresh'),
    scope: ReviewScopeSchema,
  }),
  z.strictObject({
    action: z.literal('owner.review.pollTick'),
    scopes: z.array(ReviewScopeSchema).min(1).max(128),
  }),
  z.strictObject({
    action: z.literal('owner.worktree.recovery.finish'),
    params: WorktreeRecoveryFinishParamsSchema,
  }),
  z.strictObject({
    action: z.literal('owner.worktree.recovery.resolve'),
    params: WorktreeRecoveryResolveParamsSchema,
  }),
  z.strictObject({
    action: z.literal('owner.worktree.recovery.setAside'),
    params: WorktreeRecoverySetAsideParamsSchema,
  }),
  z.strictObject({
    action: z.literal('owner.plan.diagram.generate'),
    scope: PlanScopeSchema,
    planId: id,
    expectedRevision: z.number().int().min(1),
    attended: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('owner.review.arm'),
    scope: ReviewScopeSchema,
  }),
  z.strictObject({
    action: z.literal('owner.review.comment.upsert'),
    scope: ReviewScopeSchema,
    commentThreads: z
      .array(ReviewCommentThreadInputSchema)
      .max(REVIEW_REQUEST_MAX_THREADS),
    baseCommentThreadIds: z
      .array(text(4_096))
      .max(REVIEW_REQUEST_MAX_THREADS)
      .optional(),
    baseCommentThreads: z
      .array(ReviewCommentThreadInputSchema)
      .max(REVIEW_REQUEST_MAX_THREADS)
      .optional(),
  }),
  z.strictObject({
    action: z.literal('owner.review.comment.reply'),
    scope: ReviewScopeSchema,
    threadId: id,
    body: text(4_194_304),
    resolve: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('owner.multiRepo.setup'),
    organizationId: z.uuid(),
    accountId: id,
    deviceId: z.uuid(),
    projectId: z.uuid(),
  }),
  z.strictObject({
    action: z.literal('owner.multiRepo.memberStep'),
    attemptId: z.uuid(),
    accountId: id,
    step: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('create'),
        name: z.string().min(1).max(1024),
      }),
      z.strictObject({ kind: z.literal('import') }),
      z.strictObject({ kind: z.literal('adopt'), workspaceId: id }),
      z.strictObject({ kind: z.literal('rollback') }),
    ]),
  }),
  z.strictObject({
    action: z.literal('owner.chat.modelChange.prepare'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    model: z.string().min(1).max(512).nullable(),
    providerType: z.enum([
      'claude',
      'codex',
      'ollama',
      'cursor',
      'opencode',
      'copilot',
      'antigravity',
    ]),
    executionHarness: z.string().min(1).max(64).optional(),
    currentModel: z.string().min(1).max(512).optional(),
    currentProvider: z.string().min(1).max(64).optional(),
    currentHarness: z.string().min(1).max(64).optional(),
    currentHarnessExplicitlyChosen: z.boolean().optional(),
    legacyCodexEffort: z.boolean().optional(),
    publishGuardId: id.optional(),
    ask: servedRevisionGated(z.enum(['paired']), {
      paired: { revision: 2, golden: MODEL_CHANGE_PAIRED_GOLDEN },
    }).optional(),
  }),
  z.strictObject({
    action: z.literal('owner.chat.modelChange.apply'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    model: z.string().min(1).max(512).nullable(),
    providerType: z.enum([
      'claude',
      'codex',
      'ollama',
      'cursor',
      'opencode',
      'copilot',
      'antigravity',
    ]),
    publishGuardId: id.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.chat.close.prepare'),
    projectId: id,
    worktreeId: id,
    chatIds: z.array(id).min(1).max(CHAT_CLOSE_OWNER_MAX_CHATS),
    keepSession: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('owner.chat.close.revokeSecrets'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    cutoffMs: z.number().int().nonnegative().optional(),
    closeId: id.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.chat.close.teardown'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    keepSession: z.boolean(),
    archived: z.boolean(),
  }),
  z.strictObject({
    action: z.literal('owner.chat.close.handback'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    archivedAt: z.iso.datetime(),
  }),
  z.strictObject({
    action: z.literal('owner.chat.backgroundWork.read'),
    projectId: id,
    worktreeId: id,
    chatId: id,
  }),
  z.strictObject({
    action: z.literal('owner.chat.agentSend.check'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    messageId: id,
    agentSend: CoreChatMessageSendAgentSendSchema.pick({
      agentSent: true,
      provenance: true,
      hiddenContext: true,
      setup: true,
    }),
  }),
  z.strictObject({
    action: z.literal('owner.chat.pairedCreate.check'),
    phase: z.enum(['prepare', 'commit']),
    projectId: id,
    worktreeId: id,
    chatId: id,
    guardId: id,
  }),
  z.strictObject({
    action: z.literal('owner.operation.cancel'),
    operationId: id,
    kind: id,
    reason: z.string().min(1).max(1_024),
    requestedBy: id,
  }),
  z.strictObject({
    action: z.literal('owner.pipeline.run.end'),
    executionId: id,
  }),
] as const;

export const WatcherAgentOwnerOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    report: WatcherReportSchema,
  }),
  z.strictObject({
    status: z.literal('error'),
    kind: z.enum([
      'invalid_argument',
      'failed_precondition',
      'permission_denied',
      'unavailable',
      'internal',
    ]),
    code: z.enum(['core.initiatedWork.watcher.unavailable']).optional(),
    message: text(4_096).min(1),
  }),
]);
export type WatcherAgentOwnerOutcome = z.output<
  typeof WatcherAgentOwnerOutcomeSchema
>;

const [setAside, setAsideRefused, setAsideInterrupted] =
  WorktreeRecoverySetAsideResultSchema.options;
const ownerSetAsideResult = z.discriminatedUnion('status', [
  setAside.extend({
    quarantinedNames: setAside.shape.quarantinedNames.max(1024),
    putBackCopies: setAside.shape.putBackCopies.max(1024),
  }),
  setAsideRefused,
  setAsideInterrupted,
]);

export const WorkerPipelineOwnerResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('model.invocation'),
    source: z.string().min(1).max(64),
    harness: z.string().min(1).max(64),
    runtimeModel: z.string().max(512),
    aiCreditsRouted: z.boolean(),
    modelGatewayRouted: z.boolean(),
    accountProxyRouted: z.boolean(),
    accountProxyConnectionId: id.optional(),
    routeId: routeId.optional(),
  }),
  z.strictObject({
    kind: z.literal('model.routing'),
    override: z
      .strictObject({
        provider: harness,
        model,
        modelGatewayRouted: z.boolean(),
        accountProxyRouted: z.boolean(),
        accountProxyConnectionId: id.optional(),
        routeId: routeId.optional(),
      })
      .nullable(),
  }),
  z.strictObject({ kind: z.literal('model.release') }),
  z.strictObject({ kind: z.literal('model.policy'), answer: z.boolean() }),
  z.strictObject({ kind: z.literal('model.policyRefusal') }),
  z.strictObject({
    kind: z.literal('ledger.open'),
    attempt: z
      .strictObject({
        attemptKey: id,
        agentSessionId: id,
        instructions: text(65_536),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('ledger.subprocessTools'),
    routeId: routeId.optional(),
  }),
  z.strictObject({ kind: z.literal('ledger.close') }),
  z.strictObject({
    kind: z.literal('ledger.codexTools'),
    tools: z
      .strictObject({
        toolsKey: id,
        instructions: text(65_536),
        specs: z.array(toolSpec).max(64),
        allowedTools: z
          .array(
            z.strictObject({
              namespace: z.string().max(256).nullable(),
              tool: z.string().min(1).max(256),
            }),
          )
          .max(64),
        timeoutMs: z.number().int().positive().max(86_400_000).optional(),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('ledger.codexToolAuthorize'),
    authorized: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('ledger.codexToolExecute'),
    response: toolJson,
  }),
  z.strictObject({ kind: z.literal('ledger.codexToolsDispose') }),
  z.strictObject({
    kind: z.literal('agentActions.open'),
    tools: z
      .strictObject({
        toolsKey: id,
        definitions: z
          .array(
            z.strictObject({
              key: agentActionToolKey,
              description: text(8192),
              inputSchema: toolSpec,
            }),
          )
          .max(2),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('agentActions.call'),
    text: text(WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES),
    isError: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('agentStep.open'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('opened'), stepKey: id }),
      z.strictObject({ kind: z.literal('refused'), reason: agentStepReason }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('agentStep.toolCall'),
    denial: agentStepReason.nullable(),
  }),
  z.strictObject({
    kind: z.literal('agentStep.watch'),
    refusal: agentStepReason.nullable(),
  }),
  z.strictObject({
    kind: z.literal('agentStep.close'),
    refusal: agentStepReason.nullable(),
  }),
  z.strictObject({
    kind: z.literal('ledger.operation'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('result'), result: ledgerJson }),
      z.strictObject({
        kind: z.literal('refused'),
        error: LedgerErrorDetailsSchema,
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('claude.modAdmission'),
    context: ClaudeModAdmissionContextSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('model.agentAlias'),
    alias: z
      .strictObject({
        agentId: agentModelId,
        name: text(4096),
        base: model,
        instructions: text(65_536).optional(),
        pluginSelections: canopyJsonValueSchemaWithin(
          WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES,
        ).optional(),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('plan.create'),
    planId: id.nullable(),
  }),
  z.strictObject({ kind: z.literal('plan.update') }),
  z.strictObject({
    kind: z.literal('mcp.bind'),
    routeRef: mcpRouteRef.nullable(),
  }),
  z.strictObject({
    kind: z.literal('mcp.authorize'),
    grantId: mcpGrantId.nullable(),
    refused: z.string().regex(WORKER_PIPELINE_MCP_REFUSED_PATTERN).optional(),
  }),
  z.strictObject({ kind: z.literal('mcp.rejected') }),
  z.strictObject({
    kind: z.literal('precommit.failure'),
    recorded: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('pipeline.childCapabilities'),
    pluginCollectionSnapshots:
      WorkerPipelinePluginCollectionSnapshotsSchema.optional(),
    modelAliasResolutions: WorkerPipelineModelAliasResolutionsSchema.optional(),
    document: z
      .string()
      .min(1)
      .max(WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('isolatedJob.write'),
    received: isolatedJobOffset,
    complete: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('isolatedJob.read'),
    payload: isolatedJobPayload,
    offset: isolatedJobOffset,
    chunk: isolatedJobChunk,
    complete: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('isolatedJob.run'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('completed'),
        payload: isolatedJobPayload,
      }),
      z.strictObject({ kind: z.literal('unavailable'), reason: text(1024) }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('codex.pluginRefs'),
    selections: canopyJsonValueSchemaWithin(
      WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES,
    ),
    warnings: z.array(text(4096)).max(256),
  }),
  z.strictObject({
    kind: z.literal('definition.precheck'),
    answer: z.discriminatedUnion('allowed', [
      z.strictObject({
        allowed: z.literal(true),
        source: definitionSourceDocument.optional(),
        unlistedSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        pinned: definitionPin.optional(),
      }),
      z.strictObject({
        allowed: z.literal(false),
        code: z.enum([
          'contextMismatch',
          'definitionNotFound',
          'packageMismatch',
        ]),
        message: text(1024),
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('definition.effects'),
    pinned: definitionPin.optional(),
  }),
  z.strictObject({
    kind: z.literal('definition.sources'),
    answer: z.discriminatedUnion('status', [
      z.strictObject({
        status: z.literal('listed'),
        entries: z
          .array(definitionSourceEntry)
          .max(WORKER_PIPELINE_OWNER_DEFINITION_ROWS_MAX),
      }),
      z.strictObject({
        status: z.literal('read'),
        document: definitionSourceEntry
          .extend({
            format: z.enum(PIPELINE_DEFINITION_FORMATS),
            text: z.string().max(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH),
          })
          .nullable(),
      }),
      z.strictObject({
        status: z.literal('refused'),
        code: z.enum(PIPELINE_DEFINITION_QUERY_ERROR_CODES),
        message: text(4096),
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('definition.visibility'),
    visible: z
      .array(z.strictObject({ definitionId: id, owner: id.nullable() }))
      .max(WORKER_PIPELINE_OWNER_DEFINITION_ROWS_MAX),
  }),
  z.strictObject({
    kind: z.literal('bots.toolFacts'),
    facts: BotToolFactsSchema,
  }),
  z.strictObject({
    kind: z.literal('bots.turnContext'),
    context: z.union([
      BotTurnContextSchema,
      BotTurnRefusalSchema,
      BotTurnJoinSchema,
    ]),
  }),
  z.strictObject({ kind: z.literal('bots.approvalsChanged') }),
  z.strictObject({ kind: z.literal('bots.workChanged') }),
  z.strictObject({ kind: z.literal('bots.turnSession') }),
  z.strictObject({ kind: z.literal('bots.provisionPrimary') }),
  z.strictObject({
    kind: z.literal('bots.readPrimary'),
    primary: z
      .strictObject({
        projectId: id,
        worktreeId: id,
        chatId: z.string().min(1).max(256),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.deliverWatcherMessage'),
    outcome: z.enum([
      'submitted',
      'already_delivered',
      'terminal_presenter',
      'parent_gone',
    ]),
  }),
  z.strictObject({
    kind: z.literal('bots.proposerProjects'),
    projects: z
      .array(
        z.strictObject({
          projectId: id,
          displayName: text(512),
        }),
      )
      .max(4096),
  }),
  z.strictObject({
    kind: z.literal('bots.chatTurn.check'),
    access: z.enum(['allowed', 'refused', 'unknown']),
  }),
  z.strictObject({
    kind: z.literal('bots.readChatArchived'),
    archived: z.boolean().nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.wakeCheck.read'),
    routine: z
      .strictObject({
        automationId: BotWakeCheckAutomationIdSchema,
        name: text(1024),
        ownedByBot: z.boolean(),
        local: z.boolean(),
        ifCommand: z.string().max(1_048_576).nullable(),
        definitionSha256: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .nullable(),
    cardRoutine: z
      .strictObject({
        name: text(1024),
        ifCommand: z.string().max(1_048_576).nullable(),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.browserProfile.read'),
    profile: botNamedBrowserProfileSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.browserProfile.create'),
    profile: botNamedBrowserProfileSchema.nullable(),
    refused: z.enum(['invalid_request', 'operation_conflict']).nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.wakeCheck.write'),
    outcome: z.enum([
      'applied',
      'already_applied',
      'unknown_routine',
      'not_own_routine',
      'routine_changed',
      'wake_check_blank',
      'wake_check_too_long',
      'wake_check_secret',
      'wake_check_invisible',
      'experiment_off',
      'unknown_bot',
      'storage_failed',
    ]),
    botRevision: z.number().int().nonnegative().nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.taskResult.readTurn'),
    turn: z
      .strictObject({
        openingBotSender: z
          .strictObject({
            botId: BotIdSchema,
            taskId: id,
            chatId: z.string().min(1).max(256),
          })
          .nullable(),
        replies: z
          .array(
            z.strictObject({
              id,
              role: z.string().min(1).max(64),
              parentToolUseId: id.optional(),
              parentBlockId: id.optional(),
              silent: z.boolean().optional(),
              text: text(1_048_576),
              hasStoredText: z.boolean(),
            }),
          )
          .max(4096),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.taskResult.readReplyText'),
    text: text(1_048_576),
  }),
  z.strictObject({
    kind: z.literal('bots.taskResult.append'),
    outcome: z.enum(['written', 'exists', 'busy', 'missing']),
  }),
  z.strictObject({
    kind: z.literal('bots.instructions.read'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('loaded'),
        content: text(1_048_576),
        revision: text(512),
      }),
      z.strictObject({ kind: z.literal('unsupported_layout') }),
      z.strictObject({ kind: z.literal('unknown_bot') }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('bots.instructions.save'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('saved'),
        revision: text(512),
      }),
      z.strictObject({ kind: z.literal('conflict') }),
      z.strictObject({ kind: z.literal('unsupported_layout') }),
      z.strictObject({ kind: z.literal('unknown_bot') }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('bots.instructions.markChanged'),
  }),
  z.strictObject({
    kind: z.literal('bots.sharedUpdates.seen'),
    installedContentHash: sharedBotContentHash.nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.sharedUpdates.review'),
    review: BotSharedUpdateReviewResultSchema,
    read: z
      .discriminatedUnion('outcome', [
        z.strictObject({
          outcome: z.literal('read'),
          contentHash: sharedBotContentHash,
          installedContentHash: sharedBotContentHash,
          readerKey: sharedBotContentHash.nullable(),
        }),
        z.strictObject({
          outcome: z.literal('gone'),
          readerKey: sharedBotContentHash.nullable(),
        }),
      ])
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.sharedUpdates.apply'),
    result: BotSharedUpdateApplyResultSchema,
    read: z
      .discriminatedUnion('outcome', [
        z.strictObject({
          outcome: z.literal('read'),
          contentHash: sharedBotContentHash,
          installedContentHash: sharedBotContentHash,
          readerKey: sharedBotContentHash.nullable(),
        }),
        z.strictObject({
          outcome: z.literal('gone'),
          readerKey: sharedBotContentHash.nullable(),
        }),
      ])
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.heldTasks.list'),
    tasks: BotHeldTasksListResultSchema.shape.tasks.max(100_000),
  }),
  z.strictObject({
    kind: z.literal('bots.routineUndo.canResume'),
    state: z.enum(['available', 'open']).nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.routineUndo.restore'),
    outcome: z.enum(['done', 'undo_changed', 'undo_gone', 'try_again']),
  }),
  z.strictObject({
    kind: z.literal('bots.share.account'),
    accountKey: sharedBotContentHash.nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.share.read'),
    read: z.discriminatedUnion('outcome', [
      z.strictObject({
        outcome: z.literal('read'),
        contentHash: sharedBotContentHash,
        readerKey: sharedBotContentHash.nullable(),
      }),
      z.strictObject({
        outcome: z.literal('failed'),
        status: z.number().int().min(100).max(599).nullable(),
        login: z.boolean(),
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('bots.shareImport.resolvePlugins'),
    plugins: z
      .strictObject({
        missingRefs: z.array(text(1024).min(1)).max(4096),
        uninstallableRefs: z.array(text(1024).min(1)).max(4096),
        present: z
          .array(
            z.strictObject({
              key: text(1024).min(1),
              selection: z.discriminatedUnion('kind', [
                z.strictObject({
                  kind: z.literal('skill'),
                  sourceId: id,
                  skillName: id,
                }),
                z.strictObject({
                  kind: z.literal('plugin'),
                  marketplaceId: id,
                  pluginName: id,
                }),
              ]),
            }),
          )
          .max(4096),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.shareImport.recordSharedRefs'),
  }),
  z.strictObject({
    kind: z.literal('bots.shareImport.installPlugins'),
    outcomes: z.array(BotSharePluginOutcomeSchema).max(2048),
  }),
  z.strictObject({
    kind: z.literal('bots.shareImport.createRoutine'),
    outcome: z.enum(['saved', 'labs_off', 'refused']),
  }),
  z.strictObject({
    kind: z.literal('bots.shareImport.workflow'),
    result: z.discriminatedUnion('op', [
      z.strictObject({
        op: z.literal('hasRoutine'),
        exists: z.boolean(),
      }),
      z.strictObject({
        op: z.literal('readPipeline'),
        pipeline: z
          .strictObject({
            rawContent: text(PIPELINE_PACKAGE_MAX_FILE_BYTES).optional(),
            owner: text(512).optional(),
          })
          .nullable(),
      }),
      z.strictObject({
        op: z.literal('savePipeline'),
      }),
      z.strictObject({
        op: z.literal('claimPipeline'),
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('bots.memory.checkAdmission'),
    admitted: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('bots.proposal.checkAdmission'),
    admitted: z.boolean(),
    errorCode: text(64).optional(),
    errorMessage: text(512).optional(),
  }),
  z.strictObject({
    kind: z.literal('bots.proposal.isUnattendedTurn'),
    unattended: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('bots.proposal.botRunsElevatedRoutine'),
    elevated: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('bots.proposal.plainRoutines'),
    held: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('bots.proposal.brief.send'),
    outcome: z.enum(['sent', 'refused']),
  }),
  z.strictObject({
    kind: z.literal('bots.proposal.brief.held'),
    held: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('bots.archive.stops'),
    count: z.number().int().min(0),
  }),
  z.strictObject({
    kind: z.literal('bots.delete.host'),
    value: z
      .union([
        z.boolean(),
        z.number().int().min(0),
        z.array(z.string().min(1).max(512)).max(10_000),
        z.strictObject({ ok: z.literal(true) }),
        z.strictObject({
          ok: z.literal(false),
          reason: z.enum(BOT_SHARE_FAILURE_REASONS),
          message: z.string().min(1).max(2_000),
        }),
      ])
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.legacyMigration.readTaskRowState'),
    state: z.enum(['present', 'absent', 'missing-registry', 'unreadable']),
  }),
  z.strictObject({
    kind: z.literal('bots.legacyMigration.checkTaskRemovable'),
    removable: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('bots.legacyMigration.readArchivedTask'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('found'),
        archivedAt: z.iso.datetime({ offset: true }),
        lockedAt: z.iso.datetime({ offset: true }).optional(),
      }),
      z.strictObject({ kind: z.literal('none') }),
      z.strictObject({ kind: z.literal('unreadable') }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('bots.legacyMigration.ensurePrimary'),
  }),
  z.strictObject({
    kind: z.literal('bots.legacyMigration.archiveWorkEntry'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('archived') }),
      z.strictObject({
        kind: z.literal('failed'),
        refusal: z
          .enum(['experiment_off', 'task_busy', 'bot_inactive'])
          .optional(),
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('memory.chatsLearn.hostState'),
    flagEnabled: z.boolean(),
    chatsIdle: z.boolean(),
    accountBound: z.boolean(),
    accountId: id.nullable(),
  }),
  z.strictObject({
    kind: z.literal('memory.chatsLearn.checkModel'),
    admitted: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('memory.chatsLearn.extractEvidence'),
    status: z.enum(['ok', 'unknown_chat', 'unavailable']),
    evidence: z
      .array(
        z.strictObject({
          turnId: id,
          role: ChatLearningRoleSchema,
          text: text(3000),
          at: z.iso.datetime(),
        }),
      )
      .max(256)
      .optional(),
    prompt: text(24_000).optional(),
  }),
  z.strictObject({
    kind: z.literal('memory.chatsLearn.extractFacts'),
    status: z.enum(['ok', 'skipped_no_billing', 'cancelled', 'failed']),
    extraction: z
      .strictObject({
        facts: z
          .array(
            z.strictObject({
              text: z.string().min(1).max(500),
              evidence: z
                .array(
                  z.strictObject({
                    turnId: id,
                    role: ChatLearningRoleSchema,
                    quote: z.string().min(1).max(300),
                  }),
                )
                .min(1)
                .max(2),
            }),
          )
          .max(5),
      })
      .optional(),
    message: text(1024).optional(),
  }),
  z.strictObject({
    kind: z.literal('memory.consolidation.resolveModel'),
    status: z.enum(['ready', 'refused']),
    model: model.optional(),
    thinkingLevel: text(64).optional(),
    modelConfigJson: text(16_384).optional(),
    contextWindow: z.number().int().positive().max(100_000_000).optional(),
    refusalResult: z.enum(['skipped', 'failed']).optional(),
    refusalReason: text(4_096).optional(),
  }),
  z.strictObject({
    kind: z.literal('memory.consolidation.runHelper'),
    status: z.enum(['ok', 'no_billing_source', 'refused', 'error']),
    valueJson: text(4_194_304).optional(),
    refusalResult: z.enum(['skipped', 'failed']).optional(),
    message: text(4_096).optional(),
  }),
  z.strictObject({
    kind: z.literal('memory.consolidation.restageImport'),
    ok: z.boolean(),
    entry: MemoryConsolidationRestageImportEntrySchema.optional(),
    stagedContent: text(4_194_304).optional(),
    refusalKind: z.enum(['moved', 'origin-unknown', 'error']).optional(),
    message: text(4_096).optional(),
  }),
  z.strictObject({
    kind: z.literal('catalog.mainFacts'),
    advisorDiscovery: AppAdvisorDiscoverySchema.optional(),
    snapshot: WorkerPipelineCatalogSnapshotFactsSchema.optional(),
    accountConnections: z
      .array(CatalogAccountConnectionSchema)
      .max(WORKER_PIPELINE_CATALOG_FACTS_CONNECTIONS_MAX)
      .nullable()
      .optional(),
    organization:
      WorkerPipelineCatalogOrganizationLayerSchema.nullable().optional(),
    chatTabs: z
      .array(WorkerPipelineCatalogChatTabSchema)
      .max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX)
      .optional(),
    invocableChat:
      WorkerPipelineCatalogInvocableChatSchema.nullable().optional(),
    invocableCompatPrepared: z.boolean().optional(),
    invocableResolve: CatalogInvocableInventoryResolveParamsSchema.optional(),
    excludedSkillKeys: z
      .array(z.string().min(3).max(1_025))
      .max(WORKER_PIPELINE_INVOCABLE_SKILL_REFS_MAX)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('pipeline.botModeStep'),
    allowed: z.boolean(),
    message: z
      .string()
      .max(WORKER_PIPELINE_OWNER_BOT_MODE_MESSAGE_MAX)
      .optional(),
    block: BotModeStepBlockSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('automation.run.execute'),
    status: z.enum(['done', 'busy', 'not_ready']),
    unconfirmed: z
      .array(
        z.strictObject({
          activityId: text(256).min(1),
          runId: text(256).min(1),
        }),
      )
      .max(1_000),
    live: z.array(text(256).min(1)).max(10_100).optional(),
  }),
  z.strictObject({
    kind: z.literal('w5.liveState.fence'),
    holderId: W5_LIVE_STATE_HOLDER_ID,
    done: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal('w5.liveState.drain'),
    holderId: W5_LIVE_STATE_HOLDER_ID,
    done: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal('w5.liveState.release'),
    holderId: W5_LIVE_STATE_HOLDER_ID,
    done: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal('w5.liveState.commit'),
    holderId: W5_LIVE_STATE_HOLDER_ID,
    done: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal('watcher.scheduler.tick'),
    status: z.enum(['done', 'busy', 'not_ready']),
    nextCheckInMs: z.number().int().min(0).max(86_400_000).optional(),
  }),
  z.strictObject({
    kind: z.literal('automation.manage'),
    response: AutomationManageAnswerSchema,
  }),
  z.strictObject({
    kind: z.literal('watcher.agent.list'),
    outcome: WatcherAgentOwnerOutcomeSchema,
  }),
  z.strictObject({
    kind: z.literal('watcher.agent.create'),
    outcome: WatcherAgentOwnerOutcomeSchema,
  }),
  z.strictObject({
    kind: z.literal('watcher.agent.delete'),
    outcome: WatcherAgentOwnerOutcomeSchema,
  }),
  z.strictObject({
    kind: z.literal('watcher.firingHold.set'),
    ok: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal('watcher.firingHold.release'),
    ok: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal('watcher.delivery.acknowledge'),
    acknowledged: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('summary.generate'),
    result: z.enum(['written', 'unchanged', 'skipped', 'cancelled']),
    sourceRevision: z
      .string()
      .regex(/^turns:\d+$/)
      .max(128)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('summary.checkAdmission'),
    authorized: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('summary.hasActiveTurns'),
    active: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('review.refresh'),
    outcome: z.enum(['result', 'refused', 'failed']),
    status: z.enum(REVIEW_GENERATION_STATUSES).optional(),
    error: text(4_096).optional(),
    reason: z
      .enum(['DAMAGED_STATE', 'MODEL_UNAVAILABLE', 'STOPPED'])
      .optional(),
    stateFailure: ReviewStateFailureSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('review.pollTick'),
    acknowledged: z.number().int().min(0).max(128),
  }),
  z.strictObject({
    kind: z.literal('worktree.recovery.finish'),
    result: WorktreeRecoveryFinishResultSchema,
  }),
  z.strictObject({
    kind: z.literal('worktree.recovery.resolve'),
    result: WorktreeRecoveryResolveResultSchema,
  }),
  z.strictObject({
    kind: z.literal('worktree.recovery.setAside'),
    result: ownerSetAsideResult,
  }),
  z.strictObject({
    kind: z.literal('plan.diagram.generate'),
    outcome: z.enum(['result', 'refused', 'failed']),
    status: z.enum(PLAN_DIAGRAM_GENERATE_STATUSES).optional(),
    revision: z.number().int().min(1).optional(),
    reason: z.enum(['DIAGRAM_MODEL_UNAVAILABLE']).optional(),
    message: text(1_024).optional(),
  }),
  z.strictObject({
    kind: z.literal('review.arm'),
    outcome: z.enum(['result', 'refused', 'failed']),
    status: z.enum(REVIEW_GENERATION_STATUSES).optional(),
    error: text(4_096).optional(),
    reason: z
      .enum(['DAMAGED_STATE', 'MODEL_UNAVAILABLE', 'STOPPED'])
      .optional(),
    stateFailure: ReviewStateFailureSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('review.comment.upsert'),
    outcome: z.enum(['result', 'refused', 'failed']),
    reviewJson: text(4_194_304).optional(),
    reason: z.enum(['DAMAGED_STATE', 'STOPPED', 'INVALID_THREAD']).optional(),
    stateFailure: ReviewStateFailureSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('review.comment.reply'),
    outcome: z.enum(['result', 'refused', 'failed']),
    reviewJson: text(4_194_304).optional(),
    reason: z.enum(['DAMAGED_STATE', 'STOPPED', 'THREAD_NOT_FOUND']).optional(),
    stateFailure: ReviewStateFailureSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('multiRepo.setup'),
    state: z.enum([
      'ready',
      'setup-failed',
      'setup-cancelled',
      'completion-pending',
    ]),
    errorCode: z.string().max(64).optional(),
  }),
  z.strictObject({
    kind: z.literal('multiRepo.memberStep'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('added'), workspaceId: id }),
      z.strictObject({
        kind: z.literal('adopted'),
        workspaceId: id,
        organizationProjectId: id,
      }),
      z.strictObject({
        kind: z.literal('refused'),
        code: CoreOrgProjectConversionErrorCodeSchema,
      }),
      z.strictObject({ kind: z.literal('removed') }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('chat.modelChange.prepare'),
    allowed: z.boolean(),
    reason: text(1_024).optional(),
    hasActiveTurn: z.boolean(),
    currentHarness: z.string().min(1).max(64).optional(),
    targetHarness: z.string().min(1).max(64).optional(),
    savedTargetHarness: z.string().min(1).max(64).optional(),
    supportsHarnessChoice: z.boolean(),
    isNativeOpenCodeCurrent: z.boolean(),
    isNativeOpenCodeNext: z.boolean(),
    paired: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('chat.modelChange.apply'),
    applied: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('chat.close.prepare'),
    blocked: z
      .array(
        z.strictObject({
          chatId: id,
          reason: z.enum(CHAT_CLOSE_OWNER_BLOCK_REASONS),
        }),
      )
      .max(CHAT_CLOSE_OWNER_MAX_CHATS),
  }),
  z.strictObject({
    kind: z.literal('chat.close.revokeSecrets'),
    revoked: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('chat.close.teardown'),
    settled: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('chat.close.handback'),
    recorded: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('chat.backgroundWork.read'),
    running: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('chat.pairedCreate.check'),
    allowed: z.boolean(),
    seed: CoreChatPairedCreateSeedSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('operation.cancel'),
    outcome: z.enum(['cancelled', 'requested', 'refused', 'unknown']),
    message: text(1_024).optional(),
  }),
  z.strictObject({
    kind: z.literal('pipeline.run.end'),
    outcome: z.enum(['ended', 'not_executed_here', 'still_running']),
  }),
  z.strictObject({
    kind: z.literal('claude.displacedLaunch.admit'),
    outcome: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('admitted'),
        launchKey: id,
        localMemoryEnabled: z.boolean(),
        agentActions: z.boolean(),
      }),
      z.strictObject({
        kind: z.literal('refused'),
        reason: z.enum(WORKER_PIPELINE_DISPLACED_LAUNCH_REFUSALS),
      }),
    ]),
  }),
  z.strictObject({ kind: z.literal('claude.displacedLaunch.secrets') }),
  z.strictObject({
    kind: z.literal('claude.displacedLaunch.openTools'),
    toolsKey: id,
  }),
  z.strictObject({ kind: z.literal('claude.displacedLaunch.closeTools') }),
  z.strictObject({
    kind: z.literal('codex.plugins'),
    resolved: z
      .strictObject({
        rootContentIds: z
          .array(z.string().regex(/^[0-9a-f]{64}$/))
          .max(WORKER_PIPELINE_OWNER_CODEX_PLUGIN_ITEMS_MAX),
        mcpAuthorityIds: z
          .array(text(1024))
          .max(WORKER_PIPELINE_OWNER_CODEX_PLUGIN_ITEMS_MAX),
        legacyMcpAuthorityIds: z
          .array(text(1024))
          .max(WORKER_PIPELINE_OWNER_CODEX_PLUGIN_ITEMS_MAX),
        warnings: z
          .array(text(WORKER_PIPELINE_OWNER_CODEX_PLUGIN_WARNING_MAX))
          .max(WORKER_PIPELINE_OWNER_CODEX_PLUGIN_WARNINGS_MAX),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('pipeline.childWorkflow'),
    answer: WorkerPipelineChildWorkflowAnswerSchema,
  }),
  z.strictObject({
    kind: z.literal('model.gatewayRoute'),
    refusal: z.string().min(1).max(4096).nullable(),
  }),
  z.strictObject({
    kind: z.literal('turn.preflight'),
    refusal: text(4096).nullable(),
  }),
  z.strictObject({
    kind: z.literal('turn.start'),
    refusal: text(4096).nullable(),
  }),
  z.strictObject({
    kind: z.literal('turn.read'),
    text: text(WORKER_PIPELINE_TURN_READ_MAX_CHARS),
    done: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('turn.stop') }),
  z.strictObject({
    kind: z.literal('bots.turnToolCheck'),
    ...BotToolCheckResultSchema.shape,
  }),
  z.strictObject({
    kind: z.literal('bots.turnHarnessCheck'),
    ...BotToolCheckResultSchema.shape,
  }),
  z.strictObject({
    kind: z.literal('bots.outsideAgentTurn'),
    access: z.enum(['allowed', 'removed', 'unknown']),
    deviceId: text(128).optional(),
  }),
  z.strictObject({
    kind: z.literal('chat.agentSend.check'),
    answer: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('allowed') }),
      z.strictObject({
        status: z.literal('refused'),
        code: id,
        message: z.string().min(1).max(2_000),
      }),
      z.strictObject({ status: z.literal('unknown'), code: id }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('agentSettings.note'),
    noteId: id.nullable(),
  }),
  z.strictObject({ kind: z.literal('agentSettings.end') }),
  z.strictObject({
    kind: z.literal('agentSettings.check'),
    withheld: z
      .strictObject({
        files: z.array(z.string()).max(200),
        unsearched: z.boolean(),
        deny: z.array(z.string()).max(AGENT_SETTINGS_RULES_MAX),
        ask: z.array(z.string()).max(AGENT_SETTINGS_RULES_MAX),
      })
      .nullable(),
  }),
]);
export type WorkerPipelineOwnerResult = z.output<
  typeof WorkerPipelineOwnerResultSchema
>;
export const WorkerPipelineOwnerRequestSchema = z.discriminatedUnion(
  'action',
  WORKER_PIPELINE_OWNER_REQUEST_MEMBERS,
);
export type WorkerPipelineOwnerRequest = z.output<
  typeof WorkerPipelineOwnerRequestSchema
>;

export const WORKER_PIPELINE_OWNER_RESULT_KIND: Readonly<
  Record<WorkerPipelineOwnerAction, WorkerPipelineOwnerResult['kind']>
> = Object.freeze({
  'owner.model.invocation': 'model.invocation',
  'owner.model.routing': 'model.routing',
  'owner.model.release': 'model.release',
  'owner.model.policy': 'model.policy',
  'owner.model.policyRefusal': 'model.policyRefusal',
  'owner.model.gatewayRoute': 'model.gatewayRoute',
  'owner.turn.preflight': 'turn.preflight',
  'owner.turn.start': 'turn.start',
  'owner.turn.read': 'turn.read',
  'owner.turn.stop': 'turn.stop',
  'owner.ledger.open': 'ledger.open',
  'owner.ledger.subprocessTools': 'ledger.subprocessTools',
  'owner.ledger.close': 'ledger.close',
  'owner.ledger.codexTools': 'ledger.codexTools',
  'owner.ledger.codexToolAuthorize': 'ledger.codexToolAuthorize',
  'owner.ledger.codexToolExecute': 'ledger.codexToolExecute',
  'owner.ledger.codexToolsDispose': 'ledger.codexToolsDispose',
  'owner.ledger.operation': 'ledger.operation',
  'owner.agentActions.open': 'agentActions.open',
  'owner.agentActions.call': 'agentActions.call',
  'owner.agentStep.open': 'agentStep.open',
  'owner.agentStep.toolCall': 'agentStep.toolCall',
  'owner.agentStep.watch': 'agentStep.watch',
  'owner.agentStep.close': 'agentStep.close',
  'owner.agentSettings.note': 'agentSettings.note',
  'owner.agentSettings.end': 'agentSettings.end',
  'owner.agentSettings.check': 'agentSettings.check',
  'owner.claude.modAdmission': 'claude.modAdmission',
  'owner.claude.displacedLaunch.admit': 'claude.displacedLaunch.admit',
  'owner.claude.displacedLaunch.secrets': 'claude.displacedLaunch.secrets',
  'owner.claude.displacedLaunch.openTools': 'claude.displacedLaunch.openTools',
  'owner.claude.displacedLaunch.closeTools':
    'claude.displacedLaunch.closeTools',
  'owner.model.agentAlias': 'model.agentAlias',
  'owner.plan.create': 'plan.create',
  'owner.plan.update': 'plan.update',
  'owner.mcp.bind': 'mcp.bind',
  'owner.mcp.authorize': 'mcp.authorize',
  'owner.mcp.rejected': 'mcp.rejected',
  'owner.codex.pluginRefs': 'codex.pluginRefs',
  'owner.codex.plugins': 'codex.plugins',
  'owner.precommit.failure': 'precommit.failure',
  'owner.pipeline.childCapabilities': 'pipeline.childCapabilities',
  'owner.pipeline.botModeStep': 'pipeline.botModeStep',
  'owner.pipeline.childWorkflow': 'pipeline.childWorkflow',
  'owner.isolatedJob.write': 'isolatedJob.write',
  'owner.isolatedJob.read': 'isolatedJob.read',
  'owner.isolatedJob.run': 'isolatedJob.run',
  'owner.definition.precheck': 'definition.precheck',
  'owner.definition.effects': 'definition.effects',
  'owner.definition.sources': 'definition.sources',
  'owner.definition.visibility': 'definition.visibility',
  'owner.bots.provisionPrimary': 'bots.provisionPrimary',
  'owner.bots.toolFacts': 'bots.toolFacts',
  'owner.bots.turnToolCheck': 'bots.turnToolCheck',
  'owner.bots.turnHarnessCheck': 'bots.turnHarnessCheck',
  'owner.bots.outsideAgentTurn': 'bots.outsideAgentTurn',
  'owner.bots.turnContext': 'bots.turnContext',
  'owner.bots.approvalsChanged': 'bots.approvalsChanged',
  'owner.bots.workChanged': 'bots.workChanged',
  'owner.bots.turnSession': 'bots.turnSession',
  'owner.bots.readPrimary': 'bots.readPrimary',
  'owner.bots.deliverWatcherMessage': 'bots.deliverWatcherMessage',
  'owner.bots.proposerProjects': 'bots.proposerProjects',
  'owner.bots.chatTurn.check': 'bots.chatTurn.check',
  'owner.bots.readChatArchived': 'bots.readChatArchived',
  'owner.bots.wakeCheck.read': 'bots.wakeCheck.read',
  'owner.bots.wakeCheck.write': 'bots.wakeCheck.write',
  'owner.bots.browserProfile.read': 'bots.browserProfile.read',
  'owner.bots.browserProfile.create': 'bots.browserProfile.create',
  'owner.bots.taskResult.readTurn': 'bots.taskResult.readTurn',
  'owner.bots.taskResult.readReplyText': 'bots.taskResult.readReplyText',
  'owner.bots.taskResult.append': 'bots.taskResult.append',
  'owner.bots.instructions.read': 'bots.instructions.read',
  'owner.bots.instructions.save': 'bots.instructions.save',
  'owner.bots.instructions.markChanged': 'bots.instructions.markChanged',
  'owner.bots.sharedUpdates.seen': 'bots.sharedUpdates.seen',
  'owner.bots.sharedUpdates.review': 'bots.sharedUpdates.review',
  'owner.bots.sharedUpdates.apply': 'bots.sharedUpdates.apply',
  'owner.bots.heldTasks.list': 'bots.heldTasks.list',
  'owner.bots.routineUndo.canResume': 'bots.routineUndo.canResume',
  'owner.bots.routineUndo.restore': 'bots.routineUndo.restore',
  'owner.bots.share.account': 'bots.share.account',
  'owner.bots.share.read': 'bots.share.read',
  'owner.bots.shareImport.resolvePlugins': 'bots.shareImport.resolvePlugins',
  'owner.bots.shareImport.recordSharedRefs':
    'bots.shareImport.recordSharedRefs',
  'owner.bots.shareImport.installPlugins': 'bots.shareImport.installPlugins',
  'owner.bots.shareImport.createRoutine': 'bots.shareImport.createRoutine',
  'owner.bots.shareImport.workflow': 'bots.shareImport.workflow',
  'owner.bots.memory.checkAdmission': 'bots.memory.checkAdmission',
  'owner.bots.proposal.checkAdmission': 'bots.proposal.checkAdmission',
  'owner.bots.proposal.isUnattendedTurn': 'bots.proposal.isUnattendedTurn',
  'owner.bots.proposal.botRunsElevatedRoutine':
    'bots.proposal.botRunsElevatedRoutine',
  'owner.bots.proposal.plainRoutines': 'bots.proposal.plainRoutines',
  'owner.bots.proposal.brief.send': 'bots.proposal.brief.send',
  'owner.bots.proposal.brief.held': 'bots.proposal.brief.held',
  'owner.bots.archive.stops': 'bots.archive.stops',
  'owner.bots.delete.host': 'bots.delete.host',
  'owner.bots.legacyMigration.readTaskRowState':
    'bots.legacyMigration.readTaskRowState',
  'owner.bots.legacyMigration.checkTaskRemovable':
    'bots.legacyMigration.checkTaskRemovable',
  'owner.bots.legacyMigration.readArchivedTask':
    'bots.legacyMigration.readArchivedTask',
  'owner.bots.legacyMigration.ensurePrimary':
    'bots.legacyMigration.ensurePrimary',
  'owner.bots.legacyMigration.archiveWorkEntry':
    'bots.legacyMigration.archiveWorkEntry',
  'owner.memory.chatsLearn.hostState': 'memory.chatsLearn.hostState',
  'owner.memory.chatsLearn.checkModel': 'memory.chatsLearn.checkModel',
  'owner.memory.chatsLearn.extractEvidence':
    'memory.chatsLearn.extractEvidence',
  'owner.memory.chatsLearn.extractFacts': 'memory.chatsLearn.extractFacts',
  'owner.memory.consolidation.resolveModel':
    'memory.consolidation.resolveModel',
  'owner.memory.consolidation.runHelper': 'memory.consolidation.runHelper',
  'owner.memory.consolidation.restageImport':
    'memory.consolidation.restageImport',
  'owner.catalog.mainFacts': 'catalog.mainFacts',
  'owner.automation.run.execute': 'automation.run.execute',
  'owner.w5.liveState.fence': 'w5.liveState.fence',
  'owner.w5.liveState.drain': 'w5.liveState.drain',
  'owner.w5.liveState.release': 'w5.liveState.release',
  'owner.w5.liveState.commit': 'w5.liveState.commit',
  'owner.watcher.scheduler.tick': 'watcher.scheduler.tick',
  'owner.automation.manage': 'automation.manage',
  'owner.watcher.agent.list': 'watcher.agent.list',
  'owner.watcher.agent.create': 'watcher.agent.create',
  'owner.watcher.agent.delete': 'watcher.agent.delete',
  'owner.watcher.firingHold.set': 'watcher.firingHold.set',
  'owner.watcher.firingHold.release': 'watcher.firingHold.release',
  'owner.watcher.delivery.acknowledge': 'watcher.delivery.acknowledge',
  'owner.summary.generate': 'summary.generate',
  'owner.summary.checkAdmission': 'summary.checkAdmission',
  'owner.summary.hasActiveTurns': 'summary.hasActiveTurns',
  'owner.review.refresh': 'review.refresh',
  'owner.review.pollTick': 'review.pollTick',
  'owner.worktree.recovery.finish': 'worktree.recovery.finish',
  'owner.worktree.recovery.resolve': 'worktree.recovery.resolve',
  'owner.worktree.recovery.setAside': 'worktree.recovery.setAside',
  'owner.plan.diagram.generate': 'plan.diagram.generate',
  'owner.review.arm': 'review.arm',
  'owner.review.comment.upsert': 'review.comment.upsert',
  'owner.review.comment.reply': 'review.comment.reply',
  'owner.multiRepo.setup': 'multiRepo.setup',
  'owner.multiRepo.memberStep': 'multiRepo.memberStep',
  'owner.chat.modelChange.prepare': 'chat.modelChange.prepare',
  'owner.chat.modelChange.apply': 'chat.modelChange.apply',
  'owner.chat.close.prepare': 'chat.close.prepare',
  'owner.chat.close.revokeSecrets': 'chat.close.revokeSecrets',
  'owner.chat.close.teardown': 'chat.close.teardown',
  'owner.chat.close.handback': 'chat.close.handback',
  'owner.chat.backgroundWork.read': 'chat.backgroundWork.read',
  'owner.chat.agentSend.check': 'chat.agentSend.check',
  'owner.chat.pairedCreate.check': 'chat.pairedCreate.check',
  'owner.operation.cancel': 'operation.cancel',
  'owner.pipeline.run.end': 'pipeline.run.end',
});

const OWNER_ACTIONS: ReadonlySet<string> = new Set(
  WORKER_PIPELINE_OWNER_ACTIONS,
);

export function isWorkerPipelineOwnerAction(
  action: string,
): action is WorkerPipelineOwnerAction {
  return OWNER_ACTIONS.has(action);
}

const LOCAL_OWNER_ACTIONS: ReadonlySet<string> = new Set(
  WORKER_PIPELINE_LOCAL_OWNER_ACTIONS,
);

export function isWorkerPipelineLocalOwnerAction(
  action: string,
): action is WorkerPipelineLocalOwnerAction {
  return LOCAL_OWNER_ACTIONS.has(action);
}
