import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  HelperPolicyBlockedError,
  HelperWorkerUnavailableError,
  helperIdempotencyKeyReusedError,
  type HelperPolicyPreflight,
  type HelperRouteHost,
  type HelperExecutionWorker,
  type StructuredHelperService,
} from '@canopy/core-runtime/node/agent/helpers';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  WorkerAgentHelperUsageSchema,
  WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX,
} from '@canopy/protocol/canopy-core';
import {
  BROKERED_HELPER_INSTRUCTIONS,
  BrokeredHelperResultSchema,
  type BrokeredHelperParams,
  type BrokeredHelperResult,
} from '@canopy/protocol/canopy-core/worker/agent-brokered-helper';
import {
  openHelperBrokerRoute,
  type HelperCredentialAuthority,
} from './agent-helper-broker';

interface BrokeredHelperOptions {
  readonly credentials: HelperCredentialAuthority;
  /** The stored organization model policy, for requested and served models. */
  readonly policy: HelperPolicyPreflight;
  readonly dataRoot: string;
  createHost(
    routes: HelperRouteHost,
    fallback: HelperExecutionWorker,
    policy: HelperPolicyPreflight,
  ): {
    readonly service: StructuredHelperService;
    readonly worker: HelperExecutionWorker;
  };
  readonly fallback: HelperExecutionWorker;
}

export interface BrokeredHelperRuntime {
  readonly module: RuntimeModule;
  readonly worker: HelperExecutionWorker;
  close(): void;
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'worker.agent.helperUnavailable',
    message: 'The background service cannot run this helper.',
    retry: { kind: 'never' },
  });
}

/**
 * A policy lookup that throws decides nothing: the helper is unavailable, not
 * a failed model run, and it never launches.
 */
function failClosedPolicy(
  policy: HelperPolicyPreflight,
): HelperPolicyPreflight {
  return {
    isBlocked: async (request, signal) => {
      try {
        return await policy.isBlocked(request, signal);
      } catch {
        signal?.throwIfAborted();
        throw new HelperWorkerUnavailableError();
      }
    },
  };
}

async function execute(
  service: StructuredHelperService,
  dataRoot: string,
  params: BrokeredHelperParams,
  signal: AbortSignal,
): Promise<BrokeredHelperResult> {
  const { helperRunId, kind } = params;
  const candidates: unknown[] = [];
  try {
    signal.throwIfAborted();
    const { usage } = await service.run({
      label: params.label,
      model: params.model,
      systemPrompt: params.systemPrompt,
      userMessage: params.userMessage,
      schema: params.schema,
      maxTurns: params.maxTurns,
      timeoutMs: params.timeoutMs,
      localMemoryEnabled: params.localMemoryEnabled,
      routing: params.routing,
      ...(params.thinkingLevel !== undefined && {
        thinkingLevel: params.thinkingLevel,
      }),
      ...(params.workspaceId !== undefined && {
        workspaceId: params.workspaceId,
      }),
      ...(params.workOwner !== undefined && { workOwner: params.workOwner }),
      kind,
      runnerKind: kind,
      cwd: dataRoot,
      isolated: true,
      policyRefusalMessage:
        'The organization model policy blocks this helper model.',
      signal,
      // The desktop owns the predicate. Collect bounded candidates without
      // recording prompt or response content on the private child operation.
      // The agent host runner already returns at most this many candidates
      // (helper-runner.ts), as for `worker.agent.helper.request`; an answer
      // after that many rejected ones is not seen here. Main's in-process
      // path, which serves these routes until a daemon has custody, applies
      // the predicate directly and has no such bound.
      isResult: (value): value is unknown => {
        if (candidates.length < WORKER_AGENT_HELPER_REQUEST_CANDIDATES_MAX)
          candidates.push(value);
        return false;
      },
    });
    signal.throwIfAborted();
    return BrokeredHelperResultSchema.parse({
      helperRunId,
      kind,
      usage,
      candidates,
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof HelperPolicyBlockedError)
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: 'worker.agent.helperPolicyBlocked',
        message: 'The organization model policy blocks this helper model.',
        retry: { kind: 'never' },
      });
    if (
      error instanceof HelperWorkerUnavailableError ||
      (error instanceof CanopyOperationError &&
        error.payload.kind === 'capability_unavailable')
    )
      throw unavailable();
    const usage = WorkerAgentHelperUsageSchema.safeParse(
      error instanceof Error && 'usage' in error ? error.usage : undefined,
    );
    throw new CanopyOperationError({
      kind: 'internal',
      code: 'worker.agent.helperFailed',
      message: 'The helper model run failed.',
      ...(usage.success && { details: { usage: usage.data } }),
      retry: { kind: 'never' },
    });
  }
}

export function createBrokeredHelperRuntime(
  options: BrokeredHelperOptions,
): BrokeredHelperRuntime {
  const lifetime = new AbortController();
  // Each host binds a single funding expectation. The shared private worker
  // finds the staging host by run id, even with simultaneous dissimilar calls.
  let worker = options.fallback;
  const policy = failClosedPolicy(options.policy);
  function bind(
    funding: BrokeredHelperParams['funding'],
  ): StructuredHelperService {
    const host = options.createHost(
      {
        resolve: (request, signal) =>
          openHelperBrokerRoute(
            options.credentials,
            policy,
            funding,
            request,
            signal,
          ),
      },
      worker,
      policy,
    );
    worker = host.worker;
    return host.service;
  }
  const services = {
    'model-gateway': bind('model-gateway'),
    'account-proxy': bind('account-proxy'),
    'ai-credits': bind('ai-credits'),
  };
  // Each reply can carry up to four full candidates. Keep the replay window
  // small and scoped to this daemon lifetime.
  const outcomes = new KeyedOutcomes<BrokeredHelperResult>({
    reusedError: helperIdempotencyKeyReusedError,
    max: 16,
  });
  const module = defineRuntimeModule({
    name: 'worker.agent.helper.run',
    plane: 'worker',
    definitions: {
      queries: {},
      instructions: BROKERED_HELPER_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'worker.agent.helper.run': async (params, context) => {
          if (lifetime.signal.aborted) throw unavailable();
          if (context.metadata.idempotencyKey !== params.helperRunId)
            throw helperIdempotencyKeyReusedError();
          return outcomes.run(context, params, () =>
            execute(
              services[params.funding],
              options.dataRoot,
              params,
              AbortSignal.any([context.signal, lifetime.signal]),
            ),
          );
        },
      },
    },
  });
  return {
    worker,
    module,
    close: () => {
      lifetime.abort();
    },
  };
}
