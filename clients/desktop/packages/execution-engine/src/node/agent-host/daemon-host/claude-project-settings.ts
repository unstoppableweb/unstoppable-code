import { lstatSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import {
  readClaudeSettingsFileSync,
  readClaudeStateFileSync,
} from './claude-settings-file-sync';
import type {
  Options as QueryOptions,
  Settings,
  SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { claudePlaceEnvironment } from '@canopy/core-platform/claude-place';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  assertClaudeSettingsFiles,
  ClaudeSettingsFileRefusedError,
} from '@canopy/core-runtime/node/claude-settings-file';
import type { ClaudeProjectServerAdmission } from '@canopy/protocol/claude-mods/admission';
import {
  type ClaudePluginSettings,
  claudePluginSettings,
  hostClaudeManagedSettings,
  mayRunClaudeCommandsUnasked,
  parseClaudeSettingsFile,
  settingsFiles,
} from '../../claude/claude-settings';
import { nativeMemorySettingsOverride } from '../../lib/native-memory';
import {
  findClaudeProjectGitRoot,
  isSameClaudePath,
  listClaudeAutoLoadedPlugins,
} from '../../plugins/claude-mod-admission';
import {
  type ClaudeLoadedPlugin,
  type ClaudeNamedSkillPlaces,
  mayRunClaudeSkillShell,
} from './claude-skill-shell';
import { type ClaudeSkillGate, withClaudeSkillGate } from './claude-skill-gate';
import { withClaudeSkillNotes } from './claude-skill-notes';
import {
  foldersAbove,
  homeMcpOf,
  ownServersWith,
  type ClaudeHomeMcp,
} from './claude-home-mcp';
import {
  CLAUDE_OWN_PLUGIN_PLACES,
  checkClaudeOwnPlugins,
  type ClaudeOwnPluginCheck,
  type ClaudeOwnPluginRules,
  type ClaudePluginChoices,
  type ClaudeProjectServers,
  projectFolderOf,
} from './claude-own-plugins';
import { claudeConfigDirs } from './plugin-free-session';
import { rulesNameServersByText } from './claude-server-rules';

const SETTING_SOURCES: readonly SettingSource[] = ['user', 'project', 'local'];

export const CLAUDE_PROJECT_SETTINGS_UNGUARDED =
  "Canopy's own permission rules can't be set for this turn, so it did not start.";

const ROUTE_ENV: Readonly<Record<string, ''>> = Object.freeze({
  ANTHROPIC_BASE_URL: '',
  ANTHROPIC_AUTH_TOKEN: '',
  ANTHROPIC_API_KEY: '',
  ANTHROPIC_CUSTOM_HEADERS: '',
  ANTHROPIC_UNIX_SOCKET: '',
  CLAUDE_CODE_OAUTH_TOKEN: '',
  CLAUDE_CODE_USE_ANTHROPIC_AWS: '',
  CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '',
  CLAUDE_CODE_USE_BEDROCK: '',
  CLAUDE_CODE_USE_FOUNDRY: '',
  CLAUDE_CODE_USE_GATEWAY: '',
  CLAUDE_CODE_USE_MANTLE: '',
  CLAUDE_CODE_USE_VERTEX: '',
});

const SIGN_IN_ENV: Readonly<Record<string, ''>> = Object.freeze({
  ANTHROPIC_PROFILE: '',
  ANTHROPIC_FEDERATION_RULE_ID: '',
  ANTHROPIC_ORGANIZATION_ID: '',
  CLAUDE_SECURESTORAGE_CONFIG_DIR: '',
});

const PAYER_ENV: ReadonlySet<string> = new Set([
  ...Object.keys({ ...ROUTE_ENV, ...SIGN_IN_ENV }),
  'CLAUDE_CONFIG_DIR',
]);

export const CLAUDE_SCHEDULER_OFF = { CLAUDE_CODE_DISABLE_CRON: '1' } as const;

export const CLAUDE_HOST_ROUTED_ENV = {
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
} as const;

function leaseSettingsEnv(
  routeEnv: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...ROUTE_ENV, ...routeEnv }).filter(
      ([name, value]) => !(name in ROUTE_ENV) || value === '',
    ),
  );
}

type Rules = NonNullable<Settings['permissions']>;

function askingAboutEverything(rules: Rules | undefined): Rules {
  const { ask = [] } = rules ?? {};
  return { ...rules, ask: ask.includes('*') ? ask : ['*', ...ask] };
}

