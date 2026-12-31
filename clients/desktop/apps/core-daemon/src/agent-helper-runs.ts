import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { AgentHostClaudeModSurfacePush } from '@canopy/core-runtime/node/agent/host-hooks';
import {
  announceDaemonFileComments,
  announceDaemonPlanComments,
  raiseDaemonShowFiles,
  raiseDaemonTurnCapabilities,
  releaseDaemonTurnMcpServers,
  type DaemonFileCommentsChange,
  type DaemonPlanCommentsChange,
  type DaemonShowFilesRequest,
  type DaemonTurnCapabilitiesRequest,
} from './agent-interface-requests';
import type { DaemonSecretApp } from './agent-secret-turn-guard';
import { createDaemonSecretApp } from './agent-secret-turn-tools';
import { createBrokeredHelperRuntime } from './agent-brokered-helper';
import type { HelperCredentialAuthority } from './agent-helper-broker';
import type { MainHostedOwnerEvents } from './chat-turn-main-hosted';
import {
  raiseDaemonAgentItems,
  type AskAgentItems,
} from './delegate-agent-items';
import {
  raiseDaemonTurnModelGateway,
  type DaemonTurnModelGatewayCheck,
} from './chat-turn-model-gateway';
import type { MainHostedRaise } from './chat-turn-main-hosted-controls';
import {
  canopyCapabilityUnavailableError,
  createCanopyDispatcher,
  createDirectLocalWorkerTransport,
  createWorkerExecutorReceipts,
  defineRuntimeModule,
  type ExecutionWakeLock,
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
  type AgentHostRequestOf,
  type AgentHostResultOf,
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
import type { SignedInAccountReader } from './chat-turn-expected-account';
import type { DaemonClaudeFolders } from './claude-folder';
import type { DaemonSelfCustody } from './agent-self-custody';
import {
  DAEMON_STAND_IN_KINDS,
  DAEMON_STAND_IN_TURN_KINDS,
  joinTurnCredentials,
  type DaemonAgentStandIn,
} from './agent-stand-in';
import { typeCustodyRefusals } from './agent-self-custody-claude';
import { keepAwakeWhileTurnsRun } from './agent-self-custody-host';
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
  MAIN_HOSTED_OFFER_ANSWER_MS,
  WORKER_AGENT_HELPER_INSTRUCTION_DEFINITIONS,
  WorkerAgentHostActionRequestSchema,
  type VoiceBridgeIdentity,
  WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type WorkerAgentHelperConnectorReadUnavailableStatus,
  type WorkerAgentAppToolResult,
  type WorkerAgentShowFilesResult,
  type WorkerAgentTurnCapabilities,
} from '@canopy/protocol/canopy-core';
import {
  raiseDaemonAppTool,
  raiseDaemonBotTool,
  type DaemonAppToolRunRequest,
  type DaemonBotToolRunRequest,
} from './agent-app-tool-requests';
import {
  createDaemonVisualRenderer,
  type DaemonVisualRenderer,
} from './agent-visual-requests';
import {
  createDaemonCopilotLender,
  type DaemonCopilotLender,
} from './copilot-sign-in-lender';
import {
  raiseDaemonOpenCodeSignIn,
  type DaemonOpenCodeSignInAsk,
} from './opencode-sign-in';
import {
  raiseDaemonTurnShellVariables,
  readServiceTurnShell,
  type DaemonTurnShellAsk,
} from './turn-shell-environment';
import { readCodexSpeedRecord } from '@canopy/protocol/codex-speed';
import { registerDaemonPromptSuggestionHost } from './agent-claude-suggestions';
import type { DaemonAgentHelperWorker } from './agent-host-worker';
import {
  createDaemonConnectorReadPorts,
  type DaemonConnectorReadDecisionDeps,
} from './connector-read-helper-policy';

const PENDING_SUGGESTIONS_MAX = 16;
const PROMPT_SUGGESTION_DEADLINE_MS = 5_000;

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

export const DAEMON_HELPER_FAILED_MESSAGE = 'The helper model run failed.';

