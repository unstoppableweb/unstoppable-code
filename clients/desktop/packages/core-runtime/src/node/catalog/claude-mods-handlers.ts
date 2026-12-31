import {
  CORE_CATALOG_CLAUDE_MODS_CONFIG_DIR_MISMATCH_CODE,
  CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS,
  type CatalogClaudeModPluginDetailsTarget,
  type CatalogClaudeModPluginState,
  type CatalogClaudeModsChatContext,
  type CatalogClaudeModsGetParams,
  type CatalogClaudeModsState,
  type CatalogClaudeModsUpdateErrorCode,
  type CatalogClaudeModsUpdateParams,
  type CatalogClaudeModsUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  isClaudeModContentDigest,
  isClaudeModPluginId,
  type ClaudeModAdmission,
} from '@canopy/protocol/claude-mods/admission';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '../../runtime/types';
import { isStorageOutcomeUnknownError } from '../../storage';

/*
 * CAN-9911: `core.catalog.claudeMods.get` and `core.catalog.claudeMods.update`
 * over a host port. Core owns preferences (`claudeModAdmissions` and
 * `claudeModsDisabled`) and evaluates plugin admission state and content
 * digests across installed copies, catalog copies, auto-loaded plugins, and
 * session Mods.
 */

export type ClaudeModAuthority = 'ok' | 'absent' | 'unreadable';

export interface ClaudeModPreferencesSnapshot {
  readonly authority: ClaudeModAuthority;
  readonly claudeModAdmissions: readonly ClaudeModAdmission[];
  readonly claudeModsDisabled: boolean;
}

export interface ClaudeModPreferencesPatch {
  readonly claudeModAdmissions?: readonly ClaudeModAdmission[];
  readonly claudeModsDisabled?: boolean;
}

export interface ClaudeModCatalogPluginEntry {
  readonly name: string;
  readonly claudeFacetName?: string;
}

export interface ClaudeModCatalogMarketplaceEntry {
  readonly id: string;
  readonly name?: string;
  readonly claudeMarketplaceNames: readonly string[];
  readonly plugins: readonly ClaudeModCatalogPluginEntry[];
}

export type ClaudeModInstalledPathsLookup =
  | { readonly status: 'unreadable' }
  | {
      readonly status: 'ok';
      readonly found: boolean;
      readonly installPaths: readonly string[];
    };

export interface ClaudeModDiscoveredPlugin {
  readonly pluginId: string;
  readonly installPath: string | null;
}

export type ClaudeModHookInspection =
  | {
      readonly success: true;
      readonly hasMods: boolean;
    }
  | {
      readonly success: false;
    };

export interface CoreCatalogClaudeModsHost {
  readPreferences(): Promise<ClaudeModPreferencesSnapshot>;
  updatePreferences(
    updater: (
      latest: Pick<
        ClaudeModPreferencesSnapshot,
        'claudeModAdmissions' | 'claudeModsDisabled'
      >,
    ) => ClaudeModPreferencesPatch | null,
  ): Promise<void>;
  loadMarketplaces(): Promise<
    readonly ClaudeModCatalogMarketplaceEntry[] | null
  >;
  resolveChatScope(
    context: CatalogClaudeModsChatContext,
  ): Promise<readonly string[] | null>;
  resolveClaudeConfigDir(input: { readonly cwd?: string }): string;
  hashConfigDir(configDir: string): Promise<string>;
  registeredClaudePluginId(
    pluginId: string,
    marketplaces: readonly ClaudeModCatalogMarketplaceEntry[],
    claudeConfigDir: string,
  ): string;
  readClaudePluginInstallPathsById(
    claudeConfigDir: string,
    pluginId: string,
  ): ClaudeModInstalledPathsLookup;
  resolveCatalogPluginPath(
    marketplace: ClaudeModCatalogMarketplaceEntry,
    pluginName: string,
  ): Promise<string | null>;
  realpathSync(targetPath: string): string;
  listClaudeAutoLoadedPlugins(input: {
    readonly claudeConfigDir: string;
    readonly settingSources: readonly ('user' | 'project')[];
    readonly projectPaths: readonly string[];
  }): readonly ClaudeModDiscoveredPlugin[];
  listClaudeSessionMods(
    claudeConfigDir: string,
  ): readonly ClaudeModDiscoveredPlugin[];
  inspectClaudePluginHooks(installPath: string): ClaudeModHookInspection;
  computeClaudePluginContentDigest(installPath: string): string | null;
  now?: () => string;
  logWarn?: (message: string) => void;
}

