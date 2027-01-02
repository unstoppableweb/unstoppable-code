import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import {
  type ClaudeProjectServerAdmission,
  isClaudeModPluginId,
} from '@canopy/protocol/claude-mods/admission';
import { systemCatalogGithubRepo } from '@canopy/protocol/plugins/catalog';
import {
  claudeInstalledPluginsMap,
  installPathOf,
  isPluginInstallRoot,
  isUserScopedInstall,
} from '../../claude/claude-enabled-plugins';
import {
  type ClaudeModAdmissionInput,
  type ClaudeModPluginInput,
  claudeProjectServersDigest,
  evaluateClaudeModAdmission,
  isPathInside,
  isSameClaudePath,
  listClaudeAutoLoadedPlugins,
  parseClaudeJsonFile,
} from '../../plugins/claude-mod-admission';
import type { ClaudeLoadedPlugin } from './claude-skill-shell';

export interface ClaudeOwnPluginRules extends Pick<
  ClaudeModAdmissionInput,
  'admissions' | 'modsDisabled'
> {
  readonly serverAdmissions?: readonly ClaudeProjectServerAdmission[];
}

export interface ClaudePluginFolders {
  readonly configDirs: readonly string[];
  readonly projectPaths: readonly string[];
  readonly repositoryOf: (folder: string) => string | undefined;
}

export interface ClaudePluginChoices {
  readonly onByPerson: ReadonlySet<string>;
  readonly off: ReadonlySet<string>;
  readonly marketplacesOfPerson: readonly Readonly<Record<string, unknown>>[];
  readonly marketplacesOfProject: ReadonlySet<string>;
  readonly projectMarketplaces: readonly Readonly<Record<string, unknown>>[];
}

interface FoundPlugin extends ClaudeModPluginInput {
  readonly marketplaceSource?: unknown;
  readonly entry?: Readonly<Record<string, unknown>>;
  readonly delisted?: true;
}

interface Marketplace {
  readonly source: unknown;
  readonly entries: readonly unknown[];
  readonly root: string;
  readonly pluginRoot?: string;
  readonly readInPlace: boolean;
}

export const CLAUDE_OWN_PLUGIN_PLACES = {
  CLAUDE_CODE_PLUGIN_CACHE_DIR: '',
  CLAUDE_CODE_PLUGIN_SEED_DIR: '',
  CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE: '',
  CLAUDE_CODE_USE_COWORK_PLUGINS: '',
} as const;

const MANIFEST_DIR = '.claude-plugin';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readIfPresent(file: string): unknown {
  return existsSync(file) ? parseClaudeJsonFile(readFileSync(file)) : undefined;
}