export class DaemonHelperRunError extends Error {
  constructor(readonly usage: DaemonAgentHelperUsage) {
    super(DAEMON_HELPER_FAILED_MESSAGE);
    this.name = 'DaemonHelperRunError';
  }
}

export class DaemonConnectorReadUnavailableError extends Error {
  constructor(
    readonly status: WorkerAgentHelperConnectorReadUnavailableStatus,
    readonly usage: DaemonAgentHelperUsage,
  ) {
    super('The connector tool is not available to this helper.');
    this.name = 'ConnectorReadUnavailableError';
  }
}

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
      const codex = route.harness === 'codex';
      if (!codex && route.providerType === 'codex')
        throw canopyCapabilityUnavailableError(
          'This daemon runs no Codex provider on a Claude harness.',
        );
      const codexSpeed = codex
        ? (readCodexSpeedRecord(request.modelConfig) ?? 'standard')
        : undefined;
      if (codexSpeed === 'ultrafast')
        throw canopyCapabilityUnavailableError(
          'This daemon cannot confirm Ultra fast for a helper model.',
        );
      if (
        request.connectorRead !== undefined &&
        (route.beforeDispatch !== undefined ||
          codex ||
          route.providerType !== 'claude' ||
          route.envOverride !== undefined)
      )
        throw canopyCapabilityUnavailableError(
          'A connector read runs only on native Claude.',
        );
      const signal = route.revoked
        ? AbortSignal.any([abortController.signal, route.revoked])
        : abortController.signal;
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
            ...(route.serviceLogin && { serviceLogin: true as const }),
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
          signal,
          route.beforeDispatch ?? request.connectorRead?.beforeDispatch,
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
      if (result.status === 'cancelled' || signal.aborted)
        throw abortError(signal);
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
  readonly raiseMainHosted: MainHostedRaise;
  readonly mainHostedOwner: MainHostedOwnerEvents;
  readonly service: StructuredHelperService;
  readonly connectorReadService: StructuredHelperService;
  readonly revalidateConnectorReadBeforeDispatch: ConnectorReadDispatchGuard;
  readonly queue: BackgroundHelperQueue;
  readonly module: RuntimeModule;
  publishClaudeModSurfacePush(update: AgentHostClaudeModSurfacePush): void;
  readonly fileCommentsChanged: (change: DaemonFileCommentsChange) => void;
  readonly planCommentsChanged: (change: DaemonPlanCommentsChange) => void;
  readonly turnCapabilities: (
    request: DaemonTurnCapabilitiesRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentTurnCapabilities>;
  readonly releaseTurnMcpServers: (leaseId: string) => void;
  readonly turnShellVariables: DaemonTurnShellAsk;
  readonly cursorFeedback: (
    feedback: AgentHostRequestOf<'owner.cursor.feedback'>['feedback'],
    signal: AbortSignal,
  ) => Promise<AgentHostResultOf<'owner.cursor.feedback'> | undefined>;
  readonly openCodeSignIn: DaemonOpenCodeSignInAsk;
  readonly copilotLender: DaemonCopilotLender;
  readonly agentSecrets: DaemonSecretApp;
  readonly turnModelGateway: DaemonTurnModelGatewayCheck;
  readonly agentItems: AskAgentItems;
  readonly showFiles: (
    request: DaemonShowFilesRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentShowFilesResult>;
  readonly runBotTool: (
    request: DaemonBotToolRunRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentAppToolResult>;
  readonly runAppTool: (
    request: DaemonAppToolRunRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentAppToolResult>;
  readonly appSetsBaseBranch: () => boolean;
  readonly renderVisual: DaemonVisualRenderer;
  readonly checkVoicePairing: (
    bridge: VoiceBridgeIdentity,
    ask?: { readonly fullWindow: true },
  ) => Promise<
    | {
        paired: boolean;
        connectionUnknown?: true;
        fullWindow?: true;
        senderLabel?: string;
        reason?: 'revoked' | 'other_run';
        devicePaired?: true;
      }
    | undefined
  >;
  readonly owner: AgentHostOwnerPorts;
  readonly ownerPorts: Pick<OwnerHelperPorts, 'policy'>;
  readonly claudeWorkerApprovals: ClaudeWorkerToolApprovalPort;
  readonly claudeTerminalOwner: ClaudeTerminalOwnerPort;
  raiseModelOwnerRequest(
    post: DaemonAgentOwnerPost,
    signal: AbortSignal,
  ): Promise<DaemonAgentOwnerOutcome>;
  readonly agentCustody: AgentCustodyMode;
  ownerSubscribed(): boolean;
  ownerServesCoworkCopilot(): boolean;
  onOwnerSubscribed(listener: () => void): () => void;
  readonly turnCredentials: DaemonTurnCredentials;
  standsIn(): boolean;
  serviceLogin(turnRunId: string): string | undefined;
  readonly modelDefault: DaemonTurnModelDefault;
  close(): Promise<void>;
}

export function createDaemonHelperHost(options: {
  onOwnerSubscribed?: () => void;
  operations: OperationServicePort;
  wakeLock?: ExecutionWakeLock;
  brokered?: BrokeredHelperBinding;
  systemOwnerId: string;
  helpers?: () => DaemonAgentHelperWorker | undefined;
  connectorRead?: DaemonConnectorReadDecisionDeps;
  selfCustody?: DaemonSelfCustody;
  standIn?: DaemonAgentStandIn;
  signedInAccount?: SignedInAccountReader;
  claudeFolders?: DaemonClaudeFolders;
}): DaemonHelperHost {
  const standIn = options.selfCustody ? undefined : options.standIn;
  const ownCustody = options.selfCustody ?? standIn?.custody;
  const broker = new AgentHostRequestBroker({
    ...(options.selfCustody && { selfCustody: options.selfCustody.handlers }),
    ...(standIn && {
      standIn: {
        handlers: standIn.custody.handlers,
        kinds: DAEMON_STAND_IN_KINDS,
        bySelfKinds: DAEMON_STAND_IN_TURN_KINDS,
        active: standIn.active,
      },
    }),
  });
  if (options.onOwnerSubscribed)
    broker.onOwnerSubscribed(options.onOwnerSubscribed);
  let pendingSurfaces = 0;
  let pendingSuggestions = 0;
  const ownerPorts = createOwnerHelperPorts(broker, ownCustody?.helperRoutes);
  const hostOwnerPorts = createAgentHostOwnerPorts(broker);
  const brokeredApprovals = createClaudeWorkerToolApprovalPort(broker, {
    os: hostOperatingSystem(),
  });
  const claudeWorkerApprovals =
    options.selfCustody?.claudeWorkers?.bind(brokeredApprovals) ??
    brokeredApprovals;
  const attested = createDaemonTurnCredentials({
    daemonCustody: options.selfCustody !== undefined,
    ...(options.signedInAccount && {
      signedInAccount: options.signedInAccount,
    }),
    ...(options.claudeFolders && { claudeFolders: options.claudeFolders }),
    owner: {
      raise: (request, signal, raiseOptions) =>
        broker.raise(request, signal, raiseOptions),
      onOwnerLost: (listener) => broker.onOwnerLost(listener),
      readsTurnBilling: () => broker.ownerReadsTurnBilling(),
    },
  });
  const claudeTerminalOwner = createClaudeTerminalOwnerPort(broker);
  const underOwnLogin = (
    credentials: DaemonTurnCredentials,
    custody: DaemonSelfCustody,
  ): DaemonTurnCredentials =>
    keepAwakeWhileTurnsRun(
      typeCustodyRefusals(credentials, custody.turns),
      custody.host?.wakeLock,
    );
  const vouchedHere =
    standIn &&
    underOwnLogin(
      createDaemonTurnCredentials({
        daemonCustody: true,
        owner: {
          raise: (request, signal, raiseOptions) =>
            broker.raise(request, signal, { ...raiseOptions, bySelf: true }),
          onOwnerLost: () => (): void => undefined,
        },
      }),
      standIn.custody,
    );
  const turnCredentials = options.selfCustody
    ? underOwnLogin(attested, options.selfCustody)
    : standIn && vouchedHere
      ? joinTurnCredentials(
          keepAwakeWhileTurnsRun(attested, options.wakeLock),
          vouchedHere,
          {
            standsIn: () => broker.standsIn(),
            isStillSignedIn: standIn.isStillSignedIn,
          },
        )
      : keepAwakeWhileTurnsRun(attested, options.wakeLock);
  const forgetSuggestions = registerDaemonPromptSuggestionHost({
    wanted: (turnRunId) =>
      turnCredentials.forRun(turnRunId)?.promptSuggestions === true,
    offer: ({ projectId, worktreeId, chatId, turnUserMessageId, text }) => {
      if (
        !broker.ownerSubscribed() ||
        pendingSuggestions >= PENDING_SUGGESTIONS_MAX
      )
        return;
      const parsed = WorkerAgentHostActionRequestSchema.safeParse({
        kind: 'owner.promptSuggestion.offer',
        projectId,
        worktreeId,
        chatId,
        turnUserMessageId,
        text,
      });
      if (!parsed.success) return;
      const lifetime = new AbortController();
      const unsubscribe = broker.onOwnerLost(() => lifetime.abort());
      pendingSuggestions++;
      void broker
        .raise(parsed.data, lifetime.signal, {
          deadlineMs: PROMPT_SUGGESTION_DEADLINE_MS,
        })
        .catch(() => undefined)
        .finally(() => {
          pendingSuggestions--;
          unsubscribe();
        });
    },
  });
  const modelOwnerDeps = createAgentOwnerModelRoutingDeps(
    hostOwnerPorts.modelRouting,
  );
  const queue = new BackgroundHelperQueue();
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
    schemaRevisions: WORKER_AGENT_HOST_REQUEST_SCHEMA_REVISIONS,
  });

  return {
    service: host.service,
    connectorReadService: connectorReadHost.service,
    revalidateConnectorReadBeforeDispatch:
      connectorReadPorts.revalidateBeforeDispatch,
    queue,
    module,
    fileCommentsChanged: (change) => announceDaemonFileComments(broker, change),
    planCommentsChanged: (change) => announceDaemonPlanComments(broker, change),
    agentSecrets: createDaemonSecretApp(broker),
    showFiles: (request, signal) =>
      raiseDaemonShowFiles(broker, request, signal),
    runBotTool: (request, signal) =>
      raiseDaemonBotTool(broker, request, signal),
    runAppTool: (request, signal) =>
      raiseDaemonAppTool(broker, request, signal),
    appSetsBaseBranch: () => broker.ownerSetsBaseBranch(),
    turnCapabilities: (request, signal) =>
      raiseDaemonTurnCapabilities(broker, request, signal),
    releaseTurnMcpServers: (leaseId) =>
      releaseDaemonTurnMcpServers(broker, leaseId),
    turnModelGateway: (request, signal) =>
      raiseDaemonTurnModelGateway(broker, request, signal),
    renderVisual: createDaemonVisualRenderer(broker),
    agentItems: (request, signal) =>
      raiseDaemonAgentItems(broker, request, signal),
    async turnShellVariables(scope, mcpServerNames, signal, turn) {
      const noApp = standIn?.custody.noApp;
      if (
        noApp &&
        turn &&
        !turn.scheduled &&
        vouchedHere?.forRun(turn.turnRunId)
      ) {
        const answer = await readServiceTurnShell(
          noApp,
          mcpServerNames,
          signal,
        );
        if (answer !== 'no_app') return answer;
      }
      return raiseDaemonTurnShellVariables(
        broker,
        scope,
        mcpServerNames,
        signal,
      );
    },
    cursorFeedback: async (feedback, signal) => {
      if (!broker.ownerSubscribed()) return undefined;
      try {
        const result = await broker.raise(
          { kind: 'owner.cursor.feedback', feedback },
          signal,
          { deadlineMs: 8_000 },
        );
        return result.status === 'cursor.feedback' ? result : undefined;
      } catch (error) {
        signal.throwIfAborted();
        process.stderr.write(
          JSON.stringify({
            level: 'warn',
            component: 'cursor',
            message: 'The app could not check the Cursor account.',
            error: error instanceof Error ? error.name : 'unknown',
          }) + '\n',
        );
        return undefined;
      }
    },
    openCodeSignIn: (names, signal) =>
      raiseDaemonOpenCodeSignIn(broker, names, signal),
    copilotLender: createDaemonCopilotLender(broker),
    publishClaudeModSurfacePush(update) {
      if (!broker.ownerSubscribed() || pendingSurfaces >= 16) return;
      const parsed = WorkerAgentHostActionRequestSchema.safeParse({
        ...update,
        kind: 'owner.claudeMod.surfacePush',
      });
      if (!parsed.success) return;
      const lifetime = new AbortController();
      const unsubscribe = broker.onOwnerLost(() => lifetime.abort());
      pendingSurfaces++;
      void broker
        .raise(parsed.data, lifetime.signal, { deadlineMs: 2000 })
        .catch(() => undefined)
        .finally(() => {
          pendingSurfaces--;
          unsubscribe();
        });
    },
    mainHostedOwner: {
      onOwnerSubscribed: (listener) => broker.onOwnerSubscribed(listener),
      onOwnerLost: (listener) => broker.onOwnerLost(listener),
    },
    async raiseMainHosted(request, signal) {
      if (!broker.ownerSubscribed()) throw new Error('No active turn owner.');
      const lost = new AbortController();
      const unsubscribe = broker.onOwnerLost(() => lost.abort());
      try {
        return await broker.raise(
          request,
          AbortSignal.any([signal, lost.signal]),
          {
            deadlineMs:
              request.kind === 'chatTurn.mainHosted.offer'
                ? MAIN_HOSTED_OFFER_ANSWER_MS
                : 15000,
          },
        );
      } finally {
        unsubscribe();
      }
    },
    async checkVoicePairing(bridge, ask) {
      const result = await broker.raise(
        { kind: 'owner.voice.pairing', bridge, ...ask },
        AbortSignal.timeout(2000),
        { deadlineMs: 2000 },
      );
      return result.status === 'voice.pairing' ? result : undefined;
    },
    owner: hostOwnerPorts,
    ownerPorts: { policy: ownerPorts.policy },
    claudeWorkerApprovals,
    claudeTerminalOwner,
    raiseModelOwnerRequest: (post, signal) =>
      raiseAgentOwnerRequest(modelOwnerDeps, post, signal),
    agentCustody: options.selfCustody ? 'daemon' : 'desktop',
    ownerSubscribed: () => broker.ownerSubscribed(),
    ownerServesCoworkCopilot: () => broker.ownerServesCoworkCopilot(),
    onOwnerSubscribed: (listener) => broker.onOwnerSubscribed(listener),
    turnCredentials,
    standsIn: () => broker.standsIn(),
    serviceLogin: (turnRunId) => vouchedHere?.forRun(turnRunId)?.signIn,
    modelDefault: createDaemonTurnModelDefault(
      {
        raise: (request, signal, raiseOptions) =>
          broker.raise(request, signal, raiseOptions),
        connected: () => broker.ownerSubscribed(),
        answersAnyProvider: () =>
          options.selfCustody !== undefined ||
          broker.ownerAnswersAnyProviderDefaults(),
      },
      {
        ...(options.selfCustody?.appTurnDefault && {
          appTurn: options.selfCustody.appTurnDefault,
        }),
        onRefused: (reason) => {
          process.stderr.write(
            `${JSON.stringify({
              level: 'warn',
              component: 'chat-turn-model-default',
              message: 'A chat turn that names no model got no default model.',
              reason,
            })}\n`,
          );
        },
      },
    ),
    close: async () => {
      forgetSuggestions();
      turnCredentials.close();
      claudeWorkerApprovals.close();
      hostOwnerPorts.close();
      broker.close();
      ownCustody?.host?.close();
      ownCustody?.helperRoutes?.close();
      ownCustody?.claudeWorkers?.close();
      brokered?.close();
      queue.shutdown();
      await dispatcher?.shutdown();
    },
  };
}
