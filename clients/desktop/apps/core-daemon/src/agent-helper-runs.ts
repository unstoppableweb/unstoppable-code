import {
  canopyCapabilityUnavailableError,
  createCanopyDispatcher,
  createDirectLocalWorkerTransport,
  createWorkerExecutorReceipts,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CoreHelperRuns,
  type HelperExecutionWorker,
  type StructuredHelperRunner,
  type StructuredHelperService,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  AgentHostRequestBroker,
  createAgentHostOwnerPorts,
  createClaudeWorkerToolApprovalPort,
  createOwnerHelperPorts,
  type AgentHostOwnerPorts,
  type ClaudeWorkerToolApprovalPort,
  type OwnerHelperPorts,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { DaemonAgentHelperUsage } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  createAgentOwnerModelRoutingDeps,
  raiseAgentOwnerRequest,
  type DaemonAgentOwnerOutcome,
  type DaemonAgentOwnerPost,
} from './agent-host-owner-requests';
import { createWorkerHelperHandlers } from '@canopy/core-runtime/node/agent/worker-handlers';
import {
  LocalWorkerExecution,
  type OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import { BackgroundHelperQueue } from '@canopy/desktop-shared/lib/background-helper-queue';
import { createStructuredHelperHost } from '@canopy/desktop-shared/node/agent/helpers/structured-helper-host';
import {
  WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { readCodexSpeedRecord } from '@canopy/protocol/codex-speed';
import type { DaemonAgentHelperWorker } from './agent-host-worker';

/*
 * The daemon's helper model composition (CAN-9909 PR B1): `core.helper.run`
 * operations whose `worker.agent.helper.run` dispatch runs on a private
 * in-process worker, the structured helper host, the background helper queue,
 * and the agent owner channel (`worker.agent.hostRequests` and
 * `worker.agent.hostRequest.respond`) through which Electron main answers the
 * stored-policy check and route resolution. Those answers need the signed-in
 * account, credentials and billing state, which stay in Electron. A route
 * carries a lease id, the harness, provider type, source and route flags, and
 * may carry the SDK and resolved model, a Codex provider block and Ollama or
 * E2E-mock env (an E2E build's env includes the mock's auth). The schema does
 * not forbid other env: the owner keeps account credentials and its proxy env
 * out by answering proxy, gateway and AI Credits routes `unavailable`. An
 * owner that has not opted in with `proxyFreeHelperRoutes` is never asked, and
 * a `route` answer that still arrives flagged proxy, gateway or AI Credits is
 * refused by the helper ports after receipt, which release its lease
 * (CAN-9909 QR-4).
 *
 * The provider runner is the agent host's (PR B2): the staged request's
 * prompts, schema and the route's env override go to the serving agent host
 * process, which runs the Claude structured query (Claude and Ollama routes)
 * or, from B2c, the report-only Codex query with the route's Codex provider
 * block (Codex routes); the caller's predicate picks the answer here. A daemon
 * composed without an agent worker refuses as unavailable. Nothing the route
 * carries is logged or recorded: the operation record keeps only usage and a
 * digest, and a failed run's error is a fixed message.
 */

const DAEMON_HELPER_CORE_CALLER: CanopyCallerDescriptor = {
  principalId: 'core',
  clientInstanceId: 'daemon-helper-runs',
  authorityId: 'core.daemon.helper-runs',
  interfaceKind: 'daemon',
  grants: Array.from(
    new Set(
      Object.values(WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS).flatMap(
        ({ requiredGrants }) => requiredGrants,
      ),
    ),
  ),
};

/** A failed helper run's only message: no provider or error text. */
export const DAEMON_HELPER_FAILED_MESSAGE = 'The helper model run failed.';

/**
 * A failed agent host helper run, carrying only the usage the host reported
 * (read by the helper host as the run's usage) and a fixed message.
 */
class DaemonHelperRunError extends Error {
  constructor(readonly usage: DaemonAgentHelperUsage) {
    super(DAEMON_HELPER_FAILED_MESSAGE);
    this.name = 'DaemonHelperRunError';
  }
}

function abortError(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException('This operation was aborted', 'AbortError')
  );
}

/** Runs staged helpers on the agent host (CAN-9909 B2). */
export function createAgentHostHelperRunner(
  helpers: () => DaemonAgentHelperWorker | undefined,
): StructuredHelperRunner {
  return {
    async run({ helperRunId, request, route, abortController }) {
      const worker = helpers();
      if (!worker)
        throw canopyCapabilityUnavailableError(
          'This daemon composes no agent host for helper models.',
        );
      // A Codex route carries its provider block, never the Claude env.
      const codex = route.harness === 'codex';
      if (!codex && route.providerType === 'codex')
        throw canopyCapabilityUnavailableError(
          'This daemon runs no Codex provider on a Claude harness.',
        );
      // The requested Codex speed, never a substitute: Ultra fast needs a
      // catalog check this daemon cannot make, so it is refused.
      const codexSpeed = codex
        ? (readCodexSpeedRecord(request.modelConfig) ?? 'standard')
        : undefined;
      if (codexSpeed === 'ultrafast')
        throw canopyCapabilityUnavailableError(
          'This daemon cannot confirm Ultra fast for a helper model.',
        );
      const result = await worker.run(
        helperRunId,
        {
          provider: codex
            ? 'codex'
            : route.providerType === 'ollama'
              ? 'ollama'
              : 'claude',
          model: route.sdkModel ?? request.model,
          cwd: request.cwd,
          systemPrompt: request.systemPrompt,
          userMessage: request.userMessage,
          schema: request.schema,
          maxTurns: request.maxTurns,
          localMemoryEnabled: request.localMemoryEnabled,
          ...(request.thinkingLevel !== undefined && {
            thinkingLevel: request.thinkingLevel,
          }),
          ...(request.workspaceId !== undefined && {
            workspaceId: request.workspaceId,
          }),
          ...(codex
            ? route.codexConfig && { codexConfig: { ...route.codexConfig } }
            : route.envOverride && { envOverride: { ...route.envOverride } }),
          ...(codexSpeed !== undefined && { codexSpeed }),
          ...(!codex &&
            request.ephemeralSession === true && { freshSession: true }),
          ...(codex &&
            request.retryMalformedOutput === true && {
              retryMalformedOutput: true,
            }),
        },
        abortController.signal,
      );
      if (result.status === 'completed') {
        const value = result.candidates.find((candidate) =>
          request.isResult(candidate),
        );
        return value === undefined
          ? { value: null, usage: { ...result.usage } }
          : { value, usage: { ...result.usage } };
      }
      if (result.status === 'cancelled' || abortController.signal.aborted)
        throw abortError(abortController.signal);
      if (result.reason === 'no_runner')
        throw canopyCapabilityUnavailableError(
          'The agent host composes no helper runner.',
        );
      throw new DaemonHelperRunError(result.usage);
    },
  };
}

export interface DaemonHelperHost {
  /** Structured helpers for daemon modules (local memory, bot avatars). */
  readonly service: StructuredHelperService;
  /** The daemon's background helper queue. */
  readonly queue: BackgroundHelperQueue;
  /** The agent owner channel, registered on the daemon's dispatcher. */
  readonly module: RuntimeModule;
  /** Portable owner host-request ports (`isPackaged`, wake lock, model routing). */
  readonly owner: AgentHostOwnerPorts;
  /** Owner-backed stored model-policy port (`helper.policy.check`, CAN-9909 S4-MP). */
  readonly ownerPorts: Pick<OwnerHelperPorts, 'policy'>;
  /** Owner-backed Claude worker tool approval port (`claudeWorker.approval.*`, CAN-9909 B2). */
  readonly claudeWorkerApprovals: ClaudeWorkerToolApprovalPort;
  /**
   * Gates and raises an agent-host model routing/invocation request over the
   * owner channel, settling to route flags only (CAN-9909 PR 7a).
   */
  raiseModelOwnerRequest(
    post: DaemonAgentOwnerPost,
    signal: AbortSignal,
  ): Promise<DaemonAgentOwnerOutcome>;
  /** Whether an owner subscription is open now. */
  ownerSubscribed(): boolean;
  close(): Promise<void>;
}

/**
 * Builds the daemon's helper composition. Its `LocalWorkerExecution`
 * registers the `core.delegation` domain for `worker.agent.helper.run`, and
 * `CoreHelperRuns` the `core.helper` domain, so build it once per operation
 * service.
 */
export function createDaemonHelperHost(options: {
  operations: OperationServicePort;
  /** Owner id for helper work no organization owns. */
  systemOwnerId: string;
  /**
   * The agent worker's helper runs, read at run time: the agent worker is
   * composed after this host. Absent, every helper refuses as unavailable.
   */
  helpers?: () => DaemonAgentHelperWorker | undefined;
}): DaemonHelperHost {
  const broker = new AgentHostRequestBroker();
  const ownerPorts = createOwnerHelperPorts(broker);
  const hostOwnerPorts = createAgentHostOwnerPorts(broker);
  const claudeWorkerApprovals = createClaudeWorkerToolApprovalPort(broker);
  const modelOwnerDeps = createAgentOwnerModelRoutingDeps(
    hostOwnerPorts.modelRouting,
  );
  const queue = new BackgroundHelperQueue();
  // Built on the first helper run, not at startup: until then the daemon
  // claims no operation kind (`core.helper.run`, and `worker.agent.helper.run`
  // under `core.delegation`) on the shared operation service. The daemon owns
  // both records (B2); its agent host only runs the provider.
  let helperRuns: CoreHelperRuns | null = null;
  let dispatcher: ReturnType<typeof createCanopyDispatcher> | null = null;
  const composeHelperRuns = (worker: HelperExecutionWorker): CoreHelperRuns => {
    if (helperRuns) return helperRuns;
    const instructions = WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS;
    const receipts = createWorkerExecutorReceipts(instructions);
    dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      shutdownTimeoutMs: 0,
      definitions: { queries: {}, instructions, streams: {} },
      handlers: {
        queries: {},
        instructions: receipts.wrap(
          createWorkerHelperHandlers(worker).instructions,
        ),
        streams: {},
      },
    });
    const localWorker = new LocalWorkerExecution({
      operations: options.operations,
      transport: createDirectLocalWorkerTransport({
        dispatcher,
        instructions,
        caller: DAEMON_HELPER_CORE_CALLER,
        receipts,
      }),
    });
    helperRuns = new CoreHelperRuns({
      operations: options.operations,
      localWorker,
    });
    return helperRuns;
  };
  const host = createStructuredHelperHost({
    helperRuns: () => composeHelperRuns(host.worker),
    routes: ownerPorts.routes,
    policy: ownerPorts.policy,
    // The daemon has no observed helper tasks yet; nothing records routing.
    audit: { routed: () => undefined },
    runner: createAgentHostHelperRunner(() => options.helpers?.()),
    systemOwnerId: options.systemOwnerId,
    cancelledBy: 'core-daemon',
  });

  const handlers = broker.handlers();
  const module = defineRuntimeModule({
    name: 'worker.agent.hostRequests',
    plane: 'worker',
    definitions: {
      queries: {},
      instructions: WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
      streams: WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: handlers.instructions,
      streams: handlers.streams,
    },
    // Revision 2: owners opt in to route lookups (CAN-9909 QR-4).
    schemaRevisions: WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  });

  return {
    service: host.service,
    queue,
    module,
    owner: hostOwnerPorts,
    ownerPorts: { policy: ownerPorts.policy },
    claudeWorkerApprovals,
    raiseModelOwnerRequest: (post, signal) =>
      raiseAgentOwnerRequest(modelOwnerDeps, post, signal),
    ownerSubscribed: () => broker.ownerSubscribed(),
    close: async () => {
      claudeWorkerApprovals.close();
      hostOwnerPorts.close();
      broker.close();
      queue.shutdown();
      await dispatcher?.shutdown();
    },
  };
}
