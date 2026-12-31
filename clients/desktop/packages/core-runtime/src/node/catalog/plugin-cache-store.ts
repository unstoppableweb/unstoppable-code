import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  WORKER_CATALOG_CACHE_CODES,
  WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
  WORKER_MARKETPLACE_SCAN_QUERY_DEFINITIONS,
  MarketplaceScanRequestSchema,
  WorkerMarketplaceScanResultSchema,
  type MarketplaceScanRequest,
  type MarketplaceScanSource,
  WORKER_CATALOG_CACHE_ROOTS,
  type CanopyErrorKind,
  type CanopyOperationCode,
  type CanopyRetryDirective,
  type CanopySchemaOutput,
  type WorkerCatalogCacheOutcome,
  type WorkerCatalogCacheToken,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import {
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
  assertAdmittedWriter,
  type StorageOwnershipRow,
} from '../../storage';
import { renameWithRetry } from '../pipeline/store/atomic-install';
import {
  PluginCachePathReferenceError,
  pluginCacheRootDigest,
  resolvePluginCacheHostPaths,
  type PluginCacheRootPaths,
  projectPluginCacheHostPaths,
} from './plugin-cache-paths';

export type PluginCacheDocument = 'plugins_cache' | 'plugin_cache_index';

export interface PluginCacheDocumentPort {
  readonly catalogIsLegacy: () => Promise<boolean>;
  readonly normalizeCatalog: (
    catalog: unknown,
    advanceProviderStamp: boolean,
  ) => Promise<unknown>;
  readonly normalizeIndex: (index: unknown) => unknown;
  readonly install: (
    document: PluginCacheDocument,
    data: unknown,
  ) => Promise<void> | void;
  readonly digest: () => Promise<string>;
}

export const PLUGIN_CACHE_WRITER_MODULE =
  'packages/core-runtime/src/node/catalog/plugin-cache-store.ts';

const DOCUMENT_FILES: Readonly<Record<PluginCacheDocument, string>> = {
  plugins_cache: 'plugins-cache.json',
  plugin_cache_index: 'plugin-cache-index.json',
};

export interface PluginCacheDiskInstallOptions {
  readonly dataRoot: string;
  readonly flushDirectorySync: (directory: string) => void;
  readonly ownership?: readonly StorageOwnershipRow[];
}

export function createPluginCacheDiskDigest(
  dataRoot: string,
): PluginCacheDocumentPort['digest'] {
  return async (): Promise<string> => {
    const hash = createHash('sha256');
    for (const document of ['plugins_cache', 'plugin_cache_index'] as const) {
      let bytes: Buffer | null = null;
      try {
        bytes = await readFile(join(dataRoot, DOCUMENT_FILES[document]));
      } catch (error) {
        const code: unknown = Reflect.get(Object(error), 'code');
        if (code !== 'ENOENT') throw error;
      }
      hash.update(document).update('\0');
      hash.update(bytes === null ? 'absent' : 'present').update('\0');
      if (bytes !== null) hash.update(bytes);
      hash.update('\0');
    }
    return hash.digest('hex');
  };
}

