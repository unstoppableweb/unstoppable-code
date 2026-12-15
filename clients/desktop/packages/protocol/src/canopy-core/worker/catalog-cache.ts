import { z } from 'zod';

import { boundedRecord } from '../bounded-record';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  canopyJsonValueSchemaWithin,
  type CanopyJsonValue,
} from '../errors';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../core/shared';
import { utf8ByteLength } from '../utf8-length';

/*
 * `worker.catalog.cache.*` (CAN-9911 T03): the daemon is the single writer of
 * the plugin catalog metadata (`plugins_cache`, `<data>/plugins-cache.json`)
 * and the plugin cache index (`plugin_cache_index`,
 * `<data>/plugin-cache-index.json`). Electron main keeps provider updates, installation
 * and payload copies, and publishes the documents it produces only through
 * these two instructions. Payload directories and provider configs are not
 * covered.
 *
 * Portable DTO: no field the catalog uses for a host location carries a raw
 * host path. Such a field carries a relative path, or a
 * `{ $hostPath: { root, path } }` reference to one of the daemon's own
 * admitted roots plus a confined relative path. The daemon resolves every
 * root itself; the caller only attests a digest of its own root spelling so a
 * divergent root is refused before any write. The data root is never caller
 * selected.
 */

export const WORKER_CATALOG_CACHE_GRANTS = {
  scan: 'worker.catalog.marketplace.scan',
  write: 'worker.catalog.cache.write',
} as const;
export const WORKER_CATALOG_CACHE_CALLER_GRANTS = [
  WORKER_CATALOG_CACHE_GRANTS.scan,
  WORKER_CATALOG_CACHE_GRANTS.write,
] as const;

export const WORKER_CATALOG_CACHE_CODES = {
  /** The caller's observation token is not the daemon's current one. */
  stale: 'worker.catalog.cache.stale',
  /** A document or path reference failed validation; nothing was written. */
  invalid: 'worker.catalog.cache.invalid',
  /** The stored catalog is legacy and the caller did not revalidate it. */
  legacy: 'worker.catalog.cache.legacy',
  /** The caller's root spelling differs from the daemon's; nothing was written. */
  rootMismatch: 'worker.catalog.cache.rootMismatch',
  /** A document write failed before install; see `details.outcomes`. */
  writeFailed: 'worker.catalog.cache.writeFailed',
  /** A document may have been installed; see `details.outcomes`. */
  outcomeUnknown: 'worker.catalog.cache.outcomeUnknown',
} as const;
const CODES = [
  WORKER_CATALOG_CACHE_CODES.stale,
  WORKER_CATALOG_CACHE_CODES.invalid,
  WORKER_CATALOG_CACHE_CODES.legacy,
  WORKER_CATALOG_CACHE_CODES.rootMismatch,
  WORKER_CATALOG_CACHE_CODES.writeFailed,
  WORKER_CATALOG_CACHE_CODES.outcomeUnknown,
] as const;

/**
 * Roots the daemon resolves itself. `data` is its canonical data root,
 * `home` the user's home folder (HOME, or USERPROFILE on Windows),
 * `bundledPlugins` the app's bundled plugin marketplace and `codexHome` the
 * Codex home its launcher forwards (CODEX_HOME, else `~/.codex`). A custom
 * CLAUDE_CONFIG_DIR is not a root of its own: the daemon's environment does
 * not carry it, so it is reached through `home`.
 */
export const WORKER_CATALOG_CACHE_ROOTS = [
  'data',
  'home',
  'bundledPlugins',
  'codexHome',
] as const;
export type WorkerCatalogCacheRoot =
  (typeof WORKER_CATALOG_CACHE_ROOTS)[number];

/** Object keys whose string values name a host location in either document. */
export const WORKER_CATALOG_CACHE_PATH_KEY_PATTERN =
  /(?:Path|Dir|Location|Root|File)$|^(?:sourceUrl|url|path)$/;

export const WORKER_CATALOG_CACHE_LIMITS = {
  /** Serialized size of one document. */
  documentBytes: 64 * 1024 * 1024,
  /** One extension field of a marketplace or plugin row. */
  fieldBytes: 8 * 1024 * 1024,
  marketplaces: 4_096,
  pluginsPerMarketplace: 32_768,
  indexEntries: 262_144,
  retired: 262_144,
  relativePathLength: 4_096,
} as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;

function isAbsoluteHostPathText(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^[A-Za-z]:$/.test(value)
  );
}

