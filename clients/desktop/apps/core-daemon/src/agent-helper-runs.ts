import { createBrokeredHelperRuntime } from './agent-brokered-helper';
import type { HelperCredentialAuthority } from './agent-helper-broker';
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
  DAEMON_HELPER_RUN_RECORDING,
  WORKER_AGENT_HELPER_DAEMON_RUN_KIND,
  WORKER_AGENT_HELPER_RUN,
  type HelperExecutionWorker,
  type HelperPolicyPreflight,
  type StructuredHelperRunner,
  type StructuredHelperService,
  type ConnectorReadDispatchGuard,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  AgentHostRequestBroker,
  createAgentHostOwnerPorts,
  createClaudeTerminalOwnerPort,
  createClaudeWorkerToolApprovalPort,
  createOwnerHelperPorts,
  type AgentHostOwnerPorts,
  type AgentCustodyMode,
  type ClaudeTerminalOwnerPort,
  type ClaudeWorkerToolApprovalPort,
  type OwnerHelperPorts,
} from '@canopy/core-runtime/node/agent/host-requests';
import {
  DAEMON_AGENT_HELPER_USAGE_KEYS,
  type DaemonAgentHelperUsage,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import {
  createDaemonTurnCredentials,
  type DaemonTurnCredentials,
} from './chat-turn-credentials';
import type { DaemonSelfCustody } from './agent-self-custody';
import { typeCustodyRefusals } from './agent-self-custody-claude';
import {
  createDaemonTurnModelDefault,
  type DaemonTurnModelDefault,
} from './chat-turn-model-default';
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
  type WorkerAgentHelperConnectorReadUnavailableStatus,
} from '@canopy/protocol/canopy-core';
import { readCodexSpeedRecord } from '@canopy/protocol/codex-speed';
import type { DaemonAgentHelperWorker } from './agent-host-worker';
import {
  createDaemonConnectorReadPorts,
  type DaemonConnectorReadDecisionDeps,
} from './connector-read-helper-policy';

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
 * not forbid other env. Only a New Bot job can redeem a matching
 * one-use ticket for a validated loopback route. Other proxy, gateway
 * and AI Credits routes are refused and released on the owner callback
 * path. The separate brokered instruction uses only daemon custody and
 * the daemon-local policy preflight.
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
export class DaemonHelperRunError extends Error {
  constructor(readonly usage: DaemonAgentHelperUsage) {
    super(DAEMON_HELPER_FAILED_MESSAGE);
    this.name = 'DaemonHelperRunError';
  }
}

/**
 * A connector-read helper run that stopped at init on the agent host because
 * its connector tool was not available, carrying the init status and usage.
 */
export class DaemonConnectorReadUnavailableError extends Error {
  constructor(
    readonly status: WorkerAgentHelperConnectorReadUnavailableStatus,
    readonly usage: DaemonAgentHelperUsage,
  ) {
    super('The connector tool is not available to this helper.');
    this.name = 'ConnectorReadUnavailableError';
  }
}

/**
 * A connector-read helper run whose raw SDK events exceeded the capture cap
 * on the agent host, carrying the usage reported before settlement.
 */
export class DaemonConnectorReadOverflowError extends Error {
  constructor(readonly usage: DaemonAgentHelperUsage) {
    super('The connector read exceeded the raw event capture limit.');
    this.name = 'DaemonConnectorReadOverflowError';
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
      if (
        request.connectorRead !== undefined &&
        (codex ||
          route.providerType !== 'claude' ||
          route.envOverride !== undefined)
      )
        throw canopyCapabilityUnavailableError(
          'A connector read runs only on native Claude.',
        );
      const runAttempt = (): ReturnType<DaemonAgentHelperWorker['run']> =>
        worker.run(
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
            ...(request.connectorRead !== undefined && {
              connectorRead: {
                tool: request.connectorRead.tool,
                disallowedTools: [...request.connectorRead.disallowedTools],
              },
            }),
          },
          abortController.signal,
          request.connectorRead?.beforeDispatch,
        );
      let result = await runAttempt();
      while (
        result.status === 'failed' &&
        result.reason === 'provider_usage_limit' &&
        route.accountProxyRouted &&
        route.waitForQuotaRecovery
      ) {
        const spent = result.usage;
        try {
          await route.waitForQuotaRecovery({}, abortController.signal);
          abortController.signal.throwIfAborted();
          result = await runAttempt();
        } catch {
          if (abortController.signal.aborted)
            throw abortError(abortController.signal);
          throw new DaemonHelperRunError(spent);
        }
        const usage = { ...result.usage };
        for (const key of DAEMON_AGENT_HELPER_USAGE_KEYS) {
          const value = spent[key];
          if (value !== undefined) usage[key] = (usage[key] ?? 0) + value;
        }
        result = { ...result, usage };
      }
      if (
        request.connectorRead !== undefined &&
        'events' in result &&
        result.events !== undefined
      ) {
        for (const event of result.events) request.connectorRead.onEvent(event);
      }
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
      if (result.reason === 'connector_read_unavailable')
        throw new DaemonConnectorReadUnavailableError(
          result.unavailableStatus,
          result.usage,
        );
      if (result.reason === 'connector_read_events_overflow')
        throw new DaemonConnectorReadOverflowError(result.usage);
      if (result.reason === 'no_runner')
        throw canopyCapabilityUnavailableError(
          'The agent host composes no helper runner.',
        );
      throw new DaemonHelperRunError(result.usage);
    },
  };
}

