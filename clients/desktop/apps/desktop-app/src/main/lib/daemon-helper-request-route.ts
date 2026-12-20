import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  WORKER_AGENT_HELPER_REQUEST_VERSION,
  type HelperDaemonKind,
  type WorkerAgentHelperRequestParams,
  type WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import {
  ensureDaemonAgentOwnerSettlement,
  getDaemonPipelineOwnerClient,
} from '../canopy-runtime/electron-daemon-owner';
import { runStructuredHelperThroughWorker } from '../helper-runs/helper-runs';
import { helperRouteInvocationOptions } from '../helper-runs/structured-helper-ports';
import { resolveHelperInvocation } from '../ollama/helper-invocation';
import { markObservedHelperTaskAiCreditsRouted } from './helper-observed-task';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir } from './paths';
import { isRecord } from './type-guards';

/*
 * Electron main's portable helper requests (CAN-9909 H, Ruling 19:45).
 * A kind in `HELPER_DAEMON_KINDS` runs on core-daemon: main sends the whole
 * request as plain data on its owner connection, answers the daemon's policy
 * and route lookups on the same connection, picks the answer with the
 * caller's predicate, and never runs the helper itself.
 *
 * Except on a route only main can run. The account proxy, a model gateway
 * and AI Credits route through a loopback proxy main holds, and their env
 * never leaves main (QR-4), so the daemon cannot run them. For those routes
 * main runs the same request through its own structured helper host, the
 * one branch naming and local memory use. A Claude helper launches as the
 * daemon's Claude helper does (isolated-helper-launch.ts); a Codex helper
 * runs report-only with no MCP server, on main's usual Codex environment,
 * since a proxy's Codex provider block may read its credential from it.
 * Nothing crosses to the daemon, and the route's
 * credentials and billing stay where they were. This holds until the daemon
 * gets leased proxy routes.
 *
 * There is no other fallback: an unreachable daemon, a refused request or a
 * platform the route does not serve fails the call typed.
 */

/** Where main sends listed helper kinds to the daemon: every platform. */
export const DAEMON_HELPER_REQUEST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** The request as a caller builds it; the wire schema checks the JSON. */
export type DaemonHelperRequest = Omit<
  WorkerAgentHelperRequestParams,
  'version' | '_meta' | 'schema'
> & { readonly schema: Readonly<Record<string, unknown>> };

/** A route whose loopback env stays in main, so main runs the helper. */
export type MainOnlyHelperRoute =
  | 'account-proxy'
  | 'model-gateway'
  | 'ai-credits';

/**
 * A caller's observed task (CAN-9910: the automation generators). Its route
 * is marked on the task once resolved, and the run's usage, from the daemon's
 * reply or main's own helper host, is handed back for the task's end.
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

/** Why the daemon could not take a helper request. */
export type DaemonHelperUnavailableReason =
  | 'platform-unserved'
  | 'daemon-unreachable';

/** Typed `capability_unavailable`; never retried, never run in process. */
export class DaemonHelperUnavailableError extends CanopyOperationError {
  public readonly reason: DaemonHelperUnavailableReason;

  public constructor(reason: DaemonHelperUnavailableReason) {
    super({
      kind: 'capability_unavailable',
      code: 'worker.agent.helperUnavailable',
      message: 'The background service cannot run this helper.',
      retry: { kind: 'never' },
    });
    this.reason = reason;
  }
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
  cron_generation: 'cron_generation',
  automation_if_command_generation: 'automation_if_command_generation',
} as const satisfies { readonly [K in HelperDaemonKind]: K };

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
    // The daemon asks for policy and route on this subscription.
    await ensureDaemonAgentOwnerSettlement(() => true);
    const client = await getDaemonPipelineOwnerClient();
    ({ candidates, usage } = await client.instruction(
      'worker.agent.helper.request',
      { version: WORKER_AGENT_HELPER_REQUEST_VERSION, ...request },
      { signal },
    ));
  } catch (error) {
    throw signal.aborted || error instanceof CanopyClientError
      ? error
      : new DaemonHelperUnavailableError('daemon-unreachable');
  }
  return { value: candidates.find(isResult) ?? null, usage };
}

/**
 * Runs one listed helper kind: the first answer `isResult` accepts, or null.
 * Main first resolves the route itself, so a provider nothing can pay for
 * refuses here (`HelperNoBillingSourceError`). A route only main can run
 * runs in main; any other goes to the daemon. Both route lookups take the
 * request's routing options, so they agree unless the route itself changes
 * in between, and then the helper still runs on a route main holds. A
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
    const invocation = await resolveHelperInvocation(
      request.model,
      undefined,
      helperRouteInvocationOptions(
        {
          model: request.model,
          ...(request.workspaceId !== undefined && {
            workspaceId: request.workspaceId,
          }),
          ...(request.workOwner && { workOwner: request.workOwner }),
          routing: request.routing,
        },
        signal,
      ),
    );
    invocation.dispose();
    const mainRoute = mainOnlyRoute(invocation);
    route = mainRoute ?? 'daemon';
    if (audit)
      markObservedHelperTaskAiCreditsRouted(
        audit.taskKey,
        invocation.aiCreditsRouted,
        invocation.accountProxyRouted === true,
      );
    const { value, usage } = mainRoute
      ? await runHelperInMain(request, isResult, signal)
      : await runHelperOnDaemon(request, isResult, signal);
    if (audit && usage) audit.onUsage(usage);
    return value;
  } catch (error) {
    if (!signal.aborted)
      logMainProcessWarn('[helper] Portable helper failed', {
        kind: request.kind,
        route,
        ...helperFailureLogFields(error),
      });
    throw error;
  }
}
