import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { StructuredHelperService } from '@canopy/core-runtime/node/agent/helpers';
import { AgentHostRequestRefusedError } from '@canopy/core-runtime/node/agent/host-requests';
import type { ProcessPidFiles } from '@canopy/core-runtime/node/agent/process-pid-files';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX,
  WORKER_AGENT_HELPER_REQUEST_INSTRUCTION_DEFINITIONS,
  type WorkerAgentHelperRequestParams,
  type WorkerAgentHelperRequestResult,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonHelperHost,
  type DaemonHelperHost,
} from './agent-helper-runs';
import {
  createDaemonAgentWorker,
  type DaemonAgentWorker,
} from './agent-host-worker';
import { createDaemonAgentHostPort } from './execution-hosts';
import type { createExecutionProcessServices } from '@canopy/core-platform';

/*
 * The daemon's portable helper requests (CAN-9909 H0+H1, Ruling 19:45).
 *
 * Electron main sends `worker.agent.helper.request` on its owner connection
 * for every kind in `HELPER_DAEMON_KINDS`, except on an account proxy, model
 * gateway or AI Credits route, which main runs itself (QR-4). The request is
 * plain data. The daemon runs it through its structured helper
 * host: the stored-policy check and route resolution go back to the owner
 * over `worker.agent.hostRequests` (QR-4: proxy, gateway and AI Credits
 * routes answer `unavailable`), the operation ledger records a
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
  if (error instanceof Error && error.message === POLICY_REFUSED)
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

/** Runs one portable request on the daemon's structured helper service. */
export async function runDaemonHelperRequest(
  service: StructuredHelperService,
  dataRoot: string,
  params: WorkerAgentHelperRequestParams,
  signal: AbortSignal,
): Promise<WorkerAgentHelperRequestResult> {
  const candidates: unknown[] = [];
  const abortController = new AbortController();
  try {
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
      cwd: dataRoot,
      systemPrompt: params.systemPrompt,
      userMessage: params.userMessage,
      schema: params.schema,
      maxTurns: params.maxTurns,
      timeoutMs: params.timeoutMs,
      localMemoryEnabled: params.localMemoryEnabled,
      routing: params.routing,
      policyRefusalMessage: POLICY_REFUSED,
      signal,
      abortController,
      // Keeps every answer for the owner's predicate, as the agent host's
      // own runner does; no answer is chosen here.
      isResult: (value): value is unknown => {
        if (candidates.length < WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX)
          candidates.push(value);
        return false;
      },
    });
    return {
      kind: params.kind,
      candidates: candidates as WorkerAgentHelperRequestResult['candidates'],
      usage: { ...usage },
    };
  } catch (error) {
    throw requestError(error, signal);
  }
}

/** Adds `worker.agent.helper.request` to the owner channel module. */
function withHelperRequests(
  module: RuntimeModule,
  service: StructuredHelperService,
  dataRoot: string,
): RuntimeModule {
  const request = (
    params: WorkerAgentHelperRequestParams,
    context: CanopyHandlerContext,
  ): Promise<WorkerAgentHelperRequestResult> =>
    runDaemonHelperRequest(service, dataRoot, params, context.signal);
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
  /** The helper host the agent-host gate composed, if it did. */
  readonly helperHost: DaemonHelperHost | undefined;
  /** The daemon's operation ledger; absent, no helper is served. */
  readonly operations: OperationServicePort | undefined;
  readonly systemOwnerId: string;
  readonly os: PlatformOperatingSystem;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly dataRoot: string;
  readonly executionServices: () => ReturnType<
    typeof createExecutionProcessServices
  >;
  readonly pidFiles: ProcessPidFiles;
  readonly ownership: readonly StorageOwnershipRow[];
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
      module: withHelperRequests(gated.module, gated.service, options.dataRoot),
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
  });
  return {
    ...host,
    module: withHelperRequests(host.module, host.service, options.dataRoot),
    close: async () => {
      lifetime.abort();
      await host.close();
      await worker?.stop?.[5]?.(lifetime.signal);
    },
  };
}