export interface BrokeredHelperBinding {
  readonly credentials: HelperCredentialAuthority;
  readonly policy: HelperPolicyPreflight;
  readonly dataRoot: string;
}

export interface DaemonHelperHost {
  /** Structured helpers for daemon modules (local memory, bot avatars). */
  readonly service: StructuredHelperService;
  /**
   * Structured helpers for connector-read kinds (`gmail_trigger_poll`),
   * using daemon-local policy and native-Claude route decisions with zero
   * reverse callbacks to Electron main.
   */
  readonly connectorReadService: StructuredHelperService;
  /** Revalidates the pinned Cloud snapshot right before launching the worker. */
  readonly revalidateConnectorReadBeforeDispatch: ConnectorReadDispatchGuard;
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
  /** Owner-backed daemon Claude terminal session port (`claudeTerminal.*`, CAN-9905). */
  readonly claudeTerminalOwner: ClaudeTerminalOwnerPort;
  /**
   * Gates and raises an agent-host model routing/invocation request over the
   * owner channel, settling to route flags only (CAN-9909 PR 7a).
   */
  raiseModelOwnerRequest(
    post: DaemonAgentOwnerPost,
    signal: AbortSignal,
  ): Promise<DaemonAgentOwnerOutcome>;
  /** Who settles this channel's requests (CAN-10760). */
  readonly agentCustody: AgentCustodyMode;
  /** Whether an owner subscription is open now. */
  ownerSubscribed(): boolean;
  /**
   * Main's per-attempt chat turn credential attestations (CAN-6995
   * native_auth option A), on this owner channel.
   */
  readonly turnCredentials: DaemonTurnCredentials;
  /**
   * Main's lane-aware default model for a chat turn that names none
   * (`owner.model.default`, CAN-6995 G2-b), on this owner channel.
   */
  readonly modelDefault: DaemonTurnModelDefault;
  close(): Promise<void>;
}

/**
 * Builds the daemon's helper composition. Its `LocalWorkerExecution`
 * registers the `core.delegation` domain for its `worker.agent.helper.run`
 * dispatches, recorded as `worker.agent.helper.daemonRun`, and
 * `CoreHelperRuns` the `core.helper.daemon` domain for
 * `core.helper.daemonRun`, so build it once per operation service. Electron
 * main claims `core.helper.run` and `worker.agent.helper.run` for the helpers
 * it still runs on the same ledger (CAN-9907: one claimant per kind).
 */
