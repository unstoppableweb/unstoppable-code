import { createHash } from 'node:crypto';
import {
  CATALOG_PLUGIN_MARKETPLACE_REVISION1_RESULT_SCHEMAS,
  CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_REVISION,
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  type CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
  type CanopyErrorKind,
  type CanopyOperationCode,
  type CanopyRetryDirective,
  type CatalogPluginInstallExternalParams,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import type {
  CoreCatalogPluginWriteHost,
  PluginWriteExternalInstallHostRequest,
  PluginWriteOperationRef,
  PluginWriteOriginatingCaller,
} from './plugin-write-host';
import {
  BUILT_IN_PLUGIN_MARKETPLACE_REQUIRED_MESSAGE,
  REMOTE_PLUGIN_SOURCE_MISMATCH,
  isManagedPluginMarketplaceId,
  normalizeRecommendationKeys,
  protectedPluginMarketplaceRefusal,
  remoteInstallCredentialedFailureMessage,
  remoteInstallFailureReason,
  restrictedPluginSourceRefusal,
  stripUrlCredentialsForRemote,
  validateCatalogTextInput,
  validateMarketplaceRepoInput,
  validateRecommendedPluginsScope,
  validateStandInCandidateInput,
  type PluginDnsLookup,
} from './plugin-write-security';

export type CoreCatalogPluginWriteHandlers =
  CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS
  >;

export interface CoreCatalogPluginWriteHandlerOptions {
  readonly host?: Partial<CoreCatalogPluginWriteHost>;
  readonly dnsLookup?: PluginDnsLookup;
  readonly productName?: string;
}

const MAX_IDEMPOTENCY_ENTRIES = 512;
const NEVER: CanopyRetryDirective = { kind: 'never' };

function fail(
  kind: CanopyErrorKind,
  message: string,
  options: {
    code?: CanopyOperationCode;
    retry?: CanopyRetryDirective;
    cause?: unknown;
  } = {},
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      message,
      retry: options.retry ?? NEVER,
      ...(options.code !== undefined ? { code: options.code } : {}),
    },
    options.cause,
  );
}

function invalidRequest(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return fail('invalid_argument', message, {
    code: CORE_CATALOG_PLUGIN_WRITE_CODES.invalidRequest,
    cause,
  });
}

function refuseProtectedMarketplace(
  id: string,
  write: 'remove' | 'update',
  productName: string | undefined,
): void {
  const refusal = protectedPluginMarketplaceRefusal(id, write, productName);
  if (refusal !== undefined) {
    throw fail('failed_precondition', refusal, {
      code: CORE_CATALOG_PLUGIN_WRITE_CODES.marketplaceProtected,
    });
  }
}

function hostUnattached(): CanopyOperationError {
  return fail(
    'capability_unavailable',
    'Plugin and marketplace writes are handled by the owning desktop host.',
    { code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached },
  );
}

const WINDOW_CLIENT_INSTANCE = /^electron-web-contents:[1-9][0-9]{0,9}$/u;
const BRIDGE_CLIENT_INSTANCE = /^remote-bridge:[1-9][0-9]{0,9}$/u;
const DEVICE_ID = /^[\x21-\x7e]{1,256}$/u;
const REMOTE_DEVICE_PRINCIPAL_PREFIX = 'remote-device:';

function originRejected(message: string): CanopyOperationError {
  return fail('permission_denied', message, {
    code: CORE_CATALOG_PLUGIN_WRITE_CODES.originRejected,
  });
}

