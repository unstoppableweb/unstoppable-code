import { BROKERED_HELPER_INSTRUCTIONS } from '@canopy/protocol/canopy-core/worker/agent-brokered-helper';
import { takeHelperProxyTicket } from '../lib/helper-proxy-ticket';
import { randomUUID } from 'node:crypto';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  isWorkerAgentHostWithdrawal,
  workerAgentHelperRouteUnavailableReason,
  type WorkerAgentHostRequest,
  type WorkerAgentHostRequestsItem,
  type WorkerAgentHelperRouteLease,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type { HelperRouteLease } from '@canopy/core-runtime/node/agent/helpers';
import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import { getModelSource } from '@canopy/desktop-shared/types';
import type {
  AiCreditsRoutingOverride,
  ResolveAiCreditsRoutingOverrideOptions,
} from '../agents/ai-credits-routing';
import { createDesktopStructuredHelperPorts } from '../helper-runs/structured-helper-ports';
import type { WakeLockService } from '../power/wake-lock-service';
import type * as ClaudeWorkerApprovalsModule from './daemon-claude-worker-approvals';
import {
  daemonAnswersForItself,
  DaemonSelfCustodyHelperError,
} from './daemon-agent-custody';
import {
  createDaemonTurnCredentialIssuer,
  type DaemonTurnCredentialIssuer,
} from './daemon-turn-credentials';

import { setTimeout as sleep } from 'node:timers/promises';
import { app } from 'electron';
import { CanopyClientError, type CanopyClient } from '@canopy/core-client';
import { probeCanopyDaemon } from '@canopy/core-client/node';
import type { OperationLedgerTransport } from '@canopy/core-runtime/node/operations';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
  BOT_APPROVAL_QUERY_DEFINITIONS,
  BOT_WORK_INSTRUCTION_DEFINITIONS,
  BOT_WORK_QUERY_DEFINITIONS,
  BOT_GRANTS,
  BOT_INSTRUCTION_DEFINITIONS,
  BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS,
  BOT_SETUP_QUERY_DEFINITIONS,
  BOT_LEGACY_MIGRATION_QUERY_DEFINITIONS,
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
  CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS,
  REPO_SHADOW_PIN_GRANTS,
  CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
  CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
  CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
  WORKTREE_RECOVERY_JOURNAL_GRANTS,
  CORE_PIPELINE_QUEUE_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_INSTRUCTION_DEFINITIONS,
  CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
  CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
  CORE_RUNTIME_CLAIM_OWNER_CODES,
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
  WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
  WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
  WORKER_AGENT_SUBAGENT_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_RUN_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_RUN_STREAM_DEFINITIONS,
  WORKER_AGENT_SIGN_IN_ATTEMPT_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_GRANTS,
  WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_QUERY_DEFINITIONS,
  WORKER_PIPELINE_ADVISOR_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_GRANTS,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonHost,
  peekElectronDaemonHost,
} from './electron-daemon-access';
import {
  createElectronDaemonConnectionService,
  type ElectronDaemonConnectionService,
  type ElectronDaemonGetOptions,
  type ElectronDaemonSession,
} from './electron-daemon-connection';
import { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID } from './daemon-owner-identity';
import { getElectronDaemonHealth } from './electron-daemon-health';

/*
 * Electron main's daemon owner session (CAN-5771, CAN-5095): a leased
 * connection that proves this process spawned the running daemon, over which
 * Electron main settles that daemon's host requests. It never spawns a
 * daemon and makes no runtime reads; those stay on the interface session.
 */

export { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID };

/**
 * What the owner session calls on the daemon: the lease, runtime reads, the
 * host request channel, its mutation fences (CAN-4730 E2-G) and the
 * daemon's write activity (CAN-4730 E2 2b).
 */