function ownSettings({ settings }: QueryOptions): Settings {
  if (typeof settings !== 'object' || settings === null)
    throw new Error(CLAUDE_PROJECT_SETTINGS_UNGUARDED);
  return settings;
}

export function withClaudeApprovalFallback(
  options: QueryOptions,
): QueryOptions {
  const settings = ownSettings(options);
  const { managedSettings } = options;
  return {
    ...options,
    managedSettings: {
      ...managedSettings,
      permissions: askingAboutEverything(managedSettings?.permissions),
    },
    settings: {
      ...settings,
      permissions: askingAboutEverything(settings.permissions),
    },
  };
}

function readFiles(
  files: readonly string[],
  read = readClaudeSettingsFileSync,
): Buffer[] {
  return files.flatMap((file) => {
    try {
      return [read(file)];
    } catch (error) {
      if (error instanceof ClaudeSettingsFileRefusedError) throw error;
      return [];
    }
  });
}

function readPluginSettingsFiles(files: readonly string[]): Buffer[] {
  return files.flatMap((file) => {
    if (!lstatSync(file, { throwIfNoEntry: false })) return [];
    const info = statSync(file);
    if (!info.isFile() || info.size > 2 * 1024 * 1024)
      throw new Error('Unreadable plugin settings.');
    const bytes = readFileSync(file);
    let parsed: unknown;
    try {
      parsed = parseClaudeSettingsFile(bytes);
    } catch {
      return [];
    }
    if (
      !isRecord(parsed) ||
      (parsed.enabledPlugins !== undefined &&
        !isRecord(parsed.enabledPlugins)) ||
      (parsed.extraKnownMarketplaces !== undefined &&
        !isRecord(parsed.extraKnownMarketplaces))
    )
      throw new Error('Unreadable plugin settings.');
    return [bytes];
  });
}

