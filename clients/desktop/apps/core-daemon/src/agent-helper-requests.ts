import { parseBotJobSuggestion } from '@canopy/protocol/bots';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  HelperConnectorReadRouteError,
  type StructuredHelperService,
  type ConnectorReadDispatchGuard,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  AgentHostRequestRefusedError,
  AgentHostRouteUnavailableError,
} from '@canopy/core-runtime/node/agent/host-requests';
import type { ProcessPidFiles } from '@canopy/core-runtime/node/agent/process-pid-files';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX,
  type CanopyAgentCustodyMode,
  isBotHelperKind,
  isLeasedHelperKind,
  WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
  WorkerAgentHelperConnectorReadResultSchema,
  type WorkerAgentHelperRequestParams,
  type WorkerAgentHelperRequestResult,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonHelperHost,
  DaemonConnectorReadOverflowError,
  DaemonConnectorReadUnavailableError,
  DaemonHelperRunError,
  type DaemonHelperHost,
  type BrokeredHelperBinding,
} from './agent-helper-runs';
import type { DaemonSelfCustody } from './agent-self-custody';
import {
  claudeLoginProblemOf,
  claudeCustodyAdvice,
  custodyRefusalOf,
} from './agent-self-custody-claude';
import {
  createDaemonAgentWorker,
  type DaemonAgentWorker,
} from './agent-host-worker';
import { createDaemonAgentHostPort } from './execution-hosts';
import {
  bindConnectorReadAdmission,
  ConnectorReadStaleError,
  ConnectorReadUncheckedError,
  NativePreferencesCorruptError,
  NativePreferencesNewerError,
  PREFERENCES_NEWER,
  PREFERENCES_REPAIR,
  withConnectorReadAdmission,
  type DaemonConnectorReadDecisionDeps,
} from './connector-read-helper-policy';
import type { createExecutionProcessServices } from '@canopy/core-platform';

/*
 * The daemon's portable helper requests (CAN-9909 H0+H1, Ruling 19:45).
 *
 * Electron main sends `worker.agent.helper.request` on its owner connection
 * for every kind in `HELPER_DAEMON_KINDS`, except on an account proxy, model
 * gateway or AI Credits route without lease support (QR-4). Generators,
 * Split PR and all three Bot helpers use an owner ticket on these routes. The request is
 * plain data. The daemon runs it through its structured helper
 * host: the stored-policy check and route resolution go back to the owner
 * over `worker.agent.hostRequests` (QR-4: proxy, gateway and AI Credits
 * routes require an owner ticket), the operation ledger records a
 * `core.helper.run`, and the in-process agent host runs the provider
 * report-only in the daemon's data root. The reply carries usage and the JSON
 * values the provider answered with; main's predicate picks among them.
 *
 * Where the agent-host gate already composed a helper host (the 13-row
 * activation, or a test seam), this only adds the instruction to it.
 * Otherwise it composes a helpers-only host whose agent worker starts on the
 * first request, so a daemon that never runs a helper launches nothing.
 * Turns, subagents and the chat host stay behind the gate.
 */

/** The policy refusal's message; it never leaves this module. */
const POLICY_REFUSED = 'The stored model policy blocks this helper model.';

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.agent.helperUnavailable',
    message,
    retry: { kind: 'never' },
  });
}

/**
 * Maps a helper failure to the request's typed error, with a fixed message:
 * no provider, route or error text reaches the owner. A cancel keeps its own
 * error for the dispatcher to answer.
 */
function requestError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return error;
  if (
    error instanceof Error &&
    (error.message === POLICY_REFUSED ||
      error.name === 'HelperPolicyBlockedError')
  )
    return new CanopyOperationError({
      kind: 'permission_denied',
      code: 'worker.agent.helperPolicyBlocked',
      message: 'The organization model policy blocks this helper model.',
      retry: { kind: 'never' },
    });
  if (
    error instanceof AgentHostRequestRefusedError ||
    (error instanceof CanopyOperationError &&
      (error.payload.kind === 'capability_unavailable' ||
        error.payload.kind === 'unavailable')) ||
    (error instanceof Error && error.name === 'HelperWorkerUnavailableError')
  )
    return unavailable('The background service cannot run this helper.');
  return new CanopyOperationError({
    kind: 'internal',
    code: 'worker.agent.helperFailed',
    message: 'The helper model run failed.',
    retry: { kind: 'never' },
  });
}

