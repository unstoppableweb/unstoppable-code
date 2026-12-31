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

export const WORKER_CATALOG_CACHE_GRANTS = {
  scan: 'worker.catalog.marketplace.scan',
  write: 'worker.catalog.cache.write',
} as const;
export const WORKER_CATALOG_CACHE_CALLER_GRANTS = [
  WORKER_CATALOG_CACHE_GRANTS.scan,
  WORKER_CATALOG_CACHE_GRANTS.write,
] as const;

export const WORKER_CATALOG_CACHE_CODES = {
  stale: 'worker.catalog.cache.stale',
  invalid: 'worker.catalog.cache.invalid',
  legacy: 'worker.catalog.cache.legacy',
  rootMismatch: 'worker.catalog.cache.rootMismatch',
  writeFailed: 'worker.catalog.cache.writeFailed',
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

export const WORKER_CATALOG_CACHE_ROOTS = [
  'data',
  'home',
  'bundledPlugins',
  'codexHome',
] as const;
export type WorkerCatalogCacheRoot =
  (typeof WORKER_CATALOG_CACHE_ROOTS)[number];

export const WORKER_CATALOG_CACHE_PATH_KEY_PATTERN =
  /(?:Path|Dir|Location|Root|File)$|^(?:sourceUrl|url|path)$/;

export const WORKER_CATALOG_CACHE_LIMITS = {
  documentBytes: 64 * 1024 * 1024,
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
    url: z.literal(true).optional(),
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

const PortableLocationSchema = z.union([
  z.string().max(WORKER_CATALOG_CACHE_LIMITS.relativePathLength),
  WorkerCatalogCacheHostPathSchema,
]);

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
          revision: z.string().max(64).optional(),
        }),
      ),
      WORKER_CATALOG_CACHE_LIMITS.indexEntries,
    ).optional(),
    sharedUnknown: z.boolean().optional(),
  })
  .catchall(ExtensionValueSchema)
  .superRefine(checkPortablePaths);

export const WorkerCatalogCacheTokenSchema = z.strictObject({
  instance: z.string().min(1).max(128),
  revision: z.number().int().min(0),
  digest: z.string().regex(SHA256_HEX),
});
export type WorkerCatalogCacheToken = z.output<
  typeof WorkerCatalogCacheTokenSchema
>;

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

export const WorkerCatalogCachePublishParamsSchema = z.strictObject({
  catalog: WorkerCatalogCacheCatalogSchema,
  advanceProviderStamp: z.boolean().optional(),
  allowLegacy: z.boolean().optional(),
  expected: WorkerCatalogCacheTokenSchema.nullable(),
  roots: WorkerCatalogCacheRootDigestsSchema,
  _meta: PublicationMetaSchema,
});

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

export const WorkerCatalogCacheOutcomeSchema = z.strictObject({
  document: z.enum(WORKER_CATALOG_CACHE_DOCUMENTS),
  state: z.enum(WORKER_CATALOG_CACHE_OUTCOME_STATES),
});
export type WorkerCatalogCacheOutcome = z.output<
  typeof WorkerCatalogCacheOutcomeSchema
>;

export const WorkerCatalogCachePublishResultSchema = z.strictObject({
  token: WorkerCatalogCacheTokenSchema,
  outcomes: z.array(WorkerCatalogCacheOutcomeSchema).max(2),
});

export const WorkerCatalogCacheRefusalDetailsSchema = z.strictObject({
  token: WorkerCatalogCacheTokenSchema,
  outcomes: z.array(WorkerCatalogCacheOutcomeSchema).max(2),
});
export type WorkerCatalogCacheRefusalDetails = z.output<
  typeof WorkerCatalogCacheRefusalDetailsSchema
>;

export function readWorkerCatalogCacheRefusalDetails(
  details: CanopyJsonValue | undefined,
): WorkerCatalogCacheRefusalDetails | null {
  const parsed = WorkerCatalogCacheRefusalDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data : null;
}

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