export function createPluginCacheDiskInstall(
  options: PluginCacheDiskInstallOptions,
): PluginCacheDocumentPort['install'] {
  return (document, data): void => {
    assertAdmittedWriter(
      document,
      'daemon',
      PLUGIN_CACHE_WRITER_MODULE,
      options.ownership ?? STORAGE_OWNERSHIP,
    );
    const filePath = join(options.dataRoot, DOCUMENT_FILES[document]);
    mkdirSync(dirname(filePath), { recursive: true });
    const tempPath = join(
      dirname(filePath),
      `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    let installed = false;
    try {
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- installs only plugins-cache.json and plugin-cache-index.json, never plugin_cache payloads; remove when matching tells plugin-cache from plugin-cache-index.json
      const fd = openSync(tempPath, 'wx', 0o600);
      try {
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- installs only plugins-cache.json and plugin-cache-index.json, never plugin_cache payloads; remove when matching tells plugin-cache from plugin-cache-index.json
        writeFileSync(fd, JSON.stringify(data, null, 2), { encoding: 'utf8' });
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- installs only plugins-cache.json and plugin-cache-index.json, never plugin_cache payloads; remove when matching tells plugin-cache from plugin-cache-index.json
      renameWithRetry(tempPath, filePath);
      installed = true;
    } finally {
      if (!installed) {
        try {
          // eslint-disable-next-line admitted-writers/no-unadmitted-write -- installs only plugins-cache.json and plugin-cache-index.json, never plugin_cache payloads; remove when matching tells plugin-cache from plugin-cache-index.json
          unlinkSync(tempPath);
        } catch {}
      }
    }
    try {
      options.flushDirectorySync(dirname(filePath));
    } catch (error) {
      throw new StorageOutcomeUnknownError('directory_flush', error, document);
    }
  };
}

export interface PluginCacheStoreOptions {
  readonly roots: PluginCacheRootPaths;
  readonly port: PluginCacheDocumentPort;
}

export type WorkerCatalogCacheHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS
>;

const NEVER: CanopyRetryDirective = { kind: 'never' };
const UNREADABLE_DIGEST = '0'.repeat(64);
const MAX_IDEMPOTENCY_ENTRIES = 256;

type Definitions = typeof WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS;
type PublishResult = CanopySchemaOutput<
  Definitions['worker.catalog.cache.publish']['result']
>;

type Recorded<T> =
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

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value))
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`;
}

function fingerprint(params: Record<string, unknown>): string {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params))
    if (key !== '_meta') body[key] = value;
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

function failure(
  kind: CanopyErrorKind,
  code: CanopyOperationCode,
  message: string,
  details: {
    token: WorkerCatalogCacheToken;
    outcomes: WorkerCatalogCacheOutcome[];
  },
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind,
      code,
      message,
      details: {
        token: { ...details.token },
        outcomes: details.outcomes.map((outcome) => ({ ...outcome })),
      },
      retry: NEVER,
    },
    cause,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type PairResult = CanopySchemaOutput<
  Definitions['worker.catalog.cache.publishPair']['result']
>;

export type PluginCacheDocumentForm =
  | {
      readonly form: 'portable';
      readonly roots: Readonly<Record<string, string | undefined>>;
    }
  | { readonly form: 'host' };

export type PluginCachePublishRequest = PluginCacheDocumentForm & {
  readonly catalog: unknown;
  readonly expected: WorkerCatalogCacheToken | null;
  readonly advanceProviderStamp?: boolean;
  readonly allowLegacy?: boolean;
};

export type PluginCachePublishPairRequest = PluginCacheDocumentForm & {
  readonly index: unknown;
  readonly catalog?: unknown;
  readonly expected: WorkerCatalogCacheToken | null;
};

export interface PluginCacheCommittedCatalog {
  readonly committedCatalog?: unknown;
}

export interface PluginCacheStore {
  readonly instance: string;
  token(): Promise<WorkerCatalogCacheToken>;
  assertCurrent(): Promise<void>;
  publish(
    request: PluginCachePublishRequest,
  ): Promise<PublishResult & PluginCacheCommittedCatalog>;
  publishPair(
    request: PluginCachePublishPairRequest,
  ): Promise<PairResult & PluginCacheCommittedCatalog>;
}

export interface MarketplaceDiskScanPort {
  scan(request: MarketplaceScanRequest): Promise<{
    tainted: boolean;
    reply:
      | { phase: 'discover'; sources: MarketplaceScanSource[] }
      | { phase: 'assemble'; catalog: unknown };
  }>;
}

export function createWorkerCatalogCacheModule(
  options: PluginCacheStoreOptions,
  scan: MarketplaceDiskScanPort,
  store?: PluginCacheStore,
): RuntimeModule {
  const served = store ?? createPluginCacheStore(options);
  return defineRuntimeModule({
    name: 'worker.catalog.cache',
    plane: 'worker',
    definitions: {
      queries: WORKER_MARKETPLACE_SCAN_QUERY_DEFINITIONS,
      instructions: WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'worker.catalog.cache.token': async () => ({
          token: await served.token(),
        }),
        'worker.catalog.marketplace.scan': async ({ request, roots }) => {
          const admitted: Partial<
            Record<(typeof WORKER_CATALOG_CACHE_ROOTS)[number], string>
          > = {};
          for (const root of WORKER_CATALOG_CACHE_ROOTS) {
            if (roots[root] === undefined) continue;
            const local = options.roots[root];
            if (!local || pluginCacheRootDigest(local) !== roots[root])
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: WORKER_CATALOG_CACHE_CODES.rootMismatch,
                message:
                  'The background service resolves a plugin folder differently. Restart the app and try again.',
                retry: NEVER,
              });
            admitted[root] = local;
          }
          try {
            const hostRequest = MarketplaceScanRequestSchema.parse(
              resolvePluginCacheHostPaths(request, { roots: admitted }),
            );
            const result = await scan.scan(hostRequest);
            const projected = projectPluginCacheHostPaths(result.reply, {
              roots: options.roots,
            });
            return WorkerMarketplaceScanResultSchema.parse({
              roots: { data: roots.data, ...projected.used },
              tainted: result.tainted,
              reply: projected.document,
            });
          } catch (error) {
            throw new CanopyOperationError(
              {
                kind: 'failed_precondition',
                code: WORKER_CATALOG_CACHE_CODES.invalid,
                message: 'The marketplace scan could not be completed.',
                retry: NEVER,
              },
              error,
            );
          }
        },
      },
      instructions: createWorkerCatalogCacheHandlers(served),
      streams: {},
    },
  });
}

