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

/*
 * Electron main's portable helper requests (CAN-9909 H, Ruling 19:45).
 * A kind in `HELPER_DAEMON_KINDS` runs on core-daemon: main sends the whole
 * request as plain data on its owner connection, answers the daemon's policy
 * and route lookups on the same connection, picks the answer with the
 * caller's predicate, and never runs the helper itself.
 *
 * Generators, Split PR and New Bot job suggestions lease an owner-selected
 * loopback route for one daemon call; New Bot jobs always run in the daemon.
 * The other kinds retain their compatibility path.
 *
 * For those other kinds only: The account proxy, a model gateway
 * and AI Credits route through a loopback proxy main holds, and their env
 * never leaves main (QR-4), so the daemon cannot run them. For those routes
 * main runs the same request through its own structured helper host, the
 * one branch naming and local memory use. A Claude helper launches as the
 * daemon's Claude helper does (isolated-helper-launch.ts); a Codex helper
 * runs report-only with no MCP server, on main's usual Codex environment,
 * since a proxy's Codex provider block may read its credential from it.
 * Nothing crosses to the daemon, and the route's
 * credentials and billing stay where they were.
 *
 * CAN-9909: a daemon launched with credential custody (`brokeredHelpers`)
 * advertises `worker.agent.helper.run`; only then main sends the funding
 * expectation instead, and that daemon authorizes the work and opens its
 * own route. The shipped launch supplies no custody yet, so main keeps
 * running these routes (compatibility debt in the CAN-9909 checkpoint).
 *
 * There is no other fallback: an unreachable daemon, a refused request or a
 * platform the route does not serve fails the call typed.
 */

/** Where main sends listed helper kinds to the daemon: every platform. */
export const DAEMON_HELPER_REQUEST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** Kinds that may still run in main on proxy/gateway/AI Credits routes (QR-4). */
export type InMainHelperDaemonKind = Exclude<
  HelperDaemonKind,
  'gmail_trigger_poll' | 'bot_job_suggestion'
>;

/** The request as a caller builds it; the wire schema checks the JSON. */
export type DaemonHelperRequest = Omit<
  WorkerAgentHelperRequestParams,
  'version' | '_meta' | 'schema' | 'kind' | 'connectorRead'
> & {
  readonly kind: InMainHelperDaemonKind | 'bot_job_suggestion';
  readonly schema: Readonly<Record<string, unknown>>;
};

/** A connector-read portable helper request (`gmail_trigger_poll`): daemon-only. */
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

/**
 * A route whose loopback env stays in main, so main runs the helper, unless
 * the daemon advertises the brokered run; then only its name crosses.
 */
export type MainOnlyHelperRoute =
  | 'account-proxy'
  | 'model-gateway'
  | 'ai-credits';

/**
 * A caller's observed task (CAN-9910: the automation generators). Its route
 * is marked on the task once resolved, and the run's usage, from the daemon's
 * reply, is handed back for the task's end.
 */
export interface PortableHelperAudit {
  readonly taskKey: string;
  readonly onUsage: (usage: WorkerAgentHelperUsage) => void;
}

/** One run's answer and usage. */
interface PortableHelperRun<T> {
  readonly value: T | null;
  readonly usage: WorkerAgentHelperUsage | undefined;
}

/** The stored policy refusal in main; it never leaves this module. */
const POLICY_REFUSED = 'The stored model policy blocks this helper model.';

/**
 * Each listed kind as main's structured helper host records it. A literal
 * map, so check-helper-model-calls can read which kinds this module runs.
 */
const IN_MAIN_KIND = {
  bot_avatar_generation: 'bot_avatar_generation',
  bot_share_fix: 'bot_share_fix',
  slack_relevance: 'slack_relevance',
  slack_agent_routing: 'slack_agent_routing',
} as const satisfies Partial<{ readonly [K in InMainHelperDaemonKind]: K }>;

/**
 * What a failure log may say about a helper error: its name, typed code and
 * refusal reason. Never its message, which can carry provider text.
 */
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

