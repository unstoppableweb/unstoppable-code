import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type * as DaemonAgentSecrets from './daemon-agent-secrets';
import type { MainHostedInputRequest } from './daemon-chat-main-hosted-input-route';
import { BROKERED_HELPER_INSTRUCTIONS } from '@canopy/protocol/canopy-core/worker/agent-brokered-helper';
import { takeHelperProxyTicket } from '../lib/helper-proxy-ticket';
import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  WORKER_AGENT_HOST_REQUEST_APP_TOKEN_REVISION,
  WORKER_AGENT_HOST_REQUEST_APP_TOOLS_REVISION,
  WORKER_AGENT_HOST_REQUEST_BASE_BRANCH_TOOL_REVISION,
  WORKER_AGENT_HOST_REQUEST_BOT_AGENTS_REVISION,
  WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION,
  WORKER_AGENT_HOST_REQUEST_CLOUD_PAYERS_REVISION,
  WORKER_AGENT_HOST_REQUEST_COWORK_CLAUDE_FOLDER_REVISION,
  WORKER_AGENT_HOST_REQUEST_SETTINGS_VARIABLES_REVISION,
  WORKER_AGENT_HOST_REQUEST_COPILOT_SIGN_IN_REVISION,
  WORKER_AGENT_HOST_REQUEST_COPILOT_TURNS_REVISION,
  WORKER_AGENT_HOST_REQUEST_BOT_TOOLS_REVISION,
  WORKER_AGENT_HOST_REQUEST_EDITOR_TOOLS_REVISION,
  WORKER_AGENT_HOST_REQUEST_OWN_CREDENTIALS_REVISION,
  WORKER_AGENT_HOST_REQUEST_CODEX_PROXY_WINDOW_REVISION,
  WORKER_AGENT_HOST_REQUEST_BOT_ORIGINS_REVISION,
  WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION,
  WORKER_AGENT_HOST_REQUEST_DEVICE_PAIRED_REVISION,
  WORKER_AGENT_HOST_REQUEST_COMMENT_NOTICES_REVISION,
  WORKER_AGENT_HOST_REQUEST_INTERFACE_REVISION,
  WORKER_AGENT_HOST_REQUEST_SCHEDULE_OFFERS_REVISION,
  isDelegateAttemptRef,
  WORKER_AGENT_HOST_REQUEST_TURN_BILLING_REVISION,
  WORKER_AGENT_HOST_REQUEST_CODEX_AMBIENT_REVISION,
  WORKER_AGENT_HOST_REQUEST_CODEX_OWN_KEY_REVISION,
  WORKER_AGENT_HOST_REQUEST_ACP_SECRETS_REVISION,
  WORKER_AGENT_HOST_REQUEST_AGENT_SECRETS_REVISION,
  WORKER_AGENT_HOST_REQUEST_CODEX_SECRETS_REVISION,
  WORKER_AGENT_HOST_REQUEST_DELEGATE_PAYERS_REVISION,
  WORKER_AGENT_HOST_REQUEST_DELEGATE_ITEMS_REVISION,
  WORKER_AGENT_HOST_REQUEST_SKILL_PLUGINS_REVISION,
  WORKER_AGENT_HOST_REQUEST_BILLED_HELPERS_REVISION,
  WORKER_AGENT_HOST_REQUEST_LOGIN_PICKS_REVISION,
  WORKER_AGENT_HOST_REQUEST_SKIPPED_PICKS_REVISION,
  WORKER_AGENT_HOST_REQUEST_UNREADY_PICKS_REVISION,
  WORKER_AGENT_HOST_REQUEST_TURN_CAPABILITIES_REVISION,
  WORKER_AGENT_HOST_REQUEST_TURN_MCP_SERVERS_REVISION,
  WORKER_AGENT_HOST_REQUEST_TURN_MODEL_GATEWAY_REVISION,
  WORKER_AGENT_HOST_REQUEST_VOICE_CREDITS_UNTIL_RESET_REVISION,
  WORKER_AGENT_HOST_REQUEST_VOICE_ROUTES_REVISION,
  WORKER_AGENT_HOST_REQUEST_DIRECT_TOOLS_REVISION,
  WORKER_AGENT_HOST_REQUEST_OPENCODE_SIGN_IN_REVISION,
  WORKER_AGENT_HOST_REQUEST_CURSOR_FEEDBACK_REVISION,
  WORKER_AGENT_HOST_REQUEST_COWORK_COPILOT_REVISION,
  WORKER_AGENT_HOST_REQUEST_COWORK_MCP_SERVERS_REVISION,
  WORKER_AGENT_HOST_REQUEST_TURN_SHELL_VARIABLES_REVISION,
  WORKER_AGENT_HOST_REQUEST_UNANSWERED,
  WORKER_AGENT_HOST_REQUEST_UNRECORDED_STARTERS_REVISION,
  WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED,
  chatTurnBillingChoice,
  WorkerAgentHostResultSchema,
  isWorkerAgentHostWithdrawal,
  workerAdmitsPromptSuggestions,
  workerAgentHelperRouteUnavailableReason,
  WorkerAgentTurnChatRoutingSchema,
  type CoreChatTurnBillingSource,
  type WorkerAgentHostRequest,
  type WorkerAgentHostRequestsItem,
  type WorkerAgentHelperRouteLease,
  type WorkerAgentHostResult,
  type WorkerAgentTurnChatRouting,
  type WorkerAgentTurnCredentialBinding,
  type WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { BotChatTarget } from '../bots/bot-chat-owner';
import { redactSecrets } from '@canopy/protocol/secret-redaction';
import { buildChatSessionKey } from '@canopy/core-runtime/node/agent/session';
import type { HelperRouteLease } from '@canopy/core-runtime/node/agent/helpers';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import {
  getModelSource,
  type AiCreditsRoutingState,
} from '@canopy/desktop-shared/types';
import type {
  AiCreditsRoutingOverride,
  ResolveAiCreditsRoutingOverrideOptions,
} from '../agents/ai-credits-routing';
import {
  daemonChatTurnsKnown,
  daemonChatTurnsUnknown,
  holdDaemonChatTurn,
  turnChatSessionKey,
} from '../account-proxy/daemon-chat-turns';
import { markDaemonTurnRoute } from '../account-proxy/chat-route-marks';
import { createDesktopStructuredHelperPorts } from '../helper-runs/structured-helper-ports';
import type { WakeLockService } from '../power/wake-lock-service';
import type * as ClaudeWorkerApprovalsModule from './daemon-claude-worker-approvals';
import type { DaemonTurnMcpLeases } from './daemon-turn-mcp-servers';
import {
  daemonAnswersForItself,
  DaemonSelfCustodyHelperError,
} from './daemon-agent-custody';
import {
  createDaemonTurnCredentialIssuer,
  type ClaudeFolderPlace,
  createTurnRouting,
  mainRoute,
  turnCredentialRefusalReason,
  type DaemonTurnCredentialIssuer,
  type NativeTurnBinding,
} from './daemon-turn-credentials';

import { setTimeout as sleep } from 'node:timers/promises';
import { app } from 'electron';
import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import {
  classifyCanopyDescriptor,
  canopyDaemonRefusal,
  probeCanopyDaemon,
  type CanopyDaemonProcessInspector,
  type CanopyRuntimeDescriptor,
} from '@canopy/core-client/node';
import type { OperationLedgerTransport } from '@canopy/core-runtime/node/operations';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';
import { untilAborted } from '../lib/until-aborted';
import { startupModelsLoaded } from '../lib/startup-models';
import {
  BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_QUERY_DEFINITIONS,
  BOT_WORK_INSTRUCTION_DEFINITIONS,
  BOT_WORK_QUERY_DEFINITIONS,
  BOT_DECISIONS_INSTRUCTION_DEFINITIONS,
  BOT_DECISIONS_QUERY_DEFINITIONS,
  BOT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  BOT_SIGN_IN_QUERY_DEFINITIONS,
  BOT_GRANTS,
  BOT_INSTRUCTION_DEFINITIONS,
  BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS,
  BOT_SETUP_QUERY_DEFINITIONS,
  BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS,
  BOT_HOME_INSTRUCTION_DEFINITIONS,
  BOT_PRIMARY_INSTRUCTION_DEFINITIONS,
  BOT_QUERY_DEFINITIONS,
  BOT_STREAM_DEFINITIONS,
  CORE_AGENT_CLAUDE_WORKER_GRANTS,
  CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
  CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS,
  CORE_AGENT_SIGN_IN_HOST_GRANT,
  CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS,
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_QUEUE_GRANTS,
  CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
  CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
  CORE_MANAGED_DELEGATION_HOST_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_HOST_STREAM_DEFINITIONS,
  CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  MANAGED_DELEGATION_GRANTS,
  MEMORY_GRANTS,
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
  WORKTREE_RECOVERY_JOURNAL_GRANTS,
  CORE_PIPELINE_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  CORE_RUNTIME_CLAIM_OWNER_REFUSE_WHILE_OWNER_RUNS_REVISION,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  MUTATION_FENCE_GRANTS,
  OPERATION_LEDGER_GRANTS,
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  SESSION_EVENTS_OWNER,
  WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HOST_REQUEST_ANY_PROVIDER_DEFAULTS_REVISION,
  WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
  WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
  WORKER_AGENT_SUBAGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SIGN_IN_ATTEMPT_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_GRANTS,
  WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_QUERY_DEFINITIONS,
  WORKER_PIPELINE_GRANTS,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonHost,
  onElectronDaemonLeaseActive,
  peekElectronDaemonHost,
  refuseAnotherBuild,
} from './electron-daemon-access';
import {
  createElectronDaemonConnectionService,
  type ElectronDaemonConnectionService,
  type ElectronDaemonGetOptions,
  type ElectronDaemonSession,
} from './electron-daemon-connection';
import { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID } from './daemon-owner-identity';
import {
  isOwnerClaimNotOffered,
  isOwnerStillRunning,
  markOwnerClaimNotOffered,
  ownerStillRunningError,
} from './daemon-owner-refusal';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { followOtherOwner, type OtherOwnerProcess } from './other-owner-exit';

export { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID };

const ownerQueries = {
  ...CORE_TRANSPORT_QUERY_DEFINITIONS,
  ...CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  'core.pipeline.definition.receipt.get':
    PIPELINE_DEFINITION_QUERY_DEFINITIONS[
      'core.pipeline.definition.receipt.get'
    ],
  'core.pipeline.definition.metadata.read':
    PIPELINE_DEFINITION_QUERY_DEFINITIONS[
      'core.pipeline.definition.metadata.read'
    ],
  'core.bots.mode.get': BOT_QUERY_DEFINITIONS['core.bots.mode.get'],
  'core.bots.settings.get': BOT_QUERY_DEFINITIONS['core.bots.settings.get'],
  'core.bots.checkIns.get': BOT_QUERY_DEFINITIONS['core.bots.checkIns.get'],
  'core.bots.triggers.get': BOT_QUERY_DEFINITIONS['core.bots.triggers.get'],
  'core.bots.browserProfile.get':
    BOT_QUERY_DEFINITIONS['core.bots.browserProfile.get'],
  ...BOT_SETUP_QUERY_DEFINITIONS,
  'core.bots.proposals.get': BOT_QUERY_DEFINITIONS['core.bots.proposals.get'],
  'core.bots.heldTasks.list': BOT_QUERY_DEFINITIONS['core.bots.heldTasks.list'],
  'core.bots.sharedUpdates.check':
    BOT_QUERY_DEFINITIONS['core.bots.sharedUpdates.check'],
  'core.bots.sharedUpdates.review':
    BOT_QUERY_DEFINITIONS['core.bots.sharedUpdates.review'],
  'core.bots.share.inspectImport':
    BOT_QUERY_DEFINITIONS['core.bots.share.inspectImport'],
  'core.bots.legacyMigration.get':
    BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS['core.bots.legacyMigration.get'],
  'core.bots.legacyMigration.list':
    BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS['core.bots.legacyMigration.list'],
  ...BOT_APPROVAL_QUERY_DEFINITIONS,
  ...BOT_WORK_QUERY_DEFINITIONS,
  ...BOT_DECISIONS_QUERY_DEFINITIONS,
  ...BOT_SIGN_IN_QUERY_DEFINITIONS,
  ...CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
  ...CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
  ...WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
  ...WORKER_CATALOG_QUERY_DEFINITIONS,
};