function resolveOrigin(
  origin: CatalogPluginInstallExternalParams['origin'],
  context: CanopyHandlerContext,
  remote?: boolean,
): PluginWriteOriginatingCaller {
  const session = context.caller;
  if (
    session.interfaceKind !== 'desktop' ||
    session.principalId.startsWith(REMOTE_DEVICE_PRINCIPAL_PREFIX)
  ) {
    throw originRejected(
      'Only the desktop that owns this computer can name who asked for a plugin change.',
    );
  }
  if (origin.kind === 'main') {
    if (remote !== origin.strict)
      throw originRejected('Invalid desktop plugin import.');
    return {
      kind: 'main',
      strict: origin.strict,
      principalId: session.principalId,
      clientInstanceId: session.clientInstanceId,
      authorityId: session.authorityId,
    };
  }
  if (remote !== undefined && remote !== (origin.kind === 'remoteDevice')) {
    throw originRejected(
      'The plugin change names a caller that does not match its remote flag.',
    );
  }
  if (origin.kind === 'window') {
    if (!WINDOW_CLIENT_INSTANCE.test(origin.clientInstanceId)) {
      throw originRejected('The plugin change names an unknown window.');
    }
    return {
      kind: 'window',
      principalId: session.principalId,
      clientInstanceId: origin.clientInstanceId,
      authorityId: session.authorityId,
    };
  }
  if (
    !BRIDGE_CLIENT_INSTANCE.test(origin.clientInstanceId) ||
    !DEVICE_ID.test(origin.deviceId)
  ) {
    throw originRejected('The plugin change names an unknown paired device.');
  }
  return {
    kind: 'remoteDevice',
    principalId: `${REMOTE_DEVICE_PRINCIPAL_PREFIX}${origin.deviceId}`,
    clientInstanceId: origin.clientInstanceId,
    authorityId: session.authorityId,
    deviceId: origin.deviceId,
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`;
}

function fingerprintParams(params: Record<string, unknown>): string {
  const withoutMeta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (key !== '_meta' && key !== 'revision') withoutMeta[key] = value;
  }
  return createHash('sha256').update(canonicalJson(withoutMeta)).digest('hex');
}

type RecordedOutcome<T> =
  | { readonly fingerprint: string; readonly status: 'pending' }
  | {
      readonly fingerprint: string;
      readonly status: 'resolved';
      readonly value: T;
    }
  | {
      readonly fingerprint: string;
      readonly status: 'rejected';
      readonly error: unknown;
    };

function createSerializedQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

function operationRef(
  params: { readonly _meta: { readonly idempotencyKey: string } },
  context: CanopyHandlerContext,
): PluginWriteOperationRef {
  return {
    operationId: params._meta.idempotencyKey,
    scope: context.caller.principalId,
  };
}

type MarketplaceRowOperation =
  keyof typeof CATALOG_PLUGIN_MARKETPLACE_REVISION1_RESULT_SCHEMAS;

function marketplaceReply<T>(
  operation: MarketplaceRowOperation,
  revision: number | undefined,
  reply: T,
): T {
  if (revision === CORE_CATALOG_PLUGIN_MARKETPLACE_ROW_REVISION) return reply;
  if (
    typeof reply !== 'object' ||
    reply === null ||
    CATALOG_PLUGIN_MARKETPLACE_REVISION1_RESULT_SCHEMAS[operation].safeParse(
      reply,
    ).success
  ) {
    return reply;
  }
  const { success, error } = reply as {
    readonly success?: unknown;
    readonly error?: unknown;
  };
  return {
    success: success === true,
    ...(typeof error === 'string' ? { error } : {}),
  } as T;
}

function validateOrThrow<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw invalidRequest(
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

function validateHarnessItem(
  item:
    | { readonly kind: 'plugin'; marketplaceId: string; pluginName: string }
    | { readonly kind: 'skill'; sourceId: string; skillName: string },
): void {
  validateOrThrow(() => {
    if (item.kind === 'plugin') {
      validateCatalogTextInput(item.marketplaceId, 'marketplaceId');
      validateCatalogTextInput(item.pluginName, 'pluginName');
    } else {
      validateCatalogTextInput(item.sourceId, 'sourceId');
      validateCatalogTextInput(item.skillName, 'skillName');
    }
  });
}

export function createCoreCatalogPluginWriteHandlers(
  options: CoreCatalogPluginWriteHandlerOptions = {},
): CoreCatalogPluginWriteHandlers {
  const enqueue = createSerializedQueue();
  const attached = (
    methods: readonly (keyof CoreCatalogPluginWriteHost)[],
  ): boolean =>
    methods.every((method) => typeof options.host?.[method] === 'function');

  const createKeyedOperation = <T>(
    operation: string,
    methods: readonly (keyof CoreCatalogPluginWriteHost)[],
  ) => {
    const receipts = new Map<string, RecordedOutcome<T>>();

    const remember = (key: string, entry: RecordedOutcome<T>): void => {
      receipts.delete(key);
      receipts.set(key, entry);
      if (receipts.size <= MAX_IDEMPOTENCY_ENTRIES) return;
      for (const [candidate, recorded] of receipts) {
        if (receipts.size <= MAX_IDEMPOTENCY_ENTRIES) break;
        if (recorded.status !== 'pending') receipts.delete(candidate);
      }
    };

    return async (
      params: Record<string, unknown> & {
        readonly _meta: { readonly idempotencyKey: string };
      },
      context: CanopyHandlerContext,
      execute: (host: CoreCatalogPluginWriteHost) => Promise<T>,
    ): Promise<T> => {
      const host = options.host;
      if (host === undefined || !attached(methods)) {
        throw hostUnattached();
      }
      const receiptKey = `${context.caller.principalId}\0${operation}\0${params._meta.idempotencyKey}`;
      const fingerprint = fingerprintParams(params);
      const existing = receipts.get(receiptKey);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw fail(
            'conflict',
            'This idempotency key was used with other parameters.',
          );
        }
        if (existing.status === 'pending') {
          throw fail('conflict', 'This plugin change is already in progress.', {
            retry: { kind: 'same_idempotency_key' },
          });
        }
        if (existing.status === 'rejected') {
          throw existing.error;
        }
        return existing.value;
      }
      const { signal } = context;
      if (signal.aborted) throw canopyCancelledError();
      remember(receiptKey, { fingerprint, status: 'pending' });
      let started = false;
      const queued = enqueue(async () => {
        if (signal.aborted) throw canopyCancelledError();
        started = true;
        context.markDispatched?.();
        try {
          const value = await execute(host as CoreCatalogPluginWriteHost);
          remember(receiptKey, { fingerprint, status: 'resolved', value });
          return value;
        } catch (error) {
          if (
            error instanceof CanopyOperationError &&
            error.payload.code ===
              CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached
          ) {
            receipts.delete(receiptKey);
          } else {
            remember(receiptKey, { fingerprint, status: 'rejected', error });
          }
          throw error;
        }
      });
      return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => {
          if (started) return;
          receipts.delete(receiptKey);
          reject(canopyCancelledError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        queued.then(resolve, reject).finally(() => {
          signal.removeEventListener('abort', onAbort);
        });
      });
    };
  };

  const runAddMarketplace = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['addMarketplace']>>
  >('core.catalog.pluginMarketplace.add', ['addMarketplace']);
  const runRemoveMarketplace = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['removeMarketplace']>>
  >('core.catalog.pluginMarketplace.remove', ['removeMarketplace']);
  const runUpdateMarketplace = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['updateMarketplace']>>
  >('core.catalog.pluginMarketplace.update', ['updateMarketplace']);
  const runRefreshMarketplaces = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['refreshMarketplaces']>>
  >('core.catalog.pluginMarketplace.refresh', ['refreshMarketplaces']);
  const runInstallExternal = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['installExternalPlugin']>>
  >('core.catalog.plugin.installExternal', [
    'installExternalPlugin',
    'readStoredPluginSource',
  ]);
  const runInstallBuiltIn = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['installBuiltInPlugin']>>
  >('core.catalog.plugin.installBuiltIn', ['installBuiltInPlugin']);
  const runInstallForHarnesses = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['installForHarnesses']>>
  >('core.catalog.plugin.installForHarnesses', ['installForHarnesses']);
  const runRetryHarnessInstall = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['retryHarnessInstall']>>
  >('core.catalog.plugin.retryHarnessInstall', ['retryHarnessInstall']);
  const runUpdateHarnessRecords = createKeyedOperation<
    Awaited<
      ReturnType<
        NonNullable<CoreCatalogPluginWriteHost['updateHarnessRecords']>
      >
    >
  >('core.catalog.plugin.harnessRecords.update', ['updateHarnessRecords']);
  const runSetCodexCompatDisabled = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['setCodexCompatDisabled']>>
  >('core.catalog.plugin.codexCompat.setDisabled', ['setCodexCompatDisabled']);
  const runPrepareCodexCompat = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['prepareCodexCompatibility']>>
  >('core.catalog.plugin.codexCompat.prepare', ['prepareCodexCompatibility']);
  const runApplyRecommended = createKeyedOperation<
    Awaited<ReturnType<CoreCatalogPluginWriteHost['applyRecommendedPlugins']>>
  >('core.catalog.recommendedPlugins.apply', ['applyRecommendedPlugins']);

  return {
    'core.catalog.pluginMarketplace.add': async (params, context) => {
      const repo = validateOrThrow(() =>
        validateMarketplaceRepoInput(params.repo),
      );
      return marketplaceReply(
        'core.catalog.pluginMarketplace.add',
        params.revision,
        await runAddMarketplace(params, context, (host) =>
          host.addMarketplace({
            repo,
            ...(params.fromShare !== undefined && {
              fromShare: params.fromShare,
            }),
            operation: operationRef(params, context),
          }),
        ),
      );
    },

    'core.catalog.pluginMarketplace.remove': async (params, context) => {
      const id = validateOrThrow(() =>
        validateCatalogTextInput(params.id, 'marketplaceId'),
      );
      refuseProtectedMarketplace(id, 'remove', options.productName);
      return marketplaceReply(
        'core.catalog.pluginMarketplace.remove',
        params.revision,
        await runRemoveMarketplace(params, context, (host) =>
          host.removeMarketplace({
            id,
            operation: operationRef(params, context),
            ...(params.providers !== undefined
              ? { providers: params.providers }
              : {}),
          }),
        ),
      );
    },

    'core.catalog.pluginMarketplace.update': async (params, context) => {
      const id = validateOrThrow(() =>
        validateCatalogTextInput(params.id, 'marketplaceId'),
      );
      refuseProtectedMarketplace(id, 'update', options.productName);
      return marketplaceReply(
        'core.catalog.pluginMarketplace.update',
        params.revision,
        await runUpdateMarketplace(params, context, (host) =>
          host.updateMarketplace({
            id,
            operation: operationRef(params, context),
          }),
        ),
      );
    },

    'core.catalog.pluginMarketplace.refresh': async (params, context) => {
      return marketplaceReply(
        'core.catalog.pluginMarketplace.refresh',
        params.revision,
        await runRefreshMarketplaces(params, context, (host) =>
          host.refreshMarketplaces({
            operation: operationRef(params, context),
            ...(params.providerUpdates !== undefined
              ? { providerUpdates: params.providerUpdates }
              : {}),
            ...(params.includeCodexOfficialStatus !== undefined
              ? {
                  includeCodexOfficialStatus: params.includeCodexOfficialStatus,
                }
              : {}),
          }),
        ),
      );
    },

    'core.catalog.plugin.installExternal': async (params, context) => {
      const marketplaceId = validateOrThrow(() =>
        validateCatalogTextInput(params.marketplaceId, 'marketplaceId'),
      );
      const pluginName = validateOrThrow(() =>
        validateCatalogTextInput(params.pluginName, 'pluginName'),
      );
      const origin = resolveOrigin(params.origin, context, params.remote);
      if (!params.remote && params.sourceUrl.trim() === '') {
        throw invalidRequest('External plugin install requires a sourceUrl.');
      }
      if (
        !attached(['installExternalPlugin', 'readStoredPluginSource']) &&
        params.remote &&
        params.sourceUrl !== ''
      ) {
        const refusal = await restrictedPluginSourceRefusal(
          params.sourceUrl,
          options.dnsLookup,
        );
        if (refusal !== undefined) {
          return { success: false, error: refusal };
        }
      }
      return runInstallExternal(params, context, async (host) => {
        return installCheckedExternalPlugin(
          host,
          { ...params, marketplaceId, pluginName, origin },
          options.dnsLookup,
        );
      });
    },

    'core.catalog.plugin.installBuiltIn': async (params, context) => {
      const marketplaceId = validateOrThrow(() =>
        validateCatalogTextInput(params.marketplaceId, 'marketplaceId'),
      );
      const pluginName = validateOrThrow(() =>
        validateCatalogTextInput(params.pluginName, 'pluginName'),
      );
      if (!isManagedPluginMarketplaceId(marketplaceId)) {
        throw invalidRequest(BUILT_IN_PLUGIN_MARKETPLACE_REQUIRED_MESSAGE);
      }
      return runInstallBuiltIn(params, context, (host) =>
        host.installBuiltInPlugin({
          marketplaceId,
          pluginName,
          providers: params.providers,
        }),
      );
    },

    'core.catalog.plugin.installForHarnesses': async (params, context) => {
      const origin = resolveOrigin(params.origin, context, params.remote);
      const item = params.item;
      const rawStandIn = params.standIn;
      const standIn =
        rawStandIn !== undefined
          ? validateOrThrow(() =>
              validateStandInCandidateInput(rawStandIn, item.kind),
            )
          : undefined;
      if (item.kind === 'plugin') {
        const { marketplaceId, pluginName } = item;
        validateOrThrow(() => {
          validateCatalogTextInput(marketplaceId, 'marketplaceId');
          validateCatalogTextInput(pluginName, 'pluginName');
        });
      } else {
        const { sourceId, skillName } = item;
        validateOrThrow(() => {
          validateCatalogTextInput(sourceId, 'sourceId');
          validateCatalogTextInput(skillName, 'skillName');
        });
      }
      return runInstallForHarnesses(params, context, (host) =>
        host.installForHarnesses({
          item,
          harnesses: params.harnesses,
          ...(params.pendingHarnesses !== undefined
            ? { pendingHarnesses: params.pendingHarnesses }
            : {}),
          ...(params.mode !== undefined ? { mode: params.mode } : {}),
          ...(standIn !== undefined ? { standIn } : {}),
          ...(params.companionServed !== undefined && item.kind === 'plugin'
            ? { companionServed: params.companionServed }
            : {}),
          ...(params.startedAt !== undefined
            ? { startedAt: params.startedAt }
            : {}),
          remote: params.remote,
          origin,
        }),
      );
    },

    'core.catalog.plugin.retryHarnessInstall': async (params, context) => {
      const origin = resolveOrigin(params.origin, context, params.remote);
      const item = params.item;
      validateHarnessItem(item);
      return runRetryHarnessInstall(params, context, (host) =>
        host.retryHarnessInstall({
          item,
          harness: params.harness,
          restore: !params.remote,
          ...(params.companionServed !== undefined && item.kind === 'plugin'
            ? { companionServed: params.companionServed }
            : {}),
          ...(params.startedAt !== undefined
            ? { startedAt: params.startedAt }
            : {}),
          origin,
        }),
      );
    },

    'core.catalog.plugin.harnessRecords.update': async (params, context) => {
      const { change } = params;
      switch (change.kind) {
        case 'resync':
          for (const entry of change.items) validateHarnessItem(entry.item);
          break;
        case 'linkCompanions':
          validateHarnessItem(change.item);
          for (const companion of change.companions)
            validateHarnessItem(companion.item);
          break;
        case 'releaseLinks':
        case 'forget':
          validateHarnessItem(change.item);
          break;
      }
      return runUpdateHarnessRecords(params, context, (host) => {
        if (host.updateHarnessRecords === undefined) throw hostUnattached();
        return host.updateHarnessRecords({ change });
      });
    },

    'core.catalog.plugin.codexCompat.setDisabled': async (params, context) => {
      const marketplaceId = validateOrThrow(() =>
        validateCatalogTextInput(params.marketplaceId, 'marketplaceId'),
      );
      const pluginName = validateOrThrow(() =>
        validateCatalogTextInput(params.pluginName, 'pluginName'),
      );
      return runSetCodexCompatDisabled(params, context, (host) =>
        host.setCodexCompatDisabled({
          marketplaceId,
          pluginName,
          disabled: params.disabled,
        }),
      );
    },

    'core.catalog.plugin.codexCompat.prepare': async (params, context) => {
      const marketplaceId = validateOrThrow(() =>
        validateCatalogTextInput(params.marketplaceId, 'marketplaceId'),
      );
      const pluginName = validateOrThrow(() =>
        validateCatalogTextInput(params.pluginName, 'pluginName'),
      );
      return runPrepareCodexCompat(params, context, (host) =>
        host.prepareCodexCompatibility({
          marketplaceId,
          pluginName,
        }),
      );
    },

    'core.catalog.recommendedPlugins.apply': async (params, context) => {
      const origin = resolveOrigin(params.origin, context);
      validateOrThrow(() =>
        validateRecommendedPluginsScope({
          workspaceId: params.workspaceId,
          worktreeId: params.worktreeId,
          repoId: params.repoId,
        }),
      );
      const selectedKeys = normalizeRecommendationKeys(params.selectedKeys);
      const optOutKeys = normalizeRecommendationKeys(params.optOutKeys);
      const clearOptOutKeys = normalizeRecommendationKeys(
        params.clearOptOutKeys,
      );
      return runApplyRecommended(params, context, (host) =>
        host.applyRecommendedPlugins(
          {
            workspaceId: params.workspaceId,
            worktreeId: params.worktreeId,
            ...(params.repoId !== undefined ? { repoId: params.repoId } : {}),
            selectedKeys,
            optOutKeys,
            clearOptOutKeys,
            origin,
          },
          context,
        ),
      );
    },
  };
}

export async function installCheckedExternalPlugin(
  host: Pick<
    CoreCatalogPluginWriteHost,
    | 'installExternalPlugin'
    | 'readStoredPluginSource'
    | 'credentialFreeGitUrl'
    | 'scrubRemoteErrorText'
    | 'logRemoteCredentialedFailure'
  >,
  params: PluginWriteExternalInstallHostRequest,
  dnsLookup?: PluginDnsLookup,
): ReturnType<CoreCatalogPluginWriteHost['installExternalPlugin']> {
  const { marketplaceId, pluginName, origin } = params;
  if (!params.remote) {
    return host.installExternalPlugin({
      marketplaceId,
      pluginName,
      sourceUrl: params.sourceUrl,
      remote: false,
      ...(params.asCompanion !== undefined
        ? { asCompanion: params.asCompanion }
        : {}),
      origin,
    });
  }
  const stored = await host.readStoredPluginSource(marketplaceId, pluginName);
  const credentialFree = (value: string): string =>
    host.credentialFreeGitUrl
      ? host.credentialFreeGitUrl(value)
      : stripUrlCredentialsForRemote(value);
  if (
    stored === undefined ||
    (params.sourceUrl !== '' &&
      params.sourceUrl !== stored &&
      params.sourceUrl !== credentialFree(stored))
  ) {
    return { success: false, error: REMOTE_PLUGIN_SOURCE_MISMATCH };
  }
  const refusal = await restrictedPluginSourceRefusal(stored, dnsLookup);
  if (refusal !== undefined) {
    return { success: false, error: refusal };
  }
  const result = await host.installExternalPlugin({
    marketplaceId,
    pluginName,
    sourceUrl: stored,
    remote: true,
    ...(params.asCompanion !== undefined
      ? { asCompanion: params.asCompanion }
      : {}),
    disableRedirects: true,
    origin,
  });
  if (result.error === undefined) return result;
  const scrub = (text: string, url: string): string =>
    host.scrubRemoteErrorText
      ? host.scrubRemoteErrorText(text, url)
      : text.split(url).join(credentialFree(url));
  const hasCredentialOrAt =
    stored.includes('@') || credentialFree(stored) !== stored;
  if (!hasCredentialOrAt) {
    return { ...result, error: scrub(result.error, stored) };
  }
  const reason = remoteInstallFailureReason(result.error);
  host.logRemoteCredentialedFailure?.({
    marketplaceId,
    pluginName,
    reason,
    error: scrub(result.error, stored),
  });
  return {
    ...result,
    error: remoteInstallCredentialedFailureMessage(
      stored,
      reason,
      credentialFree,
    ),
  };
}
