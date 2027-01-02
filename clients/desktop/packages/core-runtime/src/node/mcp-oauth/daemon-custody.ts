import { createHmac, randomBytes } from 'node:crypto';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import type { IntegrationCredentialFamily } from '../vault/credential-module';
import type { GitHubCredentialIdentity } from '../vault/github-credential-authority';
import { legacyPatCiphertextGeneration } from '../vault/legacy-pat-generation';
import { createMcpOAuthAccessCustody } from './credential-owner';
import type { McpOAuthDiscovery } from './discovery';
import {
  MCP_OAUTH_NEEDS_APP_MESSAGE,
  McpOAuthAttachUnavailableError,
  McpOAuthTokenStoreUnavailableError,
} from './errors';
import type { McpHttpOAuthProbe } from './oauth-probe';
import { mcpOAuthTokenFileHeld } from './token-document';
import {
  MCP_REMOTE_FORCED_SIGN_IN_REFUSED,
  MCP_REMOTE_SIGN_IN_CREDENTIALS,
  MCP_REMOTE_SIGN_IN_FAILED,
  signInPageCarriesCredentials,
} from './remote-sign-in-page';
import {
  McpOAuthSignInFlows,
  type McpOAuthConnectPreCheck,
  type McpOAuthDeviceVerification,
  type McpOAuthKeyedConfigurationFence,
  type McpOAuthSignInConfig,
} from './sign-in-flow';
import {
  McpOAuthStatusUnavailableError,
  mcpOAuthAuthStatusForDefinition,
  type McpOAuthStatusFacts,
  type McpOAuthStatusSubject,
} from './status';
import {
  mcpOAuthAttachReadsStore,
  mcpOAuthStatusBindingForDefinition,
} from './subject';
import {
  McpOAuthTokenAuthority,
  type McpOAuthTokenDocumentPort,
} from './token-authority';
import {
  McpOAuthTokenClient,
  type McpOAuthTokenFailureSource,
  type McpOAuthTokenTransport,
} from './token-client';
import {
  createMcpOAuthTokenVaultFamily,
  type McpOAuthTokenVaultFamilyOptions,
} from './token-vault-family';

export const MCP_OAUTH_ATTACH_TIMEOUT_MS = 10_000;

export interface McpOAuthPendingGate {
  isOpen(): boolean;
  needsApp(): boolean;
  openedWithoutFile(): boolean;
  prime(): Promise<void>;
  noteSeeded(): void;
}

export function createMcpOAuthPendingGate(
  legacyGeneration: () => Promise<string | null>,
  alreadyHeld: () => Promise<boolean>,
): McpOAuthPendingGate {
  let state: 'unprimed' | 'pending' | 'open' = 'unprimed';
  let withoutFile = false;
  const isOpen = (): boolean => state === 'open';
  return {
    isOpen,
    needsApp: () => state === 'pending',
    openedWithoutFile: () => withoutFile,
    async prime() {
      if (isOpen()) return;
      let absent: boolean;
      let held: boolean;
      try {
        absent = (await legacyGeneration()) === null;
        held = absent || (await alreadyHeld());
      } catch {
        return;
      }
      if (isOpen()) return;
      state = held ? 'open' : 'pending';
      withoutFile = absent;
    },
    noteSeeded() {
      state = 'open';
      withoutFile = false;
    },
  };
}

export interface McpOAuthDeviceServers {
  read(
    serverId: string,
    configId: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly definition: McpServerDefinitionData;
    readonly config: McpServerConfigData;
  } | null>;
  withServerLock<T>(serverId: string, run: () => Promise<T>): Promise<T>;
  handler(serverId: string): Promise<string | undefined>;
}

export type McpOAuthDeviceVerifyOutcome =
  | {
      readonly status: 'ready';
      readonly tools: readonly string[];
      readonly usedAuthorization: boolean;
      readonly expiresAtMs?: number;
      readonly checkedAt?: string;
    }
  | {
      readonly status: 'needs_auth';
      readonly rejectedOAuthTokenRevision?: string;
      readonly checkedAt?: string;
    }
  | { readonly status: 'failed' };

export interface McpOAuthDaemonProbes {
  healthStatus(serverId: string): string | undefined;
  verify(
    serverId: string,
    configId: string,
    signal: AbortSignal,
    isCurrent: () => Promise<boolean>,
  ): Promise<McpOAuthDeviceVerifyOutcome>;
}

