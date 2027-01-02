import type { RuntimeModule } from '@canopy/core-runtime';
import type { CoreMcpCuratedCatalogService } from '@canopy/core-runtime/node/catalog/mcp-curated-catalog';
import type { CallbackPageBrand } from '@canopy/core-runtime/node/branded-callback-page';
import {
  getMcpHttpAuthDefault,
  McpConfigNotFoundError,
  type McpServerDiskRepository,
  type McpServerProbeOAuthPort,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import { usesCatalogOAuthClient } from '@canopy/protocol/mcp-catalog';
import {
  createMcpOAuthDaemonCustody,
  createMcpOAuthIntegrationModule,
  createMcpOAuthTokenLegacyGeneration,
  mcpOAuthAttachReadsStore,
  McpOAuthTokenStoreUnavailableError,
  type McpOAuthClaudeCodeSignIn,
  type McpOAuthDaemonCustody,
  type McpOAuthDaemonProbes,
  type McpOAuthIntegrationDevices,
  type McpOAuthPluginServers,
  type McpOAuthTokenVaultFamilyOptions,
} from '@canopy/core-runtime/node/mcp-oauth';
import {
  createMcpOAuthDiscovery,
  mcpDesktopClientIdMetadataDocumentUrl,
  resolveMcpOAuthPublicAddresses,
} from '@canopy/core-runtime/node/mcp-oauth/discovery';
import { createMcpHttpOAuthProbe } from '@canopy/core-runtime/node/mcp-oauth/oauth-probe';
import {
  fetchPinnedHttpGetResponse,
  fetchPinnedHttpResponse,
} from '@canopy/core-runtime/node/mcp-oauth/pinned-http-fetch';
import {
  mcpOAuthSubjectIds,
  type McpOAuthSubject,
} from '@canopy/core-runtime/node/mcp-oauth/subject';
import type { ToolSignInMcpRefusal } from './chat-turn-tool-sign-in-watch';
import {
  readLegacyCiphertext,
  type DaemonVaultFamilyRow,
} from '@canopy/core-runtime/node/vault';

export interface DaemonMcpOAuth {
  readonly custody: McpOAuthDaemonCustody;
  readonly module: RuntimeModule;
  readonly probe: McpServerProbeOAuthPort;
}

export interface DaemonMcpOAuthOptions {
  readonly row: DaemonVaultFamilyRow;
  readonly vault: Omit<
    McpOAuthTokenVaultFamilyOptions,
    'row' | 'legacyGeneration' | 'mintRevision'
  >;
  readonly legacyPaths: readonly string[];
  readonly repository: () => McpServerDiskRepository | undefined;
  readonly probes: () => McpOAuthDaemonProbes | undefined;
  readonly plugins?: (custody: McpOAuthDaemonCustody) => McpOAuthPluginServers;
  readonly brandId: string;
  readonly callbackPageBrand: CallbackPageBrand;
  readonly cloudBaseUrl: string | null;
  readonly bundledGoogleClientSecret?: string;
  readonly fetch?: typeof fetch;
  readonly onSignedIn?: () => void;
  readonly claudeCode?: McpOAuthClaudeCodeSignIn;
  readonly catalog?: () =>
    | Pick<CoreMcpCuratedCatalogService, 'list'>
    | undefined;
}

export function mcpOAuthAccessNotingRefusals(
  access: McpOAuthDaemonCustody['access'],
  options: {
    readonly refused: (refusal: ToolSignInMcpRefusal) => void;
    readonly nameOf: (serverId: string) => Promise<string | undefined>;
  },
): McpOAuthDaemonCustody['access'] {
  const nameOf = (subject: McpOAuthSubject): Promise<string | undefined> =>
    subject.kind === 'declared'
      ? Promise.resolve(subject.definition.name)
      : options.nameOf(subject.serverId).catch(() => undefined);
  return {
    read: (request) => access.read(request),
    reject: (request) => {
      const { subject, upstreamUrl } = request;
      options.refused({
        ...mcpOAuthSubjectIds(subject),
        upstreamUrl,
        displayName: nameOf(subject),
        ...(subject.kind === 'declared' && {
          headerNames: Object.keys(subject.definition.headers ?? {}),
        }),
      });
      return access.reject(request);
    },
  };
}

export async function mcpOAuthSignInWorks(
  custody: Pick<McpOAuthDaemonCustody, 'statusFor'>,
  serverId: string,
  configId: string,
  now: number,
): Promise<boolean> {
  const [facts] = await custody.statusFor([
    {
      serverId,
      configId,
      binding: {
        upstreamUrl: null,
        clientIdConfigured: false,
        tokenUrlConfigured: false,
      },
    },
  ]);
  return (
    facts?.hasStoredToken === true &&
    facts.lastError === undefined &&
    (facts.expiresAt === undefined || Date.parse(facts.expiresAt) > now)
  );
}

export function daemonMcpOAuthDevices(
  repositoryOf: () => McpServerDiskRepository | undefined,
): McpOAuthIntegrationDevices {
  const bound = (): McpServerDiskRepository => {
    const repository = repositoryOf();
    if (!repository) throw new McpOAuthTokenStoreUnavailableError();
    return repository;
  };
  return {
    async read(serverId, configId, signal) {
      const repository = bound();
      try {
        const merged = (
          await repository.readServerRawWithSecrets(serverId, signal)
        ).merged();
        const config = merged.configs.find((entry) => entry.id === configId);
        return config ? { definition: merged.definition, config } : null;
      } catch (error) {
        if (error instanceof McpConfigNotFoundError) return null;
        throw error;
      }
    },
    withServerLock: (serverId, run) =>
      bound().withServerMutation(serverId, run),
    async handler(serverId) {
      const repository = bound();
      let server;
      try {
        ({ server } = await repository.readServerRaw(serverId));
      } catch (error) {
        if (error instanceof McpConfigNotFoundError) return undefined;
        throw error;
      }
      return getMcpHttpAuthDefault(
        server.definition,
        await repository.readAccountRoutingEntry(serverId),
        await repository.readDefaultHttpAuthHandler(),
      );
    },
  };
}

export function mcpOAuthSignInDevices(
  devices: McpOAuthIntegrationDevices,
  catalog: () => Pick<CoreMcpCuratedCatalogService, 'list'> | undefined,
): McpOAuthIntegrationDevices {
  return {
    ...devices,
    async read(serverId, configId, signal) {
      const found = await devices.read(serverId, configId, signal);
      const oauth = found?.definition.oauth;
      if (
        !found ||
        !oauth?.clientId ||
        oauth.callbackPort === undefined ||
        oauth.vendorRegisteredRedirect !== undefined
      )
        return found;
      const entries = (await catalog()?.list())?.servers ?? [];
      return usesCatalogOAuthClient(entries, found.definition)
        ? {
            ...found,
            definition: {
              ...found.definition,
              oauth: { ...oauth, vendorRegisteredRedirect: true },
            },
          }
        : found;
    },
  };
}

export function createDaemonMcpOAuth(
  options: DaemonMcpOAuthOptions,
): DaemonMcpOAuth | null {
  if (options.row.state !== 'active') return null;
  const fetcher: typeof fetch = (input, init) =>
    (options.fetch ?? globalThis.fetch)(input, init);
  const secret = options.bundledGoogleClientSecret?.trim() || undefined;
  const bundledGoogleClientSecret = (): string | undefined => secret;
  const oauthProbe = createMcpHttpOAuthProbe({ clientName: options.brandId });
  const discovery = createMcpOAuthDiscovery({
    probe: oauthProbe,
    fetchPinnedGet: fetchPinnedHttpGetResponse,
    fetchPinnedPost: fetchPinnedHttpResponse,
    fetch: fetcher,
    clientName: options.callbackPageBrand.displayName,
    clientIdMetadataDocumentUrl: (redirectUri) =>
      mcpDesktopClientIdMetadataDocumentUrl(
        redirectUri,
        options.brandId,
        options.cloudBaseUrl,
      ),
    bundledGoogleClientSecret,
  });
  const devices = daemonMcpOAuthDevices(options.repository);
  const signInDevices = mcpOAuthSignInDevices(devices, () =>
    options.catalog?.(),
  );
  const probes: McpOAuthDaemonProbes = {
    healthStatus: (serverId) => options.probes()?.healthStatus(serverId),
    verify: (serverId, configId, signal, isCurrent) => {
      const current = options.probes();
      return current
        ? current.verify(serverId, configId, signal, isCurrent)
        : Promise.resolve({ status: 'failed' });
    },
  };
  const custody = createMcpOAuthDaemonCustody({
    family: {
      ...options.vault,
      row: options.row,
      legacyGeneration: createMcpOAuthTokenLegacyGeneration({
        identity: options.vault.identity,
        paths: options.legacyPaths,
      }),
    },
    transport: {
      post: (url, init) => fetcher(url, init),
      postPinned: (url, addresses, headers, body, signal) =>
        fetchPinnedHttpResponse(url, [...addresses], headers, body, signal),
      resolvePublicAddresses: resolveMcpOAuthPublicAddresses,
    },
    discovery,
    oauthProbe,
    devices,
    signInDevices,
    probes,
    legacyFile: () => readLegacyCiphertext(options.legacyPaths),
    bundledGoogleClientSecret,
  });
  if (!custody) return null;
  return {
    custody,
    module: createMcpOAuthIntegrationModule({
      custody,
      devices: signInDevices,
      probes,
      callbackPageBrand: options.callbackPageBrand,
      ...(options.plugins && { plugins: options.plugins(custody) }),
      ...(options.onSignedIn && { onSignedIn: options.onSignedIn }),
      ...(options.claudeCode && { claudeCode: options.claudeCode }),
    }),
    probe: {
      attachReadsStore: mcpOAuthAttachReadsStore,
      revisionOf: (serverId, configId) =>
        custody.revisionOf(serverId, configId),
      statusFor: (items) => custody.statusFor(items),
      attach: (definition, config, attach) =>
        custody.attach(definition, config, attach),
    },
  };
}