export function createPluginCacheStore(
  options: PluginCacheStoreOptions,
): PluginCacheStore {
  const instance = randomUUID();
  let revision = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const digestOf = (root: string): string | undefined => {
    const spelling = WORKER_CATALOG_CACHE_ROOTS.find(
      (candidate) => candidate === root,
    );
    const path = spelling === undefined ? undefined : options.roots[spelling];
    return path ? pluginCacheRootDigest(path) : undefined;
  };

  const diskDigest = (): Promise<string> =>
    options.port.digest().catch(() => UNREADABLE_DIGEST);
  const token = async (): Promise<WorkerCatalogCacheToken> => ({
    instance,
    revision,
    digest: await diskDigest(),
  });

  const refuse = async (
    kind: CanopyErrorKind,
    code: CanopyOperationCode,
    message: string,
    outcomes: WorkerCatalogCacheOutcome[] = [],
    cause?: unknown,
  ): Promise<CanopyOperationError> =>
    failure(kind, code, message, { token: await token(), outcomes }, cause);

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const checkRoots = async (
    roots: Readonly<Record<string, string | undefined>>,
  ): Promise<void> => {
    for (const [root, digest] of Object.entries(roots)) {
      if (digest === undefined) continue;
      if (digestOf(root) !== digest)
        throw await refuse(
          'failed_precondition',
          WORKER_CATALOG_CACHE_CODES.rootMismatch,
          root === 'data'
            ? 'The background service uses another data folder. Restart the app and try again.'
            : 'The background service resolves a plugin folder differently. Restart the app and try again.',
        );
    }
  };

  const checkToken = async (
    expected: WorkerCatalogCacheToken | null,
  ): Promise<void> => {
    if (expected === null) return;
    const current =
      expected.instance === instance
        ? expected.revision === revision
        : revision === 0 &&
          expected.digest !== UNREADABLE_DIGEST &&
          expected.digest === (await diskDigest());
    if (!current)
      throw await refuse(
        'conflict',
        WORKER_CATALOG_CACHE_CODES.stale,
        'Plugin catalog changed during discovery. Retry with a fresh scan.',
      );
  };

  const resolve = async (
    document: unknown,
    attested: Readonly<Record<string, string | undefined>>,
  ): Promise<unknown> => {
    const roots: Partial<
      Record<(typeof WORKER_CATALOG_CACHE_ROOTS)[number], string>
    > = {};
    for (const root of WORKER_CATALOG_CACHE_ROOTS)
      if (attested[root] !== undefined) roots[root] = options.roots[root];
    try {
      return resolvePluginCacheHostPaths(document, { roots });
    } catch (error) {
      if (error instanceof PluginCachePathReferenceError)
        throw await refuse(
          'invalid_argument',
          WORKER_CATALOG_CACHE_CODES.invalid,
          error.message,
          [],
          error,
        );
      throw error;
    }
  };

  const hostForm = (
    document: unknown,
    form: PluginCacheDocumentForm,
  ): Promise<unknown> =>
    form.form === 'host'
      ? Promise.resolve(document)
      : resolve(document, form.roots);

  const normalize = async <T>(work: () => Promise<T> | T): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      throw await refuse(
        'invalid_argument',
        WORKER_CATALOG_CACHE_CODES.invalid,
        errorMessage(error),
        [],
        error,
      );
    }
  };

  const assertCatalogCurrent = async (allowLegacy: boolean): Promise<void> => {
    if (!allowLegacy && (await options.port.catalogIsLegacy()))
      throw await refuse(
        'failed_precondition',
        WORKER_CATALOG_CACHE_CODES.legacy,
        "Couldn't use the plugin catalog because it is legacy. Plugin changes and execution are blocked.",
      );
  };

  const install = async (
    document: 'plugins_cache' | 'plugin_cache_index',
    data: unknown,
    outcomes: WorkerCatalogCacheOutcome[],
    allowLegacy: boolean,
  ): Promise<void> => {
    try {
      await assertCatalogCurrent(allowLegacy);
      await options.port.install(document, data);
    } catch (error) {
      const uncertain = error instanceof StorageOutcomeUnknownError;
      outcomes.push({
        document,
        state: uncertain ? 'installed_uncertain' : 'not_installed',
      });
      if (uncertain) revision += 1;
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === WORKER_CATALOG_CACHE_CODES.legacy
      )
        throw await refuse(
          'failed_precondition',
          WORKER_CATALOG_CACHE_CODES.legacy,
          error.payload.message,
          outcomes,
          error,
        );
      const code: unknown = Reflect.get(Object(error), 'code');
      throw await refuse(
        uncertain ? 'unavailable' : 'internal',
        uncertain
          ? WORKER_CATALOG_CACHE_CODES.outcomeUnknown
          : WORKER_CATALOG_CACHE_CODES.writeFailed,
        uncertain
          ? 'The plugin catalog may have been saved. Refresh your plugins before trying again.'
          : `Couldn't save the plugin catalog${typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? ` (${code})` : ''}.`,
        outcomes,
        error,
      );
    }
    outcomes.push({ document, state: 'durable' });
    revision += 1;
  };

  return {
    instance,
    token: () => enqueue(token),
    assertCurrent: () => assertCatalogCurrent(false),
    publish: (request) =>
      enqueue(async () => {
        if (request.form === 'portable') await checkRoots(request.roots);
        await checkToken(request.expected);
        const allowLegacy = request.allowLegacy === true;
        await assertCatalogCurrent(allowLegacy);
        const resolved = await hostForm(request.catalog, request);
        const normalized = await normalize(() =>
          options.port.normalizeCatalog(
            resolved,
            request.advanceProviderStamp === true,
          ),
        );
        const outcomes: WorkerCatalogCacheOutcome[] = [];
        await install('plugins_cache', normalized, outcomes, allowLegacy);
        return {
          token: await token(),
          outcomes,
          committedCatalog: normalized,
        };
      }),
    publishPair: (request) =>
      enqueue(async () => {
        if (request.form === 'portable') await checkRoots(request.roots);
        await checkToken(request.expected);
        await assertCatalogCurrent(false);
        const resolvedIndex = await hostForm(request.index, request);
        const normalizedIndex = await normalize(() =>
          options.port.normalizeIndex(resolvedIndex),
        );
        const resolvedCatalog =
          request.catalog === undefined
            ? undefined
            : await hostForm(request.catalog, request);
        const normalizedCatalog =
          resolvedCatalog === undefined
            ? undefined
            : await normalize(() =>
                options.port.normalizeCatalog(resolvedCatalog, false),
              );
        const outcomes: WorkerCatalogCacheOutcome[] = [];
        await install('plugin_cache_index', normalizedIndex, outcomes, false);
        if (normalizedCatalog !== undefined)
          await install('plugins_cache', normalizedCatalog, outcomes, false);
        return {
          token: await token(),
          outcomes,
          ...(normalizedCatalog !== undefined
            ? { committedCatalog: normalizedCatalog }
            : {}),
        };
      }),
  };
}

