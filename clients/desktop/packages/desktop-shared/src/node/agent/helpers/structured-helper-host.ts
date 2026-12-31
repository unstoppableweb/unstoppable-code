import { randomUUID } from 'node:crypto';
import {
  WORKER_AGENT_HELPER_FAILED_CODE,
  WORKER_AGENT_HELPER_FAILED_MESSAGE,
  WORKER_AGENT_HELPER_MODEL_MAX,
  type WorkerAgentHelperRunParams,
  type WorkerAgentHelperRunResult,
} from '@canopy/protocol/canopy-core';
import {
  CONNECTOR_READ_HELPER_KINDS,
  HELPER_ON_DEVICE_UNAVAILABLE_REASON,
  HelperConnectorReadRouteError,
  HelperPolicyBlockedError,
  HelperWorkerUnavailableError,
  helperLaunchUnavailableError,
  isNativeClaudeHelperRoute,
  type CoreHelperRunResult,
  type CoreHelperRuns,
  type HelperAudit,
  type HelperExecutionWorker,
  type HelperPolicyPreflight,
  type HelperRouteHost,
  type HelperRouteLease,
  type StructuredHelperOutcome,
  type StructuredHelperRequest,
  type StructuredHelperRoutingOptions,
  type StructuredHelperRunner,
  type StructuredHelperService,
} from '@canopy/core-runtime/node/agent/helpers';
import { getStructuredHelperQueryErrorUsage } from '@canopy/execution-engine/lib/helper-error-usage';
import {
  digestHelperResult,
  toWireHelperUsage,
} from '../../../lib/helper-run-digest';
import { assertOnDeviceHelperRoute } from './on-device-route';

/*
 * The structured helper host (CAN-9909): one service a caller runs a
 * structured helper through, and the `worker.agent.helper.run` worker that
 * serves it. The service runs the policy pre-flight, resolves the route,
 * checks an on-device route, records how it was routed, then stages the
 * request and dispatches a `core.helper.run` operation. The worker takes the
 * staged request and runs it on the provider runner. Only usage and a digest
 * of the value reach the operation record. Electron main composes it in
 * process today; the core daemon composes the same host for the helpers it
 * serves.
 */

type Settlement =
  | { ran: true; status: 'fulfilled'; value: StructuredHelperOutcome<unknown> }
  | { ran: true; status: 'rejected'; error: unknown }
  | { ran: false };

interface StagedStructuredRun {
  readonly request: StructuredHelperRequest<unknown>;
  readonly route: HelperRouteLease;
  readonly abortController: AbortController;
  settlement: Settlement;
}

export interface StructuredHelperHostOptions {
  /** The core.helper.run family; read at dispatch, so it may be composed later. */
  helperRuns: () => CoreHelperRuns | null;
  routes: HelperRouteHost;
  policy: HelperPolicyPreflight;
  audit: HelperAudit;
  runner: StructuredHelperRunner;
  /** Owner id for helper work no organization owns. */
  systemOwnerId: string;
  /** Who a caller's cancel is recorded as. */
  cancelledBy: string;
  /** Serves helper runs this host did not stage (closure-staged kinds). */
  fallback?: HelperExecutionWorker;
  /** Logs a helper whose record did not settle; never given prompt text. */
  warn?: (message: string, details: Record<string, unknown>) => void;
}

export interface StructuredHelperHost {
  readonly service: StructuredHelperService;
  readonly worker: HelperExecutionWorker;
}

function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException('This operation was aborted', 'AbortError')
  );
}

function linkAbort(
  signal: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (!signal) return () => undefined;
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort(signal.reason);
  };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return () => signal.removeEventListener('abort', abort);
}

function ownerFields<T>(
  request: StructuredHelperRequest<T>,
): Pick<StructuredHelperRequest<T>, 'workOwner'> {
  // `undefined` (including a spread one) keeps the workspace owner; `null`
  // is an explicit override.
  return request.workOwner !== undefined
    ? { workOwner: request.workOwner }
    : {};
}

/**
 * A connector read keeps the selected model on the person's own Claude
 * sign-in: no gateway or Personal-gateway swap, and no AI Credits when signed
 * out. Whatever routing the request names is replaced.
 */