export const ELECTRON_DAEMON_OWNER_DEFINITIONS = {
  queries: {
    ...CORE_TRANSPORT_QUERY_DEFINITIONS,
    // Only over the owner connection (CAN-6986 L3): the ledger's internal
    // reads and writes, where the daemon holds it, until E1 (CAN-4729).
    ...CORE_OPERATION_LEDGER_QUERY_DEFINITIONS,
    // Only over the owner connection (CAN-9910): receipt ops require the
    // ownerImport grant that the owner session holds.
    'core.pipeline.definition.receipt.get':
      PIPELINE_DEFINITION_QUERY_DEFINITIONS[
        'core.pipeline.definition.receipt.get'
      ],
    // CAN-9910 O3a: the definitions' local metadata, owner only.
    'core.pipeline.definition.metadata.read':
      PIPELINE_DEFINITION_QUERY_DEFINITIONS[
        'core.pipeline.definition.metadata.read'
      ],
    // CAN-9910: Bot home settings, proposal, held tasks, and legacy migration reads over the proven owner connection.
    'core.bots.settings.get': BOT_QUERY_DEFINITIONS['core.bots.settings.get'],
    'core.bots.triggers.get': BOT_QUERY_DEFINITIONS['core.bots.triggers.get'],
    ...BOT_SETUP_QUERY_DEFINITIONS,
    'core.bots.proposals.get': BOT_QUERY_DEFINITIONS['core.bots.proposals.get'],
    'core.bots.heldTasks.list':
      BOT_QUERY_DEFINITIONS['core.bots.heldTasks.list'],
    // CAN-9910 B4b: a shared Bot copy's update check and Review, read
    // through main.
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
    // CAN-10157: Bot-mode approvals, owner only (the daemon serves them).
    ...BOT_APPROVAL_QUERY_DEFINITIONS,
    // A Bot's work record, served by the daemon alone.
    ...BOT_WORK_QUERY_DEFINITIONS,
    // CAN-9909 H2 A: the hook queue and hook chat claims, owner only.
    ...CORE_HOOK_QUEUE_QUERY_DEFINITIONS,
    // CAN-9909 B4 Batch 1: daemon Claude worker runner queries, owner only.
    ...CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
    ...WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
    // CAN-9911: worker catalog materialization read, owner only.
    ...WORKER_CATALOG_QUERY_DEFINITIONS,
  },
  instructions: {
    ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    ...CORE_MUTATION_FENCE_INSTRUCTION_DEFINITIONS,
    // CAN-9912 D3-3a: the destructive journal writer, owner only.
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
    // CAN-9910 run-advisor S1: Workflow Advisor's on-demand turn, owner only:
    // it names the run's work owner.
    ...WORKER_PIPELINE_ADVISOR_INSTRUCTION_DEFINITIONS,
    // CAN-9909 B1: the agent worker's helper requests, owner only.
    ...WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
    // CAN-9909 H: listed helper kinds, sent as portable requests, owner only.
    ...WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_TURN_RUN_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_TURN_CONTROL_INSTRUCTION_DEFINITIONS,
    ...BROKERED_HELPER_INSTRUCTIONS,
    // CAN-9911: worker catalog materialization and release, owner only.
    ...WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
    // Only over the owner connection (CAN-7523): the daemon serves the
    // import to its proven owner alone, until E1 (CAN-4729).
    'core.pipeline.definition.import':
      PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS[
        'core.pipeline.definition.import'
      ],
    // Only over the owner connection (CAN-9910): receipt ops require the
    // ownerImport grant that the owner session holds.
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
    // CAN-7991: typing only. The preferences document's owner writes
    // (`core.config.document.own`); no daemon serves them until the
    // CAN-5722 flip, so the manifest refuses each call.
    'core.config.document.ownerUpdate':
      CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[
        'core.config.document.ownerUpdate'
      ],
    'core.config.loadError.acknowledge':
      CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS[
        'core.config.loadError.acknowledge'
      ],
    // CAN-9909: proven owner settles daemon managed delegation control host requests.
    ...CORE_MANAGED_DELEGATION_HOST_INSTRUCTION_DEFINITIONS,
    // CAN-9910: Bot registry, settings, monitor, and proposal mutations over the proven owner connection.
    'core.bots.create': BOT_INSTRUCTION_DEFINITIONS['core.bots.create'],
    'core.bots.update': BOT_INSTRUCTION_DEFINITIONS['core.bots.update'],
    'core.bots.pins.set': BOT_INSTRUCTION_DEFINITIONS['core.bots.pins.set'],
    // CAN-9910: the Bot Primary write, owner only; main never writes the registry.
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
    // CAN-9910 B3b: archive, unarchive and delete over the proven owner
    // connection, which settles their `owner.bots.archive.*` and
    // `owner.bots.delete.*` callbacks.
    'core.bots.archive': BOT_INSTRUCTION_DEFINITIONS['core.bots.archive'],
    'core.bots.unarchive': BOT_INSTRUCTION_DEFINITIONS['core.bots.unarchive'],
    'core.bots.delete': BOT_INSTRUCTION_DEFINITIONS['core.bots.delete'],
    'core.bots.legacyMigration.run':
      BOT_LEGACY_MIGRATION_INSTRUCTION_DEFINITIONS[
        'core.bots.legacyMigration.run'
      ],
    ...BOT_APPROVAL_INSTRUCTION_DEFINITIONS,
    ...BOT_WORK_INSTRUCTION_DEFINITIONS,
    // CAN-9910 B4a: Not now and Apply on a shared Bot's update.
    'core.bots.sharedUpdates.dismiss':
      BOT_INSTRUCTION_DEFINITIONS['core.bots.sharedUpdates.dismiss'],
    'core.bots.sharedUpdates.apply':
      BOT_INSTRUCTION_DEFINITIONS['core.bots.sharedUpdates.apply'],
    // CAN-9910: Bot sharing and import, owner only (the daemon is its one writer).
    'core.bots.share.state':
      BOT_INSTRUCTION_DEFINITIONS['core.bots.share.state'],
    'core.bots.share.publish':
      BOT_INSTRUCTION_DEFINITIONS['core.bots.share.publish'],
    'core.bots.share.stop': BOT_INSTRUCTION_DEFINITIONS['core.bots.share.stop'],
    'core.bots.share.deletion':
      BOT_INSTRUCTION_DEFINITIONS['core.bots.share.deletion'],
    'core.bots.share.import':
      BOT_INSTRUCTION_DEFINITIONS['core.bots.share.import'],
    // CAN-9910 M2c: chat transcript learning over the proven owner connection.
    'core.memory.chats.learn':
      CORE_MEMORY_INSTRUCTION_DEFINITIONS['core.memory.chats.learn'],
    // CAN-9912: repository shadow pins for Code Graph builds, owner only.
    ...CORE_REPO_SHADOW_PIN_INSTRUCTION_DEFINITIONS,
    ...CORE_HOOK_QUEUE_INSTRUCTION_DEFINITIONS,
    // CAN-9909 B4 Batch 1: daemon Claude worker runner instructions, owner only.
    ...CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_SUBAGENT_RUN_INSTRUCTION_DEFINITIONS,
    // CAN-9909 codex-login flip: the daemon owns each provider sign-in
    // attempt; main runs it, cancels or retries its check, and answers the
    // sign-in host channel, owner only (DAEMON_SIGN_IN_OWNER_GRANTS).
    ...WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
    ...WORKER_AGENT_SIGN_IN_ATTEMPT_INSTRUCTION_DEFINITIONS,
    ...CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS,
  },
  streams: {
    'worker.pipeline.hostRequests':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.hostRequests'],
    ...CORE_MANAGED_DELEGATION_HOST_STREAM_DEFINITIONS,
    ...WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
    // Owner connection only. Never include these in window/peer definitions.
    ...WORKER_AGENT_SESSION_EVENT_STREAM_DEFINITIONS,
    'worker.agent.turn.events':
      WORKER_AGENT_RUN_STREAM_DEFINITIONS['worker.agent.turn.events'],
    ...CORE_MUTATION_FENCE_STREAM_DEFINITIONS,
    ...CORE_OPERATION_LEDGER_STREAM_DEFINITIONS,
    // CAN-9910: Bot change notifications streamed from core-daemon.
    'core.bots.events': BOT_STREAM_DEFINITIONS['core.bots.events'],
    ...CORE_HOOK_QUEUE_STREAM_DEFINITIONS,
    // CAN-9909 B4 Batch 2: daemon Claude worker lifecycle events, owner only.
    ...CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS,
    // CAN-9909 codex-login flip: the sign-in host requests, owner only.
    ...CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS,
  },
};
type D = typeof ELECTRON_DAEMON_OWNER_DEFINITIONS;
export type ElectronDaemonOwnerClient = CanopyClient<
  D['queries'],
  D['instructions'],
  D['streams']