function isConnectorReadRouteError(error: unknown): boolean {
  return (
    error instanceof HelperConnectorReadRouteError ||
    error instanceof AgentHostRouteUnavailableError ||
    (error instanceof Error && error.name === 'HelperConnectorReadRouteError')
  );
}

/**
 * The connector read needs the person's own Claude sign-in. `error` is the
 * refusal of `daemon` custody's check, which also says what is wrong.
 */
function connectorReadRouteRefused(error?: unknown): CanopyOperationError {
  const problem = claudeLoginProblemOf(error);
  const advice =
    error instanceof NativePreferencesCorruptError
      ? PREFERENCES_REPAIR
      : error instanceof NativePreferencesNewerError
        ? PREFERENCES_NEWER
        : claudeCustodyAdvice(error);
  if (advice)
    return new CanopyOperationError({
      kind: 'capability_unavailable',
      code: 'worker.agent.helperConnectorReadRoute',
      message: advice,
      details: { reason: 'route_unsupported' },
      retry: { kind: 'never' },
    });
  // Not a refusal of the login: nothing ran, and asking again may pass,
  // though not with an admission or account that is gone.
  if (problem === 'unchecked' || error instanceof ConnectorReadUncheckedError)
    return new CanopyOperationError({
      kind: 'capability_unavailable',
      code: 'worker.agent.helperUnavailable',
      message: 'The Claude sign-in could not be checked. Try again.',
      details: { reason: 'login_unchecked' },
      retry: {
        kind:
          error instanceof ConnectorReadStaleError ? 'never' : 'same_request',
      },
    });
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.agent.helperConnectorReadRoute',
    message:
      problem === 'unsupported'
        ? 'This helper runs only on a Claude subscription login, for work allowed to use it.'
        : 'This helper runs only on your own Claude sign-in.',
    ...(problem && {
      details: {
        reason:
          problem === 'signed_out'
            ? 'native_auth'
            : custodyRefusalOf(error).reason === 'route_unsupported'
              ? 'route_unsupported'
              : 'subscription_required',
      },
    }),
    retry: { kind: 'never' },
  });
}