export type McpOAuthDaemonEvent =
  | {
      readonly kind: 'changed';
      readonly serverId: string;
      readonly configId: string;
      readonly reason:
        | 'saved'
        | 'refreshed'
        | 'cleared'
        | 'invalidated'
        | 'errored'
        | 'migrated'
        | 'regranted';
      readonly revision: string;
    }
  | { readonly kind: 'resync' };

export interface McpOAuthDaemonCustodyOptions {
  readonly family: McpOAuthTokenVaultFamilyOptions &
    Required<Pick<McpOAuthTokenVaultFamilyOptions, 'row'>>;
  readonly transport: McpOAuthTokenTransport;
  readonly discovery: Pick<McpOAuthDiscovery, 'resolveConfig'>;
  readonly oauthProbe: Pick<McpHttpOAuthProbe, 'probeMcpHttpOAuthRequirement'>;
  readonly devices: McpOAuthDeviceServers;
  readonly signInDevices?: Pick<McpOAuthDeviceServers, 'read'>;
  readonly probes: McpOAuthDaemonProbes;
  readonly legacyFile?: () => Promise<Uint8Array | null>;
  readonly bundledGoogleClientSecret?: () => string | undefined;
  readonly reportFailure?: (
    error: unknown,
    source: McpOAuthTokenFailureSource,
  ) => void;
  readonly configurationKey?: Uint8Array;
  readonly now?: () => number;
}

export interface McpOAuthAttachOptions {
  readonly signal?: AbortSignal;
  readonly observe?: (
    revision: string,
    hasBearer: boolean,
    expiresAt?: string,
  ) => void;
  readonly preserveMismatchedBinding?: boolean;
}

export interface McpOAuthDaemonCustody {
  readonly authority: McpOAuthTokenAuthority;
  readonly tokens: McpOAuthTokenClient;
  readonly flows: McpOAuthSignInFlows;
  readonly gate: McpOAuthPendingGate;
  readonly seedFamily: IntegrationCredentialFamily;
  readonly access: ReturnType<typeof createMcpOAuthAccessCustody>;
  configurationRevision(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
  ): string;
  configurationIsCurrent(
    serverId: string,
    configId: string,
    revision: string,
  ): Promise<boolean>;
  keyedFence(
    serverId: string,
    configId: string,
    revision: string,
  ): McpOAuthKeyedConfigurationFence;
  revisionOf(serverId: string, configId: string): Promise<string>;
  statusFor(
    items: readonly McpOAuthStatusSubject[],
  ): Promise<readonly McpOAuthStatusFacts[]>;
  attach(
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    options?: McpOAuthAttachOptions,
  ): Promise<McpServerDefinitionData>;
  clearServer(serverId: string): Promise<void>;
  onEvent(listener: (event: McpOAuthDaemonEvent) => void): () => void;
  legacyHeld(): Promise<boolean | null>;
  open(): Promise<void>;
}

function probeInputs(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
  preCheck = false,
): { url: string; headers: Record<string, string> } | null {
  if (definition.type !== 'http' || !definition.url) return null;
  if (preCheck)
    return { url: definition.url, headers: { ...definition.headers } };
  if (definition.oauth || config.authToken) return null;
  return {
    url: definition.url,
    headers: { ...definition.headers, ...config.extraHeaders },
  };
}

function withoutAuthorization(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(
      ([name]) => name.toLowerCase() !== 'authorization',
    ),
  );
}

