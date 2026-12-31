import { z } from 'zod';
import { CanopyOperationError } from '@canopy/core-runtime';
import { AppErrorSchema, type AppError } from '@canopy/protocol/app-errors';
import {
  isResourceOwner,
  type ResourceOwner,
} from '@canopy/protocol/resource-owner';
import {
  parseHarnessCompatibility,
  parseItemHarnessInstalls,
  type BuiltInPluginInstallStatus,
  type BuiltInProviderInstallStatus,
  type MarketplacePluginExternalSource,
  type PluginCopyProvenance,
  type PluginDetails,
  type PluginInfo,
  type PluginProviderFacet,
  type PluginProviderSupport,
  type SharedPluginDetail,
  type SharedPluginPublicShareInfo,
  type SharedPluginSummary,
} from '@canopy/protocol/plugins';
import {
  PluginSharedListParamsSchema,
  PluginSharedListResultSchema,
  PluginSharedPublishToPublicResultSchema,
  PluginSharedSummarySchema,
  type CatalogPluginCodexCompatResult,
  type CatalogPluginInstallBuiltInResult,
  type CatalogPluginInstallExternalResult,
} from '@canopy/protocol/canopy-core';
import type { InstallBuiltInPluginResult } from '@canopy/execution-engine/types/plugins';
import type {
  IPCResult,
  IPCResultWithAppError,
} from '@canopy/execution-engine/types/pipeline';

const PluginSkillInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
  userInvocable: z.boolean().optional(),
});

// Agents, commands and apps share one `{ name, description, filePath }` shape.
const PluginFileInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  filePath: z.string(),
});

const PluginHookInfoSchema = z.object({
  event: z.string(),
  matcher: z.string().optional(),
  hookType: z.string(),
  async: z.boolean().optional(),
  command: z.string().optional(),
});

const PluginModInfoSchema = z.object({
  module: z.string(),
  hooksFile: z.string(),
});

const PluginMcpServerInfoSchema = z.object({
  name: z.string(),
  type: z.enum(['command', 'http']),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
});

const PluginLspServerInfoSchema = z.object({
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()).optional(),
  languages: z.array(z.string()).optional(),
});

const PluginDetailsSchema: z.ZodType<PluginDetails> = z.object({
  skills: z.array(PluginSkillInfoSchema),
  agents: z.array(PluginFileInfoSchema),
  commands: z.array(PluginFileInfoSchema),
  apps: z.array(PluginFileInfoSchema).optional(),
  hooks: z.array(PluginHookInfoSchema),
  mods: z.array(PluginModInfoSchema).optional(),
  mcpServers: z.array(PluginMcpServerInfoSchema),
  lspServers: z.array(PluginLspServerInfoSchema),
  hasReadme: z.boolean(),
  rootApp: z.boolean().optional(),
  scanGaps: z.literal(true).optional(),
});

const MarketplacePluginExternalSourceSchema: z.ZodType<MarketplacePluginExternalSource> =
  z.object({
    source: z.string().optional(),
    url: z.string().optional(),
    sha: z.string().optional(),
  });

const PluginCopyProvenanceSchema: z.ZodType<PluginCopyProvenance> = z.object({
  sourceUrl: z.string(),
  sourceIdentityComplete: z.boolean().optional(),
  commit: z.string().optional(),
  manifestRequired: z.boolean().optional(),
  installedAt: z.string(),
  marketplaceEntryName: z.string().optional(),
  installedName: z.string().optional(),
  reinstalled: z.boolean().optional(),
  remoteSourceRestricted: z.boolean().optional(),
});

// Field runs a provider facet and a plugin row share, in the same order.
const PluginMetaShape = {
  displayName: z.string().optional(),
  description: z.string().optional(),
  version: z.string().optional(),
  author: z.string().optional(),
  category: z.string().optional(),
  homepage: z.string().optional(),
  logoUrl: z.string().optional(),
};
const PluginSourceCacheShape = {
  externalSource: MarketplacePluginExternalSourceSchema.optional(),
  cachePath: z.string().optional(),
  cachedAt: z.string().optional(),
  provenance: PluginCopyProvenanceSchema.optional(),
  sourceChanged: z.boolean().optional(),
};