/** A confined relative path: `/`-separated, no empty, `.` or `..` segment. */
function isConfinedRelativePath(value: string): boolean {
  if (value === '') return true;
  if (value.length > WORKER_CATALOG_CACHE_LIMITS.relativePathLength)
    return false;
  if (isAbsoluteHostPathText(value) || value.includes('\\')) return false;
  if (value.includes('\0')) return false;
  return value
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export const WorkerCatalogCacheHostPathSchema = z.strictObject({
  $hostPath: z.strictObject({
    root: z.enum(WORKER_CATALOG_CACHE_ROOTS),
    path: z
      .string()
      .max(WORKER_CATALOG_CACHE_LIMITS.relativePathLength)
      .refine(isConfinedRelativePath, 'Expected a confined relative path'),
    /** The field held a local `file:` URL; the host restores that form. */
    url: z.literal(true).optional(),
    /**
     * The value's exact text after its root, when it spells the root as the
     * caller does, so a path or source compared verbatim survives: the
     * authority of a `file:` source (`localhost` or none) and the literal
     * tail. The host restores it only when the tail names the same
     * confined `path`. `located`: the tail follows where the root really is
     * (the caller met the value through a symlinked root), and the host
     * restores it after its own root's real location.
     */
    spelling: z
      .strictObject({
        authority: z.enum(['', 'localhost']),
        tail: z
          .string()
          .max(WORKER_CATALOG_CACHE_LIMITS.relativePathLength)
          .refine(
            (tail) =>
              (tail === '' || tail.startsWith('/') || tail.startsWith('\\')) &&
              !tail.includes('\0'),
            'Expected the literal text after the root',
          ),
        located: z.literal(true).optional(),
      })
      .optional(),
  }),
});
export type WorkerCatalogCacheHostPath = z.output<
  typeof WorkerCatalogCacheHostPathSchema
>;

/**
 * Walks a document: every path-named key holds a non-absolute string or a
 * valid host path reference, and a reference appears only under such a key.
 */
function checkPortablePaths(value: unknown, ctx: z.RefinementCtx): void {
  const visit = (node: unknown, key: string | null, at: string): void => {
    if (typeof node === 'string') {
      if (
        key !== null &&
        WORKER_CATALOG_CACHE_PATH_KEY_PATTERN.test(key) &&
        (isAbsoluteHostPathText(node) || /^file:/i.test(node))
      )
        ctx.addIssue({
          code: 'custom',
          message: `${at} carries a raw host path`,
        });
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    if (Array.isArray(node)) {
      node.forEach((entry, index) => visit(entry, key, `${at}[${index}]`));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(node, '$hostPath')) {
      if (key === null || !WORKER_CATALOG_CACHE_PATH_KEY_PATTERN.test(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `${at} is a host path reference outside a path field`,
        });
        return;
      }
      if (!WorkerCatalogCacheHostPathSchema.safeParse(node).success)
        ctx.addIssue({
          code: 'custom',
          message: `${at} is not a valid host path reference`,
        });
      return;
    }
    for (const [child, entry] of Object.entries(node))
      visit(entry, child, `${at}.${child}`);
  };
  visit(value, null, '$');
  try {
    const bytes = utf8ByteLength(JSON.stringify(value));
    if (bytes > WORKER_CATALOG_CACHE_LIMITS.documentBytes)
      ctx.addIssue({ code: 'custom', message: 'Document is too large' });
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Document is not JSON' });
  }
}

const ExtensionValueSchema = canopyJsonValueSchemaWithin(
  WORKER_CATALOG_CACHE_LIMITS.fieldBytes,
);
const IdText = z.string().min(1).max(512);

const PortablePluginRowSchema = z
  .object({
    name: z.string().min(1).max(512),
    marketplaceId: IdText,
  })
  .catchall(ExtensionValueSchema);

const PortableMarketplaceRowSchema = z
  .object({
    id: IdText,
    name: z.string().max(512),
    sourceType: z.string().min(1).max(64),
    pluginCount: z.number().int().min(0),
    plugins: z
      .array(PortablePluginRowSchema)
      .max(WORKER_CATALOG_CACHE_LIMITS.pluginsPerMarketplace),
  })
  .catchall(ExtensionValueSchema);

/** `plugins-cache.json` version 2 with host locations made portable. */
export const WorkerCatalogCacheCatalogSchema = z
  .object({
    version: z.literal(2),
    lastRefreshed: z.string().max(64),
    lastProviderRefreshAt: z.string().max(64).optional(),
    marketplaces: z
      .array(PortableMarketplaceRowSchema)
      .max(WORKER_CATALOG_CACHE_LIMITS.marketplaces),
  })
  .catchall(ExtensionValueSchema)
  .superRefine(checkPortablePaths);
export type WorkerCatalogCacheCatalog = z.output<
  typeof WorkerCatalogCacheCatalogSchema
>;

const PortableLocationSchema = z.union([
  z.string().max(WORKER_CATALOG_CACHE_LIMITS.relativePathLength),
  WorkerCatalogCacheHostPathSchema,
]);

/** `plugin-cache-index.json` version 1 with host locations made portable. */
export const WorkerCatalogCacheIndexSchema = z
  .object({
    version: z.literal(1),
    entries: boundedRecord(
      z.record(
        z.string().min(1).max(1024),
        z
          .object({
            cachePath: PortableLocationSchema,
            sourceUrl: PortableLocationSchema,
            cachedAt: z.string().max(64),
          })
          .catchall(ExtensionValueSchema),
      ),
      WORKER_CATALOG_CACHE_LIMITS.indexEntries,
    ),
    retired: z
      .array(
        z.strictObject({
          cachePath: PortableLocationSchema,
          retiredAt: z.string().max(64),
        }),
      )
      .max(WORKER_CATALOG_CACHE_LIMITS.retired)
      .optional(),
    shared: boundedRecord(
      z.record(
        z.string().min(1).max(1024),
        z.strictObject({
          refused: z.boolean().optional(),
          // CAN-10046: the commit a share pinned this copy to.
          revision: z.string().max(64).optional(),
        }),
      ),
      WORKER_CATALOG_CACHE_LIMITS.indexEntries,
    ).optional(),
    sharedUnknown: z.boolean().optional(),
  })
  .catchall(ExtensionValueSchema)
  .superRefine(checkPortablePaths);
export type WorkerCatalogCacheIndex = z.output<
  typeof WorkerCatalogCacheIndexSchema
>;

/**
 * The daemon's publication revision. `instance` changes with each daemon
 * run; `revision` counts this run's installs (durable or uncertain);
 * `digest` is the sha256 of both documents as they were on disk when the
 * token was issued, which lets a later daemon run verify a token from an
 * earlier one against disk.
 */
export const WorkerCatalogCacheTokenSchema = z.strictObject({
  instance: z.string().min(1).max(128),
  revision: z.number().int().min(0),
  digest: z.string().regex(SHA256_HEX),
});
export type WorkerCatalogCacheToken = z.output<
  typeof WorkerCatalogCacheTokenSchema
>;

/** sha256 hex of the caller's own resolved spelling of each root it used. */
const RootDigestSchema = z.string().regex(SHA256_HEX);
export const WorkerCatalogCacheRootDigestsSchema = z.strictObject({
  data: RootDigestSchema,
  home: RootDigestSchema.optional(),
  bundledPlugins: RootDigestSchema.optional(),
  codexHome: RootDigestSchema.optional(),
});
export type WorkerCatalogCacheRootDigests = z.output<
  typeof WorkerCatalogCacheRootDigestsSchema
>;

const PublicationMetaSchema = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

/**
 * `expected` is the token the caller observed, or `null` when it has none
 * yet. A non-null token other than the daemon's current one is refused as
 * stale before any write, except a token from an earlier daemon run whose
 * digest still matches both documents on disk while this run has published
 * nothing; `null` publishes without that fence. Every root a document
 * references must carry its attested digest.
 */
export const WorkerCatalogCachePublishParamsSchema = z.strictObject({
  catalog: WorkerCatalogCacheCatalogSchema,
  /** Keep the stored `lastProviderRefreshAt` unless this is true. */
  advanceProviderStamp: z.boolean().optional(),
  /** Publish over a legacy catalog the caller has just revalidated. */
  allowLegacy: z.boolean().optional(),
  expected: WorkerCatalogCacheTokenSchema.nullable(),
  roots: WorkerCatalogCacheRootDigestsSchema,
  _meta: PublicationMetaSchema,
});

/**
 * The index, then the catalog when given. Both are validated first; a failed
 * or uncertain index install never attempts the catalog. This is sequential
 * qualified publication, not an atomic transaction.
 */
export const WorkerCatalogCachePublishPairParamsSchema = z.strictObject({
  index: WorkerCatalogCacheIndexSchema,
  catalog: WorkerCatalogCacheCatalogSchema.optional(),
  expected: WorkerCatalogCacheTokenSchema.nullable(),
  roots: WorkerCatalogCacheRootDigestsSchema,
  _meta: PublicationMetaSchema,
});

export const WORKER_CATALOG_CACHE_DOCUMENTS = [
  'plugins_cache',
  'plugin_cache_index',
] as const;
export const WORKER_CATALOG_CACHE_OUTCOME_STATES = [
  'not_installed',
  'durable',
  'installed_uncertain',
] as const;

/** Carried in a refusal's `details.outcomes` too. */
export const WorkerCatalogCacheOutcomeSchema = z.strictObject({
  document: z.enum(WORKER_CATALOG_CACHE_DOCUMENTS),
  state: z.enum(WORKER_CATALOG_CACHE_OUTCOME_STATES),
});
export type WorkerCatalogCacheOutcome = z.output<
  typeof WorkerCatalogCacheOutcomeSchema
>;

/**
 * The daemon's token after the publication and one durable outcome per
 * installed document, in install order. The committed documents are the
 * caller's own normalized documents, so they are not echoed back.
 */
export const WorkerCatalogCachePublishResultSchema = z.strictObject({
  token: WorkerCatalogCacheTokenSchema,
  outcomes: z.array(WorkerCatalogCacheOutcomeSchema).max(2),
});

/** A refusal's `details`: the token after the attempt and what was installed. */
export const WorkerCatalogCacheRefusalDetailsSchema = z.strictObject({
  token: WorkerCatalogCacheTokenSchema,
  outcomes: z.array(WorkerCatalogCacheOutcomeSchema).max(2),
});
export type WorkerCatalogCacheRefusalDetails = z.output<
  typeof WorkerCatalogCacheRefusalDetailsSchema
>;

/** Narrow helper so callers never cast a refusal's details. */
export function readWorkerCatalogCacheRefusalDetails(
  details: CanopyJsonValue | undefined,
): WorkerCatalogCacheRefusalDetails | null {
  const parsed = WorkerCatalogCacheRefusalDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data : null;
}

/**
 * Served by the daemon's bundled worker to the launching desktop's proven
 * peer only (CAN-9911 T03); outside the worker registry.
 */
export const WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.catalog.cache.publish': defineCanopyInstruction({
      plane: 'worker',
      domain: 'catalog',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_CATALOG_CACHE_GRANTS.write],
      params: WorkerCatalogCachePublishParamsSchema,
      result: WorkerCatalogCachePublishResultSchema,
      error: keyedOperationErrorSchema(CODES),
    }),
    'worker.catalog.cache.publishPair': defineCanopyInstruction({
      plane: 'worker',
      domain: 'catalog',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: [WORKER_CATALOG_CACHE_GRANTS.write],
      params: WorkerCatalogCachePublishPairParamsSchema,
      result: WorkerCatalogCachePublishResultSchema,
      error: keyedOperationErrorSchema(CODES),
    }),
  });