>;

const ownerUnavailableErrors = new WeakSet<object>();
const unsupportedClaims = new WeakSet<CanopyClientError>();

/** Only a live peer's missing takeover operation, never a rejected claim. */
export function isDaemonOwnerClaimUnsupported(error: unknown): boolean {
  return error instanceof CanopyClientError && unsupportedClaims.has(error);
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

/**
 * CAN-6997: a refusal that holds until something outside this app changes:
 * the daemon refused this app's owner proof. Claim refusals stay retryable:
 * `peerRefused` also answers a claimant whose peer could not be read, and
 * `invalidState` a claimant whose process state was unknown or a daemon that
 * is shutting down (owner-handover.ts), so neither is conclusive. Another
 * owner still running, a quit in progress and transport failures are not
 * final either.
 */
export function isDaemonOwnerRefusedForGood(error: unknown): boolean {
  return (
    isDaemonOwnerUnavailable(error) &&
    error instanceof CanopyClientError &&
    error.payload.kind === 'unauthenticated'
  );
}

/** Whether `error` means this app may not be the running daemon's owner. */
export function isDaemonOwnerUnavailable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ownerUnavailableErrors.has(error)
  );
}

/**
 * CAN-6986: how long a takeover waits for a quitting owner. Past either bound
 * it gives up with `ownerStillRunning`, and later attempts try once without
 * waiting until one succeeds.
 */