interface ClaudeModCatalogPluginRef {
  readonly marketplace: ClaudeModCatalogMarketplaceEntry;
  readonly plugin: ClaudeModCatalogPluginEntry;
}

interface ClaudeModCatalogLookup {
  readonly pluginId: string;
  readonly plugins: readonly ClaudeModCatalogPluginRef[];
  readonly details?: CatalogClaudeModPluginDetailsTarget;
}

type ClaudeModDigestErrorCode =
  | 'plugin-not-found'
  | 'plugin-ambiguous'
  | 'not-a-mod'
  | 'plugin-unreadable';

type ClaudeModDigestResolution =
  | {
      readonly success: true;
      readonly pluginId: string;
      readonly contentDigest: string;
      readonly details?: CatalogClaudeModPluginDetailsTarget;
    }
  | {
      readonly success: false;
      readonly code: ClaudeModDigestErrorCode;
      readonly pluginId: string;
      readonly details?: CatalogClaudeModPluginDetailsTarget;
    };

interface ClaudeModServiceRequest {
  readonly context?: CatalogClaudeModsChatContext;
  readonly claudeConfigDirHash?: string;
  projectPathsPromise?: Promise<readonly string[] | null>;
  marketplacesPromise?: Promise<
    readonly ClaudeModCatalogMarketplaceEntry[] | null
  >;
  verifiedConfigDir?: string;
}

const CATALOG_DETAILS_PART_PATTERN = /^[^\s\\]{1,200}$/;
const AUTHORITY_WARNING =
  'Claude Mod preferences are unreadable; no admissions are active.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function mapSaveErrorCode(error: unknown): CatalogClaudeModsUpdateErrorCode {
  return isStorageOutcomeUnknownError(error) ||
    hasErrorCode(error, 'PREFERENCES_GENERATION_UNKNOWN')
    ? 'save-outcome-unknown'
    : 'save-failed';
}

function configDirMismatchError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: CORE_CATALOG_CLAUDE_MODS_CONFIG_DIR_MISMATCH_CODE,
    message:
      'The background service is configured with a different Claude config directory.',
    retry: { kind: 'never' },
  });
}

function catalogPluginDetails(
  marketplace: ClaudeModCatalogMarketplaceEntry,
  plugin: ClaudeModCatalogPluginEntry,
): CatalogClaudeModPluginDetailsTarget | undefined {
  return CATALOG_DETAILS_PART_PATTERN.test(marketplace.id) &&
    CATALOG_DETAILS_PART_PATTERN.test(plugin.name)
    ? { marketplaceId: marketplace.id, pluginName: plugin.name }
    : undefined;
}