const own = (record: Readonly<Record<string, unknown>>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;

const declares = (value: unknown): boolean =>
  typeof value === 'string' || Array.isArray(value)
    ? value.length > 0
    : isRecord(value)
      ? Object.keys(value).length > 0
      : value !== undefined && value !== null;

function pluginRoots(installPath: string): string[] {
  return [
    installPath,
    ...readdirSync(installPath, { withFileTypes: true })
      .filter((entry) => !entry.isFile())
      .map(({ name }) => path.join(installPath, name))
      .filter((folder) => existsSync(path.join(folder, MANIFEST_DIR))),
  ];
}

type NamedServer = readonly [name: string, config: unknown];

function serversIn(root: string, declared: unknown): NamedServer[] {
  if (!declares(declared)) return [];
  if (Array.isArray(declared))
    return declared.flatMap((each) => serversIn(root, each));
  let config = declared;
  if (typeof declared === 'string') {
    const file = path.resolve(root, declared);
    if (path.extname(file) !== '.json' || !isPathInside(root, file))
      throw new Error("A plugin's MCP servers are unclear.");
    config = parseClaudeJsonFile(readFileSync(file));
  }
  if (!isRecord(config)) throw new Error("A plugin's MCP servers are unclear.");
  return Object.entries(
    isRecord(config.mcpServers) ? config.mcpServers : config,
  );
}

function serversOfRoot(root: string): NamedServer[] {
  const manifest = readIfPresent(path.join(root, MANIFEST_DIR, 'plugin.json'));
  return [
    ...serversIn(root, isRecord(manifest) ? manifest.mcpServers : undefined),
    ...(existsSync(path.join(root, '.mcp.json'))
      ? serversIn(root, '.mcp.json')
      : []),
  ];
}

function mcpServersOf(
  installPath: string,
  entry: FoundPlugin['entry'],
): NamedServer[] | undefined {
  try {
    const [root = installPath, ...inside] = pluginRoots(installPath);
    if (inside.some((folder) => serversOfRoot(folder).length > 0))
      return undefined;
    return [...serversIn(root, entry?.mcpServers), ...serversOfRoot(root)];
  } catch {
    return undefined;
  }
}

function marketplaceOf(
  configDir: string,
  name: string,
): Marketplace | undefined {
  try {
    const known = readIfPresent(
      path.join(configDir, 'plugins', 'known_marketplaces.json'),
    );
    const record = isRecord(known) ? own(known, name) : undefined;
    if (!isRecord(record) || typeof record.installLocation !== 'string')
      return undefined;
    const location = path.resolve(record.installLocation);
    const file = statSync(location).isFile()
      ? location
      : path.join(location, MANIFEST_DIR, 'marketplace.json');
    const folder = path.dirname(file);
    const manifest = readIfPresent(file);
    if (!isRecord(manifest) || !Array.isArray(manifest.plugins))
      return undefined;
    const { metadata } = manifest;
    const pluginRoot = isRecord(metadata) ? metadata.pluginRoot : undefined;
    const kind = isRecord(record.source) ? record.source.source : undefined;
    return {
      source: record.source,
      entries: manifest.plugins,
      root:
        path.basename(folder) === MANIFEST_DIR ? path.dirname(folder) : folder,
      ...(typeof pluginRoot === 'string' && { pluginRoot }),
      readInPlace: kind === 'directory' || kind === 'file',
    };
  } catch {
    return undefined;
  }
}

function foldersInMarketplace(
  { root, pluginRoot, readInPlace }: Marketplace,
  source: unknown,
): string[] {
  if (!readInPlace || typeof source !== 'string') return [];
  return [
    path.resolve(root, source),
    ...(pluginRoot === undefined
      ? []
      : [path.resolve(root, pluginRoot, source)]),
  ].filter(
    (folder) =>
      (folder === root || isPathInside(root, folder)) &&
      isPluginInstallRoot(folder),
  );
}

function isInProjectRepository(
  { projectPaths, repositoryOf }: ClaudePluginFolders,
  folder: string,
): boolean {
  const repository = repositoryOf(folder);
  return (
    repository !== undefined &&
    projectPaths.some((each) => {
      const here = repositoryOf(each);
      return here !== undefined && isSameClaudePath(here, repository);
    })
  );
}

function isInstalledHere(
  folders: ClaudePluginFolders,
  install: Readonly<Record<string, unknown>>,
): boolean {
  if (isUserScopedInstall({ ...install })) return true;
  const { projectPath } = install;
  if (typeof projectPath !== 'string') return false;
  return (
    folders.projectPaths.some((each) => isSameClaudePath(each, projectPath)) ||
    isInProjectRepository(folders, projectPath)
  );
}

function holds(root: string, folder: string): boolean {
  try {
    const [outer, inner] = [root, folder].map((each) =>
      realpathSync.native(each),
    ) as [string, string];
    return outer === inner || isPathInside(outer, inner);
  } catch {
    return false;
  }
}

const comesWithProject = (
  folders: ClaudePluginFolders,
  installPath: string,
): boolean =>
  !folders.configDirs.some((configDir) => holds(configDir, installPath)) &&
  (folders.projectPaths.some((each) => holds(each, installPath)) ||
    isInProjectRepository(folders, realpathSync.native(installPath)));

function isGone(folder: string): boolean {
  try {
    statSync(folder);
    return false;
  } catch (error) {
    return (
      isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    );
  }
}

const isRecordWithoutFolder = (
  install: Readonly<Record<string, unknown>>,
): boolean => {
  const folder = installPathOf(install);
  return folder !== undefined && isGone(folder);
};

function installedPlugins(
  configDir: string,
  folders: ClaudePluginFolders,
  listedIds: readonly string[],
): FoundPlugin[] | null {
  let installed: Record<string, unknown> | null;
  try {
    const list = readIfPresent(
      path.join(configDir, 'plugins', 'installed_plugins.json'),
    );
    installed = list === undefined ? {} : claudeInstalledPluginsMap(list);
  } catch {
    return null;
  }
  if (!installed) return null;
  const listed = Object.fromEntries(listedIds.map((id) => [id, []]));
  return Object.entries({ ...listed, ...installed }).flatMap(
    ([pluginId, records]): FoundPlugin[] => {
      const here = (Array.isArray(records) ? records : [records])
        .filter(isRecord)
        .filter((install) => isInstalledHere(folders, install))
        .filter((install) => !isRecordWithoutFolder(install));
      const at = pluginId.lastIndexOf('@');
      const marketplace = marketplaceOf(configDir, marketplaceNameOf(pluginId));
      const entry = marketplace?.entries
        .filter(isRecord)
        .find(({ name }) => name === pluginId.slice(0, at));
      const inPlace =
        marketplace && entry
          ? foldersInMarketplace(marketplace, entry.source)
          : [];
      if (here.length === 0 && inPlace.length === 0) return [];
      const usable = [
        ...here.flatMap((install) => installPathOf(install) ?? []),
        ...inPlace,
      ].filter(isPluginInstallRoot);
      return marketplace && entry && usable.length > 0
        ? usable.map((installPath) => ({
            pluginId,
            installPath,
            entry,
            entryHooks: entry.hooks,
            marketplaceSource: marketplace.source,
          }))
        : [
            {
              pluginId,
              installPath: null,
              ...(marketplace && !entry && { delisted: true }),
            },
          ];
    },
  );
}

const marketplaceNameOf = (pluginId: string): string =>
  pluginId.slice(pluginId.lastIndexOf('@') + 1);

function isSourceOfPerson(
  { pluginId, marketplaceSource }: FoundPlugin,
  { marketplacesOfPerson }: ClaudePluginChoices,
): boolean {
  if (!isRecord(marketplaceSource)) return false;
  const name = marketplaceNameOf(pluginId);
  const declared = marketplacesOfPerson.flatMap((each) => {
    const marketplace = own(each, name);
    return marketplace === undefined ? [] : [marketplace];
  });
  if (declared.length > 0)
    return declared.every(
      (each) =>
        isRecord(each) && isDeepStrictEqual(each.source, marketplaceSource),
    );
  const repoClaudeAddsItself = systemCatalogGithubRepo(name);
  return (
    repoClaudeAddsItself !== undefined &&
    isDeepStrictEqual(marketplaceSource, {
      source: 'github',
      repo: repoClaudeAddsItself,
    })
  );
}

function declaresAnotherSource(
  { pluginId, marketplaceSource }: FoundPlugin,
  { marketplacesOfPerson, projectMarketplaces }: ClaudePluginChoices,
): boolean {
  const name = marketplaceNameOf(pluginId);
  return [...marketplacesOfPerson, ...projectMarketplaces].some((each) => {
    const declared = own(each, name);
    return (
      declared !== undefined &&
      !(
        isRecord(declared) &&
        isDeepStrictEqual(declared.source, marketplaceSource)
      )
    );
  });
}

export function projectFolderOf({
  projectPaths,
}: Pick<ClaudePluginFolders, 'projectPaths'>): string | undefined {
  const [folder] = projectPaths.slice(-1);
  try {
    return folder === undefined ? undefined : realpathSync.native(folder);
  } catch {
    return undefined;
  }
}

function digestToAllow(
  plugin: FoundPlugin,
  folder: string,
  choices: ClaudePluginChoices,
): string | null {
  const { pluginId, installPath, entry } = plugin;
  return installPath === null ||
    choices.off.has(pluginId) ||
    declaresAnotherSource(plugin, choices)
    ? null
    : claudeProjectServersDigest({ pluginId, installPath, entry, folder });
}

function isAllowedInProject(
  plugin: FoundPlugin,
  folder: string | undefined,
  choices: ClaudePluginChoices,
  admissions: readonly ClaudeProjectServerAdmission[] = [],
): boolean {
  const given = admissions.filter(
    (each) => each.pluginId === plugin.pluginId && each.folder === folder,
  );
  if (given.length === 0 || folder === undefined) return false;
  const now = digestToAllow(plugin, folder, choices);
  return now !== null && given.some((each) => each.contentDigest === now);
}

export interface ClaudeProjectServers {
  readonly pluginId: string;
  readonly folder: string;
  readonly contentDigest: string;
  readonly servers: {
    readonly name: string;
    readonly command?: string;
    readonly helper?: string;
  }[];
  readonly runsHooks: boolean;
}

const ASSIGNMENTS = String.raw`(?:\w+=(?:"[^"\\$\x60]*"|'[^']*'|[^\s"'\\;&|<>()$\x60]*)\s+)*`;
const PROGRAM = new RegExp(
  String.raw`^\s*${ASSIGNMENTS}(?:"([^"$\x60]+)"|'([^']+)'|([^\s"'=;&|<>()$\x60]+)(?=[\s;&|<>()]|$))`,
);

function programWithoutSecrets(line: unknown): string | undefined {
  if (typeof line !== 'string' || line.trim() === '') return undefined;
  const [, inDouble, inSingle, plain] = PROGRAM.exec(line) ?? [];
  return inDouble ?? inSingle ?? plain ?? 'a shell command';
}

const MAX_SHOWN_SERVERS = 50;
const MAX_SHOWN_NAME = 200;
const MAX_SHOWN_COMMAND = 500;

function serversToAllow(
  plugins: readonly {
    readonly plugin: FoundPlugin;
    readonly own: readonly NamedServer[];
  }[],
  folder: string,
  choices: ClaudePluginChoices,
): ClaudeProjectServers | undefined {
  const [first] = plugins;
  const [contentDigest, ...others] = new Set(
    plugins.map(({ plugin }) => digestToAllow(plugin, folder, choices)),
  );
  if (!first || !contentDigest || others.length > 0) return undefined;
  const { pluginId, entry } = first.plugin;
  const servers = first.own.map(([name, config]) => {
    const { command, headersHelper } = isRecord(config) ? config : {};
    const helper = programWithoutSecrets(headersHelper);
    return {
      name,
      ...(typeof command === 'string' && { command }),
      ...(helper !== undefined && { helper }),
    };
  });
  const canBeShown =
    servers.length > 0 &&
    servers.length <= MAX_SHOWN_SERVERS &&
    isClaudeModPluginId(pluginId) &&
    servers.every(
      ({ name, command = '', helper = '' }) =>
        name.length > 0 &&
        name.length <= MAX_SHOWN_NAME &&
        command.length <= MAX_SHOWN_COMMAND &&
        helper.length <= MAX_SHOWN_COMMAND,
    );
  return canBeShown
    ? {
        pluginId,
        folder,
        contentDigest,
        servers,
        runsHooks: declares(entry?.hooks),
      }
    : undefined;
}

function projectsWithOwnSkills({
  configDirs,
  projectPaths,
}: ClaudePluginFolders): string[] {
  return projectPaths.filter(
    (project) =>
      !configDirs.some((configDir) =>
        isSameClaudePath(
          path.join(project, '.claude', 'skills'),
          path.join(configDir, 'skills'),
        ),
      ),
  );
}

export interface ClaudeOwnPluginCheck {
  readonly refused: readonly string[];
  readonly notInstalled: readonly string[];
  readonly mcpServers: readonly unknown[];
  readonly lost: readonly string[];
  readonly delisted: readonly string[];
  readonly projectServers: () => readonly ClaudeProjectServers[];
  readonly loadedFrom: readonly ClaudeLoadedPlugin[];
}

export function checkClaudeOwnPlugins(
  listedIds: readonly string[],
  folders: ClaudePluginFolders,
  settingSources: readonly SettingSource[],
  rules: ClaudeOwnPluginRules,
  choices: ClaudePluginChoices,
  startsServers: boolean,
): ClaudeOwnPluginCheck {
  const projectPaths = projectsWithOwnSkills(folders);
  const read = folders.configDirs.map((claudeConfigDir) => ({
    installed: installedPlugins(claudeConfigDir, folders, listedIds),
    autoLoaded: listClaudeAutoLoadedPlugins({
      claudeConfigDir,
      projectPaths: [],
      settingSources,
    }),
    shipped: listClaudeAutoLoadedPlugins({
      claudeConfigDir,
      projectPaths,
      settingSources: settingSources.filter((source) => source === 'project'),
    }),
  }));
  const ofPerson = read.flatMap(({ installed, autoLoaded }): FoundPlugin[] => [
    ...(installed ?? []),
    ...autoLoaded,
  ]);
  const shipped = new Set<FoundPlugin>(read.flatMap((each) => each.shipped));
  const found = [...ofPerson, ...shipped];
  const autoLoaded = new Set<FoundPlugin>(
    read.flatMap((each) => each.autoLoaded),
  );
  const isChosenByPerson = (plugin: FoundPlugin): boolean =>
    plugin.installPath !== null &&
    !shipped.has(plugin) &&
    !choices.off.has(plugin.pluginId) &&
    (autoLoaded.has(plugin) ||
      (choices.onByPerson.has(plugin.pluginId) &&
        !choices.marketplacesOfProject.has(
          marketplaceNameOf(plugin.pluginId),
        ) &&
        isSourceOfPerson(plugin, choices))) &&
    !comesWithProject(folders, plugin.installPath);
  const projectFolder = projectFolderOf(folders);
  const idsOfPerson = new Set(ofPerson.map(({ pluginId }) => pluginId));
  const ids = new Set([...listedIds, ...found.map(({ pluginId }) => pluginId)]);
  if (read.some(({ installed }) => installed === null))
    return {
      refused: [...ids],
      notInstalled: [],
      mcpServers: [],
      lost: listedIds,
      delisted: [],
      projectServers: () => [],
      loadedFrom: [],
    };
  const { settings, skippedMods } = evaluateClaudeModAdmission({
    enabled: true,
    authority: 'ok',
    admissions: rules.admissions,
    modsDisabled: rules.modsDisabled,
    selectedPlugins: [],
    ambientPlugins: found,
  });
  const keptOffAsMod = new Set(Object.keys(settings?.enabledPlugins ?? {}));
  const refused = new Set(keptOffAsMod);
  const deliberatelySkipped = new Set(
    skippedMods
      .filter(
        ({ reason }) =>
          reason === 'not-admitted' ||
          reason === 'kill-switch' ||
          reason === 'digest-changed',
      )
      .map(({ pluginId }) => pluginId),
  );
  const servers = found.map((plugin) => {
    const { pluginId, installPath, entry } = plugin;
    const own =
      installPath === null ? undefined : mcpServersOf(installPath, entry);
    const isUnclear =
      own === undefined || (shipped.has(plugin) && idsOfPerson.has(pluginId));
    const startsServer = own !== undefined && own.length > 0;
    const needsYes =
      (startsServer || declares(entry?.hooks)) && !isChosenByPerson(plugin);
    if (
      isUnclear ||
      (startsServer && !startsServers) ||
      (needsYes &&
        !isAllowedInProject(
          plugin,
          projectFolder,
          choices,
          rules.serverAdmissions,
        ))
    )
      refused.add(pluginId);
    return { plugin, pluginId, own: own ?? [], isUnclear, needsYes };
  });
  const projectServers = (): ClaudeProjectServers[] =>
    projectFolder === undefined || !startsServers
      ? []
      : [...new Set(listedIds)].flatMap((id) => {
          const ofId = servers.filter(({ pluginId }) => pluginId === id);
          if (
            keptOffAsMod.has(id) ||
            choices.onByPerson.has(id) ||
            ofId.some(({ isUnclear }) => isUnclear)
          )
            return [];
          return (
            serversToAllow(
              ofId.filter(({ needsYes }) => needsYes),
              projectFolder,
              choices,
            ) ?? []
          );
        });
  const present = new Set(found.map(({ pluginId }) => pluginId));
  const loadable = new Set(
    found.filter(({ delisted }) => !delisted).map(({ pluginId }) => pluginId),
  );
  const lost = listedIds.filter(
    (id) => present.has(id) && refused.has(id) && !deliberatelySkipped.has(id),
  );
  return {
    lost,
    delisted: lost.filter((id) => !loadable.has(id)),
    projectServers,
    loadedFrom: found.flatMap(({ pluginId, installPath, entry }) =>
      installPath !== null &&
      listedIds.includes(pluginId) &&
      !refused.has(pluginId)
        ? [{ installPath, ...(entry && { entry }) }]
        : [],
    ),
    refused: [...refused],
    notInstalled: [...ids].filter((id) => !present.has(id)),
    mcpServers: servers.flatMap(({ pluginId, own }) =>
      listedIds.includes(pluginId) && !refused.has(pluginId)
        ? own.map(([, config]) => config)
        : [],
    ),
  };
}