const ownerInstructions = {
  ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  ...CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
  ...CORE_PIPELINE_QUEUE_INSTRUCTION_DEFINITIONS,
  ...CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  'worker.pipeline.recovery.sweep':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS['worker.pipeline.recovery.sweep'],
  'worker.pipeline.recovery.checkpoint':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
      'worker.pipeline.recovery.checkpoint'
    ],
  'worker.pipeline.hostRequest.respond':
    WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
      'worker.pipeline.hostRequest.respond'
    ],
  ...WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
  ...WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
  ...BROKERED_HELPER_INSTRUCTIONS,
  ...WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  'core.pipeline.definition.import':
    PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
      'core.pipeline.definition.import'
    ],
  'core.pipeline.definition.receipt.unpin':
    PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
      'core.pipeline.definition.receipt.unpin'
    ],
  'core.pipeline.definition.receipt.recordRecovered':
    PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
      'core.pipeline.definition.receipt.recordRecovered'
    ],
  'core.pipeline.definition.metadata.update':
    PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
      'core.pipeline.definition.metadata.update'
    ],
  'core.config.document.ownerUpdate':
    CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[
      'core.config.document.ownerUpdate'
    ],
  'core.config.loadError.acknowledge':
    CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[
      'core.config.loadError.acknowledge'
    ],
  ...CORE_MANAGED_DELEGATION_HOST_INSTRUCTION_DEFINITIONS,
  'core.bots.create': BOT_INSTRUCTION_DEFINITIONS['core.bots.create'],
  'core.bots.update': BOT_INSTRUCTION_DEFINITIONS['core.bots.update'],
  'core.bots.pins.set': BOT_INSTRUCTION_DEFINITIONS['core.bots.pins.set'],
  'core.bots.home.prepare':
    BOT_HOME_INSTRUCTION_DEFINITIONS['core.bots.home.prepare'],
  'core.bots.primary.set':
    BOT_PRIMARY_INSTRUCTION_DEFINITIONS['core.bots.primary.set'],
  'core.bots.settings.save':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.settings.save'],
  'core.bots.monitors.start':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.start'],
  'core.bots.monitors.notify':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.monitors.notify'],
  'core.bots.proposals.create':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.proposals.create'],
  'core.bots.proposals.answer':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.proposals.answer'],
  'core.bots.archive': BOT_INSTRUCTION_DEFINITIONS['core.bots.archive'],
  'core.bots.unarchive': BOT_INSTRUCTION_DEFINITIONS['core.bots.unarchive'],
  'core.bots.delete': BOT_INSTRUCTION_DEFINITIONS['core.bots.delete'],
  'core.bots.legacyMigration.run':
    BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS[
      'core.bots.legacyMigration.run'
    ],
  ...BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  ...BOT_WORK_INSTRUCTION_DEFINITIONS,
  ...BOT_DECISIONS_INSTRUCTION_DEFINITIONS,
  ...BOT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  'core.bots.sharedUpdates.dismiss':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.sharedUpdates.dismiss'],
  'core.bots.sharedUpdates.apply':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.sharedUpdates.apply'],
  'core.bots.share.state': BOT_INSTRUCTION_DEFINITIONS['core.bots.share.state'],
  'core.bots.share.publish':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.share.publish'],
  'core.bots.share.stop': BOT_INSTRUCTION_DEFINITIONS['core.bots.share.stop'],
  'core.bots.share.deletion':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.share.deletion'],
  'core.bots.share.import':
    BOT_INSTRUCTION_DEFINITIONS['core.bots.share.import'],
  'core.memory.chats.learn':
    CORE_MEMORY_INSTRUCTION_DEFINITIONS['core.memory.chats.learn'],
  ...CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
  ...CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
  ...WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
  ...WORKER_AGENT_SUBAGENT_RUN_INSTRUCTION_DEFINITIONS,
  ...WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  ...WORKER_AGENT_SIGN_IN_ATTEMPT_INSTRUCTION_DEFINITIONS,
  ...CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS,
};

const ownerStreams = {
  'worker.pipeline.hostRequests':
    WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.hostRequests'],
  ...CORE_MANAGED_DELEGATION_HOST_STREAM_DEFINITIONS,
  ...WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
  ...WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
  ...CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  ...CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  'core.bots.events': BOT_STREAM_DEFINITIONS['core.bots.events'],
  ...CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
  ...CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS,
  ...CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS,
};

export const ELECTRON_DAEMON_OWNER_DEFINITIONS: {
  queries: typeof ownerQueries;
  instructions: typeof ownerInstructions;
  streams: typeof ownerStreams;
} = {
  queries: ownerQueries,
  instructions: ownerInstructions,
  streams: ownerStreams,
};
type D = typeof ELECTRON_DAEMON_OWNER_DEFINITIONS;
export type ElectronDaemonOwnerClient = CanopyClient<
  D['queries'],
  D['instructions'],
  D['streams']
>;

const ownerUnavailableErrors = new WeakSet<object>();

export function isDaemonOwnerClaimUnsupported(error: unknown): boolean {
  return isOwnerClaimNotOffered(error);
}

function ownerUnavailable(): CanopyClientError {
  const error = new CanopyClientError({
    kind: 'failed_precondition',
    message: "This app is not the background service's owner.",
    retry: { kind: 'never' },
  });
  ownerUnavailableErrors.add(error);
  return error;
}

export function isDaemonOwnerRefusedForGood(error: unknown): boolean {
  return (
    isDaemonOwnerUnavailable(error) &&
    error instanceof CanopyClientError &&
    error.payload.kind === 'unauthenticated'
  );
}

export function isDaemonOwnerUnavailable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ownerUnavailableErrors.has(error)
  );
}

export const OWNER_CLAIM_RETRY = {
  delayMs: 2_000,
  attempts: 15,
  budgetMs: 30_000,
} as const;
let claimExhausted = false;
let ownerClaims = 0;

export function daemonOwnerClaims(): number {
  return ownerClaims;
}

const claimListeners = new Set<() => void>();

export function onDaemonOwnerClaimed(listener: () => void): () => void {
  claimListeners.add(listener);
  return () => void claimListeners.delete(listener);
}

function ownerStillRunning(): CanopyClientError {
  const error = ownerStillRunningError();
  ownerUnavailableErrors.add(error);
  return error;
}

export interface OtherDaemonOwner {
  readonly pid: number | null;
}
interface OwnerRefusal extends OtherDaemonOwner {
  readonly at: number;
  readonly service: CanopyRuntimeDescriptor;
  readonly process: OtherOwnerProcess | null;
}
let otherOwner: OwnerRefusal | undefined;

const isSameService = (
  a: CanopyRuntimeDescriptor,
  b: CanopyRuntimeDescriptor,
): boolean => a.pid === b.pid && a.startIdentity === b.startIdentity;

function noteOwned(): void {
  otherOwner = undefined;
}

function noteRefusedClaim(
  error: unknown,
  service: CanopyRuntimeDescriptor,
  inspector: CanopyDaemonProcessInspector,
): void {
  if (
    !(error instanceof CanopyClientError) ||
    error.payload.code !== CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive
  ) {
    if (!ownerRefusalFor(service)?.process) otherOwner = undefined;
    return;
  }
  const { details } = error.payload;
  const pid =
    isRecord(details) && typeof details.ownerPid === 'number'
      ? details.ownerPid
      : null;
  otherOwner =
    pid === process.pid
      ? undefined
      : {
          pid,
          at: performance.now(),
          service,
          process: pid === null ? null : followOtherOwner(pid, inspector),
        };
}

export function otherDaemonOwner(since: number): OtherDaemonOwner | undefined {
  return otherOwner && otherOwner.at >= since - OWNER_CLAIM_RETRY.delayMs
    ? otherOwner
    : undefined;
}

export function ownerRefusalFor(
  service: CanopyRuntimeDescriptor,
): OwnerRefusal | undefined {
  return otherOwner && isSameService(otherOwner.service, service)
    ? otherOwner
    : undefined;
}

async function mustWaitForOtherOwner(
  known: OwnerRefusal | undefined,
): Promise<boolean> {
  if (!known?.process) return false;
  const state = await known.process.state();
  const latest = ownerRefusalFor(known.service);
  if (latest?.process !== known.process) return mustWaitForOtherOwner(latest);
  if (state === 'exited') otherOwner = undefined;
  if (state !== 'running') return false;
  otherOwner = { ...latest, at: performance.now() };
  return true;
}

export function otherDaemonOwnerStillRuns(): Promise<boolean> {
  return mustWaitForOtherOwner(otherOwner);
}

function claimRetryable(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    (error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive ||
      error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown)
  );
}

async function claimOwnership(
  trusted: Awaited<ReturnType<typeof getElectronDaemonHost>>,
  signal: AbortSignal,
  lost = false,
): Promise<void> {
  const { claim, connectClaim } = trusted.owner;
  if (!claim || !connectClaim) throw ownerUnavailable();
  const found = await probeCanopyDaemon({
    dataRootHash: trusted.launch.dataRootHash,
    ports: trusted.launch.ports,
    signal,
    connect: (endpoint, setup) =>
      connectClaim({
        endpoint,
        ...setup,
        clientName: 'desktop',
        clientVersion: app.getVersion(),
      }),
    dispose: (late) => late.close(),
  });
  if (found.kind !== 'live') throw ownerUnavailable();
  const client = found.value;
  await refuseAnotherBuild(client, signal);
  try {
    if (!client.manifest.has('operations', 'core.runtime.claimOwner')) {
      const error = ownerUnavailable();
      if (!client.signal?.aborted && !signal.aborted && !quitting)
        markOwnerClaimNotOffered(error);
      throw error;
    }
    const refusesWhileOwnerRuns =
      (client.manifest.schemaRevisions?.get('core.runtime.claimOwner') ?? 1) >=
      CORE_RUNTIME_CLAIM_OWNER_REFUSE_WHILE_OWNER_RUNS_REVISION;
    const attempts = claimExhausted ? 1 : OWNER_CLAIM_RETRY.attempts;
    const deadline = Date.now() + OWNER_CLAIM_RETRY.budgetMs;
    for (let attempt = 1; ; attempt += 1) {
      if (isDaemonOwnerQuitting()) throw ownerUnavailable();
      signal.throwIfAborted();
      if (await mustWaitForOtherOwner(ownerRefusalFor(found.descriptor)))
        throw ownerStillRunning();
      try {
        await claim(signal, async (secret) => {
          if (isDaemonOwnerQuitting()) throw ownerUnavailable();
          signal.throwIfAborted();
          await client.instruction('core.runtime.claimOwner', {
            secret,
            ...(refusesWhileOwnerRuns && { refuseWhileOwnerRuns: true }),
          });
        });
        noteOwned();
        claimExhausted = false;
        ownerClaims += 1;
        for (const listener of [...claimListeners]) listener();
        break;
      } catch (error) {
        noteRefusedClaim(
          error,
          found.descriptor,
          trusted.launch.ports.supervisor,
        );
        if (!claimRetryable(error) || lost) throw error;
        if (await trusted.owner.isSpawnedDaemon(signal)) break;
        if (
          attempt >= attempts ||
          Date.now() + OWNER_CLAIM_RETRY.delayMs > deadline
        ) {
          claimExhausted = true;
          throw ownerStillRunning();
        }
        await sleep(OWNER_CLAIM_RETRY.delayMs, undefined, { signal });
      }
    }
  } catch (error) {
    if (
      error instanceof CanopyClientError &&
      (error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused ||
        error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState)
    )
      ownerUnavailableErrors.add(error);
    throw error;
  } finally {
    await client.close();
  }
  if (!(await trusted.owner.isSpawnedDaemon(signal))) throw ownerUnavailable();
}