function lookupClaudeModCatalogPlugin(
  pluginId: string,
  marketplaces: readonly ClaudeModCatalogMarketplaceEntry[],
): ClaudeModCatalogLookup {
  const separator = pluginId.indexOf('@');
  if (separator < 0) return { pluginId, plugins: [] };
  const pluginName = pluginId.slice(0, separator);
  const marketplaceId = pluginId.slice(separator + 1);
  const byId = marketplaces.find((entry) => entry.id === marketplaceId);
  // A launch names a native install by the marketplace's registered name.
  const marketplace =
    byId ??
    marketplaces.find((entry) =>
      entry.claudeMarketplaceNames.includes(marketplaceId),
    );
  if (!marketplace) return { pluginId, plugins: [] };

  const facetPlugins = marketplace.plugins.filter(
    (plugin) => plugin.claudeFacetName === pluginName,
  );
  const firstFacetPlugin = facetPlugins[0];
  if (firstFacetPlugin) {
    const details = catalogPluginDetails(marketplace, firstFacetPlugin);
    return {
      pluginId,
      // Catalog copies launch under the catalog id, never a registered name.
      plugins: byId
        ? facetPlugins.map((plugin) => ({ marketplace, plugin }))
        : [],
      ...(details ? { details } : {}),
    };
  }

  const catalogPlugin = marketplace.plugins.find(
    (plugin) => plugin.name === pluginName,
  );
  if (!catalogPlugin) return { pluginId, plugins: [] };
  const claudeFacetName = catalogPlugin.claudeFacetName;
  const normalizedPluginId = claudeFacetName
    ? `${claudeFacetName}@${marketplaceId}`
    : pluginId;
  const normalizedPlugins = claudeFacetName
    ? marketplace.plugins
        .filter((plugin) => plugin.claudeFacetName === claudeFacetName)
        .map((plugin) => ({ marketplace, plugin }))
    : [];
  const details = catalogPluginDetails(marketplace, catalogPlugin);
  return {
    pluginId: normalizedPluginId,
    plugins: normalizedPlugins,
    ...(details ? { details } : {}),
  };
}

function failedDigestResolution(
  code: ClaudeModDigestErrorCode,
  pluginId: string,
  details?: CatalogClaudeModPluginDetailsTarget,
): ClaudeModDigestResolution {
  return {
    success: false,
    code,
    pluginId,
    ...(details ? { details } : {}),
  };
}

export interface CoreCatalogClaudeModsHandlers {
  readonly queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS
  >;
  readonly instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS
  >;
}

