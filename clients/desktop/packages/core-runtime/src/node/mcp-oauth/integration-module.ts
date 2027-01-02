import { createHash } from 'node:crypto';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_CATALOG_MCP_SERVER_VERIFY_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_MCP_OAUTH_CLAUDE_SETTINGS_REVISION,
  CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES,
  CORE_INTEGRATION_MCP_OAUTH_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_MCP_OAUTH_QUERY_DEFINITIONS,
  CORE_INTEGRATION_MCP_OAUTH_SCHEMA_REVISIONS,
  CORE_INTEGRATION_MCP_OAUTH_STREAM_DEFINITIONS,
  type CanopyErrorPayload,
  type CatalogMcpServerConnectionVerifyResult,
  type CoreIntegrationMcpOAuthClaudeCodeSignInRunParams,
  type CoreIntegrationMcpOAuthClaudeCodeSignInRunResult,
  type CoreIntegrationMcpOAuthSignInStartParams,
  type CoreIntegrationMcpOAuthSignInStartResult,
  type CoreIntegrationMcpOAuthStatusFacts,
} from '@canopy/protocol/canopy-core';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { CallbackPageBrand } from '../branded-callback-page';
import { McpServerSecretsUnavailableError } from '../catalog/mcp-server-repository';
import { MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR } from '../execution-secrets/errors';
import {
  McpOAuthCallbackListeners,
  mcpOAuthRedirectNeedsOwnListener,
} from './callback-listener';
import { writeMcpOAuthCallbackPage } from './callback-page';
import type {
  McpOAuthDaemonCustody,
  McpOAuthDaemonProbes,
  McpOAuthDeviceServers,
} from './daemon-custody';
import {
  MCP_OAUTH_NEEDS_APP_MESSAGE,
  McpOAuthAttachUnavailableError,
  McpOAuthTokenStoreUnavailableError,
} from './errors';
import {
  mcpHttpOAuthProbeCacheKey,
  standaloneMcpOAuthProbeCacheKey,
} from './oauth-probe';
import {
  McpOAuthSignInRefusedError,
  type McpOAuthSignInStart,
  type McpOAuthSignInStartResult,
} from './sign-in-flow';
import {
  McpOAuthStatusUnavailableError,
  type McpOAuthStatusFacts,
} from './status';
import { truncateMcpOAuthText } from './text';

const C = CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES;
const MAX_REMEMBERED_STARTS = 256;
const READ_ERROR_MAX = 1024;

export type McpOAuthIntegrationDevices = McpOAuthDeviceServers;

export type McpOAuthPluginSubject = Extract<
  CoreIntegrationMcpOAuthSignInStartParams['subject'],
  { kind: 'plugin' }
>;

export class McpOAuthPluginServerRefusedError extends Error {
  constructor(
    readonly reason: 'not_found' | 'unsupported_transport',
    message: string,
  ) {
    super(message);
    this.name = 'McpOAuthPluginServerRefusedError';
  }
}

export type McpOAuthPluginServerResolution =
  | { readonly kind: 'needs_environment'; readonly names: readonly string[] }
  | {
      readonly kind: 'server';
      readonly definition: McpServerDefinitionData;
      readonly config: McpServerConfigData;
      readonly preCheck?: {
        readonly url: string;
        readonly headers: Record<string, string>;
      };
    };

export interface McpOAuthPluginServers {
  resolve(
    subject: McpOAuthPluginSubject,
    context: CanopyHandlerContext,
  ): Promise<McpOAuthPluginServerResolution>;
}

export interface McpOAuthClaudeCodeSignIn {
  run(
    params: CoreIntegrationMcpOAuthClaudeCodeSignInRunParams,
    signal: AbortSignal,
  ): Promise<CoreIntegrationMcpOAuthClaudeCodeSignInRunResult>;
  cancel(signInId: string): boolean;
}