let quitting = false;
const quitHooks: (() => void)[] = [];

export function isDaemonOwnerQuitting(): boolean {
  return quitting;
}

export function onDaemonOwnerQuit(hook: () => void): void {
  if (quitting) hook();
  else quitHooks.push(hook);
}

export function beginDaemonOwnerQuit(): void {
  if (quitting) return;
  quitting = true;
  for (const hook of quitHooks.splice(0)) {
    try {
      hook();
    } catch {}
  }
}

let service:
  | ElectronDaemonConnectionService<ElectronDaemonOwnerClient>
  | undefined;
let disposed = false;
const owner = new AbortController();

type DaemonIdentity = ElectronDaemonOwnerClient['identity'];
let ownerSession: ElectronDaemonSession<ElectronDaemonOwnerClient> | undefined;
const handoffs = new Set<DaemonIdentity>();

function handingOff(identity: DaemonIdentity): boolean {
  for (const old of handoffs) {
    if (
      old.runtimeId === identity.runtimeId &&
      old.daemonEpoch === identity.daemonEpoch
    )
      return true;
  }
  return false;
}

export async function withDaemonOwnerLeaseReleased(
  identity: DaemonIdentity,
  wait: () => Promise<void>,
): Promise<void> {
  const hold = { ...identity };
  handoffs.add(hold);
  try {
    const session = ownerSession;
    if (
      session &&
      !session.signal.aborted &&
      handingOff(session.client.identity)
    )
      await session.close();
    await wait();
  } finally {
    handoffs.delete(hold);
  }
}

type CustodyListener = (selfCustody: boolean, noticeId?: string) => void;
const custodyListeners = new Set<CustodyListener>();
let custodyClient: ElectronDaemonOwnerClient | undefined;
let custodyNoticeId: string | undefined;
let lastService: { identity: DaemonIdentity; noticeId: string } | undefined;
let stopWatchingCustody: (() => void) | undefined;

function noteDaemonCustody(noticeId?: string): void {
  if (custodyNoticeId === noticeId) return;
  custodyNoticeId = noticeId;
  for (const listener of [...custodyListeners])
    listener(noticeId !== undefined, noticeId);
}

function observeCustody(
  session: ElectronDaemonSession<ElectronDaemonOwnerClient>,
): void {
  const client = session.client;
  if (ownerSession === session && custodyClient === client) return;
  stopWatchingCustody?.();
  ownerSession = session;
  custodyClient = client;
  if (!daemonAnswersForItself(client)) {
    noteDaemonCustody();
    return;
  }
  const lost = (): void => {
    if (ownerSession !== session || custodyClient !== client) return;
    stopWatchingCustody?.();
    custodyClient = undefined;
    noteDaemonCustody();
  };
  if (session.signal.aborted || client.signal.aborted) {
    lost();
    return;
  }
  session.signal.addEventListener('abort', lost, { once: true });
  client.signal.addEventListener('abort', lost, { once: true });
  stopWatchingCustody = (): void => {
    session.signal.removeEventListener('abort', lost);
    client.signal.removeEventListener('abort', lost);
    stopWatchingCustody = undefined;
  };
  const { identity } = client;
  if (
    !lastService ||
    lastService.identity.runtimeId !== identity.runtimeId ||
    lastService.identity.daemonEpoch !== identity.daemonEpoch
  )
    lastService = { identity, noticeId: randomUUID() };
  noteDaemonCustody(lastService.noticeId);
}

export function onDaemonSelfCustodyChanged(
  listener: CustodyListener,
): () => void {
  custodyListeners.add(listener);
  listener(custodyNoticeId !== undefined, custodyNoticeId);
  return () => void custodyListeners.delete(listener);
}

async function connectOwner(
  trusted: Awaited<ReturnType<typeof getElectronDaemonHost>>,
  signal: AbortSignal,
): Promise<ElectronDaemonOwnerClient> {
  try {
    const found = await probeCanopyDaemon({
      dataRootHash: trusted.launch.dataRootHash,
      ports: trusted.launch.ports,
      signal,
      connect: (endpoint, setup) =>
        trusted.owner.connect({
          endpoint,
          ...setup,
          clientName: 'desktop',
          clientVersion: app.getVersion(),
          definitions: ELECTRON_DAEMON_OWNER_DEFINITIONS,
        }),
      dispose: (late) => late.close(),
    });
    if (found.kind !== 'live') throw ownerUnavailable();
    if (handingOff(found.value.identity)) {
      await found.value.close();
      throw ownerUnavailable();
    }
    await refuseAnotherBuild(found.value, signal);
    noteOwned();
    return found.value;
  } catch (error) {
    if (
      error instanceof CanopyClientError &&
      error.payload.kind === 'unauthenticated'
    )
      ownerUnavailableErrors.add(error);
    throw error;
  }
}

let stopWaitingForSwitch: (() => void) | undefined;

async function reopenAfterServiceSwitch(
  attach: () => Promise<ElectronDaemonOwnerClient>,
): Promise<ElectronDaemonOwnerClient> {
  let switched = false;
  let refused = false;
  const reopen = (): void => {
    stop();
    setTimeout(() => {
      if (owner.signal.aborted) return;
      retries = 0;
      getDaemonOwnerSession({ reprobe: true }).catch((error: unknown) =>
        logMainProcessWarn(
          '[agent-owner] The owner session did not open after the service was replaced',
          { error: error instanceof Error ? error.name : 'unknown' },
        ),
      );
    }, RETRY_DELAY_MS).unref?.();
  };
  const stop = onElectronDaemonLeaseActive(() => {
    switched = true;
    if (refused) reopen();
  });
  try {
    const client = await attach();
    stop();
    return client;
  } catch (error) {
    if (canopyDaemonRefusal(error) !== 'version_skew') {
      stop();
      throw error;
    }
    refused = true;
    stopWaitingForSwitch?.();
    stopWaitingForSwitch = stop;
    if (switched) reopen();
    throw error;
  }
}

function ownerService(): ElectronDaemonConnectionService<ElectronDaemonOwnerClient> {
  service ??= createElectronDaemonConnectionService<ElectronDaemonOwnerClient>({
    enabled: !disposed,
    onLeaseActive: () => {
      if (ownerSession && !ownerSession.signal.aborted)
        observeCustody(ownerSession);
    },
    authorityId: async () => (await getElectronDaemonHost()).authorityId,
    hold: () => getElectronDaemonHealth().getHold(),
    recovery: getElectronDaemonHealth().recovery,
    onRefusal: (note) =>
      logMainProcessWarn(
        '[agent-owner] Background service call refused in the app',
        note,
      ),
    lease: {
      label: 'Workflow host steps',
      interactive: false,
      foreground: false,
    },
    attach: (signal) =>
      reopenAfterServiceSwitch(async () => {
        const trusted = await getElectronDaemonHost();
        const recorded = await trusted.owner.isSpawnedDaemon(signal);
        if (!recorded) {
          if (quitting) throw ownerUnavailable();
          await claimOwnership(trusted, signal);
        }
        try {
          return await connectOwner(trusted, signal);
        } catch (error) {
          if (!recorded || quitting || !isDaemonOwnerRefusedForGood(error))
            throw error;
          try {
            await claimOwnership(trusted, signal, true);
          } catch (refused) {
            throw isOwnerStillRunning(refused) ? refused : error;
          }
          return connectOwner(trusted, signal);
        }
      }),
  });
  return service;
}

export function isDaemonPipelineOwnerPossible(): boolean {
  return peekElectronDaemonHost()?.owner.hasSpawned() === true;
}

async function publishedDaemon(
  trusted: NonNullable<ReturnType<typeof peekElectronDaemonHost>>,
  signal: AbortSignal,
): Promise<CanopyRuntimeDescriptor | null> {
  const { descriptor, supervisor } = trusted.launch.ports;
  const state = await classifyCanopyDescriptor({
    source: descriptor,
    supervisor,
    protocolVersions: [],
    signal,
  });
  return state.kind === 'absent' || state.kind === 'stale'
    ? null
    : state.descriptor;
}

export async function isRecordedDaemonReplaced(
  signal: AbortSignal,
): Promise<boolean> {
  const trusted = peekElectronDaemonHost();
  if (!trusted?.owner.hasSpawned()) return false;
  try {
    if (await trusted.owner.isSpawnedDaemon(signal)) return false;
    return (await publishedDaemon(trusted, signal)) !== null;
  } catch {
    return true;
  }
}

const HELD_ELSEWHERE_TIMEOUT_MS = 2_000;

export async function isDaemonHeldElsewhere(): Promise<boolean> {
  const trusted = peekElectronDaemonHost();
  if (!trusted) return false;
  const signal = AbortSignal.timeout(HELD_ELSEWHERE_TIMEOUT_MS);
  try {
    const service = await publishedDaemon(trusted, signal);
    if (!service) return false;
    if (ownerRefusalFor(service)) return true;
    if (await trusted.owner.isSpawnedDaemon(signal)) return false;
    const current = await publishedDaemon(trusted, signal);
    return current !== null && isSameService(current, service);
  } catch {
    return false;
  }
}

export async function getDaemonPipelineOwnerClient(): Promise<ElectronDaemonOwnerClient> {
  return (await getDaemonOwnerSession()).client;
}

export async function replaceDaemonOwnerConnection(
  stale: OperationLedgerTransport,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const current = (await getDaemonOwnerSession()).client;
  if (!signal.aborted && current === stale) await current.close();
}

export async function getDaemonOwnerSession(
  options?: ElectronDaemonGetOptions,
): Promise<ElectronDaemonSession<ElectronDaemonOwnerClient>> {
  const { authorityId } = await getElectronDaemonHost();
  const session = await ownerService().get(
    {
      principalId: 'electron-main',
      clientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
      authorityId,
      interfaceKind: 'desktop',
      grants: [
        WORKER_PIPELINE_GRANTS.host,
        MANAGED_DELEGATION_GRANTS.host,
        WORKER_AGENT_GRANTS.host,
        CORE_AGENT_CLAUDE_WORKER_GRANTS.host,
        WORKER_AGENT_GRANTS.execute,
        SESSION_EVENTS_OWNER,
        MUTATION_FENCE_GRANTS.publish,
        WORKTREE_RECOVERY_JOURNAL_GRANTS.write,
        OPERATION_LEDGER_GRANTS.owner,
        BOT_GRANTS.read,
        BOT_GRANTS.write,
        BOT_GRANTS.placementWrite,
        BOT_GRANTS.monitorsWrite,
        BOT_GRANTS.sharedUpdatesRead,
        BOT_GRANTS.sharedUpdatesWrite,
        BOT_GRANTS.workWrite,
        BOT_GRANTS.decisionsRead,
        BOT_GRANTS.decisionsWrite,
        BOT_GRANTS.decisionsAnswer,
        MEMORY_GRANTS.learn,
        CORE_HOOK_QUEUE_GRANTS.owner,
        WORKER_CATALOG_GRANTS.read,
        WORKER_CATALOG_GRANTS.write,
        CORE_AGENT_SIGN_IN_HOST_GRANT,
        WORKER_AGENT_GRANTS.auth,
      ],
    },
    owner.signal,
    options,
  );
  if (handingOff(session.client.identity)) {
    await session.close();
    throw ownerUnavailable();
  }
  observeCustody(session);
  const warn = (error: unknown): void => {
    const payload =
      error instanceof CanopyClientError ? error.payload : undefined;
    logMainProcessWarn('[agent-owner] The helper owner channel did not open', {
      error: error instanceof Error ? error.name : 'unknown',
      ...(payload ? { kind: payload.kind, code: payload.code ?? null } : {}),
    });
  };
  void ensureDaemonAgentOwnerSettlement().catch(warn);
  if (isAgentDaemonHostingRequired())
    void import('./daemon-agent-session-events')
      .then(({ subscribeDaemonSessionEvents }) => {
        if (owner.signal.aborted) return;
        return subscribeDaemonSessionEvents(
          session.client,
          owner.signal,
          runsOnAnotherLogin,
        );
      })
      .catch(warn);
  return session;
}

