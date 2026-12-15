import { z } from 'zod';

import { canopyJsonValueSchemaWithin } from '../errors';
import { BOT_SHARE_FAILURE_REASONS } from '../../bots/share-desktop';
import { BotIdSchema } from '../core/bots/record';
import {
  BOT_PROPOSAL_BRIEF_MAX_LENGTH,
  BotLegacyMigrationTaskIdSchema,
  BotProposalIdSchema,
  BotProposerSchema,
  BotSharedUpdateReviewResultSchema,
  BotWakeCheckAutomationIdSchema,
  BotWakeCheckChangeSchema,
} from '../core/bots/schemas';
import { LedgerErrorDetailsSchema } from '../core/ledger/schemas';
import {
  PIPELINE_DEFINITION_DOCUMENT_MAX_LENGTH,
  PIPELINE_DEFINITION_FORMATS,
  PIPELINE_DEFINITION_SOURCES,
} from '../core/pipeline/schemas';
import { ExplorerMemoryTargetSchema } from '../core/memory/explorer';
import { MemoryTargetSchema } from '../core/memory/maintenance';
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
/** A shared Bot version: the sha256 of its canonical document (CAN-9529). */
const sharedBotContentHash = z.string().regex(/^[0-9a-f]{64}$/);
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
  'owner.isolatedJob.write',
  'owner.isolatedJob.read',
  'owner.isolatedJob.run',
  'owner.definition.precheck',
  'owner.definition.effects',
  'owner.bots.provisionPrimary',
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
  'owner.bots.share.account',
  'owner.bots.share.read',
  'owner.memory.chatsLearn.hostState',
  'owner.memory.chatsLearn.checkModel',
  'owner.memory.chatsLearn.extractEvidence',
  'owner.memory.chatsLearn.extractFacts',
  'owner.memory.consolidation.resolveModel',
  'owner.memory.consolidation.runHelper',
  'owner.memory.consolidation.restageImport',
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
 * routed write's owner key (CAN-7507).
 */
export const WORKER_PIPELINE_OWNER_SERVED_REVISIONS = Object.freeze({
  'owner.definition.precheck': 1,
  'owner.definition.effects': 2,
  'owner.bots.provisionPrimary': 1,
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
  'owner.bots.share.account': 1,
  'owner.bots.share.read': 1,
  'owner.memory.chatsLearn.hostState': 1,
  'owner.memory.chatsLearn.checkModel': 1,
  'owner.memory.chatsLearn.extractEvidence': 1,
  'owner.memory.chatsLearn.extractFacts': 1,
  'owner.memory.consolidation.resolveModel': 2,
  'owner.memory.consolidation.runHelper': 2,
  'owner.memory.consolidation.restageImport': 1,
} as const satisfies Partial<Record<WorkerPipelineOwnerAction, number>>);

const OWNER_SERVED_REVISION_BY_ACTION = new Map<string, number>(
  Object.entries(WORKER_PIPELINE_OWNER_SERVED_REVISIONS),
);

/**
 * The revision an owner must serve to receive `request` (CAN-7522), or
 * undefined when every owner answers it. Only an import's effects and a
 * request carrying an owner key need effects revision 2. A consolidation
 * model or helper request for a Bot needs revision 2 (CAN-9910 PR2): an
 * older owner would read the Bot as user memory.
 */
export function workerPipelineOwnerRequestRevision(request: {
  readonly action: string;
  readonly op?: unknown;
  readonly ownerKey?: unknown;
  readonly target?: unknown;
}): number | undefined {
  if (request.action === 'owner.definition.effects')
    return request.op === 'import' || request.ownerKey !== undefined ? 2 : 1;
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
  return OWNER_SERVED_REVISION_BY_ACTION.get(request.action);
}

/** What a pipeline definition write is, to the owner that checks it. */
export const WORKER_PIPELINE_OWNER_DEFINITION_OPS = [
  'upsert',
  'delete',
  'duplicate',
] as const;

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
      op: z.enum(WORKER_PIPELINE_OWNER_DEFINITION_OPS),
      /** The definition written; null for a copy, whose id is the core's. */
      definitionId: id.nullable(),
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
    })
    .refine(
      (value) =>
        (value.op === 'duplicate') === (value.definitionId === null) &&
        (value.op === 'duplicate') === (value.origin !== undefined),
      'Only a copy names its source, and only a copy names no definition.',
    ),
  /**
   * The owner's side effects of a definition write (CAN-7522), keyed by the
   * definition so applying one twice changes nothing. `reconcile` asks for
   * one pass that removes what no stored definition needs any more.
   */
  z
    .strictObject({
      action: z.literal('owner.definition.effects'),
      op: z.enum([
        ...WORKER_PIPELINE_OWNER_DEFINITION_OPS,
        'import',
        'reconcile',
      ]),
      phase: z.enum(['beforeCommit', 'afterCommit', 'reconcile']),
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
    })
    .refine(
      (value) =>
        (value.op === 'reconcile') === (value.phase === 'reconcile') &&
        (value.op === 'reconcile') === (value.definitionId === null) &&
        (value.op === 'duplicate') === (value.origin !== undefined),
      'Only a reconcile names no definition, and only a copy names its source.',
    ),
  /**
   * Provisions a newly created custom Bot's Primary chat tab and first Task
   * in Electron main until chat state moves to the daemon (CAN-9910 B1).
   */
  z.strictObject({
    action: z.literal('owner.bots.provisionPrimary'),
    botId: BotIdSchema,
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
] as const;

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
      }),
      z.strictObject({
        allowed: z.literal(false),
        code: z.enum(['contextMismatch', 'definitionNotFound']),
        message: text(1024),
      }),
    ]),
  }),
  z.strictObject({ kind: z.literal('definition.effects') }),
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
  'owner.isolatedJob.write': 'isolatedJob.write',
  'owner.isolatedJob.read': 'isolatedJob.read',
  'owner.isolatedJob.run': 'isolatedJob.run',
  'owner.definition.precheck': 'definition.precheck',
  'owner.definition.effects': 'definition.effects',
  'owner.bots.provisionPrimary': 'bots.provisionPrimary',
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
  'owner.bots.share.account': 'bots.share.account',
  'owner.bots.share.read': 'bots.share.read',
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