const PluginProviderFacetSchema: z.ZodType<PluginProviderFacet> = z.object({
  provider: z.enum(['claude', 'codex']),
  mode: z.enum(['native', 'compat']),
  name: z.string(),
  ...PluginMetaShape,
  installLocation: z.string(),
  sourcePath: z.string(),
  marketplacePath: z.string().optional(),
  ...PluginSourceCacheShape,
  details: PluginDetailsSchema.nullable().optional(),
});

const BuiltInProviderInstallStatusSchema: z.ZodType<BuiltInProviderInstallStatus> =
  z.object({
    available: z.boolean(),
    installed: z.boolean(),
    enabled: z.boolean().optional(),
    version: z.string().optional(),
    installPath: z.string().optional(),
    error: z.string().optional(),
    installError: z.string().optional(),
  });

const BuiltInPluginInstallStatusSchema: z.ZodType<BuiltInPluginInstallStatus> =
  z.object({
    claude: BuiltInProviderInstallStatusSchema.optional(),
    codex: BuiltInProviderInstallStatusSchema.optional(),
    checkedAt: z.string(),
  });

const PluginProviderSupportSchema: z.ZodType<PluginProviderSupport> = z.object({
  claude: z.enum(['native', 'none']),
  codex: z.enum(['native', 'compat', 'none']),
});

const ResourceOwnerSchema: z.ZodType<ResourceOwner> =
  z.custom<ResourceOwner>(isResourceOwner);

const PluginInfoWireSchema = z.object({
  harnessCompatibility: z.unknown().optional(),
  harnessInstalls: z.unknown().optional(),
  parked: z.boolean().optional(),
  tryNowPrompt: z.string().optional(),
  owner: ResourceOwnerSchema.optional(),
  name: z.string(),
  ...PluginMetaShape,
  sourcePath: z.string(),
  marketplaceId: z.string(),
  details: PluginDetailsSchema.nullable().optional(),
  builtIn: z.boolean().optional(),
  curated: z.boolean().optional(),
  recommended: z.boolean().optional(),
  globalInstallStatus: BuiltInPluginInstallStatusSchema.optional(),
  ...PluginSourceCacheShape,
  providerSupport: PluginProviderSupportSchema,
  facets: z.object({
    claude: PluginProviderFacetSchema.optional(),
    codex: PluginProviderFacetSchema.optional(),
    codexCompatibility: PluginProviderFacetSchema.optional(),
  }),
  codexCompatDisabled: z.boolean().optional(),
});

const BuiltInProviderOutcomeSchema = z.object({
  installed: z.boolean(),
  error: z.string().optional(),
});

const BuiltInProviderOutcomesSchema: z.ZodType<
  InstallBuiltInPluginResult['providerOutcomes']
> = z.object({
  claude: BuiltInProviderOutcomeSchema.optional(),
  codex: BuiltInProviderOutcomeSchema.optional(),
});

function parseOptionalAppError(result: object): AppError | undefined {
  if (!Object.prototype.hasOwnProperty.call(result, 'appError')) {
    return undefined;
  }
  const value: unknown = Reflect.get(result, 'appError');
  if (value === undefined) return undefined;
  const parsed = AppErrorSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Validates a daemon-routed `PluginInfo` row at the main-process boundary. */
export function parseRoutedPluginInfo(value: unknown): PluginInfo {
  const parsed = PluginInfoWireSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('Invalid plugin record from daemon.');
  }
  const { harnessCompatibility, harnessInstalls, ...rest } = parsed.data;
  const parsedCompatibility =
    harnessCompatibility === undefined
      ? undefined
      : parseHarnessCompatibility(harnessCompatibility);
  const parsedInstalls =
    harnessInstalls === undefined
      ? undefined
      : parseItemHarnessInstalls(harnessInstalls);
  return {
    ...rest,
    ...(parsedCompatibility !== undefined
      ? { harnessCompatibility: parsedCompatibility }
      : {}),
    ...(parsedInstalls !== undefined
      ? { harnessInstalls: parsedInstalls }
      : {}),
  };
}