export interface McpOAuthIntegrationModuleOptions {
  readonly claudeCode?: McpOAuthClaudeCodeSignIn;
  readonly plugins?: McpOAuthPluginServers;
  readonly custody: McpOAuthDaemonCustody;
  readonly devices: McpOAuthIntegrationDevices;
  readonly probes: Pick<McpOAuthDaemonProbes, 'verify'>;
  readonly callbackPageBrand: CallbackPageBrand;
  readonly onSignedIn?: () => void;
}

function fail(payload: CanopyErrorPayload): never {
  throw new CanopyOperationError(payload);
}

function storeUnavailable(
  retry: CanopyErrorPayload['retry'],
  needsApp = false,
): never {
  return fail({
    kind: 'unavailable',
    code: C.tokenStoreUnavailable,
    message: needsApp
      ? MCP_OAUTH_NEEDS_APP_MESSAGE
      : 'MCP sign-in storage is temporarily unavailable. Try again shortly.',
    retry,
  });
}

function isStoreOutage(error: unknown): boolean {
  return (
    error instanceof McpOAuthTokenStoreUnavailableError ||
    error instanceof McpOAuthStatusUnavailableError ||
    error instanceof McpOAuthAttachUnavailableError
  );
}

export function mcpOAuthWireFacts(
  facts: McpOAuthStatusFacts,
): CoreIntegrationMcpOAuthStatusFacts {
  return {
    hasStoredToken: facts.hasStoredToken,
    bindingMatches: facts.bindingMatches,
    hasRefreshToken: facts.hasRefreshToken,
    refreshConfigured: facts.refreshConfigured,
    ...(facts.expiresAt !== undefined && { expiresAt: facts.expiresAt }),
    ...(facts.lastError !== undefined && {
      lastError: truncateMcpOAuthText(facts.lastError),
    }),
    ...(facts.authErrorRevision !== undefined && {
      authErrorRevision: facts.authErrorRevision,
    }),
    revision: facts.revision,
    ...(facts.secureStorageFailure && {
      secureStorageFailure: { ...facts.secureStorageFailure },
    }),
    ...(facts.readError !== undefined && {
      readError: truncateMcpOAuthText(facts.readError, READ_ERROR_MAX),
    }),
  };
}

const REFUSAL_CODES: Record<
  McpOAuthSignInRefusedError['reason'],
  (typeof C)[keyof typeof C]
> = {
  configuration_changed: C.configurationChanged,
  grant_changed: C.grantChanged,
  cancelled: C.cancelled,
  expired: C.startExpired,
  verification_failed: C.verificationFailed,
  invalid_callback_port: C.invalidCallbackPort,
  remote_forced_over_working: C.remoteRefused,
  remote_page_carries_credentials: C.remoteRefused,
  remote_session_mismatch: C.remoteRefused,
};

const REFUSAL_KINDS: Record<
  McpOAuthSignInRefusedError['reason'],
  CanopyErrorPayload['kind']
> = {
  configuration_changed: 'conflict',
  grant_changed: 'conflict',
  cancelled: 'cancelled',
  expired: 'deadline_exceeded',
  verification_failed: 'unavailable',
  invalid_callback_port: 'invalid_argument',
  remote_forced_over_working: 'permission_denied',
  remote_page_carries_credentials: 'permission_denied',
  remote_session_mismatch: 'permission_denied',
};

