import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
} from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_AGENT_GRANTS,
  type CanopyErrorPayload,
  WORKER_AGENT_PROVIDER_FACTS_CODES,
  WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
  type WorkerAgentProviderFacts,
  type WorkerAgentProviderFactsScope,
  type WorkerAgentProviderListParams,
  type WorkerAgentProviderListResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/*
 * `worker.agent.provider.list` on core-daemon's provider registry (CAN-9909).
 *
 * Main keeps the host facts only it can read today: its in-process host reads
 * the model registry, provider sign-in probes, Ollama state, usage and the
 * organization's model policy (inside `model-registry:get`'s registry
 * capture), and main publishes them for the call's scope and probe mode as
 * `worker.agent.provider.facts.publish`. Core-daemon composes the list from
 * them with its own platform support, provider names and order. A daemon
 * that does not serve the list answers in process. An outage (unreachable,
 * latched, lapsed lease, timeout, or facts lost again after one republish)
 * answers main's own list, best effort, so `model-registry:get` never comes
 * back empty. Only an unreachable daemon's fallback is noted on the route's
 * health consumer, by the sessions: a latched daemon was noted when it
 * latched, and a timeout or lost facts are not outages the health status
 * reports. Any other daemon refusal stays typed.
 */

export const DAEMON_PROVIDER_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const LIST = 'worker.agent.provider.list' as const;
const PUBLISH = 'worker.agent.provider.facts.publish' as const;
/** Bounds each call, its session setup and owner handover included. */
const CALL_TIMEOUT_MS = 5_000;

/** The retryable outage refusal every unreachable-daemon path answers. */
export function createProviderListUnavailableError(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "Agent providers aren't available while the background service is unreachable.",
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

const unavailable = createProviderListUnavailableError;

const OUTAGE_MESSAGE = createProviderListUnavailableError().message;

/** Main's health consumer for this route's fallbacks. */
const HEALTH_CONSUMER = 'provider_list';

/** The route's sessions on main's shared lane, with owner handover. */
export function createProviderListRouteSessions(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): Pick<ElectronDaemonRouteSessions<ElectronDaemonClient>, 'run'> {
  return createElectronDaemonRouteSessions<ElectronDaemonClient>({
    rpcTimeoutMs: CALL_TIMEOUT_MS,
    ...host,
    operations: [LIST, PUBLISH],
    clientInstanceId: 'electron-main:provider-list',
    grants: [
      WORKER_AGENT_GRANTS.read,
      WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
    ],
    unavailable,
    notOffered: () =>
      new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          "The background service doesn't serve the agent provider list.",
        retry: { kind: 'never' },
      }),
  });
}

