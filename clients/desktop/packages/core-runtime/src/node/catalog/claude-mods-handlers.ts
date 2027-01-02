import {
  CORE_CATALOG_CLAUDE_MODS_CONFIG_DIR_MISMATCH_CODE,
  CORE_CATALOG_CLAUDE_MODS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CLAUDE_MODS_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CatalogClaudeModPluginDetailsTarget,
  type CatalogClaudeModPluginState,
  type CatalogClaudeModsChatContext,
  type CatalogClaudeModsGetParams,
  type CatalogClaudeModsState,
  type CatalogClaudeModsUpdateErrorCode,
  type CatalogClaudeModsUpdateParams,
  type CatalogClaudeModsUpdateResult,
  type CatalogClaudeAgentSettingsAgreeParams,
  type CatalogClaudeAgentSettingsAgreeResult,
  type CatalogClaudeAgentSettingsCheckCodexParams,
  type CatalogClaudeAgentSettingsCheckCodexResult,
  type CatalogClaudeAgentSettingsCheckParams,
  type CatalogClaudeAgentSettingsCheckResult,
  type CatalogClaudeAgentSettingsEndParams,
  type CatalogClaudeAgentSettingsEndedParams,
  type CatalogClaudeAgentSettingsEndedResult,
  type CatalogClaudeAgentSettingsGetParams,
  type CatalogClaudeAgentSettingsNoteParams,
  type CatalogClaudeAgentSettingsGetResult,
  type CatalogClaudeProjectServers,
  type CatalogClaudeProjectServersAnswerParams,
  type CatalogClaudeProjectServersAnswerResult,
  type CatalogClaudeProjectServersGetParams,
  type CatalogClaudeProjectServersGetResult,
} from '@canopy/protocol/canopy-core';
import type { ClaudeModSurfaceCommandArgs } from '@canopy/protocol/extension-ui';
import { AGENT_SETTINGS_FILES_MAX } from '@canopy/protocol/claude-mods';
import {
  isClaudeModContentDigest,
  isClaudeModPluginId,
  type ClaudeModAdmission,
  type ClaudeProjectServerAdmission,
  type ClaudeProjectServerRefusal,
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
import type {
  AgentSettingsChange,
  WithheldAgentSettings,
} from '../agent/agent-settings';

export interface ClaudeModsAgentSettingsHost {
  readonly changes: (folder: string) => Promise<{
    readonly changes: readonly AgentSettingsChange[];
    readonly unsearched: boolean;
  } | null>;
  readonly agree: (
    folder: string,
    shown: readonly Pick<AgentSettingsChange, 'path' | 'fingerprint'>[],
  ) => Promise<boolean>;
  readonly check: (
    folder: string,
    reach: CatalogClaudeAgentSettingsCheckParams['reach'],
  ) => Promise<{
    readonly isWatched: boolean;
    readonly withheld: WithheldAgentSettings | null;
  }>;
  readonly checkCodex: (
    folder: string,
    asking: CatalogClaudeAgentSettingsCheckCodexParams['asking'],
  ) => Promise<CatalogClaudeAgentSettingsCheckCodexResult>;
  readonly waitingMessage: (
    context: CatalogClaudeModsChatContext,
  ) => string | undefined;
  readonly note: (
    writes: Omit<CatalogClaudeAgentSettingsNoteParams, '_meta'>,
  ) => Promise<unknown>;
  readonly end: (
    noteId: string,
    commands: CatalogClaudeAgentSettingsEndParams['commands'],
  ) => Promise<void>;
  readonly ended: (
    after: CatalogClaudeAgentSettingsEndedParams['after'],
    signal: AbortSignal,
  ) => Promise<CatalogClaudeAgentSettingsEndedResult>;
}

export type ClaudeModAuthority = 'ok' | 'absent' | 'unreadable';

export interface ClaudeModPreferencesSnapshot {
  readonly authority: ClaudeModAuthority;
  readonly claudeModAdmissions: readonly ClaudeModAdmission[];
  readonly claudeModsDisabled: boolean;
  readonly claudeProjectServerAdmissions: readonly ClaudeProjectServerAdmission[];
  readonly claudeProjectServerRefusals: readonly ClaudeProjectServerRefusal[];
}

export type ClaudeModPreferencesPatch = Partial<
  Omit<ClaudeModPreferencesSnapshot, 'authority'>
>;

export type ClaudeProjectServersFound = Omit<
  CatalogClaudeProjectServers,
  'project' | 'available' | 'answer'
>;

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
  readonly runSurfaceCommand?: (
    args: ClaudeModSurfaceCommandArgs,
  ) => Promise<void>;
  readPreferences(): Promise<ClaudeModPreferencesSnapshot>;
  updatePreferences(
    updater: (
      latest: Omit<ClaudeModPreferencesSnapshot, 'authority'>,
    ) => ClaudeModPreferencesPatch | null,
  ): Promise<void>;
  loadMarketplaces(): Promise<
    readonly ClaudeModCatalogMarketplaceEntry[] | null
  >;
  resolveChatScope(
    context: CatalogClaudeModsChatContext,
  ): Promise<readonly string[] | null>;
  findProjectServers(
    folder: string,
    rules: {
      readonly admissions: readonly ClaudeModAdmission[];
      readonly modsDisabled: boolean;
    },
  ): Promise<readonly ClaudeProjectServersFound[]>;
  mayAskForProjectServers(context: CatalogClaudeModsChatContext): boolean;
  readonly agentSettings?: ClaudeModsAgentSettingsHost;
  projectNameOf(
    context: CatalogClaudeModsChatContext,
  ): Promise<string | undefined>;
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
  readMarketplaceEntryHooks(
    claudeConfigDir: string,
    pluginId: string,
  ): Promise<unknown>;
  inspectClaudePluginHooks(
    installPath: string,
    entryHooks: unknown,
  ): ClaudeModHookInspection;
  computeClaudePluginContentDigest(
    installPath: string,
    entryHooks: unknown,
  ): string | null;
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

type StoredServerAnswer = Pick<
  ClaudeProjectServerAdmission,
  'pluginId' | 'folder' | 'contentDigest'
>;

const storedServerAnswers = ({
  claudeProjectServerAdmissions,
  claudeProjectServerRefusals,
}: ClaudeModPreferencesSnapshot): StoredServerAnswer[] => [
  ...claudeProjectServerAdmissions,
  ...claudeProjectServerRefusals,
];

function answerTo(
  shown: StoredServerAnswer,
  read: ClaudeModPreferencesSnapshot,
): CatalogClaudeProjectServers['answer'] {
  const isSamePlace = (each: StoredServerAnswer): boolean =>
    each.pluginId === shown.pluginId && each.folder === shown.folder;
  const isSame = (each: StoredServerAnswer): boolean =>
    isSamePlace(each) && each.contentDigest === shown.contentDigest;
  if (read.claudeProjectServerRefusals.some(isSame)) return 'refused';
  if (read.claudeProjectServerAdmissions.some(isSame)) return 'allowed';
  return storedServerAnswers(read).some(isSamePlace) ? 'changed' : 'none';
}

function storedProjectServers(
  read: ClaudeModPreferencesSnapshot,
  found: readonly ClaudeProjectServersFound[],
): CatalogClaudeProjectServers[] {
  return storedServerAnswers(read).map(
    ({ pluginId, folder, contentDigest }): CatalogClaudeProjectServers => {
      const now = found.find(
        (each) => each.pluginId === pluginId && each.folder === folder,
      );
      const shown = now ?? {
        pluginId,
        folder,
        contentDigest,
        servers: [],
        runsHooks: false,
      };
      return {
        ...shown,
        available: now !== undefined,
        answer: answerTo(shown, read),
      };
    },
  );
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

    const entryHooks = await host.readMarketplaceEntryHooks(
      claudeConfigDir,
      resolvedPluginId,
    );
    const digests = new Set<string>();
    let modFound = false;
    for (const installPath of installPaths) {
      const inspection = host.inspectClaudePluginHooks(installPath, entryHooks);
      if (!inspection.success) return unreadable();
      modFound ||= inspection.hasMods;
      const digest = host.computeClaudePluginContentDigest(
        installPath,
        entryHooks,
      );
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

  const projectServersIn = async (
    folder: string,
    { claudeModAdmissions, claudeModsDisabled }: ClaudeModPreferencesSnapshot,
  ): Promise<readonly ClaudeProjectServersFound[]> =>
    host.findProjectServers(folder, {
      admissions: claudeModAdmissions,
      modsDisabled: claudeModsDisabled,
    });

  const chatFolder = async (
    context: CatalogClaudeModsChatContext,
  ): Promise<string | undefined> =>
    host.mayAskForProjectServers(context)
      ? (await resolveProjectPaths({ context }))?.[0]
      : undefined;

  const getProjectServers = async ({
    admissionEnabled,
    context,
  }: CatalogClaudeProjectServersGetParams): Promise<CatalogClaudeProjectServersGetResult> => {
    const read = await host.readPreferences();
    if (!admissionEnabled || read.authority === 'unreadable')
      return { projectServers: [] };
    if (context === undefined) {
      const folders = [
        ...new Set(storedServerAnswers(read).map(({ folder }) => folder)),
      ];
      const found = await Promise.all(
        folders.map((folder) => projectServersIn(folder, read).catch(() => [])),
      );
      return { projectServers: storedProjectServers(read, found.flat()) };
    }
    const folder = await chatFolder(context);
    if (folder === undefined) return { projectServers: [] };
    const project = await host.projectNameOf(context);
    return {
      projectServers: (await projectServersIn(folder, read)).map((each) => ({
        ...each,
        ...(project !== undefined && { project }),
        available: true,
        answer: answerTo(each, read),
      })),
    };
  };

  const answerProjectServers = async ({
    admissionEnabled,
    pluginId,
    contentDigest,
    allowed,
    where,
  }: CatalogClaudeProjectServersAnswerParams): Promise<CatalogClaudeProjectServersAnswerResult> => {
    if (!admissionEnabled) return { ok: false, code: 'flag-off' };
    if (
      !isClaudeModPluginId(pluginId) ||
      !isClaudeModContentDigest(contentDigest)
    )
      return { ok: false, code: 'invalid-input' };
    if (!(await readableAuthority()))
      return { ok: false, code: 'authority-unreadable' };
    const read = await host.readPreferences();
    const isStored =
      'folder' in where &&
      storedServerAnswers(read).some(
        (each) => each.pluginId === pluginId && each.folder === where.folder,
      );
    const start =
      'context' in where
        ? await chatFolder(where.context)
        : isStored
          ? where.folder
          : undefined;
    if (start === undefined) return { ok: false, code: 'plugin-not-found' };
    let folder = start;
    if (allowed || 'context' in where) {
      const shown = (await projectServersIn(start, read)).find(
        (each) => each.pluginId === pluginId,
      );
      if (!shown || (isStored && shown.folder !== start))
        return { ok: false, code: 'plugin-not-found' };
      if (shown.contentDigest !== contentDigest)
        return { ok: false, code: 'digest-changed' };
      folder = shown.folder;
    }
    const isOther = (each: StoredServerAnswer): boolean =>
      each.pluginId !== pluginId || each.folder !== folder;
    const answer = { pluginId, folder, contentDigest };
    try {
      await host.updatePreferences((latest) => ({
        claudeProjectServerAdmissions: [
          ...latest.claudeProjectServerAdmissions.filter(isOther),
          ...(allowed ? [{ ...answer, admittedAt: now() }] : []),
        ],
        claudeProjectServerRefusals: [
          ...latest.claudeProjectServerRefusals.filter(isOther),
          ...(allowed ? [] : [{ ...answer, refusedAt: now() }]),
        ],
      }));
    } catch (error) {
      return { ok: false, code: mapSaveErrorCode(error) };
    }
    return { ok: true };
  };

  const settingsFolder = async (
    context: CatalogClaudeModsChatContext,
  ): Promise<string | undefined> =>
    host.agentSettings && (await resolveProjectPaths({ context }))?.[0];

  const getAgentSettings = async ({
    context,
  }: CatalogClaudeAgentSettingsGetParams): Promise<CatalogClaudeAgentSettingsGetResult> => {
    const folder = await settingsFolder(context);
    const found =
      folder === undefined
        ? null
        : ((await host.agentSettings?.changes(folder)) ?? null);
    if (!found) return { agentSettings: null };
    const project = await host.projectNameOf(context);
    const waitingMessageId = host.agentSettings?.waitingMessage(context);
    return {
      agentSettings: {
        files: found.changes
          .slice(0, AGENT_SETTINGS_FILES_MAX)
          .map(({ path, fingerprint, kind }) => ({ path, fingerprint, kind })),
        unsearched: found.unsearched,
        ...(project !== undefined && { project }),
        ...(waitingMessageId !== undefined && { waitingMessageId }),
      },
    };
  };

  const agreeToAgentSettings = async ({
    context,
    files,
  }: CatalogClaudeAgentSettingsAgreeParams): Promise<CatalogClaudeAgentSettingsAgreeResult> => {
    const folder = await settingsFolder(context);
    if (folder === undefined || !host.agentSettings)
      return { ok: false, code: 'plugin-not-found' };
    try {
      return (await host.agentSettings.agree(folder, files))
        ? { ok: true }
        : { ok: false, code: 'digest-changed' };
    } catch {
      return { ok: false, code: 'save-failed' };
    }
  };

  const agentSettingsForApp = ({
    interfaceKind,
  }: CanopyCallerDescriptor): ClaudeModsAgentSettingsHost => {
    if (interfaceKind !== 'desktop')
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only the desktop app can ask for this.',
        retry: { kind: 'never' },
      });
    if (!host.agentSettings)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'This service keeps no notes on agent settings.',
        retry: { kind: 'never' },
      });
    return host.agentSettings;
  };

  return {
    queries: {
      'core.catalog.claudeMods.agentSettings.get': getAgentSettings,
      'core.catalog.claudeMods.agentSettings.check': async (
        { folder, reach }: CatalogClaudeAgentSettingsCheckParams,
        { caller },
      ): Promise<CatalogClaudeAgentSettingsCheckResult> => {
        const { isWatched, withheld } = await agentSettingsForApp(caller).check(
          folder,
          reach,
        );
        return {
          isWatched,
          withheld: withheld && {
            files: withheld.changes
              .slice(0, AGENT_SETTINGS_FILES_MAX)
              .map(({ repository, name, path, fingerprint, kind }) => ({
                repository,
                name,
                path,
                fingerprint,
                kind,
              })),
            unsearched: withheld.unsearched,
            rules: {
              deny: [...withheld.rules.deny],
              ask: [...withheld.rules.ask],
            },
          },
        };
      },
      'core.catalog.claudeMods.agentSettings.checkCodex': async (
        { folder, asking }: CatalogClaudeAgentSettingsCheckCodexParams,
        { caller },
      ): Promise<CatalogClaudeAgentSettingsCheckCodexResult> =>
        agentSettingsForApp(caller).checkCodex(folder, asking),
      'core.catalog.claudeMods.agentSettings.ended': (
        { after }: CatalogClaudeAgentSettingsEndedParams,
        { caller, signal },
      ): Promise<CatalogClaudeAgentSettingsEndedResult> =>
        agentSettingsForApp(caller).ended(after, signal),
      'core.catalog.claudeMods.projectServers.get': getProjectServers,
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
      'core.catalog.claudeMods.projectServers.answer': answerProjectServers,
      'core.catalog.claudeMods.agentSettings.note': async (
        {
          noteId,
          folder,
          pid,
          contained,
        }: CatalogClaudeAgentSettingsNoteParams,
        { caller },
      ): Promise<Record<string, never>> => {
        const { note } = agentSettingsForApp(caller);
        await note({ noteId, folder, pid, contained });
        return {};
      },
      'core.catalog.claudeMods.agentSettings.end': async (
        { noteId, commands }: CatalogClaudeAgentSettingsEndParams,
        { caller },
      ): Promise<Record<string, never>> => {
        await agentSettingsForApp(caller).end(noteId, commands);
        return {};
      },
      'core.catalog.claudeMods.agentSettings.agree': async (
        params: CatalogClaudeAgentSettingsAgreeParams,
        context,
      ): Promise<CatalogClaudeAgentSettingsAgreeResult> => {
        if (context.caller.interfaceKind !== 'desktop')
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Only a person in the desktop app can agree to this.',
            retry: { kind: 'never' },
          });
        return agreeToAgentSettings(params);
      },
      'core.catalog.claudeMods.surfaceCommand': async (
        { projectId, worktreeId, chatId, command },
        context,
      ) => {
        if (context.caller.interfaceKind !== 'desktop')
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'A desktop peer is required for surface commands.',
            retry: { kind: 'never' },
          });
        if (!host.runSurfaceCommand)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'The surface command host is unavailable.',
            retry: { kind: 'never' },
          });
        context.signal.throwIfAborted();
        await host.runSurfaceCommand({
          projectId,
          worktreeId,
          chatId,
          command,
        });
        return {};
      },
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
