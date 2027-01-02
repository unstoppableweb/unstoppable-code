import type { VaultFamilyWriter, VaultRepository } from '../../vault/contracts';
import { cloudAccountEndpointAuthority } from '@canopy/protocol/canopy-core';
import {
  CodexGatewayProxyService,
  createDaemonModelBroker,
  type DaemonModelBroker,
} from '../model-broker';
import {
  createCloudAccountAuthority,
  type CloudAccountAuthority,
  type CloudAccountAuthorityEvents,
} from './authority';
import {
  createCloudAiCreditsAvailability,
  type CloudAiCreditsAvailabilityService,
  type CloudJsonRequest,
} from './availability';
import {
  createCloudAccountMcpConnectionReader,
  type CloudAccountMcpConnectionReader,
} from './mcp-connections';
import { createCloudAccountCustody, type CloudAccountCustody } from './custody';
import { CLOUD_ACCOUNT_PROBE_TIMEOUT_MS, probeCloudAccount } from './probe';
import {
  createCloudAccountRefresher,
  type CloudAccountRefresher,
  type CloudAccountRefreshResult,
} from './refresh';
import { createCloudAccountModule } from './module';
import { applyCloudAccountHeader } from './authorization';
import { buildCloudAccountSnapshot } from './snapshot';
import {
  createCloudAccountRequestPort,
  withCloudAccountRejection,
  type CloudAccountRequestPort,
} from './request-port';
import type { RuntimeModule } from '../../kernel/runtime-profile-graph';
import { createCloudSignInMethodsReader } from './sign-in-methods';
import type { RuntimeService } from '../../kernel/service-container';

export const CLOUD_ACCOUNT_REFRESH_INTERVAL_MS = 20 * 60_000;

export interface DaemonCloudEndpoint {
  readonly baseUrl: string;
  readonly wellKnownNamespace: string;
  readonly apiNamespace: string;
}

export interface DaemonCloudAccountServicesOptions {
  readonly repository: () => Promise<VaultRepository>;
  readonly writer: () => Promise<VaultFamilyWriter>;
  readonly probeKeyIfDue?: () => Promise<void>;
  readonly cloud: DaemonCloudEndpoint | null;
  readonly fetch?: typeof fetch;
  readonly refreshIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly events?: CloudAccountAuthorityEvents;
  readonly onRefresh?: (result: CloudAccountRefreshResult) => void;
  readonly revokeIssuedKey?: (apiKey: string) => Promise<void>;
}

export interface DaemonCloudAccountServices {
  readonly custody: CloudAccountCustody;
  readonly authority: CloudAccountAuthority;
  readonly refresher: CloudAccountRefresher;
  readonly availability: CloudAiCreditsAvailabilityService;
  readonly mcpConnections: CloudAccountMcpConnectionReader;
  readonly broker: DaemonModelBroker;
  readonly requests: CloudAccountRequestPort;
  readonly module: RuntimeModule;
  start(): Promise<boolean>;
  dispose(): Promise<void>;
}

function noCloud(): never {
  throw new Error('No Cloud is configured for this build.');
}