const CONNECTOR_READ_ROUTING: StructuredHelperRoutingOptions = {
  onDeviceOnly: false,
  preserveModelSelection: true,
  personalGatewaySwap: false,
  allowNoNativeAuthFallback: false,
};

export function createStructuredHelperHost(
  options: StructuredHelperHostOptions,
): StructuredHelperHost {
  const staged = new Map<string, StagedStructuredRun>();

  async function dispatch<T>(
    request: StructuredHelperRequest<T>,
    route: HelperRouteLease,
    abortController: AbortController,
  ): Promise<StructuredHelperOutcome<T>> {
    const helperRuns = options.helperRuns();
    if (!helperRuns) throw new HelperWorkerUnavailableError();
    const { signal } = abortController;
    if (signal.aborted) throw abortReason(signal);
    const helperRunId = randomUUID();
    const entry: StagedStructuredRun = {
      request: request,
      route,
      abortController,
      settlement: { ran: false },
    };
    staged.set(helperRunId, entry);
    let result: CoreHelperRunResult | undefined;
    let cause: unknown;
    let recordThrew = false;
    try {
      result = await helperRuns.run(
        {
          params: {
            helperRunId,
            kind: request.kind,
            model:
              request.model.slice(0, WORKER_AGENT_HELPER_MODEL_MAX) ||
              'unspecified',
            scope: {
              ...(request.workspaceId !== undefined
                ? { workspaceId: request.workspaceId }
                : {}),
            },
          },
          origin: { kind: 'system', sourceId: `helper:${request.kind}` },
          owner:
            request.workOwner?.kind === 'organization'
              ? { kind: 'organization', id: request.workOwner.organizationId }
              : { kind: 'system', id: options.systemOwnerId },
        },
        { signal, cancelledBy: options.cancelledBy },
      );
    } catch (error) {
      cause = error;
      recordThrew = true;
    } finally {
      staged.delete(helperRunId);
    }
    const settlement = entry.settlement;
    if (settlement.ran) {
      if (
        recordThrew ||
        (result?.status === 'failed' &&
          (settlement.status === 'fulfilled' ||
            result.error.code !== WORKER_AGENT_HELPER_FAILED_CODE))
      )
        options.warn?.('[helper-runs] The helper run record did not settle', {
          kind: request.kind,
          helperRunId,
        });
      if (settlement.status === 'fulfilled')
        return settlement.value as StructuredHelperOutcome<T>;
      throw settlement.error;
    }
    if (signal.aborted) throw abortReason(signal);
    throw new HelperWorkerUnavailableError({
      cause: recordThrew
        ? cause
        : result?.status === 'failed'
          ? result.error
          : undefined,
    });
  }

  const service: StructuredHelperService = {
    async run<T>(
      given: StructuredHelperRequest<T>,
    ): Promise<StructuredHelperOutcome<T>> {
      // A connector-read kind runs only as one, never isolated (that launch
      // has no connector), and no other kind runs as one.
      if (
        CONNECTOR_READ_HELPER_KINDS.has(given.kind) !==
          (given.connectorRead !== undefined) ||
        (given.connectorRead && given.isolated)
      )
        throw new HelperConnectorReadRouteError();
      const request: StructuredHelperRequest<T> = given.connectorRead
        ? { ...given, routing: CONNECTOR_READ_ROUTING }
        : given;
      if (
        await options.policy.isBlocked({
          model: request.model,
          ...(request.workspaceId !== undefined
            ? { workspaceId: request.workspaceId }
            : {}),
          ...ownerFields(request),
        })
      )
        throw new HelperPolicyBlockedError(request.policyRefusalMessage);
      // A caller that already gave up prepares nothing.
      if (request.signal?.aborted) throw abortReason(request.signal);
      await request.prepareCwd?.();
      const { onDeviceOnly } = request.routing;
      const abortController = request.abortController ?? new AbortController();
      const unlink = linkAbort(request.signal, abortController);
      const deadline = setTimeout(() => {
        abortController.abort();
      }, request.timeoutMs);
      deadline.unref?.();
      let route: HelperRouteLease | undefined;
      let routeAdmitted = !onDeviceOnly;
      try {
        route = await options.routes.resolve(
          {
            model: request.model,
            ...(request.workspaceId !== undefined
              ? { workspaceId: request.workspaceId }
              : {}),
            ...ownerFields(request),
            routing: request.routing,
          },
          abortController.signal,
        );
        if (onDeviceOnly) {
          await assertOnDeviceHelperRoute(route, abortController.signal);
          routeAdmitted = true;
        }
        if (
          request.connectorRead &&
          !isNativeClaudeHelperRoute(route, request.model)
        )
          throw new HelperConnectorReadRouteError();
        if (request.auditTaskKey !== undefined)
          options.audit.routed(request.auditTaskKey, {
            aiCreditsRouted: route.aiCreditsRouted,
            accountProxyRouted: route.accountProxyRouted === true,
          });
        return await dispatch(request, route, abortController);
      } catch (error) {
        // A cancelled or timed-out helper keeps its own error for the
        // caller to classify; any other failure before the on-device check
        // means the route is not an on-device one.
        if (!abortController.signal.aborted && !routeAdmitted)
          throw new Error(HELPER_ON_DEVICE_UNAVAILABLE_REASON);
        throw error;
      } finally {
        clearTimeout(deadline);
        unlink();
        route?.release();
      }
    },

    async assertOnDeviceModel(
      model: string,
      signal: AbortSignal,
    ): Promise<void> {
      const route = await options.routes.resolve(
        {
          model,
          routing: {
            onDeviceOnly: true,
            preserveModelSelection: true,
            personalGatewaySwap: false,
            allowNoNativeAuthFallback: false,
          },
        },
        signal,
      );
      try {
        await assertOnDeviceHelperRoute(route, signal);
      } finally {
        route.release();
      }
    },
  };

  async function runStaged(
    params: WorkerAgentHelperRunParams,
    entry: StagedStructuredRun,
    signal: AbortSignal,
  ): Promise<WorkerAgentHelperRunResult> {
    const unlink = linkAbort(signal, entry.abortController);
    let settlement: Settlement;
    try {
      await entry.request.guardCwd?.();
      // Cancelled while the guard ran: the provider never starts.
      if (entry.abortController.signal.aborted)
        throw abortReason(entry.abortController.signal);
      const value = await options.runner.run({
        helperRunId: params.helperRunId,
        request: entry.request,
        route: entry.route,
        abortController: entry.abortController,
      });
      settlement = { ran: true, status: 'fulfilled', value };
    } catch (error) {
      settlement = { ran: true, status: 'rejected', error };
    } finally {
      unlink();
    }
    entry.settlement = settlement;
    const usage = toWireHelperUsage(
      settlement.status === 'fulfilled'
        ? settlement.value.usage
        : getStructuredHelperQueryErrorUsage(settlement.error),
    );
    const base = { helperRunId: params.helperRunId, kind: params.kind, usage };
    if (signal.aborted) return { ...base, status: 'cancelled' };
    if (settlement.status === 'fulfilled')
      return {
        ...base,
        status: 'succeeded',
        // The whole outcome, as the staged launches digest it, so the
        // record keeps the same digest for these kinds.
        result: digestHelperResult(settlement.value),
      };
    return {
      ...base,
      status: 'failed',
      error: {
        code: WORKER_AGENT_HELPER_FAILED_CODE,
        message: WORKER_AGENT_HELPER_FAILED_MESSAGE,
      },
    };
  }

  const worker: HelperExecutionWorker = {
    run: (params, signal): Promise<WorkerAgentHelperRunResult> => {
      const entry = staged.get(params.helperRunId);
      if (!entry) {
        if (options.fallback) return options.fallback.run(params, signal);
        return Promise.reject(helperLaunchUnavailableError());
      }
      // A staged request runs at most once.
      staged.delete(params.helperRunId);
      if (signal.aborted)
        return Promise.resolve({
          helperRunId: params.helperRunId,
          kind: params.kind,
          status: 'cancelled',
          usage: {},
        });
      return runStaged(params, entry, signal);
    },
  };

  return { service, worker };
}
