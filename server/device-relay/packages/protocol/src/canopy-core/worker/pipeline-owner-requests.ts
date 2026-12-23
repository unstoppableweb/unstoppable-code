import { HarnessCompatibilityInputSchema } from '../core/catalog/mcp-curated';
import { AppAdvisorDiscoverySchema } from '../core/appAdvisor/settings-view';
import { z } from 'zod';
import { CoreOrgProjectConversionErrorCodeSchema } from '../core/orgProject/member-multi-repo-create';
import { BotModeStepBlockSchema } from '../../bots/bot-mode-step-block';
import { PIPELINE_PACKAGE_MAX_FILE_BYTES } from '../../pipelines/package';

import {
  canopyJsonObjectSchemaWithin,
  canopyJsonValueSchemaWithin,
} from '../errors';
import { servedRevisionGated } from '../served-revision-gate';
import { BOT_SHARE_FAILURE_REASONS } from '../../bots/share-desktop';
import { BotToolFactsSchema } from '../core/bots/approvals';
import { BotIdSchema } from '../core/bots/record';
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
} from '../core/bots/schemas';
import { LedgerErrorDetailsSchema } from '../core/ledger/schemas';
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
  AutomationManageRevisionSchema,
  AutomationManageRunNowParamsSchema,
} from '../core/automation/manage';
import {
  WorkerPipelineModelAliasResolutionsSchema,
  WorkerPipelinePluginCollectionSnapshotsSchema,
} from '../host-execution';

/*
 * Pipeline owner requests (CAN-5095): what a model step asks the core that
 * owns its run while it runs, raised on worker.pipeline.hostRequests beside
 * host steps. They name a step's harness, model and route session, never a
 * key. Capabilities in an answer (route URLs, Ledger route tokens) return
 * host-locally in _execution.pipelineOwnerValues, never here. `cwd` is a host
 * path for the core on the worker's own host.
 *
 * A remote owner, the web core over the relay (CAN-6161, ADR 31), settles
 * them too, with three differences: it never receives the local-only
 * requests, the Ledger tool requests reach it without `cwd`, and its answers
 * name capabilities by non-secret `routeId`, which the worker resolves to
 * host-local values itself.
 *
 * `owner.plan.*` (CAN-6327) return what a run wrote to its `plan_path` to the
 * owner's plans: desktop's tracked plans, or the web core's cloud plans. The
 * owner knows the run's scope, so a request names no workspace or path, and
 * it refuses a plan id that is not the run's own.
 *
 * `owner.mcp.*` (CAN-6168) present a plugin MCP server's OAuth credential to
 * one upstream request without the token ever being stored in the worker. The
 * worker names a plugin server and the hash of the declaration it read; the
 * owner reads the declaration itself, refuses any difference, and decides the
 * credential and upstream from its own read. One authorization's header
 * returns host-locally in _execution.pipelineOwnerValues, never here.
 *
 * `owner.codex.pluginRefs` (CAN-6168) applies the owner's own policy to a
 * Codex step's plugin selections before the worker resolves them, as in
 * process: collections expanded, disabled skills, plugins and MCP configs
 * left out, and every skill's workspace context checked. The worker resolves
 * only the refs it answers.
 *
 * `owner.precommit.failure` (CAN-6739) reports a top-level `git-commit-push`
 * step's pre-commit failures to the owner of a run whose host commits with
 * brokered credentials (`repositoryActions: 'brokered'`), so the owner can
 * fire its `worktree:precommit:failure` hooks. The step's identity is the
 * request's own; the report carries each failed repository's bounded,
 * redacted hook output, never a path outside the checkout.
 *
 * `owner.pipeline.botModeStep` (CAN-10162 R5) asks the desktop owner whether
 * one step of a run that Bots started may run now, under the lowest current
 * mode of those Bots. It names the step's kind from a closed list and the
 * run's stored set; the owner classes and decides it. Only a local owner
 * receives it; a step the owner doesn't admit runs nothing. Only an owner
 * that serves it receives it, so with an older owner the request is
 * unavailable and the step refuses.
 *
 * `owner.pipeline.childCapabilities` (CAN-6868 follow-up 3) asks a remote
 * owner to resolve the plugin collections and model aliases a same-target
 * child workflow declares, as it resolved its run's at launch, before the
 * child starts or resumes in its parent's host. The owner checks the
 * definition as the run's person under the run's owner, installs what the
 * collections need on the worker, and answers in the launch's shapes; the
 * host scopes them to that child. The host asks for every child it starts
 * (CAN-7044), and the answer carries the child's definition with the cloud
 * models chosen for it when the run started, which the child then runs. The child's first answer is the one every
 * later request for it gets, so a resume on another worker runs what the
 * child started with.
 *
 * `owner.chat.close.*` (CAN-9908) are core-daemon's chat close hooks, in
 * scope `core:chat-close`. Chat secrets, delegation and background-work
 * state, and provider sessions live in Electron main, so a close the daemon
 * commits for any client (desktop, CLI, Remote Control) reads main's
 * close-blocking work first (`prepare`), then revokes each closed chat's
 * secrets (`revokeSecrets`), tears down its session (`teardown`) and records
 * the Ledger transition for a matching archive (`handback`). With
 * no subscribed owner that serves them, the daemon commits no close.
 *
 * `owner.isolatedJob.*` (CAN-6892) run one variant of a read-only job as a
 * child run in a sandbox of its own (`isolatedJobs` on the launch). The
 * variant's request and its outcome are JSON documents that cross in
 * chunks (`write`, `read`) into the owner's run storage; `run` names the
 * request's digest, and settles once the child ended. The parent names the
 * variant by the child's execution id; the variant's own host names none,
 * since the owner knows which variant it is.
 *
 * `owner.definition.*` (CAN-7522) belong to no run: a core that owns the
 * pipeline definitions store asks the owner to check a write before its
 * commit and to apply the owner's side effects of it, under the reserved
 * scope `core:pipeline-definitions`. Only an owner that serves them receives
 * them.
 */

const id = z.string().min(1).max(512);
const model = z.string().min(1).max(512);
const routeSessionId = z.string().min(1).max(3072);
const text = (max: number): z.ZodString => z.string().max(max);

/** The most chats one `owner.chat.close.prepare` names: `chat.close_tabs`' cap. */
export const CHAT_CLOSE_OWNER_MAX_CHATS = 1_000;

/**
 * Why Electron main refuses a chat's close (CAN-9908): live delegates,
 * close-blocking background work, or a running Claude terminal automation turn.
 */
export const CHAT_CLOSE_OWNER_BLOCK_REASONS = [
  'delegates',
  'background',
  'terminal',
] as const;
export type ChatCloseOwnerBlockReason =
  (typeof CHAT_CLOSE_OWNER_BLOCK_REASONS)[number];
/** A shared Bot version: the sha256 of its canonical document (CAN-9529). */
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

/**
 * Matches `PinnedShareablePluginRef` / `ShareablePluginRef` from shared Bot
 * documents without narrower catalog name caps (CAN-9910).
 */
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
  'owner.claude.modAdmission',
  'owner.model.agentAlias',
  'owner.plan.create',
  'owner.plan.update',
  'owner.mcp.bind',
  'owner.mcp.authorize',
  'owner.mcp.rejected',
  'owner.codex.pluginRefs',
  'owner.precommit.failure',
  'owner.pipeline.childCapabilities',
  'owner.pipeline.botModeStep',
  'owner.isolatedJob.write',
  'owner.isolatedJob.read',
  'owner.isolatedJob.run',
  'owner.definition.precheck',
  'owner.definition.effects',
  'owner.definition.sources',
  'owner.definition.visibility',
  'owner.bots.provisionPrimary',
  'owner.bots.toolFacts',
  'owner.bots.approvalsChanged',
  'owner.bots.readPrimary',
  'owner.bots.deliverWatcherMessage',
  'owner.bots.proposerProjects',
  'owner.bots.readChatArchived',
  'owner.bots.wakeCheck.read',
  'owner.bots.wakeCheck.write',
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
  'owner.operation.cancel',
] as const;
export type WorkerPipelineOwnerAction =
  (typeof WORKER_PIPELINE_OWNER_ACTIONS)[number];

/**
 * Owner requests only the worker's own host can answer (CAN-6161), so a
 * worker with a remote owner answers them itself and never raises them.
 * `owner.claude.modAdmission` reads the Claude config folder on the host the
 * step runs on, and its answer carries that folder's install paths.
 * `owner.mcp.*` present a credential the host's own app holds (CAN-6168),
 * and `owner.codex.pluginRefs` applies that app's own installed-item policy.
 * `owner.agentActions.*` (CAN-7742) post as the host's own app's signed-in
 * person.
 */