export const OWNER_CLAIM_RETRY = {
  delayMs: 2_000,
  attempts: 15,
  budgetMs: 30_000,
} as const;
let claimExhausted = false;

/** Shown when the daemon's owner is another app that is still running. */
function ownerStillRunning(): CanopyClientError {
  const error = new CanopyClientError({
    kind: 'failed_precondition',
    message:
      'Another app window still owns the background service. Quit it, then try again.',
    retry: { kind: 'never' },
  });
  ownerUnavailableErrors.add(error);
  return error;
}

function claimRetryable(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    (error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive ||
      error.payload.code === CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown)
  );
}

/**
 * CAN-6986: this app did not spawn the running daemon, so it takes over from
 * that daemon's dead owner. The daemon checks the user and process from the
 * socket. A running or unknown owner is retried within OWNER_CLAIM_RETRY;
 * anything else, and a daemon that does not offer the takeover, means not the
 * owner.
 */
async function claimOwnership(
  trusted: Awaited<ReturnType<typeof getElectronDaemonHost>>,
  signal: AbortSignal,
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
  try {
    if (!client.manifest.has('operations', 'core.runtime.claimOwner')) {
      const error = ownerUnavailable();
      if (!client.signal?.aborted && !signal.aborted && !quitting)
        unsupportedClaims.add(error);
      throw error;
    }
    const attempts = claimExhausted ? 1 : OWNER_CLAIM_RETRY.attempts;
    const deadline = Date.now() + OWNER_CLAIM_RETRY.budgetMs;
    for (let attempt = 1; ; attempt += 1) {
      // A quit makes no claim, even one a takeover already scheduled; nor
      // does W5 recovery, which aborts the attach signal.
      if (isDaemonOwnerQuitting()) throw ownerUnavailable();
      signal.throwIfAborted();
      try {
        await claim(signal, async (secret) => {
          // A quit or recovery that began while the claim read its
          // descriptor sends none.
          if (isDaemonOwnerQuitting()) throw ownerUnavailable();
          signal.throwIfAborted();
          await client.instruction('core.runtime.claimOwner', { secret });
        });
        claimExhausted = false;
        break;
      } catch (error) {
        if (!claimRetryable(error)) throw error;
        // A transient miss of our own daemon: it was ours all along.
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
    // A refused user or claim is final; transport failures stay retryable.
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

/**
 * CAN-6986, the quit hang: once a quit begins, a ledger call must not wait
 * on a takeover, so the owner session only attaches to a daemon this app
 * spawned. Hooks run once, when the quit begins.
 */
let quitting = false;
const quitHooks: (() => void)[] = [];

/** Whether the quit has begun; once true, no reconnect or claim may start. */
export function isDaemonOwnerQuitting(): boolean {
  return quitting;
}

/** Runs `hook` once, when the quit begins, or now if it has begun. */
export function onDaemonOwnerQuit(hook: () => void): void {
  if (quitting) hook();
  else quitHooks.push(hook);
}

/** Begins the quit for the owner session and every hook. */
export function beginDaemonOwnerQuit(): void {
  if (quitting) return;
  quitting = true;
  for (const hook of quitHooks.splice(0)) {
    try {
      hook();
    } catch {
      // A hook must never stop the quit.
    }
  }
}

let service:
  | ElectronDaemonConnectionService<ElectronDaemonOwnerClient>
  | undefined;
let disposed = false;
// Main's own session, as CAN-5086's workflow route holds its own: no
// renderer document owns it, so it lives until quit.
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

/**
 * A taken-over daemon can have an owner lease even before the first definition
 * call. Retire only that daemon's session and fence subscription retries until
 * it stops publishing. Each waiter owns its hold, including on cancellation.
 */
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

// A lease can adopt another client without ending the session. Watch both
// lifetimes, and never let a retired connection clear a newer handshake.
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

/** Only an opaque dismissal key crosses into local and paired status. */
export function onDaemonSelfCustodyChanged(
  listener: CustodyListener,
): () => void {
  custodyListeners.add(listener);
  listener(custodyNoticeId !== undefined, custodyNoticeId);
  return () => void custodyListeners.delete(listener);
}

function ownerService(): ElectronDaemonConnectionService<ElectronDaemonOwnerClient> {
  service ??= createElectronDaemonConnectionService<ElectronDaemonOwnerClient>({
    enabled: !disposed,
    onLeaseActive: () => {
      if (ownerSession && !ownerSession.signal.aborted)
        observeCustody(ownerSession);
    },
    authorityId: async () => (await getElectronDaemonHost()).authorityId,
    // An owner failure is no background-service warning, so the session
    // reports no reachability and rides no shared observers. W5 recovery
    // still fences it like every main daemon session (CAN-9912).
    hold: () => getElectronDaemonHealth().getHold(),
    recovery: getElectronDaemonHealth().recovery,
    lease: {
      label: 'Workflow host steps',
      interactive: false,
      foreground: false,
    },
    attach: async (signal): Promise<ElectronDaemonOwnerClient> => {
      const trusted = await getElectronDaemonHost();
      if (!(await trusted.owner.isSpawnedDaemon(signal))) {
        // A takeover can wait 30 s; a quit makes no ledger call wait on it.
        if (quitting) throw ownerUnavailable();
        await claimOwnership(trusted, signal);
      }
      try {
        // Attach only, as W5's attach-only path: the owner session never
        // spawns a daemon.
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
        return found.value;
      } catch (error) {
        // The daemon refused the proof: this app is not its owner.
        if (
          error instanceof CanopyClientError &&
          error.payload.kind === 'unauthenticated'
        )
          ownerUnavailableErrors.add(error);
        throw error;
      }
    },
  });
  return service;
}

/** True once this process has spawned a daemon, so it may be that daemon's owner. */
export function isDaemonPipelineOwnerPossible(): boolean {
  return peekElectronDaemonHost()?.owner.hasSpawned() === true;
}

/**
 * The owner session's client (CAN-5771, CAN-5095): a leased connection that
 * proved this process spawned the running daemon. Throws a `CanopyClientError`
 * for which `isDaemonOwnerUnavailable` is true when it did not.
 */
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

/** The owner session itself, for observers of its lease (split-lock fences). */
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
        MEMORY_GRANTS.learn,
        REPO_SHADOW_PIN_GRANTS.pin,
        CORE_HOOK_QUEUE_GRANTS.owner,
        WORKER_CATALOG_GRANTS.read,
        WORKER_CATALOG_GRANTS.write,
        // CAN-9909 codex-login flip: provider sign-in attempts.
        CORE_AGENT_SIGN_IN_HOST_GRANT,
        WORKER_AGENT_GRANTS.auth,
      ],
    },
    owner.signal,
    options,
  );
  // The handshake may have completed just before the handoff began.
  if (handingOff(session.client.identity)) {
    await session.close();
    throw ownerUnavailable();
  }
  observeCustody(session);
  // CAN-9909 B1: whoever opens the owner session also opens the agent
  // worker's helper owner channel, so the daemon always has an owner to ask.
  const warn = (error: unknown): void => {
    const payload =
      error instanceof CanopyClientError ? error.payload : undefined;
    logMainProcessWarn('[agent-owner] The helper owner channel did not open', {
      error: error instanceof Error ? error.name : 'unknown',
      ...(payload ? { kind: payload.kind, code: payload.code ?? null } : {}),
    });
  };
  void ensureDaemonAgentOwnerSettlement().catch(warn);
  // Loaded when the owner subscribes: session-event writers pull in
  // observability and provider-auth modules that import back into this file.
  if (isAgentDaemonHostingRequired())
    void import('./daemon-agent-session-events')
      .then(({ subscribeDaemonSessionEvents }) => {
        if (owner.signal.aborted) return;
        return subscribeDaemonSessionEvents(session.client, owner.signal);
      })
      .catch(warn);
  return session;
}