export function daemonOwnerLifetime(): AbortSignal {
  return owner.signal;
}

export async function disposeDaemonPipelineOwner(): Promise<void> {
  disposed = true;
  stopWaitingForSwitch?.();
  stopWatchingCustody?.();
  custodyClient = undefined;
  ownerSession = undefined;
  noteDaemonCustody();
  owner.abort();
  releaseAllLeases();
  releaseAllWakeLocks();
  releaseAllClaudeWorkerApprovals();
  releaseAllAgentSecrets();
  turnCredentialIssuer?.releaseAll();
  const current = service;
  service = undefined;
  await current?.dispose();
}

export const DAEMON_AGENT_HELPER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;
const MESSAGE_MAX = 1_024;
const DAEMON_AGENT_WAKE_LOCK_PREFIX = 'daemon-agent:';
const WAKE_LOCK_HOLDERS_MAX = 256;
const MODEL_ROUTING_IN_FLIGHT_MAX = 32;
const MODEL_ROUTING_REDACTED_ERROR =
  'The desktop could not resolve model routing for this turn.';

interface Subscription {
  readonly client: ElectronDaemonOwnerClient;
  stream?: CanopyClientStreamHandle<WorkerAgentHostRequestsItem, object>;
  detach?: () => void;
}

let subscription: Subscription | null = null;
let opening: Promise<void> | undefined;
let retries = 0;
let ports: ReturnType<typeof createDesktopStructuredHelperPorts> | undefined;
const inFlight = new Map<string, AbortController>();
const leases = new Map<string, HelperRouteLease>();
const wakeLocks = new Map<string, { applied: boolean; pending: Set<string> }>();
let wakeLockServiceLoader: Promise<() => WakeLockService> | undefined;
let wakeLockServiceGetter: (() => WakeLockService) | undefined;
let modelRoutingInFlight = 0;
type ClaudeWorkerApprovals = typeof ClaudeWorkerApprovalsModule;
let claudeWorkerApprovalsLoaded: ClaudeWorkerApprovals | undefined;
let turnCredentialIssuer: DaemonTurnCredentialIssuer | undefined;
let mcpLeases: DaemonTurnMcpLeases | undefined;

async function holdChatTurn(
  binding: NativeTurnBinding,
  signal: AbortSignal,
): Promise<() => void> {
  const key = turnChatSessionKey(binding.scope);
  const { chatAccountChoiceSettled } =
    await import('./daemon-turn-route-lease');
  await chatAccountChoiceSettled(binding, signal);
  return holdDaemonChatTurn(key);
}

function turnCredentials(): DaemonTurnCredentialIssuer {
  turnCredentialIssuer ??= createDaemonTurnCredentialIssuer({
    claudeRouting: async (projectId) =>
      (
        await import('../agent-runs/turn-launch-routing')
      ).nativeClaudeTurnRouting(projectId),
    claudeFolder: async (workspaceId) =>
      workspaceId === PIPELINE_EDITOR_PROJECT_ID
        ? undefined
        : claudeFolderOf(workspaceId),
    promptSuggestions: async () => {
      if (!workerAdmitsPromptSuggestions(advertisedRevision(subscription)))
        return false;
      const { readPromptSuggestionsEnabled } =
        await import('@canopy/core-runtime/node/agent/session');
      return readPromptSuggestionsEnabled();
    },
    testProfile: async (provider) => {
      const mock = await import('@canopy/execution-engine/node/e2e-mock-env');
      if (provider === 'claude') {
        const env = mock.resolveAnthropicMockEnvOverride();
        return env ? { env } : undefined;
      }
      return mock.resolveCodexMockAppServerOverride() ? {} : undefined;
    },
    nativeAuthenticated: async (provider) => {
      const { isProviderNativelyAuthenticatedForRouting } =
        await import('../auth/provider-auth-state');
      return isProviderNativelyAuthenticatedForRouting(
        provider,
        'daemon-turn-credential',
      );
    },
    userSuppliedCredential: async (provider, workspaceId) => {
      const { hasUserSuppliedProviderCredential } =
        await import('../agents/user-supplied-credential');
      return hasUserSuppliedProviderCredential(provider, workspaceId);
    },
    signInTokenInApp: async (provider, workspaceId) =>
      provider === 'claude' && holdsSignInTokenInApp(workspaceId),
    codexKey: async (scope) =>
      (await import('./codex-own-key')).codexKeyOfChat(
        scope,
        servesCodexKeys(),
      ),
    leaseCodexKey: async (key, signal) => {
      const [{ leaseCodexKey }, { getCodexGatewayProxyService }] =
        await Promise.all([
          import('./codex-own-key'),
          import('../agents/codex-gateway-proxy-service'),
        ]);
      return leaseCodexKey(key, getCodexGatewayProxyService(), signal);
    },
    namesCodexKeyRefusals: servesCodexKeys,
    holdTurn: holdChatTurn,
    attestedTurn: (binding) => {
      if (!isDelegateAttemptRef(binding.attemptRef))
        markDaemonTurnRoute(binding);
    },
    servesBilling: () =>
      advertisedRevision(subscription) >=
      WORKER_AGENT_HOST_REQUEST_TURN_BILLING_REVISION,
    codexProxyWindow: async (model, connectionId) => {
      if (
        advertisedRevision(subscription) <
        WORKER_AGENT_HOST_REQUEST_CODEX_PROXY_WINDOW_REVISION
      )
        return undefined;
      const [
        { accountProxyConnectionRouting, getAccountProxyConnectionEpoch },
        { readCodexProxyWindow },
      ] = await Promise.all([
        import('../account-proxy/service'),
        import('../model-routing/codex-account-models'),
      ]);
      const epoch = getAccountProxyConnectionEpoch();
      if ((await accountProxyConnectionRouting('codex'))?.id !== connectionId)
        return undefined;
      const limit = await readCodexProxyWindow(model);
      return epoch === getAccountProxyConnectionEpoch() ? limit : undefined;
    },
    limitIsOfAnotherLogin: (workspaceId) =>
      runsOnAnotherLogin('claude', workspaceId),
    quotaReached: async (provider) => {
      const { isProviderQuotaReached } =
        await import('../agents/ai-credits-quota-state');
      return isProviderQuotaReached(provider);
    },
    workOwner: async (scope, executionContext) => {
      const { chatTurnWorkOwner } = await import('./daemon-turn-route-lease');
      return chatTurnWorkOwner(scope, executionContext);
    },
    routing: createTurnRouting(
      (
        request,
        binding,
        signal,
        chat,
      ): Promise<AiCreditsRoutingOverride | null> =>
        runModelRoutingProbe(
          request,
          binding.provider,
          signal,
          turnChatSessionKey(binding.scope),
          chat,
        ),
    ),
    leaseOwnKey: async ({ scope }, signal) => {
      const [
        { leaseOwnClaudeKey },
        { leaseCloudClaude },
        { getEnhancedEnv },
        { getCodexGatewayProxyService },
      ] = await Promise.all([
        import('./daemon-own-key-lease'),
        import('./daemon-cloud-payer'),
        import('../pipelines/config-paths'),
        import('../agents/codex-gateway-proxy-service'),
      ]);
      const environment = (): Record<string, string | undefined> =>
        getEnhancedEnv({
          environment: { runtime: 'agent', workspaceId: scope.workspaceId },
        });
      const broker = getCodexGatewayProxyService();
      if (await servesCloudClaude(scope.workspaceId, scope.worktreeId))
        return leaseCloudClaude(environment, broker, signal);
      return leaseOwnClaudeKey(environment, broker, signal);
    },
    leaseSignInToken: async ({ scope }, signal) => {
      if (!(await servesOwnCredentials())) return null;
      const [
        { leaseClaudeSignInToken },
        { getEnhancedEnv },
        { getCodexGatewayProxyService },
      ] = await Promise.all([
        import('./daemon-own-key-lease'),
        import('../pipelines/config-paths'),
        import('../agents/codex-gateway-proxy-service'),
      ]);
      return leaseClaudeSignInToken(
        () =>
          getEnhancedEnv({
            environment: { runtime: 'agent', workspaceId: scope.workspaceId },
          }),
        getCodexGatewayProxyService(),
        signal,
      );
    },
    leaseOpenCode: async (binding, model, workOwner, signal) => {
      const { leaseOpenCodeTurnRoute } =
        await import('./daemon-opencode-route-lease');
      return leaseOpenCodeTurnRoute(binding, model, workOwner, signal);
    },
    pinnedRefusal: async (binding, model, chat, connectionId) => {
      const { pinnedConnectionRefusal } =
        await import('./daemon-turn-pinned-connection');
      return pinnedConnectionRefusal(binding, model, chat, connectionId);
    },
    leaseRoute: async (binding, model, signal, chat) => {
      if (model === undefined)
        throw new Error('A routed turn names the model it runs on.');
      const { chatAccountChoice, leaseChatTurnRoute } =
        await import('./daemon-turn-route-lease');
      const chosenBy = (await chatAccountChoice(binding))?.key;
      try {
        return await leaseChatTurnRoute(binding, model, chat, signal, chosenBy);
      } catch (error) {
        const cause: unknown =
          error instanceof Error && 'cause' in error ? error.cause : undefined;
        logMainProcessWarn('[agent-owner] Turn route lease failed', {
          error: cause instanceof Error ? cause.name : 'refused',
        });
        throw error;
      }
    },
  });
  return turnCredentialIssuer;
}

const TURN_BILLING_READ_MS = 5_000;
const OWNER_CONNECTION_WAIT_MS = 10_000;

export class DaemonOwnerNotConnectedError extends Error {
  override readonly name = 'DaemonOwnerNotConnectedError';
}

function knowsWhetherOwnKeyIsServed(): boolean {
  if (subscription?.stream) return true;
  const client = custodyClient;
  return (
    client !== undefined &&
    !client.signal.aborted &&
    (daemonAnswersForItself(client) ||
      hostRequestsRevision(client) <
        WORKER_AGENT_HOST_REQUEST_TURN_BILLING_REVISION)
  );
}