function startError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof McpServerSecretsUnavailableError)
    return new CanopyOperationError({
      kind: 'unavailable',
      code: C.serverSecretsUnavailable,
      message: MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
      retry: { kind: 'never' },
    });
  if (error instanceof McpOAuthSignInRefusedError)
    return new CanopyOperationError({
      kind: REFUSAL_KINDS[error.reason],
      code: REFUSAL_CODES[error.reason],
      message: truncateMcpOAuthText(error.message),
      retry:
        error.reason === 'verification_failed'
          ? { kind: 'same_idempotency_key' }
          : { kind: 'never' },
    });
  if (isStoreOutage(error))
    return new CanopyOperationError({
      kind: 'unavailable',
      code: C.tokenStoreUnavailable,
      message:
        error instanceof McpOAuthTokenStoreUnavailableError
          ? error.message
          : 'MCP sign-in storage is temporarily unavailable. Try again shortly.',
      retry: { kind: 'same_idempotency_key' },
    });
  if (error instanceof McpOAuthPluginServerRefusedError)
    return new CanopyOperationError({
      kind: error.reason === 'not_found' ? 'not_found' : 'failed_precondition',
      code:
        error.reason === 'not_found'
          ? C.configNotFound
          : C.unsupportedTransport,
      message: truncateMcpOAuthText(error.message),
      retry: { kind: 'never' },
    });
  if (error instanceof RangeError)
    return new CanopyOperationError({
      kind: 'invalid_argument',
      message: error.message,
      retry: { kind: 'never' },
    });
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: truncateMcpOAuthText(
      error instanceof Error ? error.message : 'OAuth sign-in failed.',
    ),
    retry: { kind: 'never' },
  });
}

function startDeadline(
  params: CoreIntegrationMcpOAuthSignInStartParams,
  context: CanopyHandlerContext,
): number | undefined {
  const meta = context.metadata.deadlineAt
    ? Date.parse(context.metadata.deadlineAt)
    : Number.NaN;
  const own = params.startDeadlineMs;
  if (!Number.isFinite(meta)) return own;
  return own === undefined ? undefined : Math.min(own, meta);
}

interface ResolvedStartServer {
  readonly definition: McpServerDefinitionData;
  readonly config: McpServerConfigData;
  readonly preCheck?: boolean;
  readonly probeCacheKey?: string;
}

interface StartReceipt {
  readonly fingerprint: string;
  readonly answer: Promise<CoreIntegrationMcpOAuthSignInStartResult>;
}