export function createDaemonCloudAccountServices(
  options: DaemonCloudAccountServicesOptions,
): DaemonCloudAccountServices {
  const fetcher = options.fetch ?? fetch;
  const cloud = options.cloud ? Object.freeze({ ...options.cloud }) : null;
  const endpointAuthority = cloud ? cloudAccountEndpointAuthority(cloud) : null;
  const baseUrl = (): string => (cloud ? cloud.baseUrl : noCloud());
  const custody = createCloudAccountCustody({
    endpointAuthority,
    repository: options.repository,
    writer: options.writer,
    ...(options.probeKeyIfDue ? { probeKeyIfDue: options.probeKeyIfDue } : {}),
  });
  const authority = createCloudAccountAuthority({
    custody,
    ...(options.events ? { events: options.events } : {}),
  });
  const timeoutMs = options.requestTimeoutMs ?? CLOUD_ACCOUNT_PROBE_TIMEOUT_MS;
  const probe = (
    apiKey: string,
    signal?: AbortSignal,
  ): ReturnType<typeof probeCloudAccount> =>
    probeCloudAccount(
      {
        fetch: fetcher,
        baseUrl,
        wellKnownPath: `/.well-known/${cloud?.wellKnownNamespace ?? ''}`,
        accountPath: `/api/v1/${cloud?.apiNamespace ?? ''}/account`,
        timeoutMs,
      },
      apiKey,
      signal,
    );
  const refresher = createCloudAccountRefresher({
    authority,
    probe,
    buildSnapshot: buildCloudAccountSnapshot,
    ...(options.onRefresh ? { onResult: options.onRefresh } : {}),
  });
  const jsonRequest =
    (send: typeof fetch): CloudJsonRequest =>
    async ({ path, apiKey, headers, signal }) => {
      const deadline = AbortSignal.timeout(timeoutMs);
      const requestHeaders = new Headers({
        ...headers,
        Accept: 'application/json',
      });
      applyCloudAccountHeader(requestHeaders, apiKey);
      const response = await send(`${baseUrl()}${path}`, {
        redirect: 'error',
        headers: requestHeaders,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (response.status < 200 || response.status > 299) {
        void response.body?.cancel().catch(() => undefined);
        return { status: response.status, body: null };
      }
      const text = await response.text();
      let body: unknown = null;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }
      return { status: response.status, body };
    };
  const request = jsonRequest(fetcher);
  const availability = createCloudAiCreditsAvailability({
    authority,
    request,
    organizationNamespace: cloud?.apiNamespace ?? '',
  });
  const mcpConnections = createCloudAccountMcpConnectionReader({
    authority,
    request: jsonRequest(withCloudAccountRejection(authority, fetcher)),
    enabled: cloud !== null,
  });
  const broker = createDaemonModelBroker({
    proxy: new CodexGatewayProxyService(),
    authority,
    cloudBaseUrl: baseUrl,
    endpointEpoch: () => endpointAuthority ?? '',
    refreshAccount: async (): Promise<void> => {
      await refresher.refresh();
    },
  });

  const requestLifetime = new AbortController();
  const requests = createCloudAccountRequestPort({
    authority,
    baseUrl: cloud?.baseUrl ?? null,
    fetch: fetcher,
    signal: requestLifetime.signal,
  });

  const operations = createCloudAccountModule({
    endpointAuthority,
    baseUrl: cloud?.baseUrl ?? null,
    signInMethods: createCloudSignInMethodsReader(
      cloud?.baseUrl ?? null,
      fetcher,
      requestLifetime.signal,
    ),
    authority,
    refresher,
    probe,
    onProvisioned: () => void start().catch(() => false),
    ...(options.revokeIssuedKey && {
      revokeIssuedKey: options.revokeIssuedKey,
    }),
  });
  const lifecycle: RuntimeService = {
    name: 'daemon.cloudAccount.refresh',
    plane: 'core',
    required: false,
    stop: { 4: () => drainRefresh(), 6: () => shutdownBroker() },
  };
  const module: RuntimeModule = {
    ...operations,
    services: [...(operations.services ?? []), lifecycle],
  };

  let stop: (() => void) | undefined;
  let disposed = false;
  let starting: Promise<boolean> | undefined;
  let refreshDrain: Promise<void> | undefined;
  let brokerShutdown: Promise<void> | undefined;
  let disposal: Promise<void> | undefined;
  function drainRefresh(): Promise<void> {
    disposed = true;
    stop?.();
    stop = undefined;
    return (refreshDrain ??= (async (): Promise<void> => {
      const armed = refresher.dispose();
      await starting?.catch(() => false);
      await armed;
    })());
  }
  function shutdownBroker(): Promise<void> {
    return (brokerShutdown ??= broker.shutdown().catch(() => undefined));
  }
  function dispose(): Promise<void> {
    requestLifetime.abort();
    mcpConnections.clear();
    return (disposal ??= Promise.all([drainRefresh(), shutdownBroker()]).then(
      () => undefined,
    ));
  }
  function start(): Promise<boolean> {
    return (starting ??= (async (): Promise<boolean> => {
      try {
        if (disposed || !cloud) return false;
        const read = await authority.read();
        if (disposed) return false;
        stop ??= refresher.start(
          options.refreshIntervalMs ?? CLOUD_ACCOUNT_REFRESH_INTERVAL_MS,
        );
        return read.kind === 'ok';
      } finally {
        starting = undefined;
      }
    })());
  }

  return {
    custody,
    authority,
    refresher,
    availability,
    mcpConnections,
    broker,
    requests,
    module,
    start,
    dispose,
  };
}