/** Runs the request on main's structured helper host, on main's route. */
async function runHelperInMain<T>(
  request: DaemonHelperRequest,
  isResult: (value: unknown) => value is T,
  signal: AbortSignal,
): Promise<PortableHelperRun<T>> {
  try {
    if (isLeasedHelperKind(request.kind))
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
      // Report-only in the data root, as the daemon runs it.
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
      // By name: a jest isolated module graph or a second bundle copy has its
      // own class, as the daemon matches HelperWorkerUnavailableError.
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

/**
 * The owner connection, only when its daemon serves the brokered run. Any
 * failure to reach it leaves the route with main, as before the daemon had
 * a brokered run; it is never a retry after a brokered call was sent.
 */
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
  } catch {
    // An unknown platform is not served.
  }
  if (!os || !DAEMON_HELPER_REQUEST_PLATFORMS[os])
    throw new DaemonHelperUnavailableError('platform-unserved');
  let candidates: readonly unknown[];
  let usage: WorkerAgentHelperUsage;
  try {
    signal.throwIfAborted();
    // The daemon asks for policy and route on this subscription.
    await ensureDaemonAgentOwnerSettlement(() => true);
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
    throw signal.aborted || error instanceof CanopyClientError
      ? error
      : new DaemonHelperUnavailableError('daemon-unreachable');
  }
  return { value: candidates.find(isResult) ?? null, usage };
}

/**
 * Runs one listed helper kind: the first answer `isResult` accepts, or null.
 * Main first resolves the route itself, so a provider nothing can pay for
 * refuses here (`HelperNoBillingSourceError`). Generators, Split PR and New
 * Bot jobs keep this exact invocation for a proxy route. The remaining proxy
 * kinds use the daemon's brokered run when it advertises one, otherwise the
 * desktop helper host. A
 * failure other than the caller's cancel is logged once, here, with its
 * kind, route and code, never the prompt or the provider's text. With
 * `audit`, the route is marked on the caller's observed task and the run's
 * usage is handed to it.
 */
export async function runPortableHelper<T>(
  request: DaemonHelperRequest,
  isResult: (value: unknown) => value is T,
  signal: AbortSignal,
  audit?: PortableHelperAudit,
): Promise<T | null> {
  let route: MainOnlyHelperRoute | 'daemon' | 'unresolved' = 'unresolved';
  try {
    if (request.kind === 'bot_job_suggestion') {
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
    // The window logs a fixed outcome only, even if a provider puts job text in its error name.
    if (request.kind === 'bot_job_suggestion') {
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

/**
 * Evaluate both policies from one readable account. The ordinary UI readers
 * can independently fall back to markers, which cannot authorize a poll.
 */
async function resolveReconciledCloudCustodyForConnectorRead(
  client: Awaited<ReturnType<typeof getDaemonPipelineOwnerClient>>,
  model: string,
  workOwner: WorkerAgentHelperRequestParams['workOwner'],
  policyRefusalMessage: string,
  entry: CanopyCloudAccountEntry | null,
): Promise<DaemonCloudAccountCustodyBinding> {
  const record = entry && readCloudAccountRecord(entry);
  // Bind live custody resolution to this exact daemon instance via its
  // handshake identity (`runtimeId` + `daemonEpoch`) without requiring
  // custody RPC grants on the owner connection.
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
    } catch {
      // An unknown platform is not served.
    }
    if (!os || !DAEMON_HELPER_REQUEST_PLATFORMS[os])
      throw new DaemonHelperUnavailableError('platform-unserved');
    let result: WorkerAgentHelperRequestResult;
    let client: Awaited<ReturnType<typeof getDaemonPipelineOwnerClient>>;
    try {
      // Connector-read kinds (`gmail_trigger_poll`) evaluate stored policy and
      // native-Claude routing locally on core-daemon, so this route neither
      // awaits nor uses `worker.agent.hostRequests`.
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
      // The store holds this queue through install, cleanup and notification.
      // No new grant can use the old cache during a pending install. Neither
      // daemon reconciliation nor the actual instruction holds the queue.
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
