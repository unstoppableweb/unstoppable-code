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

export const DAEMON_PROVIDER_LIST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const LIST = 'worker.agent.provider.list' as const;
const PUBLISH = 'worker.agent.provider.facts.publish' as const;
const CALL_TIMEOUT_MS = 5_000;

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

const HEALTH_CONSUMER = 'provider_list';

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

function isOutage(error: unknown): boolean {
  const payload = payloadOf(typed(error));
  return (
    payload?.kind === 'unavailable' &&
    payload.code === undefined &&
    payload.message === OUTAGE_MESSAGE
  );
}

function isNotServed(error: unknown): boolean {
  return payloadOf(error)?.kind === 'capability_unavailable';
}

function isSupersededPublish(error: unknown): boolean {
  return (
    payloadOf(error)?.code ===
    WORKER_AGENT_PROVIDER_FACTS_CODES.revisionConflict
  );
}

function isAbsentFacts(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'unavailable' &&
    payload.code === undefined &&
    payload.retry.kind === 'never'
  );
}

export function providerFactsOf(
  params: WorkerAgentProviderListParams,
  local: WorkerAgentProviderListResult,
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
    checkedAt: local.providers[0]?.checkedAt ?? new Date().toISOString(),
    providers: local.providers.map((provider) => ({
      providerId: provider.providerId,
      authState: provider.authState,
      models: provider.models,
      usageLimit: provider.usageLimit,
    })),
  };
}

export interface ProviderListDaemonRoute {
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
}): ProviderListDaemonRoute {
  const { sessions } = options;
  const publisherId = randomUUID();
  let revision = 0;

  const publish = async (facts: WorkerAgentProviderFacts): Promise<void> => {
    revision += 1;
    const params = { publisherId, revision, facts };
    try {
      await sessions.run(PUBLISH, (client, callOptions) =>
        client.instruction(PUBLISH, params, callOptions),
      );
    } catch (error) {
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
      const facts = providerFactsOf(params, local);
      try {
        await publish(facts);
        try {
          return await read(params);
        } catch (error) {
          if (!isAbsentFacts(error)) throw error;
          await publish(facts);
          return await read(params);
        }
      } catch (error) {
        if (isNotServed(error) || isOutage(error) || isAbsentFacts(error))
          return local;
        throw typed(error);
      }
    },
  };
}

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

export function listProvidersInDaemon(
  params: WorkerAgentProviderListParams,
  inProcess: () => Promise<WorkerAgentProviderListResult>,
): Promise<WorkerAgentProviderListResult> {
  if (!selectDaemonProviderList()) return inProcess();
  return getProviderListDaemonRoute().list(params, inProcess);
}