/** Maps a daemon-routed external plugin install reply to the IPC reply shape. */
export function parseRoutedPluginInstallResult(
  result: CatalogPluginInstallExternalResult,
): IPCResultWithAppError<PluginInfo> {
  const appError = parseOptionalAppError(result);
  return {
    ...parseRoutedPluginIpcResult(result),
    ...(appError !== undefined ? { appError } : {}),
  };
}

/** Maps a daemon-routed codex-compatibility reply to `IPCResult<PluginInfo>`. */
export function parseRoutedPluginIpcResult(
  result: CatalogPluginCodexCompatResult,
): IPCResult<PluginInfo> {
  return {
    success: result.success,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.data !== undefined
      ? { data: parseRoutedPluginInfo(result.data) }
      : {}),
  };
}

/** Maps a daemon-routed built-in plugin install reply to the IPC reply shape. */
export function parseRoutedBuiltInInstallResult(
  result: CatalogPluginInstallBuiltInResult,
): IPCResultWithAppError<InstallBuiltInPluginResult> {
  const appError = parseOptionalAppError(result);
  const { data } = result;
  const providerOutcomes =
    data && BuiltInProviderOutcomesSchema.safeParse(data.providerOutcomes);
  if (providerOutcomes && !providerOutcomes.success) {
    throw new Error('Invalid built-in plugin install result from daemon.');
  }
  return {
    success: result.success,
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(data && providerOutcomes?.success
      ? {
          data: {
            plugin: parseRoutedPluginInfo(data.plugin),
            providerOutcomes: providerOutcomes.data,
          },
        }
      : {}),
    ...(appError !== undefined ? { appError } : {}),
  };
}

function parseShared<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid shared plugin response.');
  return parsed.data;
}

/*
 * Shared-plugin replies use the protocol result schemas (CAN-9911). The daemon
 * refuses a cloud body that breaks them and the Electron daemon client checks
 * replies against main's own definitions; the route hands back `unknown`, so
 * this parse narrows it to the IPC types at the main-process boundary.
 */

/** Validates a daemon-routed `core.catalog.plugin.shared.list` payload. */
export function parseRoutedSharedPluginList(
  value: unknown,
): SharedPluginSummary[] {
  return parseShared(PluginSharedListResultSchema, value).data;
}

/**
 * Lists one resource lane through the daemon with the lane's cached ETag as
 * `ifNoneMatch`, and validates the reply (`{ notModified: true }` or a page).
 * A cached tag the protocol would refuse is not sent. A daemon built before
 * `ifNoneMatch` refuses the param as `invalid_argument` before any cloud
 * request, so that lane is read once more without it.
 */
export async function routeSharedPluginLane(
  etag: string | null,
  send: (conditional: { ifNoneMatch?: string }) => Promise<unknown>,
): Promise<
  | { status: 'not-modified' }
  | { status: 'fresh'; data: SharedPluginSummary[]; etag: string | null }
> {
  const conditional =
    etag !== null &&
    PluginSharedListParamsSchema.shape.ifNoneMatch.safeParse(etag).success
      ? { ifNoneMatch: etag }
      : {};
  let reply: unknown;
  try {
    reply = await send(conditional);
  } catch (error) {
    if (
      !('ifNoneMatch' in conditional) ||
      !(error instanceof CanopyOperationError) ||
      error.payload.kind !== 'invalid_argument'
    ) {
      throw error;
    }
    reply = await send({});
  }
  if (
    typeof reply === 'object' &&
    reply !== null &&
    Reflect.get(reply, 'notModified') === true
  ) {
    return { status: 'not-modified' };
  }
  const page = parseShared(PluginSharedListResultSchema, reply);
  return { status: 'fresh', data: page.data, etag: page.etag ?? null };
}

/** Validates a daemon-routed shared-plugin detail payload (`get`/`create`/`update`). */
export function parseRoutedSharedPluginDetail(
  value: unknown,
): SharedPluginDetail {
  return parseShared(PluginSharedSummarySchema, value);
}

/** Validates a daemon-routed `core.catalog.plugin.shared.publishToPublic` payload. */
export function parseRoutedSharedPluginPublicShare(
  value: unknown,
): SharedPluginPublicShareInfo {
  return parseShared(PluginSharedPublishToPublicResultSchema, value)
    .publicShare;
}
