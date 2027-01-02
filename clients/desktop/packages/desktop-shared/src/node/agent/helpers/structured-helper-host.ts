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
  HelperOnDeviceUnavailableError,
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
import { clampThinkingLevelForModel } from '@canopy/execution-engine/model-catalog';
import {
  digestHelperResult,
  toWireHelperUsage,
} from '../../../lib/helper-run-digest';
import { assertOnDeviceHelperRoute } from './on-device-route';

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
  helperRuns: () => CoreHelperRuns | null;
  routes: HelperRouteHost;
  policy: HelperPolicyPreflight;
  audit: HelperAudit;
  runner: StructuredHelperRunner;
  systemOwnerId: string;
  cancelledBy: string;
  fallback?: HelperExecutionWorker;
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
  return request.workOwner !== undefined
    ? { workOwner: request.workOwner }
    : {};
}

function fitToVoiceRoute<T>(
  request: StructuredHelperRequest<T>,
  route: HelperRouteLease,
): StructuredHelperRequest<T> {
  const billed = {
    ...request,
    ...(route.workOwner && { workOwner: route.workOwner }),
  };
  const swapped =
    route.resolvedModel !== undefined && route.resolvedModel !== request.model;
  if (!swapped && route.thinkingLevel === undefined) return billed;
  const thinkingLevel = route.thinkingLevel ?? request.thinkingLevel;
  const level = thinkingLevel === undefined ? {} : { thinkingLevel };
  return {
    ...billed,
    ...level,
    modelConfig: { ...(!swapped && request.modelConfig), ...level },
  };
}

function fitToBilledRoute<T>(
  request: StructuredHelperRequest<T>,
  route: HelperRouteLease,
): StructuredHelperRequest<T> {
  if (
    !request.leaseBilledRoute ||
    !route.aiCreditsRouted ||
    request.thinkingLevel === undefined
  )
    return request;
  return {
    ...request,
    thinkingLevel: clampThinkingLevelForModel(
      request.thinkingLevel,
      route.resolvedModel ?? request.model,
      route.providerType,
      true,
    ),
  };
}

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

  async function refuseBlockedModel<T>(
    request: StructuredHelperRequest<T>,
  ): Promise<void> {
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
  }

  const service: StructuredHelperService = {
    async run<T>(
      given: StructuredHelperRequest<T>,
    ): Promise<StructuredHelperOutcome<T>> {
      if (
        CONNECTOR_READ_HELPER_KINDS.has(given.kind) !==
          (given.connectorRead !== undefined) ||
        (given.connectorRead && given.isolated)
      )
        throw new HelperConnectorReadRouteError();
      const request: StructuredHelperRequest<T> = given.connectorRead
        ? { ...given, routing: CONNECTOR_READ_ROUTING }
        : given;
      if (!request.voice) await refuseBlockedModel(request);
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
            ...(request.voice && { voice: request.voice }),
            ...(request.leaseBilledRoute && { leaseBilledRoute: true }),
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
        if (!request.voice)
          return await dispatch(
            fitToBilledRoute(request, route),
            route,
            abortController,
          );
        const spoken = fitToVoiceRoute(request, route);
        await refuseBlockedModel(spoken);
        return await dispatch(spoken, route, abortController);
      } catch (error) {
        if (!abortController.signal.aborted && !routeAdmitted)
          throw new HelperOnDeviceUnavailableError(error);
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