export const WORKER_PIPELINE_LOCAL_OWNER_ACTIONS = [
  'owner.claude.modAdmission',
  'owner.mcp.bind',
  'owner.mcp.authorize',
  'owner.mcp.rejected',
  'owner.codex.pluginRefs',
  'owner.agentActions.open',
  'owner.agentActions.call',
] as const satisfies readonly WorkerPipelineOwnerAction[];
export type WorkerPipelineLocalOwnerAction =
  (typeof WORKER_PIPELINE_LOCAL_OWNER_ACTIONS)[number];

/**
 * Owner requests that belong to no run (CAN-7522): the core raises them under
 * one of these reserved execution ids, and a run id never takes one (start
 * refuses the `core:` prefix). A run's withdrawals, lookups and child fan-out
 * never apply to them.
 */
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
] as const;
export type WorkerPipelineOwnerScope =
  (typeof WORKER_PIPELINE_OWNER_SCOPES)[number];

const OWNER_SCOPES: ReadonlySet<string> = new Set(WORKER_PIPELINE_OWNER_SCOPES);

export function isWorkerPipelineOwnerScope(
  executionId: string,
): executionId is WorkerPipelineOwnerScope {
  return OWNER_SCOPES.has(executionId);
}

/** The prefix of every reserved scope; no run id may start with it. */
export const WORKER_PIPELINE_RESERVED_EXECUTION_ID_PREFIX = 'core:';

/** The most requests one reserved scope holds pending at once (CAN-7522). */
export const WORKER_PIPELINE_OWNER_SCOPE_PENDING_MAX = 64;

/**
 * Owner requests an owner answers only when it says so (CAN-7522): it names
 * each kind and the revision it serves when it subscribes, and a subscriber
 * that names none never receives them. Every other owner request goes to any
 * owner, as before. Effects revision 2 adds an import's effects and a
 * routed write's owner key (CAN-7507), with `ownerRequired` when the app
 * sent the write (CAN-7729); revision 3 adds a setEnabled the owner records
 * (CAN-7524), so an older owner is never asked one it would answer without
 * recording. Precheck revision 2, owner-keyed precheck and declared owner
 * clients (CAN-7524): a precheck carries an edit's or delete's owner key, so
 * the app tells its own install journal undo from any other write, and an
 * older owner gets the precheck without it. The owner's subscription
 * declares the client instances it registers writes for (`writerClients`),
 * and only their writes carry `ownerRequired`. Precheck revision 3 answers a
 * package-installed source's pin, and effects revision 4 finishes a resent
 * copy and rolls back a refused one (CAN-7590). Precheck revision 3 also
 * checks a share link's set and clear (CAN-7524), so an older owner is never
 * asked one.
 */
export const WORKER_PIPELINE_OWNER_SERVED_REVISIONS = Object.freeze({
  'owner.definition.precheck': 3,
  'owner.definition.effects': 4,
  'owner.definition.sources': 1,
  'owner.definition.visibility': 1,
  'owner.bots.provisionPrimary': 1,
  'owner.bots.toolFacts': 1,
  'owner.bots.approvalsChanged': 1,
  'owner.bots.readPrimary': 1,
  'owner.bots.deliverWatcherMessage': 1,
  'owner.bots.proposerProjects': 1,
  'owner.bots.readChatArchived': 1,
  'owner.bots.wakeCheck.read': 1,
  'owner.bots.wakeCheck.write': 1,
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
  // Revision 3: the advisor discovery request (CAN-9910). Revision 4
  // (CAN-6995): core-daemon sends the chat's tab row it owns; an owner that
  // serves only revision 3 (advisor discovery) is never sent one.
  'owner.catalog.mainFacts': 4,
  'owner.pipeline.botModeStep': 1,
  'owner.automation.run.execute': 2,
  'owner.w5.liveState.fence': 1,
  'owner.w5.liveState.drain': 1,
  'owner.w5.liveState.release': 1,
  'owner.w5.liveState.commit': 1,
  'owner.watcher.scheduler.tick': 1,
  'owner.automation.manage': 2,
  'owner.watcher.agent.list': 1,
  'owner.watcher.agent.create': 1,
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
  'owner.chat.modelChange.prepare': 1,
  'owner.chat.modelChange.apply': 1,
  'owner.chat.close.prepare': 1,
  'owner.chat.close.revokeSecrets': 1,
  'owner.chat.close.teardown': 1,
  'owner.chat.close.handback': 1,
  'owner.operation.cancel': 1,
} as const satisfies Partial<Record<WorkerPipelineOwnerAction, number>>);

const OWNER_SERVED_REVISION_BY_ACTION = new Map<string, number>(
  Object.entries(WORKER_PIPELINE_OWNER_SERVED_REVISIONS),
);

/**
 * The revision an owner must serve to receive `request` (CAN-7522), or
 * undefined when every owner answers it. An import's effects and an effect
 * carrying an owner key need effects revision 2, and a precheck carrying
 * one needs precheck revision 2. A copy's finish or rollback needs effects
 * revision 4, and a share link's precheck precheck revision 3. A
 * consolidation model or helper request for a Bot needs revision 2 (CAN-9910
 * PR2): an older owner would read the Bot as user memory. An Automations
 * page install or review approval needs manage revision 2 (CAN-9910 W622):
 * an older owner doesn't serve them.
 */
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
  readonly invocableResolve?: { readonly tab?: unknown };
  readonly request?: unknown;
}): number | undefined {
  if (request.action === 'owner.automation.manage') {
    const op =
      typeof request.request === 'object' &&
      request.request !== null &&
      'op' in request.request
        ? request.request.op
        : undefined;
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
  return OWNER_SERVED_REVISION_BY_ACTION.get(request.action);
}

/** The golden proving no owner below precheck revision 3 gets a share link's check. */
const SHARE_LINK_PRECHECK_GOLDEN =
  'apps/core-daemon/src/__tests__/pipeline-definition-owner-import.test.ts :: never sends a share link precheck to an owner serving definition prechecks below revision 3';

/** What a pipeline definition write is, to the owner that checks it. */
export const WORKER_PIPELINE_OWNER_DEFINITION_OPS = [
  'upsert',
  'delete',
  'duplicate',
] as const;

/**
 * The definition sources only the owner reads (CAN-9910): its checkouts'
 * project workflows and, with its Cloud credential, the curated catalog and
 * shared workflows.
 */
export const WORKER_PIPELINE_OWNER_DEFINITION_SOURCES = [
  'project',
  'curated',
  'shared',
] as const;

/** The most rows one owner definition listing or visibility check carries. */
export const WORKER_PIPELINE_OWNER_DEFINITION_ROWS_MAX = 4096;

/**
 * A non-secret reference to a capability a remote owner granted (P9,
 * CAN-6161), such as an LLM proxy route: the worker resolves it with
 * credentials it holds from bootstrap. Never a key, URL or token.
 */
export const WORKER_PIPELINE_ROUTE_ID_PATTERN = /^route_[A-Za-z0-9_-]{8,128}$/;
const routeId = z.string().regex(WORKER_PIPELINE_ROUTE_ID_PATTERN);

/** The largest tool call or tool response that crosses, as UTF-8 JSON. */
export const WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES = 1024 * 1024;

const toolJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_TOOL_JSON_MAX_BYTES,
);
const toolSpec = canopyJsonValueSchemaWithin(65_536);

/**
 * The agent action tools a local owner may serve beside an attempt's Feed
 * tools (CAN-7742): SearchActions and DispatchAction, restricted by the
 * owner to posting a code review as the GitHub App.
 */
export const WORKER_PIPELINE_OWNER_AGENT_ACTION_TOOL_KEYS = [
  'search_actions',
  'dispatch_action',
] as const;
export type WorkerPipelineOwnerAgentActionToolKey =
  (typeof WORKER_PIPELINE_OWNER_AGENT_ACTION_TOOL_KEYS)[number];
const agentActionToolKey = z.enum(WORKER_PIPELINE_OWNER_AGENT_ACTION_TOOL_KEYS);

/**
 * The answer to an agent action call that never reached the owner, or that
 * the owner refused before running it: nothing was posted, so the agent may
 * post another way (CAN-7742).
 */
export const WORKER_PIPELINE_OWNER_AGENT_ACTION_NOT_SENT_TEXT =
  'Posting a code review as the GitHub App is unavailable for this workflow step. Nothing was posted, so posting another way is safe.';

/**
 * The answer to an agent action call whose outcome is unknown: it reached
 * the owner, which may have posted before the answer was lost (CAN-7742).
 */
export const WORKER_PIPELINE_OWNER_AGENT_ACTION_OUTCOME_UNKNOWN_TEXT =
  'The GitHub App review may already be posted: its answer was lost. Do not post this review again another way.';

