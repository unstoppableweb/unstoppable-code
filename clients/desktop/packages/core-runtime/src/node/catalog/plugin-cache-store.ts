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

/*
 * CAN-9911 T03: the daemon-owned publication of the plugin catalog metadata
 * (`plugins_cache`) and the plugin cache index (`plugin_cache_index`). One
 * serialized slot per daemon validates, normalizes and installs each document;
 * the port supplies the format rules and the admitted atomic write. Electron
 * main keeps producing the documents and publishes only through here.
 */

export type PluginCacheDocument = 'plugins_cache' | 'plugin_cache_index';

/** Disk-facing rules for the two documents, composed by the daemon. */
export interface PluginCacheDocumentPort {
  /** True when the stored catalog is a legacy (version 1) document. */
  readonly catalogIsLegacy: () => Promise<boolean>;
  /**
   * Validate a catalog with host paths, merge it over the stored one (keeping
   * the stored provider stamp unless `advanceProviderStamp`), redact source
   * credentials, and return the serializable committed document. Throws when
   * the document is not a valid catalog.
   */
  readonly normalizeCatalog: (
    catalog: unknown,
    advanceProviderStamp: boolean,
  ) => Promise<unknown>;
  /** Validate an index with host paths and return its serializable form. */
  readonly normalizeIndex: (index: unknown) => unknown;
  /**
   * Install one normalized document atomically and durably as the admitted
   * daemon writer. A {@link StorageOutcomeUnknownError} means it may be
   * installed. {@link createPluginCacheDiskInstall} is the production one.
   */
  readonly install: (
    document: PluginCacheDocument,
    data: unknown,
  ) => Promise<void> | void;
  /**
   * sha256 of both documents as they are on disk now (an absent file counts
   * as empty). {@link createPluginCacheDiskDigest} is the production one.
   */
  readonly digest: () => Promise<string>;
}

/** The module both ownership rows admit as their one writer. */
export const PLUGIN_CACHE_WRITER_MODULE =
  'packages/core-runtime/src/node/catalog/plugin-cache-store.ts';

const DOCUMENT_FILES: Readonly<Record<PluginCacheDocument, string>> = {
  plugins_cache: 'plugins-cache.json',
  plugin_cache_index: 'plugin-cache-index.json',
};

export interface PluginCacheDiskInstallOptions {
  /** The daemon's canonical data root. */
  readonly dataRoot: string;
  /** core-platform's directory flush. */
  readonly flushDirectorySync: (directory: string) => void;
  /** Trusted composition only; defaults to the compiled ownership rows. */
  readonly ownership?: readonly StorageOwnershipRow[];
}

/** The digest of both documents on disk, for tokens that outlive a daemon run. */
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