/**
 * Aborts once the owner is disposed at quit, so anything watching the owner
 * session stops with it (CAN-4730 E2-G's split-lock fence publisher).
 */
export function daemonOwnerLifetime(): AbortSignal {
  return owner.signal;
}

/** Closes the owner session; quit and tests. */
export async function disposeDaemonPipelineOwner(): Promise<void> {
  disposed = true;
  stopWatchingCustody?.();
  custodyClient = undefined;
  ownerSession = undefined;
  noteDaemonCustody();
  owner.abort();
  releaseAllLeases();
  releaseAllWakeLocks();
  releaseAllClaudeWorkerApprovals();
  turnCredentialIssuer?.releaseAll();
  const current = service;
  service = undefined;
  await current?.dispose();
}

/*
 * Electron main's side of the agent worker's owner channel (CAN-9909 B1,
 * PR 7a). It subscribes to the daemon's `worker.agent.hostRequests` over the
 * owner session and answers each request with main's own in-process adapters:
 * - `helper.policy.check`: the stored organization model policy;
 * - `helper.route.resolve`: `resolveHelperInvocation`. Only the SDK model,
 *   harness, Codex provider block and Ollama or E2E-mock env go back; the
 *   invocation's gateway routes stay held here under a lease id until the
 *   daemon releases them, its subscription ends, or the app quits. Only
 *   a matching ticket permits a one-run loopback route. The account,
 *   credentials and quota wait remain here under the same lease.
 * - `helper.route.release`: drop a lease's routes;
 * - `owner.app.isPackaged`: `app.isPackaged`;
 * - `owner.wakeLock.acquire` / `owner.wakeLock.release`: scoped holders on
 *   `WakeLockService`, released automatically when the subscription ends;
 * - `owner.model.routing` / `owner.model.invocation`: flag-only model routing
 *   and invocation probes via `resolveAiCreditsRoutingOverride`; the
 *   ephemeral gateway proxy session is unregistered immediately in `finally`
 *   so no proxy route leaks and no credentials/URLs cross the channel.
 *   (Leased proxy routes for real daemon turns arrive with provider spawn.)
 * - `claudeTerminal.*` (CAN-9905): a daemon-owned Claude terminal session's
 *   launch voucher, approval card, advisory facts, Bot mode check and
 *   presentation (daemon-claude-terminal-owner.ts);
 * - `claudeWorker.approval.open` / `.check` / `.close` (CAN-9909 B2): Claude
 *   worker tool approvals on the shared approval service, one unattended
 *   session per worker session (daemon-claude-worker-approvals.ts). Every
 *   session is dropped when the subscription ends, so a later check is
 *   denied. Inert until the daemon Claude worker runner (B4).
 * - `owner.turnCredential.attest` / `.release` (CAN-6995 native_auth option
 *   A): main vouches for one daemon chat turn launch attempt's credential
 *   and, for a route only main reaches, leases a turn-scoped loopback route
 *   (daemon-turn-credentials.ts). Every attestation and lease is dropped
 *   when the subscription ends.
 * - `owner.model.default` (CAN-6995 G2-b): the lane-aware default a daemon
 *   chat turn that names no model runs on, resolved exactly as main's own
 *   model-less send resolves it (daemon-model-default.ts).
 * It starts with the owner session's settlement and stops with the owner's
 * lifetime, so it needs no quit stage of its own.
 */