/**
 * The Ledger operations a remote owner serves for an open attempt
 * (`owner.ledger.operation`, CAN-6422): what the Feed tools runtime
 * dispatches when it runs beside the step instead of in its owner.
 */
export const WORKER_PIPELINE_OWNER_LEDGER_OPERATIONS = [
  'core.ledger.entries.search',
  'core.ledger.entry.get',
  'core.ledger.owners.list',
  'core.ledger.entry.add',
  'core.ledger.entry.update',
] as const;
export type WorkerPipelineOwnerLedgerOperation =
  (typeof WORKER_PIPELINE_OWNER_LEDGER_OPERATIONS)[number];

/** The longest Ledger operation params or result that crosses, as UTF-8 JSON. */
export const WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES = 1024 * 1024;
const ledgerJson = canopyJsonValueSchemaWithin(
  WORKER_PIPELINE_OWNER_LEDGER_JSON_MAX_BYTES,
);

/** The longest plan content a plan request carries, as UTF-8: a shared plan's limit. */
export const WORKER_PIPELINE_OWNER_PLAN_CONTENT_MAX_BYTES = 1024 * 1024;

const planContent = z
  .string()
  .refine(
    (value) =>
      new TextEncoder().encode(value).length <=
      WORKER_PIPELINE_OWNER_PLAN_CONTENT_MAX_BYTES,
    'The plan exceeds its limit.',
  );

/** At most this many Mod admissions, ambient plugins or session Mod ids cross. */
export const WORKER_PIPELINE_OWNER_MOD_LIST_MAX = 1024;
const modPluginId = z.string().min(1).max(512);
const modList = <T extends z.ZodType>(item: T): z.ZodArray<T> =>
  z.array(item).max(WORKER_PIPELINE_OWNER_MOD_LIST_MAX);

/**
 * A Claude step's Mod policy and the ambient plugins of its Claude config
 * folder (CAN-5095): flags, admission records, plugin ids and install paths.
 * No secret crosses.
 */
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

/** An Agent model id, as a workflow model alias names it (CAN-5832). */
const agentModelId = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.startsWith('agent_model_'));

/** An owner's opaque handle on one MCP route it bound for one run (CAN-6168). */
export const WORKER_PIPELINE_MCP_ROUTE_REF_PATTERN =
  /^mcpr1_[A-Za-z0-9_-]{22}$/;
/** An owner's handle on one authorization it presented (CAN-6168). */
export const WORKER_PIPELINE_MCP_GRANT_ID_PATTERN = /^mcpg1_[A-Za-z0-9_-]{22}$/;
/** The refusal reasons an owner names today; a reason outside them still refuses. */
export const WORKER_PIPELINE_MCP_REFUSALS = Object.freeze([
  'stale_route',
  'no_credential',
] as const);
export type WorkerPipelineMcpRefusal =
  (typeof WORKER_PIPELINE_MCP_REFUSALS)[number];
/** A refusal reason's shape, so a newer owner's reason still parses as a refusal. */
export const WORKER_PIPELINE_MCP_REFUSED_PATTERN = /^[a-z][a-z_]{0,31}$/;
/** SHA-256 of a plugin MCP server's declaration, as lowercase hex. */
export const WORKER_PIPELINE_MCP_CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;
const mcpRouteRef = z.string().regex(WORKER_PIPELINE_MCP_ROUTE_REF_PATTERN);
const mcpGrantId = z.string().regex(WORKER_PIPELINE_MCP_GRANT_ID_PATTERN);

/** At most this much plugin selection JSON crosses for one Agent (CAN-5832). */
export const WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES = 65_536;

const routingContext = {
  allowNoNativeAuthFallback: z.boolean().optional(),
  checkpointProxyQuota: z.boolean().optional(),
  requiredAccountProxyConnectionId: id.optional(),
};

/** The largest child definition `owner.pipeline.childCapabilities` carries, as JSON. */
export const WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX = 1_048_576;

/**
 * A step's kind for `owner.pipeline.botModeStep` (CAN-10162 R5), closed:
 * an inline `run`, an action that runs a process, a composite or workflow
 * action (whose own steps each ask), or a host action by id.
 */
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

/** The most refusal text one `owner.pipeline.botModeStep` answer carries. */
export const WORKER_PIPELINE_OWNER_BOT_MODE_MESSAGE_MAX = 1024;

/** The most repositories one `owner.precommit.failure` reports. */
export const WORKER_PIPELINE_OWNER_PRECOMMIT_REPOS_MAX = 64;
/** The longest pre-commit hook output one repository reports, in characters. */
export const WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX = 16_384;

/** One repository whose commit a pre-commit hook refused (CAN-6739). */
const precommitRepository = z.strictObject({
  repoId: text(512).optional(),
  repoName: text(512).optional(),
  /** The repository's folder, relative to the run's checkout. */
  relativePath: text(4096).optional(),
  branchName: text(512).optional(),
  /** The step's one-line error, redacted. */
  error: text(WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX),
  /** The hook's own output, redacted, its lines kept. */
  precommitFailureError: text(WORKER_PIPELINE_OWNER_PRECOMMIT_ERROR_MAX),
});

/**
 * The most one `owner.isolatedJob.write` carries, or one `read` answers
 * (CAN-6892): its base64 stays well under the relay's message limit.
 */
export const WORKER_PIPELINE_ISOLATED_JOB_CHUNK_MAX_BYTES = 2 * 1024 * 1024;
/**
 * The largest variant request or outcome, as UTF-8 JSON: 64 MiB of files as
 * base64, and the values beside them.
 */
export const WORKER_PIPELINE_ISOLATED_JOB_PAYLOAD_MAX_BYTES = 96 * 1024 * 1024;
/** A variant's child run id: a lowercase UUID. */
export const WORKER_PIPELINE_ISOLATED_JOB_VARIANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const variantId = z
  .string()
  .regex(WORKER_PIPELINE_ISOLATED_JOB_VARIANT_ID_PATTERN);
/** Which document a chunk belongs to: the parent's request, or the variant's outcome. */
const isolatedJobSide = z.enum(['request', 'outcome']);
/** A whole request or outcome, by its digest. */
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
/** The parent names its variant's request; the variant names nothing. */
const sideNamesVariant = (value: {
  side: 'request' | 'outcome';
  variantId?: string;
}): boolean => (value.side === 'request') === (value.variantId !== undefined);

/** Members added to WorkerPipelineHostActionRequestSchema's union. */
/** Where a copied definition comes from (CAN-7522). */
const definitionOrigin = z.strictObject({
  source: z.enum(PIPELINE_DEFINITION_SOURCES),
  definitionId: id,
});

/** A copy's source document, as only the owner can read it (CAN-7522). */
const definitionSourceDocument = z.strictObject({
  name: text(4096),
  description: text(65_536),
  icon: text(4096),
  format: z.enum(PIPELINE_DEFINITION_FORMATS),
  text: z.string().max(PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH),
  /** The source's own checksum, which a copy's expected checksum names. */
  checksum: text(256).optional(),
});

/** A definition read's scope, as the core's list or get carries it. */
const definitionReadScope = z.strictObject({
  workspaceId: id.optional(),
  worktreeId: id.optional(),
  repoId: id.optional(),
});

/** One row an owner-read source lists (CAN-9910). */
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

/**
 * The package bytes a copy of a package-installed source holds (CAN-7590):
 * the sha256 of the source's stored bytes its install record pins, bound to
 * that source. The core checks the bytes it holds against it.
 */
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

/*
 * `owner.catalog.mainFacts` (CAN-9911 T05, interim): what only Electron main
 * can read for core-daemon's catalog snapshot and selection reads. Main keeps
 * the cloud reads, the project access check and its caches; the daemon gets
 * data only and never resolves, reads or runs a path from it. Each piece
 * leaves when its owner moves: skill rows when the daemon skill reader lands
 * (#12549); account MCP rows, account connections and the organization layer
 * at CAN-6997; plugin rows and harness facts when plugin-resolver member
 * discovery and the bundled-plugin overlay move to core-runtime.
 */
export const WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX = 4096;
export const WORKER_PIPELINE_CATALOG_FACTS_CONNECTIONS_MAX = 1024;
const catalogFactName = z.string().max(512);
const catalogFactDescription = z.string().max(4096);

/** Which kind of workspace a chat's connectors read under (desktop-shared ConnectorScope). */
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

/** A workspace's organization layer, and the organization refs it allows. */
export const WorkerPipelineCatalogOrganizationLayerSchema = z.strictObject({
  layer: WorkerPipelinePluginSelectionsSchema,
  allowed: z.strictObject({
    organizationId: id,
    selections: WorkerPipelinePluginSelectionsSchema,
  }),
});