export function createDaemonHelperHost(options: {
  operations: OperationServicePort;
  brokered?: BrokeredHelperBinding;
  /** Owner id for helper work no organization owns. */
  systemOwnerId: string;
  /**
   * The agent worker's helper runs, read at run time: the agent worker is
   * composed after this host. Absent, every helper refuses as unavailable.
   */
  helpers?: () => DaemonAgentHelperWorker | undefined;
  /**
   * Daemon-local policy and native-route dependencies for connector-read
   * helper kinds (`gmail_trigger_poll`). Absent, connector reads fail closed.
   */
  connectorRead?: DaemonConnectorReadDecisionDeps;
  /**
   * `daemon` custody (CAN-10760): the daemon's own answers to the agent
   * worker's host requests. Absent is `desktop` custody: only the owner
   * answers, and the daemon never answers for itself.
   */
  selfCustody?: DaemonSelfCustody;
}): DaemonHelperHost {
  const broker = new AgentHostRequestBroker(
    options.selfCustody ? { selfCustody: options.selfCustody.handlers } : {},
  );
  const ownerPorts = createOwnerHelperPorts(broker);
  const hostOwnerPorts = createAgentHostOwnerPorts(broker);
  const claudeWorkerApprovals = createClaudeWorkerToolApprovalPort(broker);
  const attested = createDaemonTurnCredentials({
    owner: {
      raise: (request, signal, raiseOptions) =>
        broker.raise(request, signal, raiseOptions),
      onOwnerLost: (listener) => broker.onOwnerLost(listener),
    },
  });
  const claudeTerminalOwner = createClaudeTerminalOwnerPort(broker);
  const turnCredentials = options.selfCustody
    ? typeCustodyRefusals(attested, options.selfCustody.turns)
    : attested;
  const modelOwnerDeps = createAgentOwnerModelRoutingDeps(
    hostOwnerPorts.modelRouting,
  );
  const queue = new BackgroundHelperQueue();
  // Built on the first helper run, not at startup: until then the daemon
  // claims no operation kind (`core.helper.daemonRun`, and
  // `worker.agent.helper.daemonRun` under `core.delegation`) on the shared
  // operation service. The daemon owns both records (B2); its agent host only
  // runs the provider. Its kinds are its own (CAN-9907): Electron main keeps
  // `core.helper.run` and `worker.agent.helper.run` for its helper runs.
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
      recordedKinds: {
        [WORKER_AGENT_HELPER_RUN]: WORKER_AGENT_HELPER_DAEMON_RUN_KIND,
      },
    });
    helperRuns = new CoreHelperRuns({
      operations: options.operations,
      localWorker,
      recording: DAEMON_HELPER_RUN_RECORDING,
    });
    return helperRuns;
  };
  const runner = createAgentHostHelperRunner(() => options.helpers?.());
  const login = options.selfCustody?.login;
  const connectorReadPorts = createDaemonConnectorReadPorts(
    options.connectorRead && login
      ? {
          ...options.connectorRead,
          requireLiveClaudeLogin: (
            work,
            signal,
          ): Promise<() => Promise<void>> =>
            login.requireConnectorRead(work, signal),
        }
      : options.connectorRead,
  );
  // The staged ledger dispatcher has one registration per operation service.
  // Route its id-only requests to the host that staged the matching run.
  function helperService(): CoreHelperRuns {
    return composeHelperRuns(brokered?.worker ?? host.worker);
  }
  const connectorReadHost = createStructuredHelperHost({
    helperRuns: helperService,
    routes: connectorReadPorts.routes,
    policy: connectorReadPorts.policy,
    audit: { routed: () => undefined },
    runner,
    systemOwnerId: options.systemOwnerId,
    cancelledBy: 'core-daemon',
  });
  const host = createStructuredHelperHost({
    helperRuns: helperService,
    routes: ownerPorts.routes,
    policy: ownerPorts.policy,
    // The daemon has no observed helper tasks yet; nothing records routing.
    audit: { routed: () => undefined },
    runner,
    systemOwnerId: options.systemOwnerId,
    cancelledBy: 'core-daemon',
    fallback: connectorReadHost.worker,
  });

  const binding = options.brokered;
  const brokered =
    binding &&
    createBrokeredHelperRuntime({
      credentials: binding.credentials,
      policy: binding.policy,
      dataRoot: binding.dataRoot,
      createHost: (routes, fallback, policy) =>
        createStructuredHelperHost({
          policy,
          routes,
          systemOwnerId: options.systemOwnerId,
          runner,
          helperRuns: helperService,
          fallback,
          cancelledBy: 'core-daemon',
          audit: { routed: () => undefined },
        }),
      fallback: host.worker,
    });
  const handlers = broker.handlers();
  const module = defineRuntimeModule({
    name: 'worker.agent.hostRequests',
    plane: 'worker',
    definitions: {
      queries: {},
      instructions: {
        ...WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
        ...brokered?.module.definitions.instructions,
      },
      streams: WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: {
        ...handlers.instructions,
        ...brokered?.module.handlers.instructions,
      },
      streams: handlers.streams,
    },
    // Revision 2: owners opt in to route lookups (CAN-9909 QR-4).
    schemaRevisions: WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  });

  return {
    service: host.service,
    connectorReadService: connectorReadHost.service,
    revalidateConnectorReadBeforeDispatch:
      connectorReadPorts.revalidateBeforeDispatch,
    queue,
    module,
    owner: hostOwnerPorts,
    ownerPorts: { policy: ownerPorts.policy },
    claudeWorkerApprovals,
    claudeTerminalOwner,
    raiseModelOwnerRequest: (post, signal) =>
      raiseAgentOwnerRequest(modelOwnerDeps, post, signal),
    agentCustody: options.selfCustody ? 'daemon' : 'desktop',
    ownerSubscribed: () => broker.ownerSubscribed(),
    turnCredentials,
    modelDefault: createDaemonTurnModelDefault({
      raise: (request, signal, raiseOptions) =>
        broker.raise(request, signal, raiseOptions),
    }),
    close: async () => {
      turnCredentials.close();
      claudeWorkerApprovals.close();
      hostOwnerPorts.close();
      broker.close();
      brokered?.close();
      queue.shutdown();
      await dispatcher?.shutdown();
    },
  };
}