/** Where the owner answers the daemon's agent host requests: every platform. */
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
  /** Removes this subscription's abort listeners once it closes. */
  detach?: () => void;
}

let subscription: Subscription | null = null;
let opening: Promise<void> | undefined;
let retries = 0;
let ports: ReturnType<typeof createDesktopStructuredHelperPorts> | undefined;
const inFlight = new Map<string, AbortController>();
const leases = new Map<string, HelperRouteLease>();
/** Daemon wake locks keyed by scoped key (applied flag + in-flight request ids). */
const wakeLocks = new Map<string, { applied: boolean; pending: Set<string> }>();
let wakeLockServiceLoader: Promise<() => WakeLockService> | undefined;
let wakeLockServiceGetter: (() => WakeLockService) | undefined;
let modelRoutingInFlight = 0;
type ClaudeWorkerApprovals = typeof ClaudeWorkerApprovalsModule;
let claudeWorkerApprovalsLoaded: ClaudeWorkerApprovals | undefined;
let turnCredentialIssuer: DaemonTurnCredentialIssuer | undefined;

/** Main's own reads behind each attestation, loaded on first use. */
function turnCredentials(): DaemonTurnCredentialIssuer {
  turnCredentialIssuer ??= createDaemonTurnCredentialIssuer({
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
    routing: async (binding, model, signal) => {
      const override = await runModelRoutingProbe(
        {
          kind: 'owner.model.routing',
          provider: binding.provider,
          turnRunId: binding.attemptRef,
          routeSessionId: binding.attemptRef,
          workspaceId: binding.scope.workspaceId,
          worktreeId: binding.scope.worktreeId,
          ...(model !== undefined && { model }),
        },
        binding.provider,
        signal,
      );
      return (
        override && {
          accountProxyRouted: override.accountProxyRouted === true,
          modelGatewayRouted: override.modelGatewayRouted === true,
        }
      );
    },
    leaseRoute: async (binding, model, signal) => {
      if (model === undefined)
        throw new Error('A routed turn names the model it runs on.');
      const { routes } = helperPorts();
      const lease = await routes.resolve(
        {
          model,
          workspaceId: binding.scope.workspaceId,
          routing: { onDeviceOnly: false },
        },
        signal,
      );
      if (lease.harness !== binding.provider) {
        lease.release();
        throw new Error('This route runs on another provider.');
      }
      return lease;
    },
  });
  return turnCredentialIssuer;
}