export const WORKER_CATALOG_CACHE_OPERATIONS = [
  'worker.catalog.cache.publish',
  'worker.catalog.cache.publishPair',
] as const satisfies readonly (keyof typeof WORKER_CATALOG_CACHE_INSTRUCTION_DEFINITIONS)[];

// A scan is split at the provider effects. Only the desktop peer can
// supply the registration and listing facts. A listing index points back
// into the caller's snapshot, never into another provider read.
/** One scan text field's bound. Callers cut provider diagnostics to it. */
export const MARKETPLACE_SCAN_TEXT_MAX = 16384;
const scanText = z.string().max(MARKETPLACE_SCAN_TEXT_MAX);
const scanCount = WORKER_CATALOG_CACHE_LIMITS.marketplaces;
const scanIndex = z.number().int().nonnegative().lt(scanCount);
class ScanShapes<T extends z.ZodType, D extends z.ZodType> {
  readonly request;
  readonly sources;
  constructor(location: T, directory: D) {
    const known = z.strictObject({
      id: scanText,
      sourceUrl: location,
      sourceType: scanText.optional(),
      installLocation: directory,
      lastUpdated: scanText.optional(),
      managed: z.boolean().optional(),
    });
    const source = z.strictObject({
      id: scanText,
      sourceUrl: location,
      sourceType: scanText.optional(),
      knownId: scanText.optional(),
      listingIndex: scanIndex.optional(),
      codexMarketplaceName: scanText.optional(),
      codexInstalledRoot: location.optional(),
      codexScanOnly: z.boolean().optional(),
      v1SourceType: scanText.optional(),
      v1InstallLocation: location.optional(),
      v1LastUpdated: scanText.optional(),
    });
    const locationFacts = z.strictObject({
      pluginName: scanText,
      installRoot: directory,
      displayName: scanText.optional(),
      description: scanText.optional(),
      version: scanText.optional(),
      author: scanText.optional(),
      category: scanText.optional(),
      homepage: scanText.optional(),
      logoUrl: scanText.optional(),
    });
    const row = z.strictObject({
      id: scanText,
      sourceUrl: location,
      sourceType: scanText.optional(),
      knownEntry: known.optional(),
      codexInstalledRoot: location.optional(),
      claude: z.strictObject({
        accepted: z.boolean(),
        error: scanText.optional(),
      }),
      codex: z.strictObject({
        accepted: z.boolean(),
        error: scanText.optional(),
        marketplaceName: scanText.optional(),
        name: scanText.optional(),
        marketplacePath: location.optional(),
        installLocation: location.optional(),
        structurallyInvalidAtRevision: scanText.optional(),
        locations: z
          .array(locationFacts)
          .max(WORKER_CATALOG_CACHE_LIMITS.pluginsPerMarketplace),
      }),
    });
    this.request = z.discriminatedUnion('phase', [
      z.strictObject({
        phase: z.literal('discover'),
        known: z.array(known).max(scanCount),
        listings: z
          .array(
            z.strictObject({
              name: scanText,
              installedRoot: directory.optional(),
              index: scanIndex,
            }),
          )
          .max(scanCount),
      }),
      z.strictObject({
        phase: z.literal('assemble'),
        known: z.array(known).max(scanCount),
        rows: z.array(row).max(scanCount),
      }),
    ]);
    this.sources = z.array(source).max(scanCount);
  }
}
const portableScan = new ScanShapes(
  PortableLocationSchema,
  WorkerCatalogCacheHostPathSchema.refine(
    (reference) => !reference.$hostPath.url,
    'Expected a local directory',
  ),
);
const hostScan = new ScanShapes(scanText, scanText);
export const MarketplaceScanRequestSchema = hostScan.request;
export const MarketplaceScanSourcesSchema = hostScan.sources;
export type MarketplaceScanRequest = z.output<
  typeof MarketplaceScanRequestSchema
