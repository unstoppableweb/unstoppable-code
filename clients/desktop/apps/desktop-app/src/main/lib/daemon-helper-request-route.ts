import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  HelperConnectorReadRouteError,
  beginConnectorReadAdmission,
  HelperPolicyBlockedError,
  type StructuredHelperOutcome,
} from '@canopy/core-runtime/node/agent/helpers';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED } from '@canopy/core-runtime/node/cloud-account/activation';
import { StructuredHelperQueryError } from '@canopy/execution-engine/lib/helper-error-usage';
import {
  CONNECTOR_READ_FAILED_MESSAGE,
  ConnectorReadUnavailableError,
} from '@canopy/execution-engine/node/lib/connector-read-helper-launch';
import {
  WORKER_AGENT_HELPER_REQUEST_VERSION,
  isBotHelperKind,
  isLeasedHelperKind,
  WorkerAgentHelperUsageSchema,
  type HelperDaemonKind,
  type WorkerAgentHelperRequestParams,
  type WorkerAgentHelperRequestResult,
  type WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import { readCloudAccountRecord } from '@canopy/core-runtime/node/cloud-account/record';
import { cloudAccountMayRequireGateway } from '@canopy/core-runtime/node/cloud-account/availability';
import {
  isModelBlocked,
  modelPolicyForOwner,
  resolveModelPolicyIndex,
} from '@canopy/desktop-shared/lib/model-policy';
import {
  accountUsesDeviceModelGateway,
  gatewayRequirementForOwner,
  resolveModelGatewayIndex,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import { resolveEnforcementOwner } from '../agents/work-owner';
import {
  isCanopyCloudSessionExpired,
  subscribeCanopyCloudSessionStatus,
} from '../canopy-cloud/session-status';
import {
  connectorReadAccountFingerprint,
  type DaemonCloudAccountCustodyBinding,
} from '../canopy-cloud/daemon-account-route';
import { resolveDaemonCloudAccountCustodyBinding } from '../canopy-cloud/daemon-account-provisioning';
import {
  ensureDaemonAgentOwnerSettlement,
  getDaemonPipelineOwnerClient,
} from '../canopy-runtime/electron-daemon-owner';
import { isDaemonSelfCustodyHelperError } from '../canopy-runtime/daemon-agent-custody';
import {
  DaemonHelperUnavailableError,
  daemonServesBrokeredHelper,
  runBrokeredHelper,
} from '../helper-runs/daemon-helper-run-route';
import { runStructuredHelperThroughWorker } from '../helper-runs/helper-runs';
import { helperRouteInvocationOptions } from '../helper-runs/structured-helper-ports';
import { resolveHelperInvocation } from '../ollama/helper-invocation';
import {
  type CanopyCloudAccountEntry,
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  withCanopyCloudAccountFence,
} from './canopy-cloud-account-store';
import { subscribeBeforeCloudCredentialInstall } from './canopy-cloud-credential-port';
import { markObservedHelperTaskAiCreditsRouted } from './helper-observed-task';
import {
  logMainProcessDebug,
  logMainProcessWarn,
} from './main-process-logging';
import { readLocalModelGatewayProjectionStatus } from './model-gateway-state';
import { withHelperProxyTicket } from './helper-proxy-ticket';
import { getDataDir } from './paths';
import { isRecord } from './type-guards';

export const DAEMON_HELPER_REQUEST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export type InMainHelperDaemonKind = keyof typeof IN_MAIN_KIND;

export type DaemonHelperRequest = Omit<
  WorkerAgentHelperRequestParams,
  'version' | '_meta' | 'schema' | 'kind' | 'connectorRead'
> & {
  readonly kind: Exclude<HelperDaemonKind, 'gmail_trigger_poll'>;
  readonly schema: Readonly<Record<string, unknown>>;
};

export type DaemonConnectorReadHelperRequest = Omit<
  WorkerAgentHelperRequestParams,
  'version' | '_meta' | 'schema' | 'kind' | 'connectorRead'
> & {
  readonly kind: 'gmail_trigger_poll';
  readonly schema: Readonly<Record<string, unknown>>;
  readonly policyRefusalMessage: string;
  readonly connectorRead: {
    readonly tool: string;
    readonly disallowedTools: readonly string[];
    readonly onEvent: (event: unknown) => void;
  };
};

export type MainOnlyHelperRoute =
  | 'account-proxy'
  | 'model-gateway'
  | 'ai-credits';

export interface PortableHelperAudit {
  readonly taskKey: string;
  readonly onUsage: (usage: WorkerAgentHelperUsage) => void;
}

interface PortableHelperRun<T> {
  readonly value: T | null;
  readonly usage: WorkerAgentHelperUsage | undefined;
}

const POLICY_REFUSED = 'The stored model policy blocks this helper model.';

const IN_MAIN_KIND = {
  slack_relevance: 'slack_relevance',
  slack_agent_routing: 'slack_agent_routing',
} as const satisfies Partial<{ readonly [K in HelperDaemonKind]: K }>;

function canRunInMain(kind: HelperDaemonKind): kind is InMainHelperDaemonKind {
  return Object.prototype.hasOwnProperty.call(IN_MAIN_KIND, kind);
}

function helperFailureLogFields(
  error: unknown,
): Readonly<Record<string, string>> {
  const payload =
    isRecord(error) && 'payload' in error && isRecord(error.payload)
      ? error.payload
      : undefined;
  return {
    error: error instanceof Error ? error.name : 'unknown',
    ...(typeof payload?.code === 'string' && { code: payload.code }),
    ...(error instanceof DaemonHelperUnavailableError && {
      reason: error.reason,
    }),
  };
}

function mainOnlyRoute(invocation: {
  readonly accountProxyRouted?: boolean;
  readonly modelGatewayRouted?: boolean;
  readonly aiCreditsRouted: boolean;
}): MainOnlyHelperRoute | undefined {
  if (invocation.accountProxyRouted) return 'account-proxy';
  if (invocation.modelGatewayRouted) return 'model-gateway';
  if (invocation.aiCreditsRouted) return 'ai-credits';
  return undefined;
}

async function runHelperInMain<T>(
  request: DaemonHelperRequest,
  isResult: (value: unknown) => value is T,
  signal: AbortSignal,
): Promise<PortableHelperRun<T>> {
  try {
    if (!canRunInMain(request.kind))
      throw new DaemonHelperUnavailableError('daemon-unreachable');
    const { value, usage } = await runStructuredHelperThroughWorker<T>({
      kind: IN_MAIN_KIND[request.kind],
      runnerKind: request.kind,
      label: request.label,
      model: request.model,
      ...(request.thinkingLevel !== undefined && {
        thinkingLevel: request.thinkingLevel,
      }),
      ...(request.workspaceId !== undefined && {
        workspaceId: request.workspaceId,
      }),
      ...(request.workOwner !== undefined && { workOwner: request.workOwner }),
      cwd: getDataDir(),
      systemPrompt: request.systemPrompt,
      userMessage: request.userMessage,
      schema: { ...request.schema },
      maxTurns: request.maxTurns,
      timeoutMs: request.timeoutMs,
      localMemoryEnabled: request.localMemoryEnabled,
      routing: request.routing,
      policyRefusalMessage: POLICY_REFUSED,
      signal,
      isolated: true,
      isResult,
    });
    return { value, usage };
  } catch (error) {
    if (
      !signal.aborted &&
      error instanceof Error &&
      error.name === 'HelperPolicyBlockedError'
    )
      throw new CanopyOperationError({
        kind: 'permission_denied',
        code: 'worker.agent.helperPolicyBlocked',
        message: 'The organization model policy blocks this helper model.',
        retry: { kind: 'never' },
      });
    throw error;
  }
}

async function brokeredHelperOwner(): Promise<
  Awaited<ReturnType<typeof getDaemonPipelineOwnerClient>> | undefined
> {
  try {
    const owner = await getDaemonPipelineOwnerClient();
    return daemonServesBrokeredHelper(owner) ? owner : undefined;
  } catch {
    return undefined;
  }
}

async function runHelperOnDaemon<T>(
  request: DaemonHelperRequest,
  isResult: (value: unknown) => value is T,
  signal: AbortSignal,
): Promise<PortableHelperRun<T>> {
  let os: PlatformOperatingSystem | undefined;
  try {
    os = hostPlatformOperatingSystem();
  } catch {}
  if (!os || !DAEMON_HELPER_REQUEST_PLATFORMS[os])
    throw new DaemonHelperUnavailableError('platform-unserved');
  let candidates: readonly unknown[];
  let usage: WorkerAgentHelperUsage;
  try {
    signal.throwIfAborted();
    await ensureDaemonAgentOwnerSettlement(() => true, { forHelper: true });
    const client = await getDaemonPipelineOwnerClient();
    signal.throwIfAborted();
    ({ candidates, usage } = await client.instruction(
      'worker.agent.helper.request',
      { version: WORKER_AGENT_HELPER_REQUEST_VERSION, ...request },
      { signal },
    ));
  } catch (error) {
    if (
      !signal.aborted &&
      request.routing.proxyTicket &&
      error instanceof CanopyClientError &&
      error.payload.code === 'worker.agent.helperFailed' &&
      isRecord(error.payload.details)
    ) {
      const reported = WorkerAgentHelperUsageSchema.safeParse(
        error.payload.details.usage,
      );
      if (reported.success)
        throw new StructuredHelperQueryError(
          'The helper model run failed.',
          reported.data,
        );
    }
    throw signal.aborted ||
      error instanceof CanopyClientError ||
      isDaemonSelfCustodyHelperError(error)
      ? error
      : new DaemonHelperUnavailableError('daemon-unreachable');
  }
  return { value: candidates.find(isResult) ?? null, usage };
}

export async function runPortableHelper<T>(
  request: DaemonHelperRequest,
  isResult: (value: unknown) => value is T,
  signal: AbortSignal,
  audit?: PortableHelperAudit,
): Promise<T | null> {
  let route: MainOnlyHelperRoute | 'daemon' | 'unresolved' = 'unresolved';
  try {
    if (isBotHelperKind(request.kind)) {
      signal.throwIfAborted();
      const invocation = await resolveHelperInvocation(
        request.model,
        undefined,
        {
          ...helperRouteInvocationOptions(request, signal),
          retainRoutesUntilDisposed: true,
        },
      );
      if (mainOnlyRoute(invocation)) {
        const result = await withHelperProxyTicket(
          request,
          invocation,
          (proxyTicket) =>
            runHelperOnDaemon(
              { ...request, routing: { ...request.routing, proxyTicket } },
              isResult,
              signal,
            ),
          signal,
        );
        return result.value;
      }
      invocation.dispose();
      return (await runHelperOnDaemon(request, isResult, signal)).value;
    }
    const invocation = await resolveHelperInvocation(request.model, undefined, {
      ...helperRouteInvocationOptions(
        {
          model: request.model,
          ...(request.workspaceId !== undefined && {
            workspaceId: request.workspaceId,
          }),
          ...(request.workOwner !== undefined && {
            workOwner: request.workOwner,
          }),
          routing: request.routing,
        },
        signal,
      ),
      retainRoutesUntilDisposed: isLeasedHelperKind(request.kind),
    });
    const mainRoute = mainOnlyRoute(invocation);
    const lease = mainRoute && isLeasedHelperKind(request.kind);
    if (!lease) invocation.dispose();
    route = lease ? 'daemon' : (mainRoute ?? 'daemon');
    const markRoute = (): void => {
      if (audit)
        markObservedHelperTaskAiCreditsRouted(
          audit.taskKey,
          invocation.aiCreditsRouted,
          invocation.accountProxyRouted === true,
        );
    };
    if (lease) {
      const result = await withHelperProxyTicket(
        request,
        invocation,
        (proxyTicket) => {
          markRoute();
          return runHelperOnDaemon(
            { ...request, routing: { ...request.routing, proxyTicket } },
            isResult,
            signal,
          );
        },
      );
      if (audit && result.usage) audit.onUsage(result.usage);
      return result.value;
    }
    markRoute();
    const brokered = mainRoute ? await brokeredHelperOwner() : undefined;
    signal.throwIfAborted();
    const { value, usage } = !mainRoute
      ? await runHelperOnDaemon(request, isResult, signal)
      : brokered
        ? await runBrokeredHelper(
            () => Promise.resolve(brokered),
            request,
            mainRoute,
            isResult,
            signal,
          )
        : await runHelperInMain(request, isResult, signal);
    if (audit && usage) audit.onUsage(usage);
    return value;
  } catch (error) {
    if (audit && error instanceof StructuredHelperQueryError)
      audit.onUsage(error.usage);
    if (isBotHelperKind(request.kind)) {
      if (
        error instanceof CanopyClientError &&
        error.payload.code === 'worker.agent.helperPolicyBlocked'
      )
        throw new HelperPolicyBlockedError(POLICY_REFUSED);
      throw error;
    }
    if (!signal.aborted)
      logMainProcessWarn('[helper] Portable helper failed', {
        kind: request.kind,
        route,
        ...helperFailureLogFields(error),
      });
    throw error;
  }
}

function connectorReadFingerprint(entry: unknown): string | undefined {
  const record = readCloudAccountRecord(entry);
  if (entry !== null && !record) return undefined;
  return connectorReadAccountFingerprint(record);
}

function watchConnectorReadAccount(
  expected: string,
  invalidate: () => void,
): () => void {
  const check = (next: unknown): void => {
    if (connectorReadFingerprint(next) !== expected) invalidate();
  };
  const stopInstall = subscribeBeforeCloudCredentialInstall(check);
  const stopChanges = subscribeCanopyCloudAccountChanges(check);
  return () => {
    stopInstall();
    stopChanges();
  };
}

async function resolveReconciledCloudCustodyForConnectorRead(
  client: Awaited<ReturnType<typeof getDaemonPipelineOwnerClient>>,
  model: string,
  workOwner: WorkerAgentHelperRequestParams['workOwner'],
  policyRefusalMessage: string,
  entry: CanopyCloudAccountEntry | null,
): Promise<DaemonCloudAccountCustodyBinding> {
  const record = entry && readCloudAccountRecord(entry);
  const daemonRef = {
    signal: client.signal,
    ...(client.identity !== undefined ? { identity: client.identity } : {}),
    query: (): Promise<never> =>
      Promise.reject(new Error('custody query unused')),
    instruction: (): Promise<never> =>
      Promise.reject(new Error('custody provision unused')),
  };
  const custody = await resolveDaemonCloudAccountCustodyBinding(
    daemonRef,
    entry,
  );
  if (!custody || (custody.kind === 'signed_in') !== (entry !== null))
    throw new HelperConnectorReadRouteError();
  if (entry !== null) {
    if (
      !record ||
      !record.apiKey.trim() ||
      record.modelPolicyEnforcementUnavailable ||
      record.modelGatewayEnforcementUnavailable ||
      record.entry.personalModelGatewayEnforcementUnavailable === true
    ) {
      throw new HelperConnectorReadRouteError();
    }
    const owner = workOwner ?? undefined;
    const policy = modelPolicyForOwner(
      resolveModelPolicyIndex(entry),
      resolveEnforcementOwner(owner),
    );
    if (isModelBlocked(model, policy))
      throw new HelperPolicyBlockedError(policyRefusalMessage);
    if (
      cloudAccountMayRequireGateway(record, owner ?? null) ||
      gatewayRequirementForOwner(resolveModelGatewayIndex(entry), owner)
        .kind !== 'unrestricted'
    )
      throw new HelperConnectorReadRouteError();
    if (
      owner?.kind !== 'organization' &&
      accountUsesDeviceModelGateway(entry)
    ) {
      const local = await readLocalModelGatewayProjectionStatus();
      if (!local.ok || local.projection?.enforced)
        throw new HelperConnectorReadRouteError();
    }
  }
  return custody;
}

export async function runPortableConnectorReadHelper<T>(
  request: DaemonConnectorReadHelperRequest,
  isResult: (value: unknown) => value is T,
  signal?: AbortSignal,
): Promise<StructuredHelperOutcome<T>> {
  const {
    policyRefusalMessage,
    connectorRead: { onEvent, ...connectorReadWire },
    ...rest
  } = request;
  try {
    let os: PlatformOperatingSystem | undefined;
    try {
      os = hostPlatformOperatingSystem();
    } catch {}
    if (!os || !DAEMON_HELPER_REQUEST_PLATFORMS[os])
      throw new DaemonHelperUnavailableError('platform-unserved');
    let result: WorkerAgentHelperRequestResult;
    let client: Awaited<ReturnType<typeof getDaemonPipelineOwnerClient>>;
    try {
      client = await getDaemonPipelineOwnerClient();
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new DaemonHelperUnavailableError('daemon-unreachable');
    }
    if (!CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED)
      throw new HelperConnectorReadRouteError();
    const initial = await readCanopyCloudAccountWithStatus();
    if (initial.status !== 'ok' || isCanopyCloudSessionExpired(initial.entry))
      throw new HelperConnectorReadRouteError();
    const fingerprint = connectorReadFingerprint(initial.entry);
    if (fingerprint === undefined) throw new HelperConnectorReadRouteError();
    const fence = beginConnectorReadAdmission(
      (invalidate) => watchConnectorReadAccount(fingerprint, invalidate),
      subscribeCanopyCloudSessionStatus,
    );
    try {
      const custody = await resolveReconciledCloudCustodyForConnectorRead(
        client,
        rest.model,
        rest.workOwner,
        policyRefusalMessage,
        initial.entry,
      );
      const admission = await withCanopyCloudAccountFence(async () => {
        const latest = await readCanopyCloudAccountWithStatus({ cache: false });
        if (
          latest.status !== 'ok' ||
          isCanopyCloudSessionExpired(latest.entry) ||
          connectorReadFingerprint(latest.entry) !== fingerprint
        )
          throw new HelperConnectorReadRouteError();
        return fence.publish(getDataDir());
      });
      if (fence.signal.aborted) throw new HelperConnectorReadRouteError();
      result = await client.instruction(
        'worker.agent.helper.request',
        {
          version: WORKER_AGENT_HELPER_REQUEST_VERSION,
          ...rest,
          connectorRead: {
            tool: connectorReadWire.tool,
            disallowedTools: [...connectorReadWire.disallowedTools],
            custody: { ...custody, ...admission },
          },
        },
        {
          signal: signal
            ? AbortSignal.any([signal, fence.signal])
            : fence.signal,
        },
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      if (
        fence.signal.aborted ||
        error instanceof HelperConnectorReadRouteError ||
        error instanceof HelperPolicyBlockedError
      )
        throw fence.signal.reason ?? error;
      const isClientError =
        error instanceof CanopyClientError ||
        (error instanceof Error && error.name === 'CanopyClientError');
      if (isClientError) {
        const payload =
          'payload' in error && isRecord(error.payload)
            ? error.payload
            : undefined;
        const code =
          typeof payload?.code === 'string' ? payload.code : undefined;
        if (code === 'worker.agent.helperPolicyBlocked')
          throw new HelperPolicyBlockedError(policyRefusalMessage);
        if (code === 'worker.agent.helperConnectorReadRoute')
          throw new HelperConnectorReadRouteError();
        throw error;
      }
      throw new DaemonHelperUnavailableError('daemon-unreachable');
    } finally {
      fence.close();
    }
    const connectorResult = result.connectorRead;
    if (connectorResult === undefined)
      throw new DaemonHelperUnavailableError('daemon-unreachable');
    for (const event of connectorResult.events) onEvent(event);
    if (connectorResult.status === 'unavailable') {
      throw new ConnectorReadUnavailableError(
        connectorResult.unavailableStatus ?? 'no_init',
      );
    }
    if (connectorResult.status === 'overflow') {
      logMainProcessWarn('[helper] Connector read events exceeded bound', {
        kind: request.kind,
        route: 'daemon',
        code: 'worker.agent.helperConnectorReadOverflow',
      });
      throw new StructuredHelperQueryError(
        CONNECTOR_READ_FAILED_MESSAGE,
        result.usage,
      );
    }
    if (connectorResult.status === 'failed') {
      throw new StructuredHelperQueryError(
        CONNECTOR_READ_FAILED_MESSAGE,
        result.usage,
      );
    }
    const candidates: readonly unknown[] = result.candidates;
    return {
      value: candidates.find(isResult) ?? null,
      usage: result.usage,
    };
  } catch (error) {
    if (!signal?.aborted) {
      if (
        error instanceof ConnectorReadUnavailableError ||
        (error instanceof Error &&
          error.name === 'ConnectorReadUnavailableError')
      ) {
        logMainProcessDebug('[helper] Connector read unavailable', {
          kind: request.kind,
          route: 'daemon',
          ...helperFailureLogFields(error),
        });
      } else {
        logMainProcessWarn('[helper] Portable helper failed', {
          kind: request.kind,
          route: 'daemon',
          ...helperFailureLogFields(error),
        });
      }
    }
    throw error;
  }
}