// Loaded on the first approval request: the approval service's graph stays
// out of the owner's startup.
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

function releaseAllLeases(): void {
  for (const lease of leases.values()) lease.release();
  leases.clear();
}

function releaseAllWakeLocks(): void {
  if (wakeLocks.size === 0) return;
  const keys = [...wakeLocks.keys()];
  wakeLocks.clear();
  const wakeLockService = wakeLockServiceGetter?.();
  if (!wakeLockService) return;
  for (const key of keys) wakeLockService.release(key);
}

function refusal(error: unknown): WorkerAgentHostResult {
  const message =
    error instanceof Error && error.message.trim() !== ''
      ? error.message
      : 'The desktop could not answer this agent host request.';
  return { status: 'failure', message: message.slice(0, MESSAGE_MAX) };
}

/**
 * Opens the agent owner subscription once; resolves when it is open. A
 * no-op once the owner's lifetime has ended, and while the daemon does not
 * host agents: it composes the channel only behind the agent host gate, the
 * same compiled rows this reads. Also a no-op on a daemon that answers for
 * itself (CAN-10760), which refuses every owner; with `forHelper` that
 * rejects instead, because such a daemon can't route a helper.
 */
export async function ensureDaemonAgentOwnerSettlement(
  daemonHostsAgents: () => boolean = isAgentDaemonHostingRequired,
  options: { readonly forHelper?: true } = {},
): Promise<void> {
  await settleDaemonAgentOwner(daemonHostsAgents);
  // The channel stays closed for other reasons too, each a no-op as before.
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

async function open(lifetime: AbortSignal): Promise<void> {
  const client = await getDaemonPipelineOwnerClient();
  if (lifetime.aborted) return;
  // It would refuse the subscription, and asks no owner anything.
  if (daemonAnswersForItself(client)) return;
  const opened: Subscription = { client };
  // Set before the stream opens: its first frames can precede the open result.
  subscription = opened;
  try {
    opened.stream = await client.openStream(
      'worker.agent.hostRequests',
      hostRequestsOpenParams(
        client.manifest.schemaRevisions?.get('worker.agent.hostRequests') ?? 1,
      ),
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
  const stop = (): void => closed(opened);
  client.signal.addEventListener('abort', stop, { once: true });
  lifetime.addEventListener('abort', stop, { once: true });
  opened.detach = (): void => {
    client.signal.removeEventListener('abort', stop);
    lifetime.removeEventListener('abort', stop);
  };
  if (client.signal.aborted || lifetime.aborted) stop();
}

/**
 * What this owner promises a worker whose schema admits it: proxy routes
 * answered `unavailable` (revision 2, QR-4), and Claude worker tool
 * approvals (revision 3, CAN-9909 B2), and turn credential attestations
 * (revision 4, CAN-6995 native_auth option A), and model defaults for
 * chat turns that name none (revision 5, CAN-6995 G2-b), and daemon-owned
 * Claude terminal sessions (revision 6, CAN-9905).
 */
function hostRequestsOpenParams(revision: number): {
  proxyFreeHelperRoutes?: true;
  claudeWorkerToolApprovals?: true;
  turnCredentialAttestations?: true;
  modelDefaults?: true;
  claudeTerminalHooks?: true;
} {
  return {
    ...(revision >= 2 ? { proxyFreeHelperRoutes: true } : {}),
    ...(revision >= 3 ? { claudeWorkerToolApprovals: true } : {}),
    ...(revision >= 4 ? { turnCredentialAttestations: true } : {}),
    ...(revision >= 5 ? { modelDefaults: true } : {}),
    // Revision 6: daemon-owned Claude terminal sessions (CAN-9905).
    ...(revision >= 6 ? { claudeTerminalHooks: true } : {}),
  };
}

/** The stream ended, its connection dropped, or the owner was disposed. */
function closed(ended: Subscription): void {
  if (subscription !== ended) return;
  subscription = null;
  ended.detach?.();
  ended.stream?.close();
  for (const work of inFlight.values()) work.abort();
  inFlight.clear();
  // The daemon that held these leases and wake locks is gone or replaced its subscription.
  releaseAllLeases();
  releaseAllWakeLocks();
  // Its worker sessions too: a later check for one is denied.
  releaseAllClaudeWorkerApprovals();
  // And every turn credential it vouched for, with its lease.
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
  // A replay of a request in flight joins it.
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
): Promise<AiCreditsRoutingOverride | null> {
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
    };
    if (request.workOwner !== undefined) {
      routingOptions.workOwner = request.workOwner;
    }
    try {
      return await resolveAiCreditsRoutingOverride(
        request.model,
        harness,
        undefined,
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
  request: WorkerAgentHostRequest['request'],
  signal: AbortSignal,
): Promise<{
  result: WorkerAgentHostResult;
  lease?: [string, HelperRouteLease];
  wakeLockKey?: string;
  /** Drops the Claude worker approval session this answer opened. */
  approvalRelease?: () => void;
  /** Drops the turn credential (and its lease) this answer attested. */
  turnCredentialRelease?: () => void;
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
    case 'claudeTerminal.codeGraph.context':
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
      // Fail closed: these routes run on main's loopback proxy env, which a
      // daemon-hosted helper must never hold. Nothing is leased.
      const reason = workerAgentHelperRouteUnavailableReason(lease);
      if (reason !== null) {
        lease.release();
        return { result: { status: 'unavailable', reason } };
      }
      const leaseId = randomUUID();
      // Exactly these fields cross to the daemon. The release and the
      // quota-wait callback stay here, with the gateway routes they hold.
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
        // Plain config data; the round trip keeps it to JSON.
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
      // Load dynamically so electron-daemon-owner does not statically pull
      // observability -> provider-auth-state -> desktop-runtime into a cycle.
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
  }
}

async function settle(
  client: ElectronDaemonOwnerClient,
  item: WorkerAgentHostRequest,
  signal: AbortSignal,
): Promise<void> {
  let settled: Awaited<ReturnType<typeof answer>>;
  try {
    settled = await answer(item.requestId, item.request, signal);
  } catch (error) {
    if (signal.aborted) return;
    settled = { result: refusal(error) };
  }
  const forget = (): void => {
    if (settled.lease) {
      leases.delete(settled.lease[0]);
      settled.lease[1].release();
    }
    // The daemon never learned this session opened: no check reaches it.
    settled.approvalRelease?.();
    // Nor that this turn was vouched for: its lease goes now.
    settled.turnCredentialRelease?.();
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
    // Withdrawn or closed: the daemon will never release this lease or wake lock.
    forget();
    return;
  }
  if (settled.lease) leases.set(settled.lease[0], settled.lease[1]);
  // An answer the daemon did not apply (it withdrew the request first, or
  // the call failed) leaves no lease or wake lock behind.
  let outcome: string;
  try {
    ({ outcome } = await client.instruction(
      'worker.agent.hostRequest.respond',
      { requestId: item.requestId, result: settled.result },
      { metadata: {} },
    ));
  } catch (error) {
    forget();
    // A refused answer (for example one over the schema's bounds) fails
    // the daemon's request at once instead of leaving it to its deadline.
    if (settled.result.status !== 'failure' && !signal.aborted)
      await client
        .instruction(
          'worker.agent.hostRequest.respond',
          { requestId: item.requestId, result: refusal(undefined) },
          { metadata: {} },
        )
        .catch(() => undefined);
    throw error;
  }
  // Closed while the answer was in flight: every lease and wake lock was
  // released then, so this one is not kept for a later release.
  if (signal.aborted || outcome !== 'applied') {
    forget();
    return;
  }
  if (settled.wakeLockKey) {
    const entry = wakeLocks.get(settled.wakeLockKey);
    if (entry?.pending.delete(item.requestId)) entry.applied = true;
  }
}