export function createCoreCatalogClaudeModsHandlers(
  host: CoreCatalogClaudeModsHost,
): CoreCatalogClaudeModsHandlers {
  const now = host.now ?? ((): string => new Date().toISOString());

  const resolveProjectPaths = (
    request: ClaudeModServiceRequest,
  ): Promise<readonly string[] | null> => {
    if (!request.context) return Promise.resolve([]);
    request.projectPathsPromise ??= host
      .resolveChatScope(request.context)
      .catch(() => null);
    return request.projectPathsPromise;
  };

  const resolveMarketplaces = (
    request: ClaudeModServiceRequest,
  ): Promise<readonly ClaudeModCatalogMarketplaceEntry[] | null> => {
    request.marketplacesPromise ??= host.loadMarketplaces().catch(() => null);
    return request.marketplacesPromise;
  };

  const verifyConfigDir = async (
    request: ClaudeModServiceRequest,
    projectPaths: readonly string[],
  ): Promise<string> => {
    if (request.verifiedConfigDir !== undefined) {
      return request.verifiedConfigDir;
    }
    const configDir = host.resolveClaudeConfigDir({
      ...(projectPaths[0] !== undefined ? { cwd: projectPaths[0] } : {}),
    });
    if (request.claudeConfigDirHash !== undefined) {
      const actualHash = await host.hashConfigDir(configDir);
      if (actualHash !== request.claudeConfigDirHash) {
        throw configDirMismatchError();
      }
    }
    request.verifiedConfigDir = configDir;
    return configDir;
  };

  const resolveCurrentPluginDigest = async (
    pluginId: string,
    request: ClaudeModServiceRequest,
    normalizeCatalogName: boolean,
  ): Promise<ClaudeModDigestResolution> => {
    const projectPaths = await resolveProjectPaths(request);
    if (projectPaths === null) {
      return failedDigestResolution('plugin-not-found', pluginId);
    }

    const marketplaces = await resolveMarketplaces(request);
    if (!marketplaces) {
      return failedDigestResolution('plugin-unreadable', pluginId);
    }

    const catalogLookup = lookupClaudeModCatalogPlugin(pluginId, marketplaces);
    const normalizedPluginId = normalizeCatalogName
      ? catalogLookup.pluginId
      : pluginId;
    if (!isClaudeModPluginId(normalizedPluginId)) {
      return failedDigestResolution(
        'plugin-not-found',
        pluginId,
        catalogLookup.details,
      );
    }

    const claudeConfigDir = await verifyConfigDir(request, projectPaths);
    const resolvedPluginId = host.registeredClaudePluginId(
      normalizedPluginId,
      marketplaces,
      claudeConfigDir,
    );
    const catalogPlugins =
      catalogLookup.pluginId === resolvedPluginId ? catalogLookup.plugins : [];
    const details = catalogLookup.details;
    const unreadable = (): ClaudeModDigestResolution =>
      failedDigestResolution('plugin-unreadable', resolvedPluginId, details);

    const lookup = host.readClaudePluginInstallPathsById(
      claudeConfigDir,
      resolvedPluginId,
    );
    if (lookup.status === 'unreadable') return unreadable();
    if (lookup.found && lookup.installPaths.length === 0) return unreadable();

    const installPaths = new Set<string>();
    const addInstallPath = (installPath: string): boolean => {
      try {
        installPaths.add(host.realpathSync(installPath));
        return true;
      } catch {
        return false;
      }
    };
    for (const installPath of lookup.installPaths) {
      if (!addInstallPath(installPath)) return unreadable();
    }

    try {
      for (const { marketplace, plugin } of catalogPlugins) {
        const installPath = await host.resolveCatalogPluginPath(
          marketplace,
          plugin.name,
        );
        if (installPath !== null && !addInstallPath(installPath)) {
          return unreadable();
        }
      }
    } catch {
      return unreadable();
    }

    const settingSources: readonly ('user' | 'project')[] = request.context
      ? ['user', 'project']
      : ['user'];
    try {
      for (const plugin of host.listClaudeAutoLoadedPlugins({
        claudeConfigDir,
        settingSources,
        projectPaths,
      })) {
        if (plugin.pluginId !== resolvedPluginId) continue;
        if (
          plugin.installPath === null ||
          !addInstallPath(plugin.installPath)
        ) {
          return unreadable();
        }
      }
      const sessionMods = resolvedPluginId.endsWith('@claude-session')
        ? host.listClaudeSessionMods(claudeConfigDir)
        : [];
      for (const mod of sessionMods) {
        if (mod.pluginId !== resolvedPluginId) continue;
        if (mod.installPath === null || !addInstallPath(mod.installPath)) {
          return unreadable();
        }
      }
    } catch {
      return unreadable();
    }

    if (installPaths.size === 0) {
      return failedDigestResolution(
        'plugin-not-found',
        resolvedPluginId,
        details,
      );
    }

    const digests = new Set<string>();
    let modFound = false;
    for (const installPath of installPaths) {
      const inspection = host.inspectClaudePluginHooks(installPath);
      if (!inspection.success) return unreadable();
      modFound ||= inspection.hasMods;
      const digest = host.computeClaudePluginContentDigest(installPath);
      if (!digest) return unreadable();
      digests.add(digest);
    }
    if (digests.size > 1) {
      return failedDigestResolution(
        'plugin-ambiguous',
        resolvedPluginId,
        details,
      );
    }
    if (!modFound) {
      return failedDigestResolution('not-a-mod', resolvedPluginId, details);
    }
    const contentDigest = digests.values().next().value;
    return typeof contentDigest === 'string'
      ? {
          success: true,
          pluginId: resolvedPluginId,
          contentDigest,
          ...(details ? { details } : {}),
        }
      : unreadable();
  };

  const readPluginState = async (
    pluginId: string,
    authority: ClaudeModAuthority,
    admissions: readonly ClaudeModAdmission[],
    request: ClaudeModServiceRequest,
  ): Promise<CatalogClaudeModPluginState> => {
    const projectPaths = await resolveProjectPaths(request);
    if (projectPaths === null) return { pluginId, status: 'unavailable' };

    if (authority === 'unreadable') {
      const marketplaces = await resolveMarketplaces(request);
      if (!marketplaces) return { pluginId, status: 'unavailable' };
      const catalogLookup = lookupClaudeModCatalogPlugin(
        pluginId,
        marketplaces,
      );
      const resolvedPluginId = isClaudeModPluginId(catalogLookup.pluginId)
        ? catalogLookup.pluginId
        : pluginId;
      return {
        pluginId: resolvedPluginId,
        status: 'unavailable',
        ...(catalogLookup.details ? { details: catalogLookup.details } : {}),
      };
    }

    const current = await resolveCurrentPluginDigest(pluginId, request, true);
    if (!current.success) {
      return {
        pluginId: current.pluginId,
        status: 'unavailable',
        ...(current.details ? { details: current.details } : {}),
      };
    }

    const matchingAdmissions = admissions.filter(
      (entry) => entry.pluginId === current.pluginId,
    );
    const admission =
      matchingAdmissions.length === 1 ? matchingAdmissions[0] : undefined;
    if (!admission) {
      return {
        pluginId: current.pluginId,
        status: 'not-allowed',
        contentDigest: current.contentDigest,
        ...(current.details ? { details: current.details } : {}),
      };
    }
    return {
      pluginId: current.pluginId,
      status:
        admission.contentDigest === current.contentDigest
          ? 'allowed'
          : 'changed',
      contentDigest: current.contentDigest,
      ...(current.details ? { details: current.details } : {}),
    };
  };

  const getState = async (
    admissionEnabled: boolean,
    pluginId: string | undefined,
    request: ClaudeModServiceRequest,
  ): Promise<CatalogClaudeModsState> => {
    const preferenceRead = await host.readPreferences();
    const authorityUnreadable = preferenceRead.authority === 'unreadable';
    if (authorityUnreadable) host.logWarn?.(AUTHORITY_WARNING);

    const state: CatalogClaudeModsState = {
      enabled: admissionEnabled,
      modsDisabled: !authorityUnreadable && preferenceRead.claudeModsDisabled,
      authorityUnreadable,
    };
    if (!admissionEnabled || pluginId === undefined) return state;

    if (!isClaudeModPluginId(pluginId)) {
      return {
        ...state,
        plugin: { pluginId, status: 'unavailable' },
      };
    }

    const projectPaths = await resolveProjectPaths(request);
    if (projectPaths === null) {
      return {
        ...state,
        plugin: { pluginId, status: 'unavailable' },
      };
    }

    return {
      ...state,
      plugin: await readPluginState(
        pluginId,
        preferenceRead.authority,
        authorityUnreadable ? [] : preferenceRead.claudeModAdmissions,
        request,
      ),
    };
  };

  const readableAuthority = async (): Promise<boolean> => {
    const read = await host.readPreferences();
    if (read.authority === 'unreadable') {
      host.logWarn?.(AUTHORITY_WARNING);
      return false;
    }
    return true;
  };

  return {
    queries: {
      'core.catalog.claudeMods.get': async (
        params: CatalogClaudeModsGetParams,
      ): Promise<CatalogClaudeModsState> => {
        const request: ClaudeModServiceRequest = {
          ...(params.context !== undefined ? { context: params.context } : {}),
          ...(params.claudeConfigDirHash !== undefined
            ? { claudeConfigDirHash: params.claudeConfigDirHash }
            : {}),
        };
        return getState(params.admissionEnabled, params.pluginId, request);
      },
    },
    instructions: {
      'core.catalog.claudeMods.update': async (
        params: CatalogClaudeModsUpdateParams,
      ): Promise<CatalogClaudeModsUpdateResult> => {
        if (!params.admissionEnabled) {
          return { ok: false, code: 'flag-off' };
        }
        const { update } = params;
        if (
          update.action === 'allow' &&
          (!isClaudeModPluginId(update.pluginId) ||
            !isClaudeModContentDigest(update.contentDigest))
        ) {
          return { ok: false, code: 'invalid-input' };
        }
        if (
          update.action === 'disallow' &&
          !isClaudeModPluginId(update.pluginId)
        ) {
          return { ok: false, code: 'invalid-input' };
        }

        const request: ClaudeModServiceRequest = {
          ...(update.action !== 'set-mods-disabled' &&
          update.context !== undefined
            ? { context: update.context }
            : {}),
          // Only `allow` reads a plugin digest from the Claude config dir;
          // `disallow` and `set-mods-disabled` must never be blocked by
          // config-dir drift so revoking consent always succeeds.
          ...(update.action === 'allow' &&
          params.claudeConfigDirHash !== undefined
            ? { claudeConfigDirHash: params.claudeConfigDirHash }
            : {}),
        };

        if (update.action === 'allow') {
          let projectPaths: readonly string[] = [];
          if (update.context !== undefined) {
            const resolvedPaths = await resolveProjectPaths(request);
            if (resolvedPaths === null) {
              return { ok: false, code: 'plugin-not-found' };
            }
            projectPaths = resolvedPaths;
          }
          // Verify config directory match before admitting a Mod so a mismatch
          // is always a clean pre-effect refusal. Revocations (`disallow`) and
          // kill-switch toggles skip both scope and config-dir gates so
          // revoking consent is never blocked.
          if (params.claudeConfigDirHash !== undefined) {
            await verifyConfigDir(request, projectPaths);
          }
          if (!(await readableAuthority())) {
            return { ok: false, code: 'authority-unreadable' };
          }
          const current = await resolveCurrentPluginDigest(
            update.pluginId,
            request,
            update.context !== undefined,
          );
          if (!current.success) {
            return { ok: false, code: current.code };
          }
          if (current.contentDigest !== update.contentDigest) {
            return { ok: false, code: 'digest-changed' };
          }
          const admission: ClaudeModAdmission = {
            pluginId: current.pluginId,
            contentDigest: current.contentDigest,
            admittedAt: now(),
          };
          try {
            await host.updatePreferences((latest) => ({
              claudeModAdmissions: [
                ...latest.claudeModAdmissions.filter(
                  (entry) => entry.pluginId !== admission.pluginId,
                ),
                admission,
              ],
            }));
          } catch (error) {
            return { ok: false, code: mapSaveErrorCode(error) };
          }
          try {
            return {
              ok: true,
              state: await getState(true, update.pluginId, request),
            };
          } catch {
            return {
              ok: true,
              state: {
                enabled: true,
                modsDisabled: false,
                authorityUnreadable: true,
                plugin: { pluginId: current.pluginId, status: 'unavailable' },
              },
            };
          }
        }

        if (update.action === 'disallow') {
          if (!(await readableAuthority())) {
            return { ok: false, code: 'authority-unreadable' };
          }
          try {
            await host.updatePreferences((latest) => ({
              claudeModAdmissions: latest.claudeModAdmissions.filter(
                (entry) => entry.pluginId !== update.pluginId,
              ),
            }));
          } catch (error) {
            return { ok: false, code: mapSaveErrorCode(error) };
          }
          // Admission removal is already durable; post-commit state lookup is
          // best-effort so a host inspection error never turns a saved
          // revocation into a failed instruction.
          try {
            return {
              ok: true,
              state: await getState(true, update.pluginId, request),
            };
          } catch {
            return {
              ok: true,
              state: {
                enabled: true,
                modsDisabled: false,
                authorityUnreadable: true,
                plugin: { pluginId: update.pluginId, status: 'unavailable' },
              },
            };
          }
        }

        if (!(await readableAuthority())) {
          return { ok: false, code: 'authority-unreadable' };
        }
        try {
          await host.updatePreferences(() => ({
            claudeModsDisabled: update.modsDisabled,
          }));
        } catch (error) {
          return { ok: false, code: mapSaveErrorCode(error) };
        }
        try {
          return {
            ok: true,
            state: await getState(true, undefined, request),
          };
        } catch {
          return {
            ok: true,
            state: {
              enabled: true,
              modsDisabled: update.modsDisabled,
              authorityUnreadable: true,
            },
          };
        }
      },
    },
  };
}

export function createCoreCatalogClaudeModsModule(
  host: CoreCatalogClaudeModsHost,
): RuntimeModule {
  const handlers = createCoreCatalogClaudeModsHandlers(host);
  return defineRuntimeModule({
    name: 'core.catalog.claudeMods',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS,
      instructions: CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
}