export function createMcpOAuthDaemonCustody(
  options: McpOAuthDaemonCustodyOptions,
): McpOAuthDaemonCustody | null {
  const { row } = options.family;
  if (row.state !== 'active') return null;
  const family = createMcpOAuthTokenVaultFamily(options.family);
  const identity: GitHubCredentialIdentity = {
    brandId: options.family.identity.brandId,
    build: options.family.identity.build,
  };
  const gate = createMcpOAuthPendingGate(
    () => options.family.legacyGeneration(identity),
    async () => {
      const stored = await family.document.read();
      const bytes = await options.legacyFile?.();
      return bytes ? mcpOAuthTokenFileHeld(bytes, stored.document) : false;
    },
  );
  const unavailableRead = (): Promise<never> =>
    Promise.reject(
      new McpOAuthTokenStoreUnavailableError(
        gate.needsApp() ? MCP_OAUTH_NEEDS_APP_MESSAGE : undefined,
      ),
    );
  const document: McpOAuthTokenDocumentPort = {
    read: () => (gate.isOpen() ? family.document.read() : unavailableRead()),
    write: (next, expectedRevision, admit) =>
      gate.isOpen()
        ? family.document.write(next, expectedRevision, admit)
        : unavailableRead(),
  };
  const listeners = new Set<(event: McpOAuthDaemonEvent) => void>();
  const emit = (event: McpOAuthDaemonEvent): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch {}
    }
  };
  const authority = new McpOAuthTokenAuthority({
    document,
    events: {
      changed: (event): void => emit({ kind: 'changed', ...event }),
      resync: (): void => emit({ kind: 'resync' }),
    },
  });
  const tokens = new McpOAuthTokenClient({
    authority,
    transport: options.transport,
    ...(options.bundledGoogleClientSecret && {
      bundledGoogleClientSecret: options.bundledGoogleClientSecret,
    }),
    ...(options.reportFailure && { reportFailure: options.reportFailure }),
    ...(options.now && { now: options.now }),
  });
  const configurationKey = options.configurationKey ?? randomBytes(32);
  const configurationRevision = (
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
  ): string =>
    createHmac('sha256', configurationKey)
      .update(JSON.stringify([definition, config]))
      .digest('hex');
  const configurationIsCurrent = async (
    serverId: string,
    configId: string,
    revision: string,
  ): Promise<boolean> => {
    const current = await (options.signInDevices ?? options.devices).read(
      serverId,
      configId,
    );
    return (
      current !== null &&
      current.config.enabled &&
      configurationRevision(current.definition, current.config) === revision
    );
  };

  const statusFor = async (
    items: readonly McpOAuthStatusSubject[],
  ): Promise<readonly McpOAuthStatusFacts[]> => {
    if (!gate.isOpen()) throw new McpOAuthStatusUnavailableError();
    return authority.statusFor(items);
  };

  const connectNeedsNoSignIn = async (
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    _signal: AbortSignal,
    check: { readonly preCheck?: boolean } = {},
  ): Promise<McpOAuthConnectPreCheck> => {
    const inputs = probeInputs(definition, config, check.preCheck === true);
    if (!inputs) return { needsNoSignIn: false };
    const probe = await options.oauthProbe.probeMcpHttpOAuthRequirement(
      inputs.url,
      inputs.headers,
    );
    if (probe.requirement === 'unknown') return { needsNoSignIn: false };
    if (probe.requirement === 'oauth')
      return { needsNoSignIn: false, requirement: 'oauth' };
    if (options.probes.healthStatus(definition.id) === 'needs_auth')
      return { needsNoSignIn: false, requirement: 'none' };
    const [facts] = await statusFor([
      {
        serverId: definition.id,
        configId: config.id,
        binding: mcpOAuthStatusBindingForDefinition(definition),
      },
    ]);
    return {
      needsNoSignIn: !(
        facts && mcpOAuthAuthStatusForDefinition(facts).hasStoredToken === true
      ),
      requirement: 'none',
    };
  };

  const verifyDeviceTools = async (
    definition: McpServerDefinitionData,
    config: McpServerConfigData,
    signal: AbortSignal,
  ): Promise<McpOAuthDeviceVerification> => {
    if (!probeInputs(definition, config)) return { status: 'needs_sign_in' };
    const revision = configurationRevision(definition, config);
    const verified = await options.probes.verify(
      definition.id,
      config.id,
      signal,
      () => configurationIsCurrent(definition.id, config.id, revision),
    );
    if (verified.status === 'ready')
      return { status: 'ready', usedAuthorization: verified.usedAuthorization };
    if (verified.status === 'failed') return { status: 'failed' };
    return verified.rejectedOAuthTokenRevision !== undefined
      ? {
          status: 'needs_sign_in',
          rejectedOAuthTokenRevision: verified.rejectedOAuthTokenRevision,
        }
      : { status: 'needs_sign_in' };
  };

  const flows = new McpOAuthSignInFlows({
    authority,
    tokens,
    transport: options.transport,
    resolveConfig: (
      definition,
      redirectUri,
      headers,
      signal,
    ): Promise<McpOAuthSignInConfig> =>
      options.discovery.resolveConfig(definition, redirectUri, headers, signal),
    connectNeedsNoSignIn,
    verifyDeviceTools,
    pageCarriesCredentials: signInPageCarriesCredentials,
    remoteCopy: {
      signInFailed: MCP_REMOTE_SIGN_IN_FAILED,
      forcedSignInRefused: MCP_REMOTE_FORCED_SIGN_IN_REFUSED,
      pageCarriesCredentials: MCP_REMOTE_SIGN_IN_CREDENTIALS,
    },
    ...(options.reportFailure && { reportFailure: options.reportFailure }),
    ...(options.now && { now: options.now }),
  });

  const ownerAccess = createMcpOAuthAccessCustody({
    tokens,
    authority,
    readDeviceSubject: (serverId, configId, signal) =>
      options.devices.read(serverId, configId, signal),
  });
  const access: ReturnType<typeof createMcpOAuthAccessCustody> = {
    read: (request) =>
      gate.isOpen() ? ownerAccess.read(request) : unavailableRead(),
    reject: (request) =>
      gate.isOpen() ? ownerAccess.reject(request) : unavailableRead(),
  };

  const seedFamily: IntegrationCredentialFamily = {
    row: family.row,
    authority: family.authority,
    legacyGeneration: family.legacyGeneration,
    mergeSeed: async (input) => {
      const merged = await family.mergeSeed(input);
      if (merged.kind === 'merged') {
        const opened = !gate.isOpen();
        gate.noteSeeded();
        if (merged.outcome === 'committed')
          await authority.reload().catch(() => undefined);
        if (opened || merged.outcome === 'committed') emit({ kind: 'resync' });
      }
      return merged;
    },
  };

  let heldLateFile: string | undefined;
  const lateFileHeld = async (): Promise<boolean> => {
    const bytes = await options.legacyFile?.();
    if (!bytes) return bytes === null;
    const generation = legacyPatCiphertextGeneration(bytes);
    if (generation === heldLateFile) return true;
    const stored = await family.document.read();
    if (!mcpOAuthTokenFileHeld(bytes, stored.document))
      return !gate.openedWithoutFile();
    heldLateFile = generation;
    return true;
  };

  const open = async (): Promise<void> => {
    await gate.prime();
    if (gate.isOpen()) await authority.open().catch(() => undefined);
    emit({ kind: 'resync' });
  };

  return {
    authority,
    tokens,
    flows,
    gate,
    seedFamily,
    access,
    configurationRevision,
    configurationIsCurrent,
    keyedFence: (serverId, configId, revision) => ({
      isCurrent: async () =>
        (await configurationIsCurrent(serverId, configId, revision)) &&
        (await options.devices.handler(serverId)) === 'canopy',
      withServerLock: (run) => options.devices.withServerLock(serverId, run),
    }),
    async revisionOf(serverId, configId) {
      if (!gate.isOpen()) throw new McpOAuthStatusUnavailableError();
      return authority.revisionOf(serverId, configId);
    },
    statusFor,
    async attach(definition, config, attachOptions = {}) {
      const { signal } = attachOptions;
      signal?.throwIfAborted();
      if (!mcpOAuthAttachReadsStore(definition, config)) return definition;
      if (!gate.isOpen())
        throw new McpOAuthAttachUnavailableError(
          gate.needsApp() ? MCP_OAUTH_NEEDS_APP_MESSAGE : undefined,
        );
      const deadline = AbortSignal.any([
        ...(signal ? [signal] : []),
        AbortSignal.timeout(MCP_OAUTH_ATTACH_TIMEOUT_MS),
      ]);
      let accessToken: string | null;
      try {
        accessToken = await tokens.getValidAccessToken(
          definition,
          config,
          deadline,
          attachOptions.observe,
          attachOptions.preserveMismatchedBinding
            ? { preserveMismatchedBinding: true }
            : undefined,
        );
      } catch (error) {
        if (error instanceof McpOAuthTokenStoreUnavailableError)
          throw new McpOAuthAttachUnavailableError();
        throw error;
      }
      if (!accessToken) return definition;
      return {
        ...definition,
        headers: {
          ...withoutAuthorization(definition.headers),
          Authorization: `Bearer ${accessToken}`,
        },
      };
    },
    async clearServer(serverId) {
      await authority.clearServer(serverId);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async legacyHeld() {
      if (!gate.isOpen()) {
        await gate.prime();
        if (gate.isOpen()) await open();
      }
      if (gate.openedWithoutFile()) return lateFileHeld();
      return gate.isOpen() ? true : gate.needsApp() ? false : null;
    },
    open,
  };
}