>;
export type MarketplaceScanRow = Extract<
  MarketplaceScanRequest,
  { phase: 'assemble' }
>['rows'][number];
export type MarketplaceScanSource = z.output<
  typeof MarketplaceScanSourcesSchema
>[number];
export const WorkerMarketplaceScanParamsSchema = z.strictObject({
  roots: WorkerCatalogCacheRootDigestsSchema,
  request: portableScan.request.superRefine(checkPortablePaths),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const WorkerMarketplaceScanResultSchema = z.strictObject({
  roots: WorkerCatalogCacheRootDigestsSchema,
  tainted: z.boolean(),
  reply: z.discriminatedUnion('phase', [
    z.strictObject({
      phase: z.literal('discover'),
      sources: portableScan.sources.superRefine(checkPortablePaths),
    }),
    z.strictObject({
      phase: z.literal('assemble'),
      catalog: WorkerCatalogCacheCatalogSchema,
    }),
  ]),
});
export const WorkerCatalogCacheTokenParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export const WorkerCatalogCacheTokenResultSchema = z.strictObject({
  token: WorkerCatalogCacheTokenSchema,
});
/**
 * The catalog cache module's queries. `worker.catalog.cache.token` answers the
 * store's current publication token, which a write the daemon ran itself
 * (marketplace add, update, remove, Codex compatibility prepare) advanced
 * without the caller seeing it (CAN-9911).
 */
export const WORKER_MARKETPLACE_SCAN_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.catalog.cache.token': defineCanopyQuery({
      plane: 'worker',
      domain: 'catalog',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_CATALOG_CACHE_GRANTS.write],
      params: WorkerCatalogCacheTokenParamsSchema,
      result: WorkerCatalogCacheTokenResultSchema,
      // No operation-specific code: the read refuses only as transport does.
      error: CanopyErrorPayloadSchema.extend({
        code: z.never().optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
    }),
    'worker.catalog.marketplace.scan': defineCanopyQuery({
      plane: 'worker',
      domain: 'catalog',
      version: 1,
      placement: 'target-selectable',
      idempotency: 'inherent',
      requiredGrants: [WORKER_CATALOG_CACHE_GRANTS.scan],
      params: WorkerMarketplaceScanParamsSchema,
      result: WorkerMarketplaceScanResultSchema,
      error: inherentOperationErrorSchema([
        WORKER_CATALOG_CACHE_CODES.invalid,
        WORKER_CATALOG_CACHE_CODES.rootMismatch,
      ]),
    }),
  });