export function createMcpOAuthIntegrationModule(
  options: McpOAuthIntegrationModuleOptions,
): RuntimeModule {
  const { custody, devices, probes } = options;
  const starts = new Map<string, StartReceipt>();
  const callbacks = new McpOAuthCallbackListeners({
    flows: custody.flows,
    writePage: (response, statusCode, result): void =>
      writeMcpOAuthCallbackPage(
        response,
        statusCode,
        options.callbackPageBrand,
        result,
      ),
  });

  async function holdCallback(
    params: CoreIntegrationMcpOAuthSignInStartParams,
    started: McpOAuthSignInStartResult,
  ): Promise<{ readonly callbackListener?: 'daemon' }> {
    if (
      started.status !== 'started' ||
      params.callbackListener !== 'daemon' ||
      ('remote' in params && params.remote !== undefined) ||
      !mcpOAuthRedirectNeedsOwnListener(started.redirectUri, params.proxyPort)
    )
      return {};
    try {
      await callbacks.hold(started.flowId, started.redirectUri);
    } catch (error) {
      await custody.flows.cancel(started.flowId);
      throw error;
    }
    return { callbackListener: 'daemon' };
  }

  async function subjectOf(
    params: CoreIntegrationMcpOAuthSignInStartParams,
    context: CanopyHandlerContext,
  ): Promise<ResolvedStartServer> {
    const { subject } = params;
    let resolved: ResolvedStartServer | null;
    if (subject.kind === 'declared') {
      resolved = { definition: subject.definition, config: subject.config };
    } else if (subject.kind === 'plugin') {
      if (!options.plugins)
        return fail({
          kind: 'unavailable',
          message: 'Plugins are temporarily unavailable. Try again shortly.',
          retry: { kind: 'same_idempotency_key' },
        });
      const plugin = await options.plugins.resolve(subject, context);
      if (plugin.kind === 'needs_environment')
        return fail({
          kind: 'failed_precondition',
          message: 'This plugin server needs environment variables.',
          details: {
            reason: 'environment_required',
            names: [...plugin.names],
          },
          retry: { kind: 'never' },
        });
      const { definition, config, preCheck } = plugin;
      resolved = {
        definition,
        config,
        ...(preCheck && {
          preCheck: true,
          probeCacheKey: mcpHttpOAuthProbeCacheKey(
            preCheck.url,
            preCheck.headers,
          ),
        }),
      };
    } else {
      const handler = await devices.handler(subject.serverId);
      if (
        handler === 'account' ||
        (handler !== undefined && 'keyed' in params && handler !== 'canopy')
      )
        fail({
          kind: 'failed_precondition',
          code: C.accountHandled,
          message: 'This server signs in through your account.',
          retry: { kind: 'never' },
        });
      const device =
        handler === undefined
          ? null
          : await devices.read(
              subject.serverId,
              subject.configId,
              context.signal,
            );
      resolved = device && {
        ...device,
        probeCacheKey: standaloneMcpOAuthProbeCacheKey(
          device.definition,
          device.config,
        ),
      };
    }
    if (!resolved)
      return fail({
        kind: 'not_found',
        code: C.configNotFound,
        message: 'MCP server configuration not found.',
        retry: { kind: 'never' },
      });
    if (resolved.definition.type !== 'http' || !resolved.definition.url)
      fail({
        kind: 'failed_precondition',
        code: C.unsupportedTransport,
        message: 'OAuth is only supported for HTTP MCP servers.',
        retry: { kind: 'never' },
      });
    return resolved;
  }

  async function start(
    params: CoreIntegrationMcpOAuthSignInStartParams,
    context: CanopyHandlerContext,
  ): Promise<CoreIntegrationMcpOAuthSignInStartResult> {
    try {
      if (!custody.gate.isOpen())
        throw new McpOAuthTokenStoreUnavailableError(
          custody.gate.needsApp() ? MCP_OAUTH_NEEDS_APP_MESSAGE : undefined,
        );
      const resolved = await subjectOf(params, context);
      const { definition, config, probeCacheKey } = resolved;
      const deadline = startDeadline(params, context);
      const fields = {
        definition,
        config,
        proxyPort: params.proxyPort,
        ...(params.rejectedOAuthTokenRevision !== undefined && {
          rejectedOAuthTokenRevision: params.rejectedOAuthTokenRevision,
        }),
        ...(deadline !== undefined && { startDeadlineMs: deadline }),
      };
      let input: McpOAuthSignInStart;
      if ('keyed' in params) {
        const configuration = custody.keyedFence(
          definition.id,
          config.id,
          params.keyed.configurationRevision,
        );
        const current = await configuration.isCurrent().catch((error) => {
          if (error instanceof McpServerSecretsUnavailableError) throw error;
          return false;
        });
        if (!current)
          throw new McpOAuthSignInRefusedError('configuration_changed');
        input = { ...fields, keyed: { configuration } };
      } else {
        input = {
          ...fields,
          ...(params.force !== undefined && { force: params.force }),
          ...(params.remote && { remote: { session: params.remote.session } }),
          ...((resolved.preCheck === true ||
            ('preCheck' in params && params.preCheck === true)) && {
            preCheck: true,
          }),
        };
      }
      const started = await custody.flows.start(input);
      return {
        ...started,
        ...(await holdCallback(params, started)),
        ...(params.revision !== undefined &&
          started.probe !== undefined &&
          probeCacheKey !== undefined && { probeCacheKey }),
        ...(params.subject.kind === 'plugin' && {
          server: { serverId: definition.id, configId: config.id },
        }),
      };
    } catch (error) {
      throw startError(error);
    }
  }

  function keyedStart(
    params: CoreIntegrationMcpOAuthSignInStartParams,
    context: CanopyHandlerContext,
  ): Promise<CoreIntegrationMcpOAuthSignInStartResult> {
    const { idempotencyKey } = context.metadata;
    if (!idempotencyKey) return start(params, context);
    const key = JSON.stringify([
      context.caller.principalId,
      context.caller.clientInstanceId,
      idempotencyKey,
    ]);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(params))
      .digest('hex');
    const held = starts.get(key);
    if (held) {
      if (held.fingerprint !== fingerprint)
        return Promise.reject(
          new CanopyOperationError({
            kind: 'conflict',
            message: 'This idempotency key was used with other parameters.',
            retry: { kind: 'never' },
          }),
        );
      return held.answer;
    }
    const answer = start(params, context);
    const receipt = { fingerprint, answer };
    starts.set(key, receipt);
    answer.catch(() => {
      if (starts.get(key) === receipt) starts.delete(key);
    });
    for (const oldest of starts.keys()) {
      if (starts.size <= MAX_REMEMBERED_STARTS) break;
      starts.delete(oldest);
    }
    return answer;
  }

  async function verify(
    serverId: string,
    configId: string,
    expectedRevision: string | undefined,
    signal: AbortSignal,
  ): Promise<CatalogMcpServerConnectionVerifyResult> {
    let outcome;
    let configurationRevision: string;
    try {
      const before = await devices.read(serverId, configId, signal);
      if (!before) return { status: 'failed' };
      configurationRevision = custody.configurationRevision(
        before.definition,
        before.config,
      );
      const minted = configurationRevision;
      if (expectedRevision !== undefined && expectedRevision !== minted)
        return { status: 'failed' };
      outcome = await probes.verify(serverId, configId, signal, () =>
        custody.configurationIsCurrent(serverId, configId, minted),
      );
    } catch (error) {
      if (isStoreOutage(error))
        fail({
          kind: 'unavailable',
          code: 'core.catalog.mcpServer.oauthUnavailable',
          message: 'MCP sign-in is temporarily unavailable. Try again shortly.',
          retry: { kind: 'same_request' },
        });
      if (error instanceof McpServerSecretsUnavailableError)
        fail({
          kind: 'unavailable',
          code: 'core.catalog.mcpServer.serverSecretsUnavailable',
          message: MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
          retry: { kind: 'never' },
        });
      return { status: 'failed' };
    }
    if (outcome.status === 'failed') return { status: 'failed' };
    if (outcome.status === 'needs_auth')
      return {
        status: 'needs_auth',
        configurationRevision,
        ...(outcome.rejectedOAuthTokenRevision !== undefined && {
          rejectedOAuthTokenRevision: outcome.rejectedOAuthTokenRevision,
        }),
        ...(outcome.checkedAt !== undefined && {
          checkedAt: outcome.checkedAt,
        }),
      };
    return {
      status: 'ready',
      configurationRevision,
      tools: [...outcome.tools],
      usedAuthorization: outcome.usedAuthorization,
      ...(outcome.expiresAtMs !== undefined && {
        expiresAtMs: outcome.expiresAtMs,
      }),
      ...(outcome.checkedAt !== undefined && {
        checkedAt: outcome.checkedAt,
      }),
    };
  }

  return defineRuntimeModule({
    name: 'core.integration.mcpOAuth',
    plane: 'core',
    schemaRevisions: {
      ...CORE_INTEGRATION_MCP_OAUTH_SCHEMA_REVISIONS,
      'core.integration.mcpOAuth.claudeCode.signIn.run':
        CORE_INTEGRATION_MCP_OAUTH_CLAUDE_SETTINGS_REVISION,
    },
    services: [
      {
        name: 'core.integration.mcpOAuth.open',
        plane: 'core',
        required: false,
        start: (): Promise<void> => {
          void custody.open().catch(() => undefined);
          return Promise.resolve();
        },
        stop: { 3: () => callbacks.close() },
      },
    ],
    definitions: {
      queries: CORE_INTEGRATION_MCP_OAUTH_QUERY_DEFINITIONS,
      instructions: {
        ...CORE_INTEGRATION_MCP_OAUTH_INSTRUCTION_DEFINITIONS,
        ...CORE_CATALOG_MCP_SERVER_VERIFY_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_INTEGRATION_MCP_OAUTH_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.integration.mcpOAuth.signIn.configuration.check': async ({
          serverId,
          configId,
          configurationRevision,
        }) => {
          try {
            return {
              current: await custody
                .keyedFence(serverId, configId, configurationRevision)
                .isCurrent(),
            };
          } catch (error) {
            if (!(error instanceof McpServerSecretsUnavailableError))
              return { current: false };
            return fail({
              kind: 'unavailable',
              code: C.serverSecretsUnavailable,
              message: MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
              retry: { kind: 'never' },
            });
          }
        },
        'core.integration.mcpOAuth.signIn.callback.wait': async (
          { flowId },
          context,
        ) => ({ status: await callbacks.wait(flowId, context.signal) }),
        'core.integration.mcpOAuth.status.read': async ({ subjects }) => {
          let facts: readonly McpOAuthStatusFacts[];
          try {
            facts = await custody.statusFor(subjects);
          } catch {
            return storeUnavailable({ kind: 'same_request' });
          }
          return { facts: facts.map(mcpOAuthWireFacts) };
        },
      },
      instructions: {
        'core.integration.mcpOAuth.signIn.start': (params, context) =>
          keyedStart(params, context),
        'core.integration.mcpOAuth.signIn.complete': async (params) => {
          try {
            const completion =
              'held' in params.callback
                ? await callbacks.complete(params.flowId)
                : await custody.flows.complete(
                    params.flowId,
                    params.callback,
                    params.via,
                  );
            if (completion.success) options.onSignedIn?.();
            return {
              success: completion.success,
              status: completion.status,
              message: truncateMcpOAuthText(completion.message),
              ...(completion.serverId !== undefined && {
                serverId: completion.serverId,
              }),
              ...(completion.configId !== undefined && {
                configId: completion.configId,
              }),
            };
          } catch (error) {
            if (
              error instanceof McpOAuthSignInRefusedError &&
              error.reason === 'remote_session_mismatch'
            )
              fail({
                kind: 'permission_denied',
                code: C.remoteRefused,
                message: truncateMcpOAuthText(error.message),
                retry: { kind: 'never' },
              });
            return fail({
              kind: 'internal',
              message: 'OAuth sign-in failed.',
              retry: { kind: 'never' },
            });
          }
        },
        'core.integration.mcpOAuth.signIn.cancel': async ({ flowId }) =>
          custody.flows.cancel(flowId),
        'core.integration.mcpOAuth.claudeCode.signIn.run': async (
          params,
          context,
        ) => {
          if (!options.claudeCode)
            return fail({
              kind: 'unavailable',
              message: "Claude Code can't log in to a server here.",
              retry: { kind: 'never' },
            });
          const result = await options.claudeCode.run(params, context.signal);
          if (
            params.revision === undefined &&
            (result.status === 'settings_changed' ||
              result.status === 'settings_unavailable')
          )
            return { status: 'failed' as const };
          return result;
        },
        'core.integration.mcpOAuth.claudeCode.signIn.cancel': ({
          signInId,
        }) => ({ cancelled: options.claudeCode?.cancel(signInId) === true }),
        'core.integration.mcpOAuth.token.clear': async ({
          serverId,
          configId,
        }) => {
          if (!custody.gate.isOpen())
            return storeUnavailable(
              { kind: 'same_request' },
              custody.gate.needsApp(),
            );
          try {
            return {
              cleared: await devices.withServerLock(serverId, () =>
                custody.authority.clear(serverId, configId),
              ),
            };
          } catch {
            return fail({
              kind: 'unavailable',
              code: CANOPY_OUTCOME_UNKNOWN_CODE,
              message: "MCP sign-in storage didn't confirm the sign-out.",
              retry: { kind: 'never' },
            });
          }
        },
        'core.integration.mcpOAuth.pluginAlias.adopt': async ({
          definition,
          config,
          sources,
        }) => {
          await custody.authority.adoptPluginAlias(definition, config, sources);
          return {};
        },
        'core.catalog.mcpServer.connection.verify': (
          { serverId, configId, configurationRevision },
          context,
        ) => verify(serverId, configId, configurationRevision, context.signal),
      },
      streams: {
        'core.integration.mcpOAuth.events': (_params, _context, sink) => {
          sink.emit({ kind: 'resync' });
          const unsubscribe = custody.onEvent((event) => {
            if (sink.emit(event) === null) unsubscribe();
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
  });
}