async function ownerConnected(until: AbortSignal): Promise<void> {
  const tooLong = new AbortController();
  const timer = setTimeout(
    () => tooLong.abort(new DaemonOwnerNotConnectedError()),
    OWNER_CONNECTION_WAIT_MS,
  );
  const limit = AbortSignal.any([until, tooLong.signal]);
  try {
    while (!knowsWhetherOwnKeyIsServed()) {
      await untilAborted(
        ensureDaemonAgentOwnerSettlement().catch(() => undefined),
        limit,
      );
      if (knowsWhetherOwnKeyIsServed()) return;
      await untilAborted(
        new Promise<void>((resolve) => {
          setTimeout(resolve, RETRY_DELAY_MS);
        }),
        limit,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

async function servesOwnClaudeKey(
  workspaceId: string,
  until?: AbortSignal,
): Promise<boolean> {
  const [{ readOwnClaudeKey }, { getEnhancedEnv }] = await Promise.all([
    import('./daemon-own-key-lease'),
    import('../pipelines/config-paths'),
  ]);
  const key = readOwnClaudeKey(
    getEnhancedEnv({ environment: { runtime: 'agent', workspaceId } }),
  );
  if (key === null) return false;
  if (until) await ownerConnected(until);
  return (
    advertisedRevision(subscription) >=
    WORKER_AGENT_HOST_REQUEST_TURN_BILLING_REVISION
  );
}

async function servesCloudClaude(
  workspaceId: string,
  worktreeId?: string,
  until?: AbortSignal,
): Promise<boolean> {
  const [
    { claudeSettingsChangeCloud, readCloudClaude },
    { getEnhancedEnv },
    { resolveWorktreeCwd },
  ] = await Promise.all([
    import('./daemon-cloud-payer'),
    import('../pipelines/config-paths'),
    import('../lib/resolve-worktree'),
  ]);
  const env = getEnhancedEnv({
    environment: { runtime: 'agent', workspaceId },
  });
  if (readCloudClaude(env) === null) return false;
  if (until) await ownerConnected(until);
  return (
    advertisedRevision(subscription) >=
      WORKER_AGENT_HOST_REQUEST_CLOUD_PAYERS_REVISION &&
    !(await claudeSettingsChangeCloud(
      env,
      worktreeId === undefined
        ? undefined
        : resolveWorktreeCwd(workspaceId, worktreeId),
    ))
  );
}

async function holdsSignInTokenInApp(workspaceId: string): Promise<boolean> {
  const [{ holdsClaudeSignInToken }, { getEnhancedEnv }] = await Promise.all([
    import('../agents/user-supplied-credential'),
    import('../pipelines/config-paths'),
  ]);
  return holdsClaudeSignInToken(
    getEnhancedEnv({ environment: { runtime: 'agent', workspaceId } }),
  );
}

async function servesOwnCredentials(until?: AbortSignal): Promise<boolean> {
  if (until) await ownerConnected(until);
  return (
    advertisedRevision(subscription) >=
    WORKER_AGENT_HOST_REQUEST_OWN_CREDENTIALS_REVISION
  );
}

async function servesClaudeSignInToken(
  workspaceId: string,
  until?: AbortSignal,
): Promise<boolean> {
  const [{ readClaudeSignInToken }, { getEnhancedEnv }] = await Promise.all([
    import('./daemon-own-key-lease'),
    import('../pipelines/config-paths'),
  ]);
  const token = readClaudeSignInToken(
    getEnhancedEnv({ environment: { runtime: 'agent', workspaceId } }),
  );
  return token !== null && (await servesOwnCredentials(until));
}

export async function lendsClaudeCredential(
  workspaceId: string,
): Promise<boolean> {
  return (
    (await servesOwnClaudeKey(workspaceId)) ||
    (await servesCloudClaude(workspaceId)) ||
    (await servesClaudeSignInToken(workspaceId))
  );
}

function servesCodexKeys(): boolean {
  return (
    advertisedRevision(subscription) >=
    WORKER_AGENT_HOST_REQUEST_CODEX_OWN_KEY_REVISION
  );
}

async function codexKeyIsServed(
  scope: WorkerAgentTurnCredentialBinding['scope'],
  owner: WorkOwner | undefined,
  until?: AbortSignal,
): Promise<boolean | undefined> {
  const { codexKeyOfChat } = await import('./codex-own-key');
  if (until) await ownerConnected(until);
  const serves = servesCodexKeys();
  const key = await codexKeyOfChat(scope, serves).catch((error: unknown) => {
    if (serves) throw error;
    return undefined;
  });
  const kind = key?.read.kind ?? 'unserved';
  if (kind === 'none') return undefined;
  if (kind === 'unserved') return false;
  const { chatTurnWorkOwner } = await import('./daemon-turn-route-lease');
  const paysFor = owner ?? (await chatTurnWorkOwner(scope, undefined)).owner;
  if (paysFor?.kind !== 'personal') return false;
  return kind === 'key' || undefined;
}

async function codexSignInPays(until?: AbortSignal): Promise<boolean> {
  if (!(await servesOwnCredentials(until))) return false;
  const { isProviderNativelyAuthenticatedForRouting } =
    await import('../auth/provider-auth-state');
  return isProviderNativelyAuthenticatedForRouting('codex', 'turn-billing');
}

export type UnservedTurnBilling =
  | 'own_key'
  | 'app_token'
  | 'billed_route'
  | 'credits_cannot_pay'
  | 'app_folder';

const isPlainFolder = (folder: string): boolean =>
  isAbsolute(folder) &&
  normalize(folder) === folder &&
  folder === folder.trim();

async function runsOnAnotherLogin(
  provider: 'claude' | 'codex',
  workspaceId: string,
): Promise<boolean> {
  const { limitIsOfAnotherLogin } =
    await import('../agents/claude-limit-login');
  return limitIsOfAnotherLogin(provider, workspaceId);
}

export async function claudeFolderOf(
  workspaceId: string,
): Promise<ClaudeFolderPlace | undefined> {
  const { resolveAnthropicMockEnvOverride } =
    await import('@canopy/execution-engine/node/e2e-mock-env');
  if (resolveAnthropicMockEnvOverride()) return undefined;
  const [{ usesOtherClaudeFolder }, { getEnhancedEnv }] = await Promise.all([
    import('../agents/claude-shell-login'),
    import('../pipelines/config-paths'),
  ]);
  const env = getEnhancedEnv({
    environment: { runtime: 'agent', workspaceId },
  });
  const { claudePlaceName, movedClaudeHome } =
    await import('@canopy/core-platform/claude-place');
  const home = movedClaudeHome(env);
  if (home === undefined && !usesOtherClaudeFolder(env)) return undefined;
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() && env.CLAUDE_CONFIG_DIR;
  const path = claudePlaceName({
    ...(home !== undefined && { home }),
    ...(configDir && { configDir }),
  });
  const { isCoworkWorkspace } = await import('../lib/workspace-registry');
  const followedSince = isCoworkWorkspace(workspaceId)
    ? WORKER_AGENT_HOST_REQUEST_COWORK_CLAUDE_FOLDER_REVISION
    : home === undefined
      ? WORKER_AGENT_HOST_REQUEST_CLAUDE_FOLDER_REVISION
      : WORKER_AGENT_HOST_REQUEST_SETTINGS_VARIABLES_REVISION;
  if (path === undefined || advertisedRevision(subscription) < followedSince)
    return { followed: false };
  return {
    path,
    followed:
      [home, configDir].every((each) => !each || isPlainFolder(each)) &&
      workspaceId !== PIPELINE_EDITOR_PROJECT_ID,
  };
}

export const givesCodexSettingsVariables = (): boolean =>
  advertisedRevision(subscription) >=
  WORKER_AGENT_HOST_REQUEST_SETTINGS_VARIABLES_REVISION;

export async function unservedTurnBilling(
  ...turn: Parameters<typeof unpaidTurnBilling>
): Promise<UnservedTurnBilling | undefined> {
  const [provider, { projectId }] = turn;
  const unpaid = await unpaidTurnBilling(...turn);
  if (unpaid !== undefined || provider !== 'claude') return unpaid;
  return (await claudeFolderOf(projectId))?.followed === false
    ? 'app_folder'
    : undefined;
}

async function recordedBotOwner(chat: BotChatTarget): Promise<WorkOwner> {
  const { botChatOwner } = await import('../bots/bot-chat-owner');
  return botChatOwner(chat);
}

async function unpaidTurnBilling(
  provider: 'claude' | 'codex',
  chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly aiCreditsRouting?: unknown;
    readonly subscriptionBillingOverride?: boolean;
    readonly ownSignInOnly?: boolean;
    readonly workOwner?: WorkOwner;
  },
  model: string,
  until?: AbortSignal,
): Promise<UnservedTurnBilling | undefined> {
  const { projectId: workspaceId, worktreeId, chatId } = chat;
  const [
    { hasUserSuppliedProviderCredential },
    { modelPaidFor },
    { hasLostGatewayRoute, needsGatewayRoute },
  ] = await Promise.all([
    import('../agents/user-supplied-credential'),
    import('./agent-chat-route'),
    import('@canopy/execution-engine/lib/gateway-model-availability'),
  ]);
  const choice = chatTurnBillingChoice(chat, Date.now());
  if (choice === undefined) return 'billed_route';
  const chosen = choice.kind !== 'default';
  const creditsChoiceHolds = async (): Promise<boolean> => {
    const { effectiveTabAiCreditsRouting } =
      await import('../agents/effective-ai-credits-routing');
    const routing = chat.aiCreditsRouting as AiCreditsRoutingState | undefined;
    return effectiveTabAiCreditsRouting(routing, provider) !== undefined;
  };
  const ownKey = hasUserSuppliedProviderCredential(provider, workspaceId);
  const appToken =
    provider === 'claude' &&
    !ownKey &&
    (await holdsSignInTokenInApp(workspaceId).catch(() => {
      logMainProcessWarn(
        "[agent-owner] Could not read the agents' environment, so its sign-in token counts as set",
      );
      return true;
    }));
  const limit = until ?? AbortSignal.timeout(TURN_BILLING_READ_MS);
  const paidModel = await untilAborted(
    modelPaidFor(model, workspaceId),
    limit,
  ).catch((error: unknown) => {
    if (appToken) return undefined;
    throw error;
  });
  if (paidModel === undefined) return 'app_token';
  const onlyCoreDaemonMayList = hasLostGatewayRoute(paidModel);
  const gatewayModel = needsGatewayRoute(paidModel) && !onlyCoreDaemonMayList;
  if (
    provider === 'claude' &&
    !ownKey &&
    !appToken &&
    !gatewayModel &&
    !chosen &&
    !chat.ownSignInOnly
  )
    return undefined;
  const workOwner =
    chat.workOwner ??
    (isBotProjectId(workspaceId)
      ? await untilAborted(recordedBotOwner(chat), limit)
      : undefined);
  const id = randomUUID();
  const reading = untilAborted(
    runModelRoutingProbe(
      {
        kind: 'owner.model.routing',
        provider,
        turnRunId: id,
        routeSessionId: id,
        workspaceId,
        worktreeId,
        model: paidModel,
        ...(workOwner && { workOwner }),
      },
      provider,
      limit,
      buildChatSessionKey(workspaceId, worktreeId, chatId),
      {
        chatRouting: WorkerAgentTurnChatRoutingSchema.safeParse(
          chat.aiCreditsRouting,
        ).data,
        subscriptionBillingOverride: chat.subscriptionBillingOverride,
        ignoresUsageLimit: await runsOnAnotherLogin(provider, workspaceId),
      },
    ),
    limit,
  );
  const routed = appToken
    ? await reading.catch(() => 'unread' as const)
    : await reading;
  if (routed === 'unread') return 'app_token';
  const route = mainRoute(
    routed && {
      accountProxyRouted: routed.accountProxyRouted === true,
      modelGatewayRouted: routed.modelGatewayRouted === true,
    },
    provider === 'claude' && ownKey,
  );
  const creditsWouldPay = route === 'aiCredits' || route === 'modelGateway';
  if (!onlyCoreDaemonMayList && !creditsWouldPay) {
    if (choice.kind === 'ai_credits' && (await creditsChoiceHolds()))
      return 'credits_cannot_pay';
    if (gatewayModel) return 'billed_route';
  }
  if (route === 'apiKey')
    return (await servesOwnClaudeKey(workspaceId, until)) ||
      (await servesCloudClaude(workspaceId, worktreeId, until))
      ? undefined
      : 'own_key';
  if (provider === 'codex' && ownKey && route === 'native') {
    const served = await codexKeyIsServed(
      { workspaceId, worktreeId, chatId },
      workOwner,
      until,
    );
    if (
      served === false ||
      (served === undefined && !(await codexSignInPays(until)))
    )
      return 'own_key';
  }
  if (
    appToken &&
    route === 'native' &&
    !(await servesClaudeSignInToken(workspaceId, until).catch(() => false))
  )
    return 'app_token';
  if (chat.ownSignInOnly && route !== 'native') return 'billed_route';
  if (!chosen && !gatewayModel && (provider === 'claude' || route === 'native'))
    return undefined;
  if (onlyCoreDaemonMayList) return undefined;
  if (until) await ownerConnected(until);
  const onGateway = gatewayModel || route === 'modelGateway';
  return advertisedRevision(subscription) >=
    (onGateway
      ? WORKER_AGENT_HOST_REQUEST_TURN_MODEL_GATEWAY_REVISION
      : WORKER_AGENT_HOST_REQUEST_TURN_BILLING_REVISION)
    ? undefined
    : 'billed_route';
}

const ROUTE_PAYERS: Readonly<
  Record<WorkerAgentTurnCredentialRoute, CoreChatTurnBillingSource>
> = {
  native: 'subscription',
  apiKey: 'subscription',
  aiCredits: 'ai_credits',
  accountProxy: 'account_proxy',
  modelGateway: 'model_gateway',
};

export async function chatTurnPayer(
  provider: 'claude' | 'codex',
  model: string,
  chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly executionContext?: string;
    readonly chatRouting?: WorkerAgentTurnChatRouting;
    readonly subscriptionBillingOverride?: boolean;
  },
): Promise<CoreChatTurnBillingSource> {
  const { projectId: workspaceId, worktreeId, chatId } = chat;
  const limit = AbortSignal.timeout(TURN_BILLING_READ_MS);
  const read = async (): Promise<CoreChatTurnBillingSource> => {
    const [
      { hasUserSuppliedProviderCredential },
      { chatTurnWorkOwner },
      { modelPaidFor },
    ] = await Promise.all([
      import('../agents/user-supplied-credential'),
      import('./daemon-turn-route-lease'),
      import('./agent-chat-route'),
    ]);
    const { owner } = await chatTurnWorkOwner(
      { workspaceId, worktreeId, chatId },
      chat.executionContext,
    );
    const id = randomUUID();
    const routed = await runModelRoutingProbe(
      {
        kind: 'owner.model.routing',
        provider,
        turnRunId: id,
        routeSessionId: id,
        workspaceId,
        worktreeId,
        model: await modelPaidFor(model, workspaceId),
        ...(owner && { workOwner: owner }),
      },
      provider,
      limit,
      buildChatSessionKey(workspaceId, worktreeId, chatId),
      {
        ...chat,
        ignoresUsageLimit: await runsOnAnotherLogin(provider, workspaceId),
      },
    );
    return ROUTE_PAYERS[
      mainRoute(
        routed && {
          accountProxyRouted: routed.accountProxyRouted === true,
          modelGatewayRouted: routed.modelGatewayRouted === true,
        },
        hasUserSuppliedProviderCredential(provider, workspaceId),
      )
    ];
  };
  return untilAborted(read(), limit);
}

async function claudeWorkerApprovals(): Promise<ClaudeWorkerApprovals> {
  claudeWorkerApprovalsLoaded ??=
    await import('./daemon-claude-worker-approvals');
  return claudeWorkerApprovalsLoaded;
}

function releaseAllClaudeWorkerApprovals(): void {
  claudeWorkerApprovalsLoaded?.disposeDaemonClaudeWorkerApprovals();
}

async function loadWakeLockService(): Promise<WakeLockService> {
  if (wakeLockServiceGetter) return wakeLockServiceGetter();
  const getter = await (wakeLockServiceLoader ??=
    import('../power/wake-lock-service').then(
      (loaded) => {
        wakeLockServiceGetter = loaded.getWakeLockService;
        return loaded.getWakeLockService;
      },
      (error: unknown) => {
        wakeLockServiceLoader = undefined;
        throw error;
      },
    ));
  return getter();
}

function helperPorts(): ReturnType<typeof createDesktopStructuredHelperPorts> {
  ports ??= createDesktopStructuredHelperPorts();
  return ports;
}

async function turnMcpLeases(): Promise<DaemonTurnMcpLeases> {
  const [{ DaemonTurnMcpLeases: Leases }, proxy, codex] = await Promise.all([
    import('./daemon-turn-mcp-servers'),
    import('../mcp/http-proxy-service'),
    import('../codex/runtime-service'),
  ]);
  mcpLeases ??= new Leases({
    proxy: proxy.getMcpHttpProxyService,
    broker: codex.getCodexRuntimeService,
  });
  return mcpLeases;
}

export async function withTurnMcpCheck<Result>(
  check: (
    leaseId: string,
    leases: () => DaemonTurnMcpLeases,
  ) => Promise<Result>,
): Promise<Result> {
  const leases = await turnMcpLeases();
  const leaseId = randomUUID();
  try {
    return await check(leaseId, () => leases);
  } finally {
    leases.release(leaseId);
  }
}

function releaseAllLeases(): void {
  for (const lease of leases.values()) lease.release();
  leases.clear();
}

let agentSecretsModule: typeof DaemonAgentSecrets | undefined;

async function agentSecrets(): Promise<typeof DaemonAgentSecrets> {
  return (agentSecretsModule ??= await import('./daemon-agent-secrets'));
}

function releaseAllAgentSecrets(): void {
  agentSecretsModule?.releaseDaemonAmbientSecrets();
}

function releaseAllWakeLocks(): void {
  if (wakeLocks.size === 0) return;
  const keys = [...wakeLocks.keys()];
  wakeLocks.clear();
  const wakeLockService = wakeLockServiceGetter?.();
  if (!wakeLockService) return;
  for (const key of keys) wakeLockService.release(key);
}

const LOGGED_MESSAGE_MAX = 500;
const LONG_ID = /(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{32,}/g;
const FROM_FIRST_PATH = /(?:<user-home>|[^\s'"`()]*[\\/])[\s\S]*$/;

function logUncheckedCapabilities(error: unknown): void {
  logMainProcessWarn('[agent-owner] Skills and plugins were not checked', {
    error: error instanceof Error ? error.name : 'unknown',
    ...(error instanceof Error && {
      message: redactSecrets(error.message)
        .replace(FROM_FIRST_PATH, '<path>')
        .replace(LONG_ID, '<long-id>')
        .slice(0, LOGGED_MESSAGE_MAX),
    }),
  });
}

function refusal(error: unknown, revision: number): WorkerAgentHostResult {
  const message =
    error instanceof Error && error.message.trim() !== ''
      ? error.message
      : WORKER_AGENT_HOST_REQUEST_UNANSWERED;
  const reason = turnCredentialRefusalReason(error);
  const knownFrom =
    reason === 'app_token'
      ? WORKER_AGENT_HOST_REQUEST_APP_TOKEN_REVISION
      : WORKER_AGENT_HOST_REQUEST_TURN_BILLING_REVISION;
  return {
    status: 'failure',
    message: message.slice(0, MESSAGE_MAX),
    ...(reason && revision >= knownFrom && { reason }),
  };
}

export async function ensureDaemonAgentOwnerSettlement(
  daemonHostsAgents: () => boolean = isAgentDaemonHostingRequired,
  options: { readonly forHelper?: true } = {},
): Promise<void> {
  await settleDaemonAgentOwner(daemonHostsAgents);
  if (
    options.forHelper &&
    !subscription?.stream &&
    custodyClient &&
    daemonAnswersForItself(custodyClient)
  )
    throw new DaemonSelfCustodyHelperError();
}

function settleDaemonAgentOwner(
  daemonHostsAgents: () => boolean,
): Promise<void> {
  const lifetime = daemonOwnerLifetime();
  if (lifetime.aborted || !daemonHostsAgents()) return Promise.resolve();
  if (DAEMON_AGENT_HELPER_PLATFORMS[hostPlatformOperatingSystem()] !== true)
    return Promise.resolve();
  if (subscription?.stream) return Promise.resolve();
  opening ??= open(lifetime).finally(() => {
    opening = undefined;
  });
  return opening;
}

function advertisedRevision(current: Subscription | null): number {
  return (
    current?.client.manifest.schemaRevisions?.get(
      'worker.agent.hostRequests',
    ) ?? 1
  );
}

async function open(lifetime: AbortSignal): Promise<void> {
  const client = await getDaemonPipelineOwnerClient();
  if (lifetime.aborted) return;
  if (daemonAnswersForItself(client)) return;
  const opened: Subscription = { client };
  subscription = opened;
  try {
    opened.stream = await client.openStream(
      'worker.agent.hostRequests',
      hostRequestsOpenParams(advertisedRevision(opened)),
      {
        onFrame: (frame) => {
          if (subscription !== opened) return;
          if (frame.kind === 'end') closed(opened);
          else receive(opened.client, frame.item);
        },
      },
    );
  } catch (error) {
    if (subscription === opened) subscription = null;
    throw error;
  }
  if (subscription !== opened) {
    opened.stream.close();
    return;
  }
  retries = 0;
  void import('./daemon-chat-main-hosted-peer')
    .then(({ mainHostedDaemonConnected }) => mainHostedDaemonConnected())
    .catch((error: unknown) =>
      logMainProcessWarn('[agent-owner] Waiting messages were not read', {
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );
  daemonChatTurnsKnown();
  const stop = (): void => closed(opened);
  client.signal.addEventListener('abort', stop, { once: true });
  lifetime.addEventListener('abort', stop, { once: true });
  opened.detach = (): void => {
    client.signal.removeEventListener('abort', stop);
    lifetime.removeEventListener('abort', stop);
  };
  if (client.signal.aborted || lifetime.aborted) stop();
}

function hostRequestsOpenParams(revision: number): {
  proxyFreeHelperRoutes?: true;
  claudeWorkerToolApprovals?: true;
  turnCredentialAttestations?: true;
  modelDefaults?: true;
  claudeTerminalHooks?: true;
  voicePairing?: true;
  promptSuggestions?: true;
  botOriginOffers?: true;
  scheduleOffers?: true;
  inputHistory?: true;
  modelDefaultsAnyProvider?: true;
  turnBilling?: true;
  commentNotices?: true;
  interfaceRequests?: true;
  turnCapabilities?: true;
  appTools?: true;
  voiceRoutes?: true;
  voiceCreditsUntilReset?: true;
  botTools?: true;
  editorTools?: true;
  turnModelGateways?: true;
  turnMcpServers?: true;
  coworkMcpServers?: true;
  coworkCopilot?: true;
  agentSecrets?: true;
  codexSecretsRevision?: number;
  visualRenders?: true;
  autoDeleteTool?: true;
  baseBranchTool?: true;
  delegatePayers?: true;
  delegateItems?: true;
  botAgents?: true;
  turnShellVariables?: true;
  openCodeSignIn?: true;
  copilotSignIn?: true;
  cursorFeedback?: true;
  copilotTurns?: true;
  unrecordedStarters?: true;
  billedHelperRoutes?: true;
} {
  return {
    ...(revision >= 2 ? { proxyFreeHelperRoutes: true } : {}),
    ...(revision >= 3 ? { claudeWorkerToolApprovals: true } : {}),
    ...(revision >= 4 ? { turnCredentialAttestations: true } : {}),
    ...(revision >= 5 ? { modelDefaults: true } : {}),
    ...(revision >= 6 ? { claudeTerminalHooks: true } : {}),
    ...(revision >= 7 ? { voicePairing: true } : {}),
    ...(workerAdmitsPromptSuggestions(revision)
      ? { promptSuggestions: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_ANY_PROVIDER_DEFAULTS_REVISION
      ? { modelDefaultsAnyProvider: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_BOT_ORIGINS_REVISION
      ? { botOriginOffers: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_SCHEDULE_OFFERS_REVISION
      ? { scheduleOffers: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_INPUT_HISTORY_REVISION
      ? { inputHistory: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_TURN_BILLING_REVISION
      ? { turnBilling: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_COMMENT_NOTICES_REVISION
      ? { commentNotices: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_INTERFACE_REVISION
      ? { interfaceRequests: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_TURN_CAPABILITIES_REVISION
      ? { turnCapabilities: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_APP_TOOLS_REVISION
      ? { appTools: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_VOICE_ROUTES_REVISION
      ? { voiceRoutes: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_VOICE_CREDITS_UNTIL_RESET_REVISION
      ? { voiceCreditsUntilReset: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_BOT_TOOLS_REVISION
      ? { botTools: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_EDITOR_TOOLS_REVISION
      ? { editorTools: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_TURN_MODEL_GATEWAY_REVISION
      ? { turnModelGateways: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_TURN_MCP_SERVERS_REVISION
      ? { turnMcpServers: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_AGENT_SECRETS_REVISION
      ? { agentSecrets: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_CODEX_SECRETS_REVISION
      ? {
          codexSecretsRevision:
            revision >= WORKER_AGENT_HOST_REQUEST_CODEX_AMBIENT_REVISION
              ? WORKER_AGENT_HOST_REQUEST_CODEX_AMBIENT_REVISION
              : revision >= WORKER_AGENT_HOST_REQUEST_ACP_SECRETS_REVISION
                ? WORKER_AGENT_HOST_REQUEST_ACP_SECRETS_REVISION
                : WORKER_AGENT_HOST_REQUEST_CODEX_SECRETS_REVISION,
        }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_DIRECT_TOOLS_REVISION
      ? { visualRenders: true, autoDeleteTool: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_BASE_BRANCH_TOOL_REVISION
      ? { baseBranchTool: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_DELEGATE_PAYERS_REVISION
      ? { delegatePayers: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_DELEGATE_ITEMS_REVISION
      ? { delegateItems: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_BOT_AGENTS_REVISION
      ? { botAgents: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_TURN_SHELL_VARIABLES_REVISION
      ? { turnShellVariables: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_COWORK_MCP_SERVERS_REVISION
      ? { coworkMcpServers: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_COWORK_COPILOT_REVISION
      ? { coworkCopilot: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_CURSOR_FEEDBACK_REVISION
      ? { cursorFeedback: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_OPENCODE_SIGN_IN_REVISION
      ? { openCodeSignIn: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_COPILOT_SIGN_IN_REVISION
      ? { copilotSignIn: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_COPILOT_TURNS_REVISION
      ? { copilotTurns: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_UNRECORDED_STARTERS_REVISION
      ? { unrecordedStarters: true }
      : {}),
    ...(revision >= WORKER_AGENT_HOST_REQUEST_BILLED_HELPERS_REVISION
      ? { billedHelperRoutes: true }
      : {}),
  };
}

function hostRequestsRevision({ manifest }: ElectronDaemonOwnerClient): number {
  return manifest.schemaRevisions?.get('worker.agent.hostRequests') ?? 1;
}

export async function coreDaemonLeavesOutPicks(): Promise<boolean> {
  try {
    return (
      hostRequestsRevision(await getDaemonPipelineOwnerClient()) >=
      WORKER_AGENT_HOST_REQUEST_UNREADY_PICKS_REVISION
    );
  } catch (error) {
    logMainProcessWarn(
      "[chat] Couldn't read whether core-daemon runs a schedule without what its chat is missing",
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    return false;
  }
}

function closed(ended: Subscription): void {
  if (subscription !== ended) return;
  subscription = null;
  ended.detach?.();
  ended.stream?.close();
  for (const work of inFlight.values()) work.abort();
  inFlight.clear();
  releaseAllLeases();
  releaseAllWakeLocks();
  releaseAllClaudeWorkerApprovals();
  mcpLeases?.releaseAll();
  releaseAllAgentSecrets();
  daemonChatTurnsUnknown();
  turnCredentialIssuer?.releaseAll();
  retryLater();
}

function retryLater(): void {
  if (daemonOwnerLifetime().aborted || retries >= RETRY_ATTEMPTS) return;
  retries += 1;
  setTimeout(() => {
    if (daemonOwnerLifetime().aborted || subscription) return;
    ensureDaemonAgentOwnerSettlement().catch(() => retryLater());
  }, RETRY_DELAY_MS).unref?.();
}

function receive(
  client: ElectronDaemonOwnerClient,
  item: WorkerAgentHostRequestsItem,
): void {
  if (isWorkerAgentHostWithdrawal(item)) {
    inFlight.get(item.requestId)?.abort();
    return;
  }
  if (inFlight.has(item.requestId)) return;
  const work = new AbortController();
  inFlight.set(item.requestId, work);
  void settle(client, item, work.signal)
    .catch((error: unknown) => {
      logMainProcessWarn('[agent-owner] A helper request was not answered', {
        kind: item.request.kind,
        error: error instanceof Error ? error.name : 'unknown',
      });
    })
    .finally(() => {
      if (inFlight.get(item.requestId) === work)
        inFlight.delete(item.requestId);
    });
}

async function runModelRoutingProbe(
  request: Extract<
    WorkerAgentHostRequest['request'],
    { kind: 'owner.model.routing' | 'owner.model.invocation' }
  >,
  harness: 'claude' | 'codex',
  signal: AbortSignal,
  chatSessionKey?: string,
  chat: {
    readonly chatRouting?: WorkerAgentTurnChatRouting;
    readonly subscriptionBillingOverride?: boolean;
    readonly ignoresUsageLimit?: boolean;
    readonly onModeCreditsUnavailable?: () => void;
  } = {},
): Promise<AiCreditsRoutingOverride | null> {
  await startupModelsLoaded(signal);
  if (modelRoutingInFlight >= MODEL_ROUTING_IN_FLIGHT_MAX) {
    throw new Error(MODEL_ROUTING_REDACTED_ERROR);
  }
  modelRoutingInFlight += 1;
  const scopedRouteSessionId = `daemon-agent-owner:${randomUUID()}`;
  try {
    const [
      { resolveAiCreditsRoutingOverride },
      { getCodexGatewayProxyService },
    ] = await Promise.all([
      import('../agents/ai-credits-routing'),
      import('../agents/codex-gateway-proxy-service'),
    ]);
    const routingOptions: ResolveAiCreditsRoutingOverrideOptions = {
      environmentRuntime: 'agent',
      checkpointProxyQuota: true,
      signal,
      workspaceId: request.workspaceId,
      worktreeId: request.worktreeId,
      ...(chatSessionKey !== undefined && {
        accountProxyParentSessionId: chatSessionKey,
      }),
      ...(chat.subscriptionBillingOverride === true && {
        subscriptionBillingOverride: true,
      }),
      ...(chat.ignoresUsageLimit === true && { ignoresUsageLimit: true }),
      ...(chat.onModeCreditsUnavailable && {
        onModeCreditsUnavailable: chat.onModeCreditsUnavailable,
      }),
    };
    if (request.workOwner !== undefined) {
      routingOptions.workOwner = request.workOwner;
    }
    try {
      return await resolveAiCreditsRoutingOverride(
        request.model,
        harness,
        chat.chatRouting,
        scopedRouteSessionId,
        routingOptions,
      );
    } catch (error) {
      logMainProcessWarn('[agent-owner] Model routing probe failed', {
        kind: request.kind,
        error: error instanceof Error ? error.name : 'unknown',
      });
      throw new Error(MODEL_ROUTING_REDACTED_ERROR);
    } finally {
      getCodexGatewayProxyService().unregisterRoutesForSession(
        scopedRouteSessionId,
      );
    }
  } finally {
    modelRoutingInFlight -= 1;
  }
}

async function answer(
  requestId: string,
  request: WorkerAgentHostRequest['request'] | MainHostedInputRequest,
  signal: AbortSignal,
  revision: number,
): Promise<{
  result: WorkerAgentHostResult;
  lease?: [string, HelperRouteLease];
  wakeLockKey?: string;
  approvalRelease?: () => void;
  turnCredentialRelease?: () => void;
  agentSecretsForget?: () => void;
}> {
  switch (request.kind) {
    case 'owner.turnCredential.attest':
    case 'owner.turnCredential.release': {
      const { result, forget } = await turnCredentials().answer(
        request,
        signal,
      );
      return { result, ...(forget && { turnCredentialRelease: forget }) };
    }
    case 'owner.model.default':
      return {
        result: await (
          await import('./daemon-model-default')
        ).answerDaemonModelDefault(request),
      };
    case 'claudeTerminal.launch.credentials':
    case 'claudeTerminal.approval.card':
    case 'claudeTerminal.prompt.facts':
    case 'claudeTerminal.botMode.check':
    case 'claudeTerminal.hook.observed':
      return {
        result: await (
          await import('./daemon-claude-terminal-owner')
        ).answerDaemonClaudeTerminalRequest(request, signal),
      };
    case 'claudeWorker.approval.open': {
      const { result, release } = await (
        await claudeWorkerApprovals()
      ).openDaemonClaudeWorkerApproval(request, signal);
      return { result, approvalRelease: release };
    }
    case 'claudeWorker.approval.check':
    case 'claudeWorker.approval.close':
      return {
        result: await (
          await claudeWorkerApprovals()
        ).answerDaemonClaudeWorkerApproval(request),
      };
    case 'helper.policy.check': {
      const { policy } = helperPorts();
      const blocked = await policy.isBlocked({
        model: request.model,
        ...(request.workspaceId !== undefined
          ? { workspaceId: request.workspaceId }
          : {}),
        ...(request.workOwner !== undefined
          ? { workOwner: request.workOwner }
          : {}),
      });
      return { result: { status: 'policy', blocked } };
    }
    case 'helper.route.resolve': {
      if (request.routing.proxyTicket) {
        const { route, release, waitForQuotaRecovery } =
          takeHelperProxyTicket(request);
        return {
          result: { status: 'route', route },
          lease: [
            route.leaseId,
            {
              ...route,
              release,
              ...(waitForQuotaRecovery && { waitForQuotaRecovery }),
            },
          ],
        };
      }
      if (request.voice && !request.routing.onDeviceOnly) {
        const { answerVoiceRoute } =
          await import('../voice-call/provider-language-model');
        return answerVoiceRoute(request, signal);
      }
      if (
        request.leaseBilledRoute &&
        request.workOwner &&
        !request.routing.onDeviceOnly
      ) {
        const { answerBilledHelperRoute } =
          await import('../lib/billed-helper-route');
        return answerBilledHelperRoute(request, signal);
      }
      const { routes } = helperPorts();
      const lease = await routes.resolve(
        {
          model: request.model,
          ...(request.workspaceId !== undefined
            ? { workspaceId: request.workspaceId }
            : {}),
          ...(request.workOwner !== undefined
            ? { workOwner: request.workOwner }
            : {}),
          routing: request.routing,
        },
        signal,
      );
      const reason = workerAgentHelperRouteUnavailableReason(lease);
      if (reason !== null) {
        lease.release();
        return { result: { status: 'unavailable', reason } };
      }
      const leaseId = randomUUID();
      const route: WorkerAgentHelperRouteLease = {
        leaseId,
        harness: lease.harness,
        providerType: lease.providerType,
        source: lease.source,
        aiCreditsRouted: lease.aiCreditsRouted,
        ...(lease.sdkModel !== undefined ? { sdkModel: lease.sdkModel } : {}),
        ...(lease.resolvedModel !== undefined
          ? { resolvedModel: lease.resolvedModel }
          : {}),
        ...(lease.envOverride ? { envOverride: lease.envOverride } : {}),
        ...(lease.codexConfig !== undefined
          ? {
              codexConfig: JSON.parse(
                JSON.stringify(lease.codexConfig),
              ) as WorkerAgentHelperRouteLease['codexConfig'],
            }
          : {}),
      };
      return {
        result: { status: 'route', route },
        lease: [leaseId, lease],
      };
    }
    case 'helper.route.waitForQuota': {
      const lease = leases.get(request.leaseId);
      if (!lease?.accountProxyRouted || !lease.waitForQuotaRecovery)
        throw new Error('The helper route is unavailable.');
      await lease.waitForQuotaRecovery({}, signal);
      return { result: { status: 'quota.ready' } };
    }
    case 'helper.route.release': {
      const lease = leases.get(request.leaseId);
      leases.delete(request.leaseId);
      lease?.release();
      return { result: { status: 'released' } };
    }
    case 'owner.claudeMod.surfacePush': {
      const { publishDaemonClaudeModSurface } =
        await import('../agent-host-adapters/electron-agent-host');
      signal.throwIfAborted();
      publishDaemonClaudeModSurface(request);
      return { result: { status: 'claudeMod.pushed' } };
    }
    case 'owner.promptSuggestion.offer': {
      const { takeDaemonPromptSuggestion } =
        await import('./daemon-prompt-suggestion');
      await takeDaemonPromptSuggestion(request, signal);
      return { result: { status: 'promptSuggestion.taken' } };
    }
    case 'owner.interface.showFiles': {
      const { showFilesForDaemonTurn } =
        await import('./daemon-interface-requests');
      signal.throwIfAborted();
      return {
        result: {
          status: 'interface.filesShown',
          result: await showFilesForDaemonTurn(request, signal),
        },
      };
    }
    case 'owner.interface.fileCommentsChanged': {
      const { announceFileCommentsForDaemonTurn } =
        await import('./daemon-interface-requests');
      signal.throwIfAborted();
      await announceFileCommentsForDaemonTurn(request);
      return { result: { status: 'interface.fileCommentsAnnounced' } };
    }
    case 'owner.interface.planCommentsChanged': {
      const { announcePlanCommentsForDaemonTurn } =
        await import('./daemon-interface-requests');
      signal.throwIfAborted();
      await announcePlanCommentsForDaemonTurn(request);
      return { result: { status: 'interface.planCommentsAnnounced' } };
    }
    case 'owner.turn.capabilities': {
      const { capabilitiesForDaemonTurn } =
        await import('./daemon-turn-capabilities');
      const leases = request.mcp && (await turnMcpLeases());
      signal.throwIfAborted();
      return {
        result: {
          status: 'turn.capabilities',
          capabilities: await capabilitiesForDaemonTurn(
            request,
            signal,
            leases && ((): DaemonTurnMcpLeases => leases),
            advertisedRevision(subscription) >=
              WORKER_AGENT_HOST_REQUEST_SKILL_PLUGINS_REVISION,
            undefined,
            advertisedRevision(subscription) >=
              WORKER_AGENT_HOST_REQUEST_SKIPPED_PICKS_REVISION,
            (plugins) =>
              logMainProcessWarn(
                "[plugins] The background service asked for a chat's plugins, and some aren't ready",
                {
                  projectId: request.projectId,
                  worktreeId: request.worktreeId,
                  chatId: request.chatId,
                  plugins,
                },
              ),
            advertisedRevision(subscription) >=
              WORKER_AGENT_HOST_REQUEST_LOGIN_PICKS_REVISION,
            advertisedRevision(subscription) >=
              WORKER_AGENT_HOST_REQUEST_UNREADY_PICKS_REVISION,
          ),
        },
      };
    }
    case 'owner.appTool.run': {
      const { runAppToolForDaemonTurn } =
        await import('./daemon-app-tools').catch(() => {
          throw new Error("The app couldn't run this tool. Nothing was done.");
        });
      signal.throwIfAborted();
      return {
        result: {
          status: 'appTool.ran',
          result: await runAppToolForDaemonTurn(request, signal),
        },
      };
    }
    case 'owner.turn.mcpServers.release': {
      mcpLeases?.release(request.leaseId);
      return { result: { status: 'turn.mcpServers.released' } };
    }
    case 'owner.agentSecrets': {
      const { answerDaemonAgentSecrets, forgetDaemonAmbientSecrets } =
        await agentSecrets();
      signal.throwIfAborted();
      const answered = await answerDaemonAgentSecrets(request, signal);
      return {
        result: { status: 'agentSecrets.answered', answer: answered },
        agentSecretsForget: () =>
          void forgetDaemonAmbientSecrets(answered).catch(() => undefined),
      };
    }
    case 'owner.botTool.run': {
      const { runBotToolForDaemonTurn } =
        await import('./daemon-bot-tools').catch(() => {
          throw new Error("The app couldn't run this tool. Nothing was done.");
        });
      signal.throwIfAborted();
      return {
        result: {
          status: 'botTool.ran',
          result: await runBotToolForDaemonTurn(request, signal),
        },
      };
    }
    case 'owner.turn.shellVariables': {
      const { shellVariablesForDaemonTurn } =
        await import('./daemon-turn-shell-variables');
      signal.throwIfAborted();
      return {
        result: {
          status: 'turn.shellVariables',
          shellVariables: shellVariablesForDaemonTurn(request),
        },
      };
    }
    case 'owner.cursor.feedback': {
      const { answerCursorFeedback } = await import('../cursor/turn-feedback');
      signal.throwIfAborted();
      return { result: await answerCursorFeedback(request.feedback, signal) };
    }
    case 'owner.openCode.signIn': {
      const { openCodeSignInForDaemon } =
        await import('./daemon-opencode-sign-in');
      signal.throwIfAborted();
      return {
        result: {
          status: 'openCode.signIn',
          variables: openCodeSignInForDaemon(request.names),
        },
      };
    }
    case 'owner.copilot.signIn': {
      const { copilotSignInForDaemon } =
        await import('./daemon-copilot-sign-in');
      signal.throwIfAborted();
      return {
        result: {
          status: 'copilot.signIn',
          answer: await copilotSignInForDaemon(request.call, signal),
        },
      };
    }
    case 'owner.turn.modelGateway': {
      const { modelGatewayRefusalForDaemonTurn } =
        await import('./daemon-turn-model-gateway');
      signal.throwIfAborted();
      return {
        result: {
          status: 'turn.modelGateway',
          refusal: await modelGatewayRefusalForDaemonTurn(request),
        },
      };
    }
    case 'owner.visual.render': {
      const { renderVisualThroughCore } =
        await import('../canopy-tools/visual-core-client');
      signal.throwIfAborted();
      return {
        result: {
          status: 'visual.rendered',
          page: await renderVisualThroughCore(request.page, signal),
        },
      };
    }
    case 'owner.delegate.agentItems': {
      const { agentItemsForDelegate } = await import('./daemon-delegate-items');
      const leases = request.load && (await turnMcpLeases());
      signal.throwIfAborted();
      return {
        result: {
          status: 'delegate.agentItems',
          answer: await agentItemsForDelegate(
            request,
            signal,
            leases && ((): DaemonTurnMcpLeases => leases),
          ),
        },
      };
    }
    case 'owner.voice.pairing': {
      const { checkVoicePairing } = await import('../voice/voice-bridge');
      return {
        result: checkVoicePairing(request.bridge, {
          fullWindow: request.fullWindow,
          device: revision >= WORKER_AGENT_HOST_REQUEST_DEVICE_PAIRED_REVISION,
        }),
      };
    }
    case 'owner.app.isPackaged': {
      return {
        result: { status: 'packaged', isPackaged: Boolean(app.isPackaged) },
      };
    }
    case 'owner.wakeLock.acquire': {
      const scopedKey = `${DAEMON_AGENT_WAKE_LOCK_PREFIX}${request.key}`;
      if (
        !wakeLocks.has(scopedKey) &&
        wakeLocks.size >= WAKE_LOCK_HOLDERS_MAX
      ) {
        throw new Error('Too many wake locks are held by the agent worker.');
      }
      const wakeLockService = await loadWakeLockService();
      if (signal.aborted) {
        return { result: { status: 'wakeLock.acquired' } };
      }
      const existing = wakeLocks.get(scopedKey);
      if (!existing && wakeLocks.size >= WAKE_LOCK_HOLDERS_MAX) {
        throw new Error('Too many wake locks are held by the agent worker.');
      }
      wakeLockService.acquire(scopedKey, request.reason);
      if (existing) existing.pending.add(requestId);
      else
        wakeLocks.set(scopedKey, {
          applied: false,
          pending: new Set([requestId]),
        });
      return {
        result: { status: 'wakeLock.acquired' },
        wakeLockKey: scopedKey,
      };
    }
    case 'owner.wakeLock.release': {
      const scopedKey = `${DAEMON_AGENT_WAKE_LOCK_PREFIX}${request.key}`;
      if (wakeLocks.delete(scopedKey)) {
        wakeLockServiceGetter?.().release(scopedKey);
      }
      return { result: { status: 'wakeLock.released' } };
    }
    case 'owner.model.routing': {
      const override = await runModelRoutingProbe(
        request,
        request.provider,
        signal,
      );
      if (
        override &&
        override.provider !== 'claude' &&
        override.provider !== 'codex'
      ) {
        throw new Error(MODEL_ROUTING_REDACTED_ERROR);
      }
      return {
        result: {
          status: 'model.routing',
          override: override && {
            provider: override.provider,
            model: override.model,
            modelGatewayRouted: override.modelGatewayRouted === true,
            accountProxyRouted: override.accountProxyRouted === true,
          },
        },
      };
    }
    case 'owner.model.invocation': {
      const routed = await runModelRoutingProbe(
        request,
        request.harness,
        signal,
      );
      return {
        result: {
          status: 'model.invocation',
          invocation: {
            source:
              (request.model ? getModelSource(request.model) : undefined) ??
              `${request.harness}-managed`,
            harness: request.harness,
            runtimeModel: routed?.model ?? request.model ?? '',
            aiCreditsRouted: routed !== null && !routed.accountProxyRouted,
            modelGatewayRouted: routed?.modelGatewayRouted === true,
            accountProxyRouted: routed?.accountProxyRouted === true,
          },
        },
      };
    }
    case 'chatTurn.mainHosted.history': {
      const { readMainHostedInputHistory } =
        await import('./main-hosted-input-history');
      return {
        result: WorkerAgentHostResultSchema.parse(
          await readMainHostedInputHistory(request, signal),
        ),
      };
    }
    case 'chatTurn.mainHosted.capabilities':
    case 'chatTurn.mainHosted.steer':
    case 'chatTurn.mainHosted.stop':
    case 'chatTurn.mainHosted.offer': {
      const { answerMainHostedInput } =
        await import('./daemon-chat-main-hosted-input-route');
      return {
        result: WorkerAgentHostResultSchema.parse(
          await answerMainHostedInput(
            request,
            signal,
            revision,
            (...steered) =>
              void import('./main-hosted-steered-input-record').then(
                ({ recordSteeredInput }) => recordSteeredInput(...steered),
              ),
          ),
        ),
      };
    }
  }
}

async function settle(
  client: ElectronDaemonOwnerClient,
  item: WorkerAgentHostRequest,
  signal: AbortSignal,
): Promise<void> {
  let settled: Awaited<ReturnType<typeof answer>>;
  try {
    settled = await answer(
      item.requestId,
      item.request,
      signal,
      hostRequestsRevision(client),
    );
  } catch (error) {
    if (signal.aborted) return;
    const unchecked = item.request.kind === 'owner.turn.capabilities';
    if (unchecked) logUncheckedCapabilities(error);
    settled = {
      result: refusal(
        unchecked ? new Error(WORKER_AGENT_TURN_CAPABILITIES_UNCHECKED) : error,
        hostRequestsRevision(client),
      ),
    };
  }
  const forget = (): void => {
    if (settled.lease) {
      leases.delete(settled.lease[0]);
      settled.lease[1].release();
    }
    settled.approvalRelease?.();
    settled.turnCredentialRelease?.();
    settled.agentSecretsForget?.();
    if (settled.wakeLockKey) {
      const entry = wakeLocks.get(settled.wakeLockKey);
      if (entry) {
        entry.pending.delete(item.requestId);
        if (!entry.applied && entry.pending.size === 0) {
          wakeLocks.delete(settled.wakeLockKey);
          wakeLockServiceGetter?.().release(settled.wakeLockKey);
        }
      }
    }
  };
  if (signal.aborted) {
    forget();
    return;
  }
  if (settled.lease) leases.set(settled.lease[0], settled.lease[1]);
  let outcome: string;
  try {
    ({ outcome } = await client.instruction(
      'worker.agent.hostRequest.respond',
      { requestId: item.requestId, result: settled.result },
      { metadata: {} },
    ));
  } catch (error) {
    forget();
    if (settled.result.status !== 'failure' && !signal.aborted)
      await client
        .instruction(
          'worker.agent.hostRequest.respond',
          {
            requestId: item.requestId,
            result: refusal(undefined, hostRequestsRevision(client)),
          },
          { metadata: {} },
        )
        .catch(() => undefined);
    throw error;
  }
  if (signal.aborted || outcome !== 'applied') {
    forget();
    return;
  }
  if (settled.wakeLockKey) {
    const entry = wakeLocks.get(settled.wakeLockKey);
    if (entry?.pending.delete(item.requestId)) entry.applied = true;
  }
}