/** Main's catalog rows and facts for one snapshot; every list is complete or the answer fails. */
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
        /** Absent when main's plugin cache had no installed copy to read. */
        facts: z
          .strictObject({
            description: catalogFactDescription,
            harnesses: CatalogPluginHarnessesSchema,
          })
          .optional(),
      }),
    )
    .max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX),
  /** One row per hosted account the device lists no server for. */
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
  /**
   * The listed Collections main's resource context allows, decided per
   * Collection as main's own index read does. The daemon lists no other.
   */
  allowedCollectionIds: z.array(id).max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX),
  /** Plugins Codex reports installed but disabled; main fails the answer when it can't read them. */
  codexDisabledPluginRefs: z
    .array(z.strictObject({ marketplaceId: id, pluginName: id }))
    .max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX),
});

/**
 * A worktree's chat tabs as a catalog selection read needs them, read-only:
 * each tab's id and its selection fields, legacy `bundleIds` already merged.
 * Main answers it from its chat state while Electron main still owns chats
 * (CAN-9911 T05, until chat ownership moves to core-daemon).
 */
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

/**
 * The composer fields of one chat tab that core-daemon read from its own
 * chat host (CAN-6995), and nothing else: no messages, drafts, input
 * delivery text or turn history. `started` says whether the chat has a
 * provider session or any message, which picks its provider as main's own
 * read did. Main rebuilds the tab from these fields and reads no chat
 * storage of its own.
 */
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
  /**
   * Only what main's Mod forecast reads (sec S5): the discovery's provider
   * and the Mods it left out. Commands and MCP inventories stay with the
   * daemon, which projects the composer's commands itself.
   */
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

/** As many skill rows as one inventory load can hold. */
export const WORKER_PIPELINE_INVOCABLE_SKILL_REFS_MAX = 20_000;
const invocableSkillRef = z.strictObject({
  sourceId: catalogFactName.min(1),
  skillName: catalogFactName.min(1),
});

/**
 * One chat's composer facts for `core.catalog.invocableInventory.chatList`
 * (CAN-9911), read-only and non-secret, while main owns chats (asked with
 * `chatTabs`): the selections a turn runs, an Agent's merged in after main's
 * context check, the providers derived from its model, its saved discovery.
 */