/** Runs one portable request on the daemon's structured helper service. */
export async function runDaemonHelperRequest(
  service: StructuredHelperService,
  dataRoot: string,
  params: WorkerAgentHelperRequestParams,
  signal: AbortSignal,
  revalidateConnectorReadBeforeDispatch?: ConnectorReadDispatchGuard,
): Promise<WorkerAgentHelperRequestResult> {
  const bot = isBotHelperKind(params.kind);
  const job = params.kind === 'bot_job_suggestion';
  if (
    params.routing.proxyTicket &&
    (!isLeasedHelperKind(params.kind) || params.routing.onDeviceOnly)
  ) {
    throw unavailable('The helper cannot redeem a proxy route.');
  }
  const candidates: unknown[] = [];
  const events: unknown[] = [];
  const abortController = new AbortController();
  const connectorReadParams = params.connectorRead;
  // A connector read runs in a fresh empty folder removed after it: the turn
  // loads no project settings, and nothing it could leave there outlives the
  // run.
  let tempCwd: string | undefined;
  const runRequest = async (): Promise<WorkerAgentHelperRequestResult> => {
    try {
      if (connectorReadParams !== undefined) {
        tempCwd = await mkdtemp(join(tmpdir(), 'gmail-trigger-poll-'));
      }
      const { usage } = await service.run({
        kind: params.kind,
        runnerKind: params.kind,
        label: params.label,
        model: params.model,
        ...(params.thinkingLevel !== undefined && {
          thinkingLevel: params.thinkingLevel,
        }),
        ...(params.workspaceId !== undefined && {
          workspaceId: params.workspaceId,
        }),
        ...(params.workOwner !== undefined && { workOwner: params.workOwner }),
        cwd: tempCwd ?? dataRoot,
        systemPrompt: params.systemPrompt,
        userMessage: params.userMessage,
        schema: params.schema,
        maxTurns: bot ? Math.min(params.maxTurns, 2) : params.maxTurns,
        timeoutMs: bot
          ? Math.min(params.timeoutMs, job ? 30_000 : 60_000)
          : params.timeoutMs,
        ...(bot && { ephemeralSession: true }),
        localMemoryEnabled: params.localMemoryEnabled,
        routing: params.routing,
        policyRefusalMessage: POLICY_REFUSED,
        signal,
        abortController,
        ...(connectorReadParams !== undefined && {
          connectorRead: {
            ...(revalidateConnectorReadBeforeDispatch && {
              beforeDispatch: bindConnectorReadAdmission(
                revalidateConnectorReadBeforeDispatch,
              ),
            }),
            tool: connectorReadParams.tool,
            disallowedTools: connectorReadParams.disallowedTools,
            onEvent: (event): void => {
              events.push(event);
            },
          },
        }),
        // New Bot receives only the first safe prefill. Other kinds keep their owner predicates.
        isResult: (value): value is unknown => {
          if (job) {
            const checked = parseBotJobSuggestion(value);
            if (!checked) return false;
            if (candidates.length === 0) candidates.push(checked);
            return true;
          }
          if (candidates.length < WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX)
            candidates.push(value);
          return false;
        },
      });
      return {
        kind: params.kind,
        candidates: candidates as WorkerAgentHelperRequestResult['candidates'],
        usage: { ...usage },
        ...(connectorReadParams !== undefined && {
          connectorRead: WorkerAgentHelperConnectorReadResultSchema.parse({
            events,
            status: 'ok',
          }),
        }),
      };
    } catch (error) {
      if (signal.aborted) throw error;
      if (connectorReadParams !== undefined) {
        // Before the deadline case below: a check it cut short is a refusal.
        if (claudeLoginProblemOf(error) !== undefined)
          throw connectorReadRouteRefused(error);
        if (error instanceof DaemonConnectorReadUnavailableError) {
          return {
            kind: params.kind,
            candidates: [],
            usage: { ...error.usage },
            connectorRead: WorkerAgentHelperConnectorReadResultSchema.parse({
              events,
              status: 'unavailable',
              unavailableStatus: error.status,
            }),
          };
        }
        if (error instanceof DaemonConnectorReadOverflowError) {
          return {
            kind: params.kind,
            candidates: [],
            usage: { ...error.usage },
            connectorRead: WorkerAgentHelperConnectorReadResultSchema.parse({
              events,
              status: 'overflow',
            }),
          };
        }
        if (error instanceof DaemonHelperRunError) {
          return {
            kind: params.kind,
            candidates: [],
            usage: { ...error.usage },
            connectorRead: WorkerAgentHelperConnectorReadResultSchema.parse({
              events,
              status: 'failed',
            }),
          };
        }
        if (abortController.signal.aborted) {
          // The helper's own deadline (not the caller's signal) aborted the run;
          // preserve any events captured before the timeout so the caller can
          // keep a verified search result and token usage.
          return {
            kind: params.kind,
            candidates: [],
            usage: {},
            connectorRead: WorkerAgentHelperConnectorReadResultSchema.parse({
              events,
              status: 'failed',
            }),
          };
        }
        if (isConnectorReadRouteError(error))
          throw connectorReadRouteRefused(error);
      }
      if (params.routing.proxyTicket && error instanceof DaemonHelperRunError)
        throw new CanopyOperationError({
          kind: 'internal',
          code: 'worker.agent.helperFailed',
          message: 'The helper model run failed.',
          details: { usage: { ...error.usage } },
          retry: { kind: 'never' },
        });
      throw requestError(error, signal);
    } finally {
      if (tempCwd !== undefined) {
        try {
          await rm(tempCwd, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          // Best-effort cleanup: Windows EBUSY/EPERM must never replace a
          // settled connector-read result.
        }
      }
    }
  };
  return connectorReadParams !== undefined
    ? withConnectorReadAdmission(connectorReadParams.custody, runRequest)
    : runRequest();
}

/** Adds `worker.agent.helper.request` to the owner channel module. */
function withHelperRequests(
  module: RuntimeModule,
  service: StructuredHelperService,
  connectorReadService: StructuredHelperService,
  revalidateConnectorReadBeforeDispatch: ConnectorReadDispatchGuard,
  dataRoot: string,
): RuntimeModule {
  const request = (
    params: WorkerAgentHelperRequestParams,
    context: CanopyHandlerContext,
  ): Promise<WorkerAgentHelperRequestResult> =>
    runDaemonHelperRequest(
      params.connectorRead !== undefined ? connectorReadService : service,
      dataRoot,
      params,
      context.signal,
      params.connectorRead !== undefined
        ? revalidateConnectorReadBeforeDispatch
        : undefined,
    );
  return {
    ...module,
    definitions: {
      ...module.definitions,
      instructions: {
        ...module.definitions.instructions,
        ...WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
      },
    },
    handlers: {
      ...module.handlers,
      instructions: {
        ...module.handlers.instructions,
        'worker.agent.helper.request': request,
      },
    },
  };
}

export interface DaemonHelperRequestOptions {
  readonly brokered?: BrokeredHelperBinding;
  /** The helper host the agent-host gate composed, if it did. */
  readonly helperHost: DaemonHelperHost | undefined;
  /** The daemon's operation ledger; absent, no helper is served. */
  readonly operations: OperationServicePort | undefined;
  readonly systemOwnerId: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly dataRoot: string;
  /** The daemon's resolved secure data root, for the helpers' Codex denies. */
  readonly secureDataRoot?: string;
  readonly executionServices: () => ReturnType<
    typeof createExecutionProcessServices
  >;
  readonly pidFiles: ProcessPidFiles;
  readonly ownership: readonly StorageOwnershipRow[];
  /** Daemon-local policy and native-route dependencies for connector reads. */
  readonly connectorRead?: DaemonConnectorReadDecisionDeps;
  /** Whose login the helpers run on; missing, they are held to `daemon`'s. */
  readonly agentCustody?: CanopyAgentCustodyMode;
  /** `daemon` custody's own answers (CAN-10760); absent is `desktop`. */
  readonly selfCustody?: DaemonSelfCustody;
}

/**
 * The daemon's helper host with `worker.agent.helper.request` on its owner
 * channel. Its owner holds `worker.agent.host`, which the daemon grants
 * wherever a helper host is composed.
 */
export function composeDaemonHelperRequests(
  options: DaemonHelperRequestOptions,
): DaemonHelperHost | undefined {
  const gated = options.helperHost;
  if (gated)
    return {
      ...gated,
      module: withHelperRequests(
        gated.module,
        gated.service,
        gated.connectorReadService,
        gated.revalidateConnectorReadBeforeDispatch,
        options.dataRoot,
      ),
    };
  const operations = options.operations;
  if (!operations) return undefined;
  const lifetime = new AbortController();
  let worker: DaemonAgentWorker | undefined;
  const helpers = (): DaemonAgentWorker['helpers'] | undefined => {
    if (lifetime.signal.aborted) return undefined;
    if (!worker) {
      const processes = options.executionServices();
      worker = createDaemonAgentWorker({
        os: options.os,
        environment: options.environment,
        hosts: createDaemonAgentHostPort({
          os: options.os,
          services: processes,
          cwd: options.dataRoot,
          ...(options.secureDataRoot !== undefined && {
            secureDataRoot: options.secureDataRoot,
          }),
          ...(options.agentCustody && { agentCustody: options.agentCustody }),
        }),
        dataRoot: options.dataRoot,
        pidFiles: options.pidFiles,
        ownership: options.ownership,
        shutdown: () => processes.shutdown(),
      });
      // The reap at start settles before the first helper launches.
      void worker.start?.(lifetime.signal);
    }
    return worker.helpers;
  };
  const host = createDaemonHelperHost({
    operations,
    systemOwnerId: options.systemOwnerId,
    helpers,
    ...(options.brokered && { brokered: options.brokered }),
    ...(options.connectorRead !== undefined && {
      connectorRead: options.connectorRead,
    }),
    ...(options.selfCustody && { selfCustody: options.selfCustody }),
  });
  return {
    ...host,
    module: withHelperRequests(
      host.module,
      host.service,
      host.connectorReadService,
      host.revalidateConnectorReadBeforeDispatch,
      options.dataRoot,
    ),
    close: async () => {
      lifetime.abort();
      await host.close();
      await worker?.stop?.[5]?.(lifetime.signal);
    },
  };
}
