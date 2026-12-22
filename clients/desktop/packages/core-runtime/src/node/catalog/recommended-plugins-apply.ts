import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS,
  CatalogRecommendedPluginsApplyResultSchema,
  CoreWorkspacePluginsUpdateParamsSchema,
  CoreWorkspacePluginsUpdateResultSchema,
  type CatalogPluginsCache,
  type CatalogRecommendedPluginsApplyResult,
  type CatalogRecommendedPluginItem,
  type CoreWorkspacePluginsUpdateParams,
} from '@canopy/protocol/canopy-core';
import { normalizeShareablePluginRef } from '@canopy/protocol/plugins';
import { CanopyOperationError } from '../../runtime/errors';
import { toCoreWorkspaceMetadataWireError } from '../workspace/metadata-wire-errors';
import type { createW5RecommendedPluginsPort } from '../w5/workspace-metadata/worktree-settings-module';
import {
  inspectRecommendedPluginsFromDataRoot,
  RecommendedPluginsNotFoundError,
  matchPortableRef,
  parseGitHubRepoString,
  readDaemonInstalledSkills,
  readDaemonPluginsCache,
  type PluginReadStorageOptions,
} from './plugin-read-storage';
import { installCheckedExternalPlugin } from './plugin-write-handlers';
import type {
  CoreCatalogPluginWriteHost,
  PluginWriteOriginatingCaller,
} from './plugin-write-host';
import {
  validateCatalogTextInput,
  validateMarketplaceRepoInput,
  type PluginDnsLookup,
} from './plugin-write-security';

interface RecommendedPluginPorts {
  readonly dataRoot: string;
  readonly reads: PluginReadStorageOptions;
  readonly workspace: ReturnType<typeof createW5RecommendedPluginsPort>;
  readonly plugins: Parameters<typeof installCheckedExternalPlugin>[0] &
    Pick<CoreCatalogPluginWriteHost, 'addMarketplace' | 'refreshMarketplaces'>;
  readonly dnsLookup?: PluginDnsLookup;
  readonly installSkills: (
    source: string,
    names: string[],
  ) => Promise<{ success: boolean; error?: string }>;
}

type Change = Extract<
  CoreWorkspacePluginsUpdateParams['change'],
  { kind: 'selectRecommended' }
>;

async function catalog({
  dataRoot,
  reads,
}: RecommendedPluginPorts): Promise<Parameters<typeof matchPortableRef>[1]> {
  const [skills, cache] = await Promise.all([
    readDaemonInstalledSkills(dataRoot, reads),
    readDaemonPluginsCache(dataRoot),
  ]);
  return {
    skills,
    marketplaces: cache.state === 'valid' ? cache.cache.marketplaces : [],
  };
}

const APPLY =
  CORE_CATALOG_PLUGIN_WRITE_INSTRUCTION_DEFINITIONS[
    'core.catalog.recommendedPlugins.apply'
  ];

/**
 * A project refusal on the apply's wire. Main reads a code-less `not_found`
 * or `failed_precondition` as a lease fence that may follow the effect, so a
 * definite refusal keeps the workspace code the apply declares (CAN-9911).
 */
function applyRefusal(error: unknown): unknown {
  const wire = toCoreWorkspaceMetadataWireError(
    APPLY,
    'core.workspace.plugins.update',
    error,
  );
  if (!(wire instanceof CanopyOperationError)) return wire;
  if (APPLY.error.safeParse(wire.payload).success) return wire;
  const { kind, message, retry } = wire.payload;
  return new CanopyOperationError({ kind, message, retry }, wire);
}

/** Stay inside the enclosing keyed write. Re-entering its queue would wait on ourselves. */
async function install(
  ports: RecommendedPluginPorts,
  spec: NonNullable<CatalogRecommendedPluginItem['installSpec']>,
  origin: PluginWriteOriginatingCaller,
): Promise<string | undefined> {
  let repo: string;
  let normalized: string | null;
  try {
    repo = validateMarketplaceRepoInput(spec.repo);
    normalized = parseGitHubRepoString(repo);
  } catch (error) {
    // The validator's messages name only the repository input.
    return error instanceof Error
      ? error.message
      : 'Invalid GitHub repository.';
  }
  if (!normalized) return 'Invalid GitHub repository.';
  if (spec.kind === 'skill') {
    const installed = await ports.installSkills(repo, [spec.skillName]);
    return installed.success
      ? undefined
      : (installed.error ?? 'Failed to install skill.');
  }

  const { plugins } = ports;
  const findMarketplace = async (): Promise<
    CatalogPluginsCache['marketplaces'][number] | undefined
  > => {
    const cache = await readDaemonPluginsCache(ports.dataRoot);
    return cache.state === 'valid'
      ? cache.cache.marketplaces.find(
          (row) => parseGitHubRepoString(row.sourceUrl) === normalized,
        )
      : undefined;
  };
  let marketplace = await findMarketplace();
  if (!marketplace) {
    const added = await plugins.addMarketplace({ repo });
    if (!added.success) return added.error ?? 'Failed to add marketplace.';
    const refreshed = await plugins.refreshMarketplaces({});
    if (!refreshed.success)
      return refreshed.error ?? 'Failed to refresh marketplaces.';
    marketplace = await findMarketplace();
    if (!marketplace)
      return `Marketplace ${repo} did not appear after registration.`;
  }
  const name = spec.pluginName.trim().toLowerCase();
  const marketplaceId = validateCatalogTextInput(
    marketplace.id,
    'marketplaceId',
  );
  let plugin = marketplace.plugins.find(
    (row) => row.name.trim().toLowerCase() === name,
  );
  if (!plugin) {
    // Recovery must bypass the normal provider update TTL.
    const refreshed = await plugins.refreshMarketplaces({
      providerUpdates: 'always',
    });
    if (!refreshed.success)
      return refreshed.error ?? 'Failed to refresh marketplaces.';
    const current = await findMarketplace();
    if (current?.id === marketplaceId)
      plugin = current.plugins.find(
        (row) => row.name.trim().toLowerCase() === name,
      );
  }
  if (!plugin) return `Plugin ${spec.pluginName} not found in ${repo}.`;
  // A plugin without a source URL is local to its marketplace.
  const listedUrl: unknown = Reflect.get(Object(plugin.externalSource), 'url');
  if (!listedUrl) return undefined;
  const pluginName = validateCatalogTextInput(plugin.name, 'pluginName');
  const sourceUrl = await plugins.readStoredPluginSource(
    marketplaceId,
    pluginName,
  );
  if (!sourceUrl) return 'Failed to install plugin.';
  const installed = await installCheckedExternalPlugin(
    plugins,
    {
      marketplaceId,
      pluginName,
      sourceUrl,
      remote: origin.kind === 'remoteDevice',
      origin,
    },
    ports.dnsLookup,
  );
  return installed.success
    ? undefined
    : (installed.error ?? 'Failed to install plugin.');
}