function payloadOf(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function typed(error: unknown): unknown {
  const payload = payloadOf(error);
  if (
    payload?.kind === 'failed_precondition' &&
    payload.code === undefined &&
    payload.message === DAEMON_LEASE_FENCED_MESSAGES.moved
  )
    return unavailable(error);
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

/** The daemon is unreachable, latched, fenced or timed out for this call. */
function isOutage(error: unknown): boolean {
  const payload = payloadOf(typed(error));
  return (
    payload?.kind === 'unavailable' &&
    payload.code === undefined &&
    payload.message === OUTAGE_MESSAGE
  );
}

/** The daemon does not serve the list or this selection: answer in process. */
function isNotServed(error: unknown): boolean {
  return payloadOf(error)?.kind === 'capability_unavailable';
}

/** A newer publish for the same scope is already held; read it. */
function isSupersededPublish(error: unknown): boolean {
  return (
    payloadOf(error)?.code ===
    WORKER_AGENT_PROVIDER_FACTS_CODES.revisionConflict
  );
}

/** The daemon restarted between this call's publish and its read. */
function isAbsentFacts(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'unavailable' &&
    payload.code === undefined &&
    payload.retry.kind === 'never'
  );
}

/** The host facts main publishes for one in-process list answer. */
export function providerFactsOf(
  params: WorkerAgentProviderListParams,
  local: WorkerAgentProviderListResult,
  now: () => Date = () => new Date(),
): WorkerAgentProviderFacts {
  const scope: WorkerAgentProviderFactsScope = {};
  if (params.scope.workspaceId !== undefined)
    scope.workspaceId = params.scope.workspaceId;
  if (params.scope.worktreeId !== undefined)
    scope.worktreeId = params.scope.worktreeId;
  if (params.scope.chatId !== undefined) scope.chatId = params.scope.chatId;
  return {
    scope,
    probe: params.probe,
    checkedAt: local.providers[0]?.checkedAt ?? now().toISOString(),
    providers: local.providers.map((provider) => ({
      providerId: provider.providerId,
      authState: provider.authState,
      models: provider.models,
      usageLimit: provider.usageLimit,
    })),
  };
}

export interface ProviderListDaemonRoute {
  /**
   * Reads main's host facts through `inProcess`, publishes them, and answers
   * the daemon registry's list; main's own list when the daemon is out.
   */
  list(
    params: WorkerAgentProviderListParams,
    inProcess: () => Promise<WorkerAgentProviderListResult>,
  ): Promise<WorkerAgentProviderListResult>;
}

export function createProviderListDaemonRoute(options: {
  readonly sessions: Pick<
    ElectronDaemonRouteSessions<ElectronDaemonClient>,
    'run'
  >;
  readonly publisherId?: string;
  readonly now?: () => Date;
}): ProviderListDaemonRoute {
  const { sessions } = options;
  const publisherId = options.publisherId ?? randomUUID();
  /** The newest revision sent; every publish takes the next one. */
  let revision = 0;

  const publish = async (facts: WorkerAgentProviderFacts): Promise<void> => {
    revision += 1;
    const params = { publisherId, revision, facts };
    try {
      await sessions.run(PUBLISH, (client, callOptions) =>
        client.instruction(PUBLISH, params, callOptions),
      );
    } catch (error) {
      // A concurrent call published newer facts for this scope first.
      if (isSupersededPublish(error)) return;
      throw error;
    }
  };

  const read = (
    params: WorkerAgentProviderListParams,
  ): Promise<WorkerAgentProviderListResult> =>
    sessions.run(LIST, (client, callOptions) =>
      client.query(LIST, params, callOptions),
    );

  return {
    async list(params, inProcess) {
      const local = await inProcess();
      const facts = providerFactsOf(params, local, options.now);
      try {
        await publish(facts);
        try {
          return await read(params);
        } catch (error) {
          if (!isAbsentFacts(error)) throw error;
          // The daemon lost its in-memory facts after the publish: once more.
          await publish(facts);
          return await read(params);
        }
      } catch (error) {
        // Best effort: an outage or a daemon that keeps losing its facts
        // must not leave the model registry without a catalog.
        if (isNotServed(error) || isOutage(error) || isAbsentFacts(error))
          return local;
        throw typed(error);
      }
    },
  };
}

/** Whether this platform lists agent providers through core-daemon. */
export function selectDaemonProviderList(): boolean {
  const platform = resolveReadRoutePlatform();
  return platform !== null && DAEMON_PROVIDER_LIST_PLATFORMS[platform] === true;
}

let daemonRoute: ProviderListDaemonRoute | null = null;

function getProviderListDaemonRoute(): ProviderListDaemonRoute {
  daemonRoute ??= createProviderListDaemonRoute({
    sessions: createProviderListRouteSessions({
      selected: selectDaemonProviderList,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      health: {
        isLatched: () => getElectronDaemonHealth().isLatched(),
        enableConsumer: () =>
          getElectronDaemonHealth().setConsumerEnabled(HEALTH_CONSUMER, true),
        noteFallback: (reason) =>
          getElectronDaemonHealth().noteFallback(HEALTH_CONSUMER, reason),
      },
      onLeaseActive: onElectronDaemonLeaseActive,
      adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
      isAnotherBuild: isAdmittedAnotherBuildDaemon,
    }),
  });
  return daemonRoute;
}

/**
 * `worker.agent.provider.list` through core-daemon's provider registry on
 * selected platforms; in process elsewhere.
 */
export function listProvidersInDaemon(
  params: WorkerAgentProviderListParams,
  inProcess: () => Promise<WorkerAgentProviderListResult>,
): Promise<WorkerAgentProviderListResult> {
  if (!selectDaemonProviderList()) return inProcess();
  return getProviderListDaemonRoute().list(params, inProcess);
}