function createWorkerCatalogCacheHandlers(
  store: PluginCacheStore,
): WorkerCatalogCacheHandlers {
  const createKeyed = <T>(): ((
    params: Record<string, unknown> & {
      readonly _meta: { readonly idempotencyKey: string };
    },
    context: CanopyHandlerContext,
    execute: () => Promise<T>,
  ) => Promise<T>) => {
    const receipts = new Map<string, Recorded<T>>();
    const remember = (key: string, entry: Recorded<T>): void => {
      receipts.delete(key);
      receipts.set(key, entry);
      if (receipts.size <= MAX_IDEMPOTENCY_ENTRIES) return;
      for (const [candidate, recorded] of receipts) {
        if (receipts.size <= MAX_IDEMPOTENCY_ENTRIES) break;
        if (recorded.status !== 'pending') receipts.delete(candidate);
      }
    };
    return async (params, context, execute) => {
      const key = `${context.caller.principalId}\0${context.caller.clientInstanceId}\0${params._meta.idempotencyKey}`;
      const print = fingerprint(params);
      const existing = receipts.get(key);
      if (existing !== undefined) {
        if (existing.fingerprint !== print)
          throw new CanopyOperationError({
            kind: 'conflict',
            message: 'This idempotency key was used with other parameters.',
            retry: NEVER,
          });
        if (existing.status === 'pending')
          throw new CanopyOperationError({
            kind: 'conflict',
            message: 'This plugin catalog publication is already in progress.',
            retry: { kind: 'same_idempotency_key' },
          });
        if (existing.status === 'rejected') throw existing.error;
        return existing.value;
      }
      remember(key, { fingerprint: print, status: 'pending' });
      try {
        const value = await execute();
        remember(key, { fingerprint: print, status: 'resolved', value });
        return value;
      } catch (error) {
        remember(key, { fingerprint: print, status: 'rejected', error });
        throw error;
      }
    };
  };

  const keyed = createKeyed<PublishResult>();
  const keyedPair = createKeyed<PairResult>();

  return {
    'worker.catalog.cache.publish': (params, context) =>
      keyed(params, context, () =>
        store
          .publish({
            form: 'portable',
            roots: params.roots,
            catalog: params.catalog,
            expected: params.expected,
            ...(params.advanceProviderStamp !== undefined
              ? { advanceProviderStamp: params.advanceProviderStamp }
              : {}),
            ...(params.allowLegacy !== undefined
              ? { allowLegacy: params.allowLegacy }
              : {}),
          })
          .then(({ token, outcomes }) => ({ token, outcomes })),
      ),
    'worker.catalog.cache.publishPair': (params, context) =>
      keyedPair(params, context, () =>
        store
          .publishPair({
            form: 'portable',
            roots: params.roots,
            index: params.index,
            ...(params.catalog !== undefined
              ? { catalog: params.catalog }
              : {}),
            expected: params.expected,
          })
          .then(({ token, outcomes }) => ({ token, outcomes })),
      ),
  };
}