/** Resolve only the checked-out manifest's recommendations. Never take install targets from IPC. */
export function createRecommendedPluginsApply(
  ports: RecommendedPluginPorts,
): CoreCatalogPluginWriteHost['applyRecommendedPlugins'] {
  return async (request, context) => {
    const { workspaceId, worktreeId, repoId, origin } = request;
    const { idempotencyKey, pluginDefaultsPreimage, expectedCloudAccountId } =
      context.metadata;
    await ports.workspace
      .prepare(workspaceId, context)
      .catch((error: unknown) => {
        throw applyRefusal(error);
      });
    const scope = {
      workspaceId,
      worktreeId,
      ...(repoId !== undefined && { repoId }),
    };
    const inspection = await inspectRecommendedPluginsFromDataRoot(
      ports.dataRoot,
      scope,
      ports.reads,
    ).catch((error: unknown) => {
      if (!(error instanceof RecommendedPluginsNotFoundError)) throw error;
      throw new CanopyOperationError({
        kind: 'not_found',
        code: CORE_CATALOG_PLUGIN_WRITE_CODES.invalidRequest,
        message: error.message,
        retry: { kind: 'never' },
      });
    });
    const items = new Map(inspection.items.map((item) => [item.key, item]));
    const results: CatalogRecommendedPluginsApplyResult['results'] = [];
    const selected = new Set(request.selectedKeys);
    const clear = new Set(request.clearOptOutKeys);
    const selections: Change['selections'] = [];
    let inventory = await catalog(ports);
    for (const key of selected) {
      const item = items.get(key);
      if (!item) {
        results.push({
          key,
          status: 'skipped',
          message: 'Unknown recommendation.',
        });
        continue;
      }
      if (item.selectedByDefault) {
        results.push({ key, status: 'skipped', message: 'Already selected.' });
        clear.add(key);
        continue;
      }
      if (!item.installed) {
        if (!item.installSpec) {
          results.push({
            key,
            status: 'error',
            message: item.unavailableReason ?? 'Recommendation is unavailable.',
          });
          continue;
        }
        // A nested host may decline one install. Never hand back the entire
        // apply to main after an earlier item could already have committed.
        // A typed refusal's message is wire-safe; anything else stays generic.
        const error = await install(ports, item.installSpec, origin).catch(
          (cause: unknown) =>
            cause instanceof CanopyOperationError
              ? cause.payload.message
              : item.installSpec?.kind === 'skill'
                ? 'Failed to install skill.'
                : 'Failed to install plugin.',
        );
        if (error !== undefined) {
          results.push({ key, status: 'error', message: error });
          continue;
        }
        inventory = await catalog(ports);
      }
      const match = await matchPortableRef(
        normalizeShareablePluginRef(item.ref),
        inventory,
      );
      if (match.matchState !== 'matched') {
        results.push({
          key,
          status: 'error',
          message: 'Recommendation was not found after installation.',
        });
        continue;
      }
      selections.push(match.selection);
      clear.add(key);
      results.push({
        key,
        status: item.installed ? 'selected' : 'installed-and-selected',
        ...(!item.installed && { installedItem: match.selection }),
      });
    }
    const params = CoreWorkspacePluginsUpdateParamsSchema.parse({
      workspaceId,
      change: {
        kind: 'selectRecommended',
        selections,
        optOutKeys: request.optOutKeys.filter((key) => !selected.has(key)),
        clearOptOutKeys: [...clear],
      },
      _meta: { idempotencyKey, pluginDefaultsPreimage, expectedCloudAccountId },
    });
    try {
      // Retain the proven peer's grants and attribute its receipt to the
      // validated window or paired device. No authority comes from params.
      const saved = CoreWorkspacePluginsUpdateResultSchema.parse(
        await ports.workspace.update(params, {
          ...context,
          caller: {
            ...context.caller,
            principalId: origin.principalId,
            clientInstanceId: origin.clientInstanceId,
          },
        }),
      );
      return CatalogRecommendedPluginsApplyResultSchema.parse({
        ...scope,
        results,
        defaultPluginSelections: saved.defaultPluginSelections,
        recommendedPluginOptOutKeys: saved.recommendedPluginOptOutKeys,
      });
    } catch (error) {
      throw applyRefusal(error);
    }
  };
}