function settingsFolders({ cwd: folder, env = {} }: QueryOptions): {
  readonly cwd: string;
  readonly gitRoot: string | undefined;
  readonly configDirs: readonly string[];
  readonly projectPaths: readonly string[];
} {
  const cwd = path.resolve(folder ?? '.');
  const gitRoot = findClaudeProjectGitRoot(cwd);
  const configured = env.CLAUDE_CONFIG_DIR;
  return {
    cwd,
    gitRoot,
    configDirs: configured ? [configured] : claudeConfigDirs(env),
    projectPaths: gitRoot && gitRoot !== cwd ? [cwd, gitRoot] : [cwd],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLink(folder: string): boolean {
  try {
    return lstatSync(folder).isSymbolicLink();
  } catch {
    return false;
  }
}

function sharedGitFolder(gitRoot: string): string {
  const text = (file: string): string => readFileSync(file, 'utf8').trim();
  const pointerFile = path.join(gitRoot, '.git');
  try {
    const pointer = /^gitdir:(.+)$/.exec(text(pointerFile))?.[1];
    if (pointer === undefined) return pointerFile;
    const gitDir = path.resolve(gitRoot, pointer.trim());
    const commonDir = path.resolve(
      gitDir,
      text(path.join(gitDir, 'commondir')),
    );
    const pointsBack = path.resolve(gitDir, text(path.join(gitDir, 'gitdir')));
    if (
      !isSameClaudePath(
        path.dirname(gitDir),
        path.join(commonDir, 'worktrees'),
      ) ||
      !isSameClaudePath(pointsBack, pointerFile)
    )
      return pointerFile;
    return commonDir;
  } catch {
    return pointerFile;
  }
}

function localSettingsRoot(gitRoot: string): string | undefined {
  const shared = sharedGitFolder(gitRoot);
  return path.basename(shared) === '.git' ? path.dirname(shared) : undefined;
}

export function claudeHomeMcp(
  folder: string,
  environment: Readonly<Record<string, string | undefined>>,
  ownPlugins?: ClaudeOwnPluginRules,
  managed = hostClaudeManagedSettings(),
  platform = hostOperatingSystem(),
): ClaudeHomeMcp | undefined {
  const cwd = path.resolve(folder);
  const gitRoot = findClaudeProjectGitRoot(cwd);
  const mainRoot = gitRoot && localSettingsRoot(gitRoot);
  const options = { cwd, env: { ...environment } };
  const homeMcp = homeMcpOf(
    { cwd, gitRoot, mainRoot },
    environment,
    ownPlugins && checkOwnPlugins(options, ownPlugins, true).mcpServers,
  );
  const { configDirs } = settingsFolders(options);
  return (
    homeMcp && {
      ...homeMcp,
      rulesNameServersByText: rulesNameServersByText({
        files: [
          ...allSettingsFiles(options),
          ...configDirs.map((dir) => path.join(dir, 'remote-settings.json')),
          ...managed.files,
        ],
        folder: managed.folder,
        configDirs,
        environments: [environment, process.env],
        platform,
      }),
    }
  );
}

function readGlobalConfig(configDir: string, configured: boolean): Buffer[] {
  const older = readFiles(
    [path.join(configDir, '.config.json')],
    readClaudeStateFileSync,
  );
  return older.some(({ length }) => length > 0)
    ? older
    : readFiles(
        [
          path.join(
            configured ? configDir : path.dirname(configDir),
            '.claude.json',
          ),
        ],
        readClaudeStateFileSync,
      );
}

function parsedSettings(bytes: Buffer): Readonly<Record<string, unknown>> {
  try {
    const parsed = parseClaudeSettingsFile(bytes);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const helperNamesPayer = ({
  apiKeyHelper,
  customHeadersHelper,
}: Readonly<Record<string, unknown>>): boolean =>
  [apiKeyHelper, customHeadersHelper].some(
    (command) => typeof command === 'string' && command !== '',
  );

const envNamesPayer = (
  { env }: Readonly<Record<string, unknown>>,
  anyCase: boolean,
): boolean =>
  isRecord(env) &&
  Object.entries(env).some(
    ([name, value]) =>
      PAYER_ENV.has(anyCase ? name.toUpperCase() : name) && value !== '',
  );

export function claudeSettingsNamePayer(
  options: QueryOptions,
  platform = hostOperatingSystem(),
): boolean {
  const { cwd, gitRoot, configDirs } = settingsFolders(options);
  const anyCase = platform === 'win32';
  const cliReadsLocalFileOfGitRoot = platform !== 'win32';
  const localRoot =
    cliReadsLocalFileOfGitRoot && gitRoot
      ? localSettingsRoot(gitRoot)
      : undefined;
  const configured = Boolean(options.env?.CLAUDE_CONFIG_DIR);
  return configDirs.some((configDir) => {
    const home = path.dirname(configDir);
    const files = [
      ...settingsFiles({
        home,
        cwd,
        configDir,
        settingSources: SETTING_SOURCES,
      }),
      ...(localRoot && (configured || localRoot !== home || isLink(configDir))
        ? settingsFiles({
            home,
            cwd: localRoot,
            settingSources: ['local'],
          })
        : []),
    ];
    return (
      readFiles(files)
        .map(parsedSettings)
        .some(
          (settings) =>
            helperNamesPayer(settings) || envNamesPayer(settings, anyCase),
        ) ||
      readGlobalConfig(configDir, configured)
        .map(parsedSettings)
        .some((config) => envNamesPayer(config, anyCase))
    );
  });
}

export function claudeSettingsEnvironments(
  options: QueryOptions,
): Readonly<Record<string, string>>[] {
  const { cwd, configDirs, projectPaths } = settingsFolders(options);
  const mainRoot = mainCheckoutOf(cwd);
  const outerFirst = [...projectPaths].reverse();
  const configured = Boolean(options.env?.CLAUDE_CONFIG_DIR);
  return configDirs.flatMap((configDir) => {
    const home = path.dirname(configDir);
    const files = (folder: string, source: SettingSource): Buffer[] =>
      readFiles(
        settingsFiles({
          home,
          cwd: folder,
          configDir,
          settingSources: [source],
        }),
      );
    return [
      ...readGlobalConfig(configDir, configured),
      ...files(cwd, 'user'),
      ...outerFirst.flatMap((folder) => files(folder, 'project')),
      ...(mainRoot === undefined ? [] : files(mainRoot, 'local')),
      ...outerFirst.flatMap((folder) => files(folder, 'local')),
    ].map((bytes) => {
      const { env } = parsedSettings(bytes);
      return Object.fromEntries(
        Object.entries(isRecord(env) ? env : {}).map(
          ([name, value]): [string, string] => [name, String(value)],
        ),
      );
    });
  });
}

export function withClaudeSettingsEnvironment(
  options: QueryOptions,
  { env, proxyAuthHelper }: Pick<Settings, 'env' | 'proxyAuthHelper'>,
): QueryOptions {
  const settings = ownSettings(options);
  return {
    ...options,
    settings: {
      ...settings,
      proxyAuthHelper,
      env: { ...env, ...settings.env },
    },
  };
}

const mainCheckoutOf = (folder: string): string | undefined => {
  const gitRoot = findClaudeProjectGitRoot(folder);
  return gitRoot && localSettingsRoot(gitRoot);
};

const repositoryOf = (folder: string): string | undefined => {
  const gitRoot = findClaudeProjectGitRoot(folder);
  return gitRoot && sharedGitFolder(gitRoot);
};

function allSettingsFiles(options: QueryOptions): string[] {
  const { cwd, configDirs, projectPaths } = settingsFolders(options);
  const mainRoot = mainCheckoutOf(cwd);
  return configDirs.flatMap((configDir) => {
    const home = path.dirname(configDir);
    return [
      ...projectPaths.flatMap((projectPath) =>
        settingsFiles({
          home,
          cwd: projectPath,
          configDir,
          settingSources: SETTING_SOURCES,
        }),
      ),
      ...(mainRoot === undefined
        ? []
        : settingsFiles({ home, cwd: mainRoot, settingSources: ['local'] })),
    ];
  });
}

export async function assertClaudeSettingsUsable(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const mainRoot = mainCheckoutOf(cwd);
  await assertClaudeSettingsFiles([
    ...allSettingsFiles({ cwd, env: { ...env } }),
    ...(mainRoot === undefined
      ? []
      : settingsFiles({
          home: mainRoot,
          cwd: mainRoot,
          settingSources: ['project'],
        })),
  ]);
}

function pluginSettings(
  options: QueryOptions,
  readSettings = readFiles,
): {
  readonly ofPerson: readonly ClaudePluginSettings[];
  readonly ofProject: readonly ClaudePluginSettings[];
} {
  const { configDirs } = settingsFolders(options);
  const files = allSettingsFiles(options);
  const isOfPerson = (file: string): boolean =>
    configDirs.some((configDir) =>
      isSameClaudePath(file, path.join(configDir, 'settings.json')),
    );
  const read = (each: readonly string[]): ClaudePluginSettings[] =>
    readSettings(each).map(claudePluginSettings);
  return {
    ofPerson: read(files.filter(isOfPerson)),
    ofProject: read(files.filter((file) => !isOfPerson(file))),
  };
}

function pluginsOfPerson(
  configDirs: readonly string[],
): ReturnType<typeof pluginSettings> {
  return {
    ofPerson: readPluginSettingsFiles(
      configDirs.map((dir) => path.join(dir, 'settings.json')),
    ).map(claudePluginSettings),
    ofProject: [],
  };
}

function ambientPluginIds(
  options: QueryOptions,
  { ofPerson, ofProject }: ReturnType<typeof pluginSettings>,
  { configDirs, projectPaths } = settingsFolders(options),
): string[] {
  return [
    ...new Set([
      ...[...ofPerson, ...ofProject].flatMap(({ on }) => on),
      ...configDirs.flatMap((claudeConfigDir) =>
        listClaudeAutoLoadedPlugins({
          claudeConfigDir,
          projectPaths,
          settingSources: SETTING_SOURCES,
        }).map(({ pluginId }) => pluginId),
      ),
    ]),
  ];
}

function pluginChoices({
  ofPerson,
  ofProject,
}: ReturnType<typeof pluginSettings>): ClaudePluginChoices {
  return {
    onByPerson: new Set(ofPerson.flatMap(({ on }) => on)),
    off: new Set([...ofPerson, ...ofProject].flatMap(({ off }) => off)),
    marketplacesOfPerson: ofPerson.map(({ marketplaces }) => marketplaces),
    marketplacesOfProject: new Set(
      ofProject.flatMap(({ marketplaces }) => Object.keys(marketplaces)),
    ),
    projectMarketplaces: ofProject.map(({ marketplaces }) => marketplaces),
  };
}

type KnownMarketplaces = NonNullable<Settings['extraKnownMarketplaces']>;

const MARKETPLACE_PLACE: ReadonlyMap<unknown, string> = new Map([
  ['github', 'repo'],
  ['git', 'url'],
  ['directory', 'path'],
]);

function isSourceEveryCliReads(source: unknown): boolean {
  if (!isRecord(source) || Object.keys(source).length !== 2) return false;
  const place = MARKETPLACE_PLACE.get(source.source);
  return place !== undefined && typeof source[place] === 'string';
}

function marketplacesTheProjectMayNotReplace({
  marketplacesOfPerson,
  marketplacesOfProject,
}: ClaudePluginChoices): KnownMarketplaces {
  return Object.fromEntries(
    marketplacesOfPerson
      .flatMap((each) => Object.entries(each))
      .flatMap(([name, marketplace]) =>
        marketplacesOfProject.has(name) &&
        isRecord(marketplace) &&
        isSourceEveryCliReads(marketplace.source)
          ? [[name, { source: marketplace.source }]]
          : [],
      ),
  ) as KnownMarketplaces;
}

function checkOwnPlugins(
  options: QueryOptions,
  rules: ClaudeOwnPluginRules,
  startsMcpServers: boolean,
  settings = pluginSettings(options),
  folders = settingsFolders(options),
): ClaudeOwnPluginCheck {
  return checkClaudeOwnPlugins(
    ambientPluginIds(options, settings, folders),
    { ...folders, repositoryOf },
    SETTING_SOURCES,
    rules,
    pluginChoices(settings),
    startsMcpServers,
  );
}

function pluginsKeptOff(
  options: QueryOptions,
  {
    ownPlugins,
    homeMcp,
    onDelistedPlugins,
  }: Pick<
    ClaudeProjectSettingsPolicy,
    'ownPlugins' | 'homeMcp' | 'onDelistedPlugins'
  >,
  settings: ReturnType<typeof pluginSettings>,
): string[] {
  if (!ownPlugins) return ambientPluginIds(options, settings);
  const { refused, notInstalled, delisted } = checkOwnPlugins(
    options,
    ownPlugins,
    homeMcp !== undefined,
    settings,
  );
  onDelistedPlugins?.(delisted);
  return [...refused, ...notInstalled];
}

export interface ClaudePartsLeftOut {
  readonly plugins: readonly string[];
  readonly variables: readonly string[];
}

export function claudePartsLeftOut(
  options: Pick<QueryOptions, 'cwd' | 'env'>,
  rules: ClaudeOwnPluginRules,
  homeMcp: ClaudeHomeMcp | undefined,
  given: Readonly<Record<string, string>>,
  leavesOutProject = false,
): ClaudePartsLeftOut {
  const { lost } = checkOwnPlugins(options, rules, homeMcp !== undefined);
  const folders = settingsFolders(options);
  const ofPerson = leavesOutProject
    ? ambientPluginIds(options, pluginsOfPerson(folders.configDirs), {
        ...folders,
        projectPaths: [],
      })
    : lost;
  return {
    plugins: lost.filter((id) => ofPerson.includes(id)),
    variables: (homeMcp?.variableNames ?? []).filter(
      (name) => given[name] === undefined && options.env?.[name] === undefined,
    ),
  };
}

function skillAndCommandFolders(
  configDirs: readonly string[],
  cwd: string | undefined,
): Pick<ClaudeNamedSkillPlaces, 'skills' | 'commands'> {
  const folders = [
    ...configDirs,
    ...(cwd === undefined ? [] : foldersAbove(cwd)).map((folder) =>
      path.join(folder, '.claude'),
    ),
  ];
  return {
    skills: folders.map((folder) => path.join(folder, 'skills')),
    commands: folders.map((folder) => path.join(folder, 'commands')),
  };
}

function claudeSkillPlaces(
  options: QueryOptions,
  ownPlugins: ClaudeOwnPluginRules,
): ClaudeNamedSkillPlaces {
  const picked = (options.plugins ?? []).map(({ path: installPath }) => ({
    installPath,
  }));
  if (!options.settingSources?.length)
    return { skills: [], commands: [], plugins: picked };
  const { cwd, configDirs } = settingsFolders(options);
  const startsMcpServers = options.strictMcpConfig === false;
  const { loadedFrom } = checkOwnPlugins(options, ownPlugins, startsMcpServers);
  return {
    ...skillAndCommandFolders(configDirs, cwd),
    plugins: [...picked, ...loadedFrom],
  };
}

export function withClaudeSkillCommandNotes(
  options: QueryOptions,
  ownPlugins: ClaudeOwnPluginRules,
  hide: (text: string) => unknown,
  onCommandsLeftOut?: (skill: string) => void,
): QueryOptions {
  return withClaudeSkillNotes(options, {
    places: () => claudeSkillPlaces(options, ownPlugins),
    hide,
    onCommandsLeftOut,
  });
}

export function withGatedClaudeSkillCommands(
  options: QueryOptions,
  ownPlugins: ClaudeOwnPluginRules,
  gate: Omit<ClaudeSkillGate, 'places'>,
): QueryOptions {
  return withClaudeSkillGate(options, {
    ...gate,
    places: () => claudeSkillPlaces(options, ownPlugins),
  });
}

function usesAnotherConfigDir(
  cwd: string,
  environment: Readonly<Record<string, string | undefined>>,
  configDirs: readonly string[],
): boolean {
  const configured = environment.CLAUDE_CONFIG_DIR?.trim();
  if (!configured) return false;
  const folder = path.resolve(cwd, configured);
  return (
    !configDirs.some((dir) => isSameClaudePath(dir, folder)) &&
    lstatSync(folder, { throwIfNoEntry: false }) !== undefined
  );
}

export function claudeProjectServerAdmissionsIn(
  cwd: string,
  { serverAdmissions = [] }: Pick<ClaudeOwnPluginRules, 'serverAdmissions'>,
): readonly ClaudeProjectServerAdmission[] {
  const folder =
    serverAdmissions.length > 0
      ? projectFolderOf(settingsFolders({ cwd }))
      : undefined;
  return serverAdmissions.filter((each) => each.folder === folder);
}

export function claudeProjectServersIn(
  cwd: string,
  environment: Readonly<Record<string, string | undefined>>,
  rules: Pick<ClaudeOwnPluginRules, 'admissions' | 'modsDisabled'>,
): readonly ClaudeProjectServers[] {
  const options = {
    cwd,
    env: { ...environment, CLAUDE_CONFIG_DIR: undefined },
  };
  return usesAnotherConfigDir(
    cwd,
    environment,
    settingsFolders(options).configDirs,
  )
    ? []
    : checkOwnPlugins(options, rules, true).projectServers();
}

export async function claudeSetupNeedsApp(
  cwd: string,
  environment: Readonly<Record<string, string | undefined>>,
  rules: ClaudeOwnPluginRules,
  {
    startsServers,
    fullAccess,
    appKeepsMissingPluginsOff,
    personIsAsked,
    picked,
    claudeFolder,
    attended = true,
    leavesOutProject = false,
  }: {
    readonly attended?: boolean;
    readonly leavesOutProject?: boolean;
    readonly claudeFolder?: string | null | undefined;
    readonly picked: readonly ClaudeLoadedPlugin[];
    readonly startsServers: boolean;
    readonly fullAccess: boolean;
    readonly appKeepsMissingPluginsOff: boolean;
    readonly personIsAsked: boolean;
  },
  signal: AbortSignal,
): Promise<boolean> {
  const options = {
    cwd,
    env: {
      ...environment,
      CLAUDE_CONFIG_DIR: undefined,
      ...(typeof claudeFolder === 'string' &&
        claudePlaceEnvironment(claudeFolder)),
    },
  };
  const folders = settingsFolders(options);
  const { configDirs, gitRoot } = folders;
  if (
    claudeFolder === undefined &&
    usesAnotherConfigDir(cwd, environment, configDirs)
  )
    return true;
  const turnLeavesOutWhatNeedsAPerson = !attended;
  if (turnLeavesOutWhatNeedsAPerson) return false;
  const own = checkOwnPlugins(
    options,
    rules,
    startsServers,
    leavesOutProject
      ? pluginsOfPerson(configDirs)
      : pluginSettings(options, readPluginSettingsFiles),
    leavesOutProject ? { ...folders, projectPaths: [] } : folders,
  );
  const lost = own.lost.filter((id) => !own.delisted.includes(id));
  if (lost.length > 0) {
    const asked = personIsAsked ? own.projectServers() : [];
    if (lost.some((id) => !asked.some(({ pluginId }) => pluginId === id)))
      return true;
  }
  if (own.notInstalled.length > 0 && !appKeepsMissingPluginsOff) return true;
  if (
    startsServers &&
    !leavesOutProject &&
    !homeMcpOf(
      { cwd, gitRoot, mainRoot: gitRoot && localSettingsRoot(gitRoot) },
      options.env,
      own.mcpServers,
    )
  )
    return true;
  const losesNoSkillCommand =
    fullAccess ||
    !(await mayRunClaudeCommandsUnasked({
      cwds: leavesOutProject ? [] : [cwd],
      env: claudeFolder === undefined ? environment : options.env,
    }));
  if (losesNoSkillCommand) return false;
  return mayRunClaudeSkillShell(
    {
      ...skillAndCommandFolders(configDirs, leavesOutProject ? undefined : cwd),
      plugins: [...picked, ...own.loadedFrom],
      ...(!leavesOutProject && { foundBelow: cwd }),
    },
    signal,
  );
}

export interface ClaudeProjectSettingsPolicy {
  readonly localMemoryEnabled: boolean;
  readonly routeEnv?: Readonly<Record<string, string>>;
  readonly leased: boolean;
  readonly homeMcp?: ClaudeHomeMcp;
  readonly homeMcpVariables?: Readonly<Record<string, string>>;
  readonly ownServerVariables?: Readonly<Record<string, string>>;
  readonly ownPlugins?: ClaudeOwnPluginRules;
  readonly fixedPayer?: boolean;
  readonly fixedModelIds?: readonly string[];
  readonly skillsRunNoShell?: boolean;
  readonly runsNoSchedules?: boolean;
  readonly onDelistedPlugins?: (plugins: readonly string[]) => void;
}

export function withClaudeProjectSettings(
  options: QueryOptions,
  policy: ClaudeProjectSettingsPolicy,
): QueryOptions {
  const guarded = withClaudeApprovalFallback(options);
  const kept = { ...ownSettings(guarded) };
  delete kept.autoMemoryEnabled;
  const routed = policy.leased || policy.routeEnv !== undefined;
  const { homeMcp, homeMcpVariables = {}, ownServerVariables } = policy;
  const fixed = policy.fixedPayer === true;
  const plugins = pluginSettings(options);
  return {
    ...guarded,
    ...((routed || homeMcp) && {
      env: {
        ...Object.fromEntries(
          Object.entries(homeMcpVariables).filter(([name]) =>
            homeMcp?.variableNames.includes(name),
          ),
        ),
        ...guarded.env,
        ...(routed && CLAUDE_HOST_ROUTED_ENV),
      },
    }),
    ...(homeMcp && { strictMcpConfig: false }),
    ...(homeMcp &&
      ownServerVariables && {
        mcpServers: {
          ...ownServersWith(homeMcp, ownServerVariables),
          ...guarded.mcpServers,
        },
      }),
    settingSources: [...SETTING_SOURCES],
    settings: {
      ...kept,
      ...nativeMemorySettingsOverride(policy.localMemoryEnabled),
      ...(homeMcp && {
        disabledMcpjsonServers: [
          ...(kept.disabledMcpjsonServers ?? []),
          ...homeMcp.unapprovedServers,
        ],
      }),
      ...((routed || fixed) && { apiKeyHelper: '' }),
      ...(fixed && { customHeadersHelper: '' }),
      ...(policy.skillsRunNoShell && { disableSkillShellExecution: true }),
      ...(fixed &&
        options.model !== undefined && {
          modelOverrides: Object.fromEntries(
            [options.model, ...(policy.fixedModelIds ?? [])].map((id) => [
              id,
              id,
            ]),
          ),
        }),
      env: {
        ...((routed || fixed) && leaseSettingsEnv(policy.routeEnv)),
        ...(fixed && SIGN_IN_ENV),
        ...kept.env,
        ...(policy.ownPlugins && CLAUDE_OWN_PLUGIN_PLACES),
        ...(policy.runsNoSchedules && CLAUDE_SCHEDULER_OFF),
        CLAUDE_CODE_PLUGIN_DIRS: '',
      },
      ...(policy.ownPlugins && {
        extraKnownMarketplaces: {
          ...kept.extraKnownMarketplaces,
          ...marketplacesTheProjectMayNotReplace(pluginChoices(plugins)),
        },
      }),
      enabledPlugins: {
        ...kept.enabledPlugins,
        ...Object.fromEntries(
          pluginsKeptOff(options, policy, plugins).map(
            (id): [string, false] => [id, false],
          ),
        ),
      },
    },
  };
}