/**
 * The daemon's admitted install of one catalog document: the claim is
 * admitted before anything is written, a complete synced sibling is renamed
 * over the target, then the folder is flushed. A failed flush after the
 * rename is a storage outcome-unknown error; an earlier failure removes the
 * sibling and leaves the target as it was.
 */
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
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- Only installs plugins-cache.json and plugin-cache-index.json (plugins_cache, plugin_cache_index), never plugin_cache payloads; remove when namespace matching distinguishes plugin-cache from plugin-cache-index.json.
      const fd = openSync(tempPath, 'wx', 0o600);
      try {
        // eslint-disable-next-line admitted-writers/no-unadmitted-write -- Only installs plugins-cache.json and plugin-cache-index.json (plugins_cache, plugin_cache_index), never plugin_cache payloads; remove when namespace matching distinguishes plugin-cache from plugin-cache-index.json.
        writeFileSync(fd, JSON.stringify(data, null, 2), { encoding: 'utf8' });
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- Only installs plugins-cache.json and plugin-cache-index.json (plugins_cache, plugin_cache_index), never plugin_cache payloads; remove when namespace matching distinguishes plugin-cache from plugin-cache-index.json.
      renameWithRetry(tempPath, filePath);
      installed = true;
    } finally {
      if (!installed) {
        try {
          // eslint-disable-next-line admitted-writers/no-unadmitted-write -- Only installs plugins-cache.json and plugin-cache-index.json (plugins_cache, plugin_cache_index), never plugin_cache payloads; remove when namespace matching distinguishes plugin-cache from plugin-cache-index.json.
          unlinkSync(tempPath);
        } catch {
          // The sibling may never have been created.
        }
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
  /** Roots this daemon resolved itself; `data` is its canonical data root. */
  readonly roots: PluginCacheRootPaths;
  readonly port: PluginCacheDocumentPort;
  /** Called after any install that may have changed a document. */
  readonly onPublished?: (document: PluginCacheDocument) => void;
  readonly maxIdempotencyEntries?: number;
  /** Test seam for the run identity. */
  readonly instance?: string;
}

export type WorkerCatalogCacheHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS
>;

const NEVER: CanopyRetryDirective = { kind: 'never' };
/** Stands in for a digest that could not be read; never matches disk. */
const UNREADABLE_DIGEST = '0'.repeat(64);
const DEFAULT_MAX_IDEMPOTENCY_ENTRIES = 256;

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

/*
 * CAN-9911 T06 (D1): the store behind the `worker.catalog.cache.*` handlers,
 * shared in process with the daemon's marketplace service so both publish
 * through one queue, one revision and one instance id. The handlers add only
 * keyed replay; every fence, validation and install runs here.
 */

type PairResult = CanopySchemaOutput<
  Definitions['worker.catalog.cache.publishPair']['result']
>;

/** A document as the wire carries it (portable, with attested roots) or already in host form. */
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

/** In process only: the normalized catalog this publication installed. */
export interface PluginCacheCommittedCatalog {
  readonly committedCatalog?: unknown;
}

export interface PluginCacheStore {
  readonly instance: string;
  token(): Promise<WorkerCatalogCacheToken>;
  /** Refuses, as `publish` would, while the stored catalog is legacy. */
  assertCurrent(): Promise<void>;
  publish(
    request: PluginCachePublishRequest,
  ): Promise<PublishResult & PluginCacheCommittedCatalog>;
  publishPair(
    request: PluginCachePublishPairRequest,
  ): Promise<PairResult & PluginCacheCommittedCatalog>;
}

/** Either the store's own options (a private store) or a store to share. */
export type WorkerCatalogCacheHandlerOptions =
  | PluginCacheStoreOptions
  | {
      readonly store: PluginCacheStore;
      readonly maxIdempotencyEntries?: number;
    };

function storeOf(options: WorkerCatalogCacheHandlerOptions): PluginCacheStore {
  return 'store' in options ? options.store : createPluginCacheStore(options);
}

/** Local reads only. The caller retains provider processes, progress and publication. */
export interface MarketplaceDiskScanPort {
  scan(request: MarketplaceScanRequest): Promise<{
    tainted: boolean;
    reply:
      | { phase: 'discover'; sources: MarketplaceScanSource[] }
      | { phase: 'assemble'; catalog: unknown };
  }>;
}

/**
 * The `worker.catalog.cache.*` module: the only writer of `plugins_cache` and
 * `plugin_cache_index` once composed.
 */
export function createWorkerCatalogCacheModule(
  options: PluginCacheStoreOptions,
  scan: MarketplaceDiskScanPort,
  /** The store this module serves, when the host shares it (CAN-9911 S1). */
  store?: PluginCacheStore,
): RuntimeModule {
  // One store answers the token and serves the publications it fences.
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
      instructions: createWorkerCatalogCacheHandlers({
        store: served,
        maxIdempotencyEntries: options.maxIdempotencyEntries,
      }),
      streams: {},
    },
  });
}

export function createPluginCacheStore(
  options: PluginCacheStoreOptions,
): PluginCacheStore {
  const instance = options.instance ?? randomUUID();
  let revision = 0;
  let tail: Promise<unknown> = Promise.resolve();
  // Read per call: the roots object is the daemon's own resolution.
  const digestOf = (root: string): string | undefined => {
    const spelling = WORKER_CATALOG_CACHE_ROOTS.find(
      (candidate) => candidate === root,
    );
    const path = spelling === undefined ? undefined : options.roots[spelling];
    return path ? pluginCacheRootDigest(path) : undefined;
  };

  // An unreadable document must not erase an outcome already recorded: the
  // token then carries a digest no disk state matches, valid only in-run.
  const diskDigest = (): Promise<string> =>
    options.port.digest().catch(() => UNREADABLE_DIGEST);
  const token = async (): Promise<WorkerCatalogCacheToken> => ({
    instance,
    revision,
    digest: await diskDigest(),
  });

  /** A refusal carrying the token after the attempt and its outcomes. */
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

  /**
   * The optimistic fence. Within one daemon run the revision must match. A
   * token from an earlier run is current only while this run has published
   * nothing and both documents on disk are still the ones that token saw.
   */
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

  /** Resolve against the attested roots only; any other root is refused. */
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

  /** A host-form document is used as given; a portable one is resolved. */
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
        // The format rules' own messages name no path.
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

  /** Install one document; a refusal carries every outcome so far. */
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
      if (uncertain) {
        revision += 1;
        options.onPublished?.(document);
      }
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
      // The reply names no host path: only the error's code crosses.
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
    options.onPublished?.(document);
  };

  return {
    instance,
    // Observe both documents and their revision in one publication slot.
    // Replies and refusals already hold that slot and call token() directly.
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
        // Validate both first; a failed or uncertain index never attempts
        // the catalog.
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

export function createWorkerCatalogCacheHandlers(
  options: WorkerCatalogCacheHandlerOptions,
): WorkerCatalogCacheHandlers {
  const store = storeOf(options);
  const maxEntries =
    options.maxIdempotencyEntries ?? DEFAULT_MAX_IDEMPOTENCY_ENTRIES;

  /**
   * Keyed replay by caller, key and parameter fingerprint, per operation. The
   * store serializes the effect; a pending receipt is recorded before it is
   * queued, so a same-key retry never queues a second write.
   */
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
      if (receipts.size <= maxEntries) return;
      // Never drop a pending receipt: a same-key retry would write twice.
      for (const [candidate, recorded] of receipts) {
        if (receipts.size <= maxEntries) break;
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