export const WorkerPipelineCatalogInvocableChatSchema = z.strictObject({
  localSelections: WorkerPipelinePluginSelectionsSchema.optional(),
  enabledLocalSelections: WorkerPipelinePluginSelectionsSchema.optional(),
  provider: InvocableInventoryProviderSchema,
  discoveryProviderType: z.string().min(1).max(64).optional(),
  /** The tab's saved discovery, as `core.worktree.slashCommands.list` projects one. */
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
    harness,
    model: model.optional(),
    thinkingEffort: text(64).optional(),
    permissionPreset: z.string().min(1).max(64),
  }),
  z.strictObject({
    action: z.literal('owner.ledger.subprocessTools'),
    attemptKey: id,
    /** The step's folder; absent for a remote owner, whose tools are hosted (CAN-6161). */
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
    /** The step's folder; absent for a remote owner, whose tools are hosted (CAN-6161). */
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
  /**
   * One Ledger operation for an open attempt, as the attempt's agent
   * (CAN-6422). Only a remote owner receives it: the runner's Feed tools
   * dispatch through it. The owner validates `params` with the operation's
   * own params schema, and acts as the attempt's binding, never as anyone
   * the params name.
   */
  z.strictObject({
    action: z.literal('owner.ledger.operation'),
    attemptKey: id,
    /** Local owners validate the tool's folder; remote owners never receive it. */
    cwd: hostPath.optional(),
    operation: z.enum(WORKER_PIPELINE_OWNER_LEDGER_OPERATIONS),
    params: ledgerJson,
  }),
  /**
   * The agent action tools of an open attempt (CAN-7742). The owner answers
   * them only for a step it lets post a code review as the GitHub App, and
   * a second request for the attempt gets the same tools. Only a local
   * owner receives it; `cwd` defaults to the attempt's own folder.
   */
  z.strictObject({
    action: z.literal('owner.agentActions.open'),
    attemptKey: id,
    cwd: hostPath.optional(),
  }),
  /**
   * One agent action tool call (CAN-7742). The owner runs it with the
   * attempt's own execution, project, worktree and folder, never a scope the
   * arguments name; `invocationId` keys its replays.
   */
  z.strictObject({
    action: z.literal('owner.agentActions.call'),
    toolsKey: id,
    key: agentActionToolKey,
    arguments: toolJson,
    invocationId: id,
  }),
  z.strictObject({
    action: z.literal('owner.claude.modAdmission'),
    cwd: hostPath,
    settingSources: z.array(z.enum(['user', 'project', 'local'])).max(3),
    claudeConfigDir: hostPath.optional(),
  }),
  z.strictObject({
    action: z.literal('owner.model.agentAlias'),
    agentId: agentModelId,
  }),
  /** Keeps the plan a run produced, which it had no plan for (CAN-6327). */
  z.strictObject({
    action: z.literal('owner.plan.create'),
    content: planContent,
    /**
     * Raised as the run starts: keeps the plan only while the run keeps none
     * yet, so a start-time write that lands late never replaces the plan the
     * run's end kept. Without it a run that already keeps a plan records the
     * content as its new revision.
     */
    initial: z.literal(true).optional(),
  }),
  /**
   * Links the run to its plan, records `content` as a new revision when the
   * run changed it, and approves the plan once the run ends (`approve`).
   */
  z.strictObject({
    action: z.literal('owner.plan.update'),
    planId: id,
    content: planContent.optional(),
    approve: z.boolean(),
  }),
  /**
   * Binds the OAuth credential of one plugin HTTP MCP server for the run
   * (CAN-6168). Names the server and the hash of the declaration the worker
   * read; nothing else, so no OAuth definition, URL or client crosses.
   */
  z.strictObject({
    action: z.literal('owner.mcp.bind'),
    marketplaceId: id,
    pluginName: id,
    serverName: z.string().min(1).max(256),
    contentHash: z.string().regex(WORKER_PIPELINE_MCP_CONTENT_HASH_PATTERN),
  }),
  /** One authorization for one upstream request on a bound route. */
  z.strictObject({
    action: z.literal('owner.mcp.authorize'),
    routeRef: mcpRouteRef,
  }),
  /** The upstream answered 401 to the authorization `grantId` presented. */
  z.strictObject({
    action: z.literal('owner.mcp.rejected'),
    grantId: mcpGrantId,
  }),
  /** A Codex step's plugin selections, as data, for the owner's policy. */
  z.strictObject({
    action: z.literal('owner.codex.pluginRefs'),
    selections: canopyJsonValueSchemaWithin(
      WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES,
    ),
  }),
  /** A `git-commit-push` step's pre-commit failures (CAN-6739). */
  z.strictObject({
    action: z.literal('owner.precommit.failure'),
    repositories: z
      .array(precommitRepository)
      .min(1)
      .max(WORKER_PIPELINE_OWNER_PRECOMMIT_REPOS_MAX),
  }),
  /**
   * A same-target child's own collections and aliases (CAN-6868): its id and
   * its definition as JSON, as the step resolved it.
   */
  z.strictObject({
    action: z.literal('owner.pipeline.childCapabilities'),
    childExecutionId: id,
    document: z.string().min(1).max(WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX),
  }),
  /**
   * One chunk of a variant's request (the parent, naming the variant) or of
   * its outcome (the variant's own host), at `offset`, in order (CAN-6892).
   */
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
  /** One chunk of a variant's request (the variant) or outcome (the parent). */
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
  /**
   * Runs the variant whose request was written as a child run in a sandbox
   * of its own, cut from `commit`, and settles once it ended (CAN-6892).
   * The child starts as the run started, from the run's own recorded
   * workflow, inputs and event; it runs only `logicalJobId`, from the
   * request.
   */
  z.strictObject({
    action: z.literal('owner.isolatedJob.run'),
    variantId,
    commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    request: isolatedJobPayload,
    logicalJobId: id,
  }),
  /**
   * Whether a definition write may go ahead (CAN-7522), raised in the
   * `core:pipeline-definitions` scope before the commit: the owner runs the
   * checks it runs in process, and for a copy reads the source only it can
   * read. A read, so a resend changes nothing.
   */
  z
    .strictObject({
      action: z.literal('owner.definition.precheck'),
      // Precheck revision 3 (CAN-7524): a share link's set and clear, which
      // an owner below it is never sent (`workerPipelineOwnerRequestRevision`).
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
      /**
       * The definition written; null for a copy, whose id is the core's, and
       * for a share link's clear, which names its share.
       */
      definitionId: id.nullable(),
      /** A share link clear's share (CAN-7524). */
      remoteId: id.optional(),
      /** A copy's source. */
      origin: definitionOrigin.optional(),
      /**
       * The scope the write's caller is in: a project copy's check reads its
       * workspace, and a project source's read its worktree.
       */
      scope: z.strictObject({
        workspaceId: id.optional(),
        worktreeId: id.optional(),
      }),
      /**
       * Precheck revision 2 (CAN-7524): the edit's or delete's owner key, as
       * its effects carry it, so the app can tell the install journal undo
       * it sent from any other write. Never the idempotency key itself.
       */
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
  /**
   * The owner's side effects of a definition write (CAN-7522), keyed by the
   * definition so applying one twice changes nothing. `reconcile` asks for
   * one pass that removes what no stored definition needs any more.
   */
  z
    .strictObject({
      action: z.literal('owner.definition.effects'),
      // An owner serving definition effects below revision 3 never gets a
      // 'setEnabled' (`workerPipelineOwnerRequestRevision`).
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
      /**
       * Effects revision 4 (CAN-7590): `finish` completes a resent copy's
       * package install and answers its pin; `rollback` takes back what a
       * refused copy recorded before its commit.
       */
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
      /**
       * The routed write's owner key (CAN-7507), a digest of its caller's
       * client instance and idempotency key, so the app finds the owner it
       * registered for this write before sending it. Never the key itself.
       */
      ownerKey: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
      /**
       * The write came from the app, so the app must hold the owner it
       * registered under `ownerKey` (CAN-7524, CAN-7729): an effect the app
       * holds no registration for is refused and nothing is committed.
       */
      ownerRequired: z.literal(true).optional(),
      /** The enabled state a setEnabled records in the app (CAN-7524). */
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
  /**
   * Lists or reads one source only the owner reads (CAN-9910), for a core
   * that serves `core.pipeline.definition.*`: no `definitionId` lists it.
   * `owner` is a run owner's read. A read, so a resend changes nothing.
   */
  z.strictObject({
    action: z.literal('owner.definition.sources'),
    source: z.enum(WORKER_PIPELINE_OWNER_DEFINITION_SOURCES),
    definitionId: id.optional(),
    scope: definitionReadScope,
    query: text(1024).optional(),
    projectDiscovery: z.literal('bounded').optional(),
    owner: id.optional(),
  }),
  /**
   * Which stored definitions the owner shows in a scope, with each one's
   * saved owner (CAN-9910): the owner keeps the saved owners and applies
   * the organization contexts. One it leaves out is not shown.
   */
  z.strictObject({
    action: z.literal('owner.definition.visibility'),
    definitions: z
      .array(definitionOrigin)
      .max(WORKER_PIPELINE_OWNER_DEFINITION_ROWS_MAX),
    scope: definitionReadScope,
  }),
  /**
   * Provisions a newly created custom Bot's Primary chat tab and first Task
   * in Electron main until chat state moves to the daemon (CAN-9910 B1).
   */
  z.strictObject({
    action: z.literal('owner.bots.provisionPrimary'),
    botId: BotIdSchema,
  }),
  z.strictObject({
    action: z.literal('owner.bots.toolFacts'),
    chat: BotToolFactsSchema.shape.chat,
  }),
  z.strictObject({
    action: z.literal('owner.bots.approvalsChanged'),
    chat: BotToolFactsSchema.shape.chat,
  }),
  /** Reads a Bot's live Primary chat destination in Electron main (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.readPrimary'),
    botId: BotIdSchema,
  }),
  /** Delivers a generated Bot monitor or proposal notice watcher message to chat (CAN-9910 B2). */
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
    }),
  }),
  /** Lists non-synthetic projects authorized for a Bot proposer (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.proposerProjects'),
    proposer: BotProposerSchema,
  }),
  /** Reads whether a proposer's chat is archived (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.readChatArchived'),
    proposer: BotProposerSchema,
  }),
  /** Reads a routine for Bot wake-check proposals or card views (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.wakeCheck.read'),
    automationId: BotWakeCheckAutomationIdSchema,
    botId: BotIdSchema.optional(),
  }),
  /** Writes a Bot wake-check proposal inside Electron main's automations queue (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.wakeCheck.write'),
    change: BotWakeCheckChangeSchema,
  }),
  /** Reads one chat turn opening and reply summaries for Bot task-result delivery (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.taskResult.readTurn'),
    source: z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: z.string().min(1).max(256),
    }),
    userMessageId: id,
  }),
  /** Restores the complete stored text of a task-result reply (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.taskResult.readReplyText'),
    source: z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: z.string().min(1).max(256),
    }),
    replyId: id,
  }),
  /** Appends one Bot task-result message to an idle Bot chat in Electron main (CAN-9910 B2). */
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
  /** Reads the default Bot's instructions in Electron main (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.instructions.read'),
    botId: BotIdSchema,
  }),
  /** Saves the default Bot's instructions in Electron main (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.instructions.save'),
    botId: BotIdSchema,
    content: text(1_048_576),
    revision: text(512),
  }),
  /** Marks live Bot sessions in Electron main to refresh instructions on their next turn (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.instructions.markChanged'),
    botId: BotIdSchema,
  }),
  /**
   * Rule R3 of Not now on a shared Bot update (CAN-9910 B4a): asks Electron
   * main, which reads the share, whether `contentHash` is the version this
   * computer last read for the copy, and which installed copy that read saw.
   */
  z.strictObject({
    action: z.literal('owner.bots.sharedUpdates.seen'),
    botId: BotIdSchema,
    contentHash: sharedBotContentHash,
  }),
  /**
   * Review update for core-daemon's `core.bots.sharedUpdates.review`
   * (CAN-9910 B4b): Electron main reads the share with the person's
   * credential, through the one install gate, and answers what an update
   * would change and what it read. Main keeps no copy of that read: the
   * daemon's update check records it, so the windows offer, and Not now
   * dismisses, the version Review listed.
   */
  z.strictObject({
    action: z.literal('owner.bots.sharedUpdates.review'),
    botId: BotIdSchema,
  }),
  /**
   * Apply update for core-daemon's `core.bots.sharedUpdates.apply` (CAN-9910):
   * Electron main runs the update (including main-owned routines) and returns
   * the apply result and what its read found so core-daemon updates its cache
   * and announces `updates_changed`.
   */
  z.strictObject({
    action: z.literal('owner.bots.sharedUpdates.apply'),
    botId: BotIdSchema,
    expectedLatestContentHash: sharedBotContentHash,
  }),
  /**
   * Lists Bot tasks held at their Bot's work limit in Electron main
   * (`core.bots.heldTasks.list`, CAN-9910).
   */
  z.strictObject({
    action: z.literal('owner.bots.heldTasks.list'),
  }),
  /**
   * Checks in Electron main whether a paused routine can be resumed from a
   * card-free undo line (`core.bots.proposals.get` kind `routine_undo`).
   */
  z.strictObject({
    action: z.literal('owner.bots.routineUndo.canResume'),
    botId: BotIdSchema,
    routineId: text(256).min(1),
  }),
  /**
   * Restores a routine in Electron main for `core.bots.proposals.answer`
   * answer `undo_routine` (CAN-9953 / CAN-9910).
   */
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
  /**
   * The owner cloud transport's account (CAN-9910 B4b): the signed-in
   * person's account, which keys core-daemon's update checks (rule R2).
   * Electron main keeps the credential; only an opaque key crosses.
   */
  z.strictObject({
    action: z.literal('owner.bots.share.account'),
  }),
  /**
   * The owner cloud transport's one read (CAN-9910 B4b): Electron main reads
   * the share a copy was added from with the person's credential and
   * answers its content hash. Main reads only the share `botId`'s own
   * settings record (`installedFrom.source`), never another.
   */
  z.strictObject({
    action: z.literal('owner.bots.share.read'),
    botId: BotIdSchema,
    source: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('public'),
        externalId: text(512).min(1),
        // CAN-9780: the link a public copy was read through.
        linkId: text(512).min(1).optional(),
      }),
      z.strictObject({
        kind: z.literal('shared'),
        sharedBotId: text(512).min(1),
      }),
    ]),
  }),
  /**
   * Resolves a shared Bot's plugin refs against Electron main's cached plugin
   * and skill catalog (`core.bots.share.inspectImport` / `.import`, CAN-9910).
   */
  z.strictObject({
    action: z.literal('owner.bots.shareImport.resolvePlugins'),
    refs: z.array(sharedBotOwnerPluginRefSchema).max(4096),
  }),
  /**
   * Records selected shared plugin refs in Electron main's plugin service
   * during `core.bots.share.import` (CAN-9910).
   */
  z.strictObject({
    action: z.literal('owner.bots.shareImport.recordSharedRefs'),
    refs: z.array(sharedBotOwnerPluginRefSchema).max(4096),
  }),
  /**
   * Installs reviewed missing shared plugin/skill refs in Electron main
   * during `core.bots.share.import` (CAN-9910).
   */
  z.strictObject({
    action: z.literal('owner.bots.shareImport.installPlugins'),
    refs: z.array(sharedBotOwnerPluginRefSchema).max(4096),
  }),
  /**
   * Creates one shared Bot routine in Electron main's AutomationsService
   * during `core.bots.share.import` (CAN-9910).
   */
  z.strictObject({
    action: z.literal('owner.bots.shareImport.createRoutine'),
    request: canopyJsonObjectSchemaWithin(256 * 1024),
    key: z.strictObject({
      importKey: text(256).min(1),
      sharedRoutineId: text(256).min(1),
      turnOn: z.literal(true).optional(),
    }),
  }),
  /**
   * Shared Bot workflow-routine store operations in Electron main during
   * `core.bots.share.import` (CAN-9910).
   */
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
  /** Confirm the desktop still admits this acknowledged Labs generation (CAN-9910). */
  z.strictObject({
    action: z.literal('owner.bots.memory.checkAdmission'),
    generation: z.uuid(),
  }),
  /** Re-validates a caller's revocable Bot-effect admission in Electron main before recording or standing-applying a proposal (CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.proposal.checkAdmission'),
    admissionToken: z.string().min(1).max(128),
  }),
  /** Checks in Electron main whether a proposing chat turn is an unattended automation/watcher run (CAN-9953 / CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.proposal.isUnattendedTurn'),
    proposer: BotProposerSchema,
  }),
  /** Checks in Electron main whether a target Bot runs any enabled elevated routine (CAN-9953 / CAN-9910 B2). */
  z.strictObject({
    action: z.literal('owner.bots.proposal.botRunsElevatedRoutine'),
    botId: BotIdSchema,
  }),
  /**
   * CAN-9953: `hold` lets no routine change in while the daemon saves a
   * Bot's instructions, unless that Bot runs an elevated routine; `release`
   * ends it. Electron main ends it by itself after a limit.
   */
  z.strictObject({
    action: z.literal('owner.bots.proposal.plainRoutines'),
    botId: BotIdSchema,
    holdId: z.uuid(),
    op: z.enum(['hold', 'release']),
  }),
  /** Sends an accepted new Bot's proposal brief to its Primary chat via Electron main (CAN-9952 / CAN-9910 B2). */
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
  /** Checks in Electron main whether a new Bot's Primary chat already holds its proposal brief (CAN-9952 / CAN-9910 B2). */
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
  /**
   * One step of a Bot archive's activity stops in Electron main (CAN-9910
   * B3b): `begin` opens the Bot's stops, `count`, `stop`, `commit` and
   * `rollback` act on the stop at `index`, and `end` releases them.
   */
  z.strictObject({
    action: z.literal('owner.bots.archive.stops'),
    botId: BotIdSchema,
    step: z.enum(['begin', 'count', 'stop', 'commit', 'rollback', 'end']),
    index: z.number().int().min(0).max(31),
    refuseRunningTurns: z.boolean().optional(),
  }),
  /**
   * One of a Bot deletion's steps in Electron main, on that Bot's own project
   * only (CAN-9910 B3b): its chats, Tasks, schedules, archive and files.
   * Revision 2 (CAN-9594) adds its share: `takeDeleteAcceptance` and
   * `stopForDelete` (with `acceptUnreadable`), through the queue main's
   * Share, Update and Stop use. An owner that doesn't serve revision 2
   * gets no delete: the daemon refuses it rather than leave a share live.
   */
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
  /** Strict read of a legacy Orchestrator task's work-entry row state in Electron main (CAN-9910 B3a). */
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.readTaskRowState'),
    taskId: BotLegacyMigrationTaskIdSchema,
  }),
  /** Checks whether a legacy Orchestrator task has no close-blocking live work in Electron main (CAN-9910 B3a). */
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.checkTaskRemovable'),
    taskId: BotLegacyMigrationTaskIdSchema,
  }),
  /** Reads an archived legacy Orchestrator task's container manifest in Electron main (CAN-9910 B3a). */
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.readArchivedTask'),
    taskId: BotLegacyMigrationTaskIdSchema,
  }),
  /** Ensures a migrated Bot's Primary chat is ready in Electron main (CAN-9910 B3a). */
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.ensurePrimary'),
    botId: BotIdSchema,
  }),
  /** Archives a legacy Orchestrator task under its lock with Rule 1/B'/H admission in Electron main (CAN-9910 B3a). */
  z.strictObject({
    action: z.literal('owner.bots.legacyMigration.archiveWorkEntry'),
    taskId: BotLegacyMigrationTaskIdSchema,
    botId: BotIdSchema,
  }),
  /** Reads Electron main's chat-learning gate, idle state, and bound cloud account (CAN-9910 M2c). */
  z.strictObject({
    action: z.literal('owner.memory.chatsLearn.hostState'),
  }),
  /** Pre-checks helper model eligibility in Electron main before claiming interval/budget (CAN-9910 M2c). */
  z.strictObject({
    action: z.literal('owner.memory.chatsLearn.checkModel'),
    workspaceId: id.optional(),
    workOwner: ChatLearningWorkOwnerSchema,
  }),
  /** Extracts bounded, redacted evidence from one committed chat in Electron main's worker thread (CAN-9910 M2c). */
  z.strictObject({
    action: z.literal('owner.memory.chatsLearn.extractEvidence'),
    ...ChatLearningChatRefFields,
    allowedUserMessageIds: z.array(id).min(1).max(200),
  }),
  /** Runs the observed structured-helper LLM extraction in Electron main (CAN-9910 M2c). */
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
  /** Resolves preferences, model availability, policy, and billing for a local memory consolidation run in Electron main (CAN-9910 M2b); a Bot target needs revision 2 and an on-device model (PR2). */
  z.strictObject({
    action: z.literal('owner.memory.consolidation.resolveModel'),
    target: ExplorerMemoryTargetSchema,
  }),
  /** Runs one structured consolidation or compaction helper call in Electron main's background helper queue (CAN-9910 M2b); a Bot target runs on-device in the Bot's folder (PR2). */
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
  /** Restages one consolidated import original via Electron main's importer during a rebuild (CAN-9910 M2b). */
  z.strictObject({
    action: z.literal('owner.memory.consolidation.restageImport'),
    target: MemoryTargetSchema,
    sourcePath: hostPath,
    previous: MemoryConsolidationRestageImportEntrySchema,
  }),
  /** Main-only catalog facts for a daemon catalog read (CAN-9911 T05, interim). */
  z.strictObject({
    action: z.literal('owner.catalog.mainFacts'),
    advisorDiscovery: z.literal(true).optional(),
    /** Skill rows, plugin rows with harness facts, and hosted account MCP rows. */
    snapshot: z.boolean(),
    /** The account's MCP connections, for legacy `account:` refs. */
    accountConnections: z.boolean(),
    /** The organization layer of this workspace, when it reads under one. */
    organization: z
      .strictObject({
        workspaceId: id,
        connectorScope: WorkerPipelineCatalogConnectorScopeSchema,
      })
      .nullable(),
    /** This worktree's chat tabs, while main owns chats; absent or null when not asked. */
    chatTabs: z
      .strictObject({ workspaceId: id, worktreeId: id })
      .nullable()
      .optional(),
    /** One chat's composer facts (CAN-9911 chatList); absent when not asked. */
    invocableChat: z
      .strictObject({
        workspaceId: id,
        worktreeId: id,
        chatId: id,
        /** chatResolve: also answer the turn's selections with this row enabled. */
        enableRef: InvocableInventoryEnableRefSchema.optional(),
        /** The chat's tab row, from core-daemon's chat host where it owns chats (CAN-6995). */
        tab: catalogChatTabRow.optional(),
      })
      .optional(),
    /**
     * chatResolve: main's resolve request for one row of that chat, from the
     * selections its turns run (main authorizes Collections and skills and
     * hashes the Claude project scope; no host path crosses).
     */
    invocableResolve: z
      .strictObject({
        workspaceId: id,
        worktreeId: id,
        chatId: id,
        providerType: InvocableInventoryProviderSchema,
        entry: InvocableInventoryEntrySchema,
        selections: InvocableInventorySelectionsSchema,
        /** The chat's tab row, from core-daemon's chat host where it owns chats (CAN-6995). */
        tab: catalogChatTabRow.optional(),
      })
      .optional(),
    /**
     * Retired (CAN-9911): core-daemon prepares every Codex compatibility
     * plugin itself and never sends this. Kept so a reader at this version
     * still accepts an earlier build's request; main answers nothing for it.
     */
    invocableCompatPrepare: z
      .strictObject({
        marketplaceId: id,
        pluginName: z.string().min(1).max(256),
      })
      .optional(),
    /** Inventory skill rows to authorize against main's organization and resource context. */
    invocableSkillRefs: z
      .array(invocableSkillRef)
      .max(WORKER_PIPELINE_INVOCABLE_SKILL_REFS_MAX)
      .optional(),
  }),
  /**
   * Whether one step of a run Bots started may run now (CAN-10162 R5): the
   * step's kind and the set the step runs under (`floor` when it can't be
   * read). Garbled or over-long input fails the request, so the step refuses.
   */
  z.strictObject({
    action: z.literal('owner.pipeline.botModeStep'),
    step: WorkerPipelineBotModeStepSchema,
    origins: z.union([
      z.literal('floor'),
      z.array(z.string().min(1).max(256)).max(BOT_MODE_ORIGINS_MAX),
    ]),
  }),
  /**
   * CAN-9910 A1: core-daemon's automation scheduler found these schedules
   * due at `revision` of the automation store. Electron main runs its due
   * pass over them (target gates, the run's start and the store save).
   * Revision 2: none may be due; the daemon asks only for `live` (A2-core).
   */
  z.strictObject({
    action: z.literal('owner.automation.run.execute'),
    activityIds: z.array(text(256).min(1)).max(1_000),
    revision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  }),
  /**
   * CAN-9912 D3-2 (CAN-10006): core-daemon asks Electron main to fence,
   * drain, release or commit a worktree's live state (browser tasks, agent
   * sessions, terminals, pipelines and app-advisor watchers live in main).
   * `holderId` is the cross-process form of one fence holder (CAN-4989): main
   * runs every request with the same id as one holder, and a release with
   * `worktree: null` ends the holder. Served at revision 1 only by an app
   * that answers them; any other owner never receives one.
   */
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
  /**
   * CAN-9910 (W611): one Automations page request core-daemon admitted
   * against its automation store at `revision` (`core.automation.manage.*`).
   * Electron main reloads a cache read at another revision first, then
   * applies the person's policy and runs it. Served at revision 1 only by an
   * app that answers it.
   */
  z.strictObject({
    action: z.literal('owner.automation.manage'),
    revision: AutomationManageRevisionSchema,
    request: z.discriminatedUnion('op', [
      AutomationManageListParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('list'),
      }),
      AutomationManageCreateParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('create'),
      }),
      AutomationManageDeleteParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('delete'),
      }),
      AutomationManageRunNowParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('runNow'),
      }),
      AutomationManageMoveScheduleParamsSchema.omit({ _meta: true }).extend({
        op: z.literal('moveSchedule'),
      }),
      // CAN-9910 (W622): served at revision 2 only.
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
    ]),
  }),
  z.strictObject({
    action: z.literal('owner.watcher.agent.list'),
    recipient: WatcherRecipientSchema,
    searchJson: z.string().min(2).max(WATCHER_REQUEST_JSON_MAX_BYTES),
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
  // CAN-9912: the existing setup owner receives only the accepted project
  // identity. A member step references the initiating desktop call, never a
  // path or a target to delete supplied by the daemon.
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
  /**
   * CAN-9908: pre-commit model-change checks owned by Electron main
   * (live pairing/publication guard, active turn state, and model-harness
   * assignment resolution) run before core-daemon commits `chat.set_model`.
   */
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
    /** The chat's saved harness was chosen explicitly, so a same-model pick keeps it. */
    currentHarnessExplicitlyChosen: z.boolean().optional(),
    legacyCodexEffort: z.boolean().optional(),
    publishGuardId: id.optional(),
  }),
  /**
   * CAN-9908: post-commit live-session and hook-queue effects Electron main
   * applies exactly once after core-daemon commits an `applied` `chat.set_model`.
   */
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
  /**
   * CAN-9908: the live close-blocking work Electron main runs for chats a
   * core-daemon close names (delegates, background agents or workflows, a
   * Claude terminal automation turn), read before the daemon commits.
   */
  z.strictObject({
    action: z.literal('owner.chat.close.prepare'),
    projectId: id,
    worktreeId: id,
    chatIds: z.array(id).min(1).max(CHAT_CLOSE_OWNER_MAX_CHATS),
    /** Auto-archive retains the session and its delegation scope. */
    keepSession: z.boolean(),
  }),
  /**
   * CAN-9908: durably deletes a chat's agent secrets from Electron main's
   * vault after core-daemon closed it; a failure answers `revoked: false`.
   */
  z.strictObject({
    action: z.literal('owner.chat.close.revokeSecrets'),
    projectId: id,
    worktreeId: id,
    chatId: id,
  }),
  /**
   * CAN-9908: tears down the provider session and held sends Electron main
   * keeps for a chat core-daemon closed. `keepSession` (auto-archive) only
   * marks it idle and releases it once idle; `archived` also cancels its
   * deferred tools reload and removes its delegate watchers.
   */
  z.strictObject({
    action: z.literal('owner.chat.close.teardown'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    keepSession: z.boolean(),
    archived: z.boolean(),
  }),
  /** Ledger handback after the committed archive passes the replay fence. */
  z.strictObject({
    action: z.literal('owner.chat.close.handback'),
    projectId: id,
    worktreeId: id,
    chatId: id,
    archivedAt: z.iso.datetime(),
  }),
  /*
   * CAN-9907 (core.operation.cancel on core-daemon): the daemon, which owns
   * cancel admission and the ledger, asks the owner to stop work of a kind
   * the owner's own domain runs, under `core:operation-ledger`. Only the
   * daemon raises it, after it recorded the cancel intent; the owner applies
   * its domain's rules and writes nothing. `requestedBy` is the initiator the
   * ledger recorded.
   */
  z.strictObject({
    action: z.literal('owner.operation.cancel'),
    operationId: id,
    kind: id,
    reason: z.string().min(1).max(1_024),
    requestedBy: id,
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

// A resumed move can include copies already held by earlier attempts.
// Bound both lists on the owner response without changing the IPC result.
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

/** What core answers an owner request with, apart from host-local values. */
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
    /** A remote owner's route (P9, CP-68): the worker resolves it to the step's provider environment. */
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
        /** A remote owner's route (P9): the worker resolves it to the step's provider environment. */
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
    /** A remote owner's hosted Feed tools (CAN-6161): the worker resolves them to the step's MCP servers. */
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
    kind: z.literal('ledger.operation'),
    /** The operation's result, or the Ledger's typed refusal of it. */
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
    /** Null while Claude Mod admission is off for this app. */
    context: ClaudeModAdmissionContextSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('model.agentAlias'),
    /** Null when the Agent is not available locally (CAN-5832). */
    alias: z
      .strictObject({
        agentId: agentModelId,
        name: text(4096),
        base: model,
        instructions: text(65_536).optional(),
        /** The Agent's plugin selections, as data; no secret crosses. */
        pluginSelections: canopyJsonValueSchemaWithin(
          WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES,
        ).optional(),
      })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('plan.create'),
    /** The plan the owner keeps; null when it keeps none for this run. */
    planId: id.nullable(),
  }),
  z.strictObject({ kind: z.literal('plan.update') }),
  z.strictObject({
    kind: z.literal('mcp.bind'),
    /** Null when the owner refuses: the step does not reach that server. */
    routeRef: mcpRouteRef.nullable(),
  }),
  z.strictObject({
    kind: z.literal('mcp.authorize'),
    /** Null when the owner holds no usable credential; the header is a host-local value. */
    grantId: mcpGrantId.nullable(),
    /**
     * Why there is no grant (CAN-6168), for the owning daemon only, never an
     * agent or tool. `stale_route`: the route was bound under an earlier owner
     * subscription, so the run may bind it again once and ask once more.
     * `no_credential` and any other reason refuse.
     */
    refused: z.string().regex(WORKER_PIPELINE_MCP_REFUSED_PATTERN).optional(),
  }),
  z.strictObject({ kind: z.literal('mcp.rejected') }),
  /** Whether the owner recorded the report; false when it keeps none. */
  z.strictObject({
    kind: z.literal('precommit.failure'),
    recorded: z.boolean(),
  }),
  /**
   * The child's collections and aliases in the launch's shapes, installed
   * on the worker; absent when it declares none of that kind.
   */
  z.strictObject({
    kind: z.literal('pipeline.childCapabilities'),
    pluginCollectionSnapshots:
      WorkerPipelinePluginCollectionSnapshotsSchema.optional(),
    modelAliasResolutions: WorkerPipelineModelAliasResolutionsSchema.optional(),
    /**
     * The child's definition as JSON with the cloud models its run's person
     * chose for it when the run started (CAN-7044), which it runs instead of
     * the one its step resolved; absent when no step's model changes. A
     * resumed child runs its stored definition, which has them already.
     */
    document: z
      .string()
      .min(1)
      .max(WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('isolatedJob.write'),
    /** How much of the document the owner holds. */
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
    /**
     * `completed`: the variant wrote its outcome, which the parent reads
     * back. `unavailable`: the owner can't place it (a commit it can't check
     * out, a run with no checkout), so the parent runs it in its own
     * sandbox. A child that ended without an outcome settles as a failure.
     */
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
    /**
     * The selections the step may load, collections expanded and none
     * disabled; the owner fails the request when a skill's context check
     * fails, as the step fails in process. Null: the answerer applies no
     * policy (a remote owner), so the step loads nothing and fails.
     */
    selections: canopyJsonValueSchemaWithin(
      WORKER_PIPELINE_OWNER_AGENT_PLUGINS_MAX_BYTES,
    ),
    warnings: z.array(text(4096)).max(256),
  }),
  z.strictObject({
    kind: z.literal('definition.precheck'),
    /**
     * Allowed, with a copy's source when only the owner can read it; or
     * refused with the code the in-process check refuses with.
     */
    answer: z.discriminatedUnion('allowed', [
      z.strictObject({
        allowed: z.literal(true),
        source: definitionSourceDocument.optional(),
        /** Only the proven owner can confirm a registered unlisted removal. */
        unlistedSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
        /** Precheck revision 3: a package-installed source's pin. */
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
    /** A finished copy's pin, when its install record pins one. */
    pinned: definitionPin.optional(),
  }),
  z.strictObject({
    kind: z.literal('definition.sources'),
    /** The listing, the read (null: no such definition) or the refusal. */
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
  z.strictObject({ kind: z.literal('bots.approvalsChanged') }),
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
    /** The installed copy's hash that read saw, or null when it saw no such version. */
    installedContentHash: sharedBotContentHash.nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.sharedUpdates.review'),
    review: BotSharedUpdateReviewResultSchema,
    /**
     * What Review's read of the share found, for the update check's cache:
     * the share's hash and the installed copy that read saw, or the share
     * stopped or out of reach (404/403); null when Review read nothing.
     * `readerKey` is as in `bots.share.read`: null for a public share.
     */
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
    /**
     * The signed-in account as an opaque key (sha256 of main's account
     * name); null for a guest, signed out or no cloud.
     */
    accountKey: sharedBotContentHash.nullable(),
  }),
  z.strictObject({
    kind: z.literal('bots.share.read'),
    read: z.discriminatedUnion('outcome', [
      z.strictObject({
        outcome: z.literal('read'),
        contentHash: sharedBotContentHash,
        /**
         * The key (as `accountKey`) of the account whose credential read a
         * Team or Organization share; null for a public one.
         */
        readerKey: sharedBotContentHash.nullable(),
      }),
      z.strictObject({
        outcome: z.literal('failed'),
        /** The cloud's HTTP status, or null when it gave none. */
        status: z.number().int().min(100).max(599).nullable(),
        /** Signed out, or the cloud refused the credential. */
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
  /** The stop's live count for `count`; 0 for every other step. */
  z.strictObject({
    kind: z.literal('bots.archive.stops'),
    count: z.number().int().min(0),
  }),
  /**
   * `hasRunningTurns` and `takeDeleteAcceptance` answer a boolean,
   * `countArchivedEntries` and `retentionDays` a count, `listTasks` and
   * `markSchedulesDeleted` names, `stopForDelete` the share stop's result,
   * and the rest null.
   */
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
    /** The model's context window in tokens, from the owner's registry (CAN-10328). */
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
    /** Present exactly when the request asked for the snapshot facts. */
    snapshot: WorkerPipelineCatalogSnapshotFactsSchema.optional(),
    /** Present when asked; null when the account's list can't be read (signed out, offline). */
    accountConnections: z
      .array(CatalogAccountConnectionSchema)
      .max(WORKER_PIPELINE_CATALOG_FACTS_CONNECTIONS_MAX)
      .nullable()
      .optional(),
    /** Present when asked; null when the workspace reads under no organization layer. */
    organization:
      WorkerPipelineCatalogOrganizationLayerSchema.nullable().optional(),
    /** Present exactly when asked: every tab of that worktree, none when it has none. */
    chatTabs: z
      .array(WorkerPipelineCatalogChatTabSchema)
      .max(WORKER_PIPELINE_CATALOG_FACTS_ROWS_MAX)
      .optional(),
    /** Present when asked; null when that chat is not one of the worktree's chat tabs. */
    invocableChat:
      WorkerPipelineCatalogInvocableChatSchema.nullable().optional(),
    /** Retired (CAN-9911): an earlier main's answer to `invocableCompatPrepare`; never read. */
    invocableCompatPrepared: z.boolean().optional(),
    /** Present when asked: main's resolve request for the row. */
    invocableResolve: CatalogInvocableInventoryResolveParamsSchema.optional(),
    /** Present when asked: the `<sourceId>/<skillName>` keys main refused. */
    excludedSkillKeys: z
      .array(z.string().min(3).max(1_025))
      .max(WORKER_PIPELINE_INVOCABLE_SKILL_REFS_MAX)
      .optional(),
  }),
  /** A refusal's fixed text names only the mode, never step input. */
  z.strictObject({
    kind: z.literal('pipeline.botModeStep'),
    allowed: z.boolean(),
    message: z
      .string()
      .max(WORKER_PIPELINE_OWNER_BOT_MODE_MESSAGE_MAX)
      .optional(),
    /** A refusal's structured reason, for the run's surfaces. */
    block: BotModeStepBlockSchema.optional(),
  }),
  /**
   * `busy`: a pass was already running and takes these next; `not_ready`:
   * the scheduler has not started. `unconfirmed` names the runs a pass
   * admitted whose save could not be confirmed and that it never started.
   * `live` (revision 2, CAN-9910 A2-core) names every run main still holds
   * in flight: the daemon ends any other run that is still running.
   */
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
  /**
   * Main confirms the live-state step for the holder the request named: a
   * reply that names another holder is not a confirmation (CAN-10006 I2).
   */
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
  /** CAN-9910 (W611): main's answer to one Automations page request. */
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
  }),
  z.strictObject({
    kind: z.literal('chat.modelChange.apply'),
    applied: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('chat.close.prepare'),
    /** The chats that may not close now, each with its first blocking reason. */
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
  /*
   * `cancelled`: the domain stopped the work; `requested`: it will record the
   * terminal state when the work stops; `refused`: its rules refuse this
   * cancel; `unknown`: no domain here runs the kind.
   */
  z.strictObject({
    kind: z.literal('operation.cancel'),
    outcome: z.enum(['cancelled', 'requested', 'refused', 'unknown']),
    message: text(1_024).optional(),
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

/** The result kind each owner action is answered with. */
export const WORKER_PIPELINE_OWNER_RESULT_KIND: Readonly<
  Record<WorkerPipelineOwnerAction, WorkerPipelineOwnerResult['kind']>
> = Object.freeze({
  'owner.model.invocation': 'model.invocation',
  'owner.model.routing': 'model.routing',
  'owner.model.release': 'model.release',
  'owner.model.policy': 'model.policy',
  'owner.model.policyRefusal': 'model.policyRefusal',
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
  'owner.claude.modAdmission': 'claude.modAdmission',
  'owner.model.agentAlias': 'model.agentAlias',
  'owner.plan.create': 'plan.create',
  'owner.plan.update': 'plan.update',
  'owner.mcp.bind': 'mcp.bind',
  'owner.mcp.authorize': 'mcp.authorize',
  'owner.mcp.rejected': 'mcp.rejected',
  'owner.codex.pluginRefs': 'codex.pluginRefs',
  'owner.precommit.failure': 'precommit.failure',
  'owner.pipeline.childCapabilities': 'pipeline.childCapabilities',
  'owner.pipeline.botModeStep': 'pipeline.botModeStep',
  'owner.isolatedJob.write': 'isolatedJob.write',
  'owner.isolatedJob.read': 'isolatedJob.read',
  'owner.isolatedJob.run': 'isolatedJob.run',
  'owner.definition.precheck': 'definition.precheck',
  'owner.definition.effects': 'definition.effects',
  'owner.definition.sources': 'definition.sources',
  'owner.definition.visibility': 'definition.visibility',
  'owner.bots.provisionPrimary': 'bots.provisionPrimary',
  'owner.bots.toolFacts': 'bots.toolFacts',
  'owner.bots.approvalsChanged': 'bots.approvalsChanged',
  'owner.bots.readPrimary': 'bots.readPrimary',
  'owner.bots.deliverWatcherMessage': 'bots.deliverWatcherMessage',
  'owner.bots.proposerProjects': 'bots.proposerProjects',
  'owner.bots.readChatArchived': 'bots.readChatArchived',
  'owner.bots.wakeCheck.read': 'bots.wakeCheck.read',
  'owner.bots.wakeCheck.write': 'bots.wakeCheck.write',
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
  'owner.operation.cancel': 'operation.cancel',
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
