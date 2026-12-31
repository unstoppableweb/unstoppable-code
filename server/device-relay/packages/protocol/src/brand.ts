export type BrandSchemaVersion = 5;

export type CanopyRuntimeMode = 'prod' | 'rc' | 'dev';

export type CanopySecureStorageMode = 'prod' | 'rc' | 'internal' | 'dev';

export type BrandReleaseFlavor = 'internal' | 'rc' | 'stable';

export type ProductBuild = BrandReleaseFlavor | 'dev';

export interface BrandBuildIdentity {
  readonly brandId: string;
  readonly build: ProductBuild;
}

export function productBuild(value: unknown): ProductBuild {
  if (
    value === 'stable' ||
    value === 'internal' ||
    value === 'rc' ||
    value === 'dev'
  ) {
    return value;
  }
  throw new Error('Invalid compiled product build.');
}

export function brandBuildIdentity(
  brandId: string,
  build: unknown,
): BrandBuildIdentity {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(brandId)) {
    throw new Error('Invalid compiled brand identity.');
  }
  return Object.freeze({ brandId, build: productBuild(build) });
}

export function buildIdentityDefines(
  brandId: string,
  build: unknown,
  testBuild: boolean,
): Record<string, string> {
  return {
    __CANOPY_BUILD_IDENTITY__: JSON.stringify(
      brandBuildIdentity(brandId, build),
    ),
    __CANOPY_TEST_DATA_OVERRIDES__: JSON.stringify(testBuild),
  };
}

export const BRAND_THEME_TOKEN_NAMES = [
  'bgBase',
  'bgCard',
  'bgSecondary',
  'bgMuted',
  'bgAccent',
  'bgAccentSubtle',
  'bgDestructive',
  'bgDestructiveSubtle',
  'bgSidebar',
  'bgPopover',
  'bgSuccess',
  'bgSuccessSubtle',
  'bgWarning',
  'bgWarningSubtle',
  'bgInfo',
  'bgInfoSubtle',
  'fgPrimary',
  'fgSecondary',
  'fgEmphasis',
  'border',
  'ring',
  'shadowSm',
  'shadowMd',
  'shadowLg',
  'shadowXl',
  'shadowFocus',
  'radius',
] as const;

export type BrandThemeTokenName = (typeof BRAND_THEME_TOKEN_NAMES)[number];

export const BRAND_THEME_ENGINE_IDS = ['ui-kit-v1'] as const;

export type BrandThemeEngineId = (typeof BRAND_THEME_ENGINE_IDS)[number];

export const BRAND_COLOR_MODES = ['light', 'dark', 'system'] as const;

export type BrandColorMode = (typeof BRAND_COLOR_MODES)[number];

export interface BrandThemeRecipeBase {
  lighter?: string;
  light: string;
  dark: string;
  darker?: string;
}

export interface BrandThemeRecipeTuning {
  neutralTintScale: number;
  surfaceStepScale: number;
  lineAlpha: number;
  maxChroma: number;
  accentChromaScale: number;
  semanticContrastRatio: number;
  solidTone: number;
  mutedAlpha: number;
}

export interface BrandThemeRecipe {
  engine: BrandThemeEngineId;
  base: BrandThemeRecipeBase;
  accent: string;
  contrast?: number;
  neutralTint?: number;
  surfaceHue?: number;
  borderContrast?: number;
  darkAccentTone?: number;
  tuning?: Partial<BrandThemeRecipeTuning>;
  radius?: string;
}

export type BrandThemeSemanticTokens = Readonly<Record<string, string>>;

export interface BrandThemePrimitiveValue {
  srgb: string;
  displayP3: string;
  oklch: string;
}

export type BrandThemePrimitiveTokens = Readonly<
  Record<string, BrandThemePrimitiveValue>
>;

export type BrandThemeModeTokens = Record<BrandThemeTokenName, string> & {
  primitives: BrandThemePrimitiveTokens;
  semantic: BrandThemeSemanticTokens;
  displayP3: BrandThemeSemanticTokens;
  cssBindings: BrandThemeSemanticTokens;
  displayP3CssBindings: BrandThemeSemanticTokens;
};

export interface BrandThemeSwatchColors {
  background: string;
  accent: string;
}

export interface BrandDefaultThemeDefinition {
  id: 'default';
  label: string;
  recipe: Required<Omit<BrandThemeRecipe, 'base'>> & {
    base: Required<BrandThemeRecipeBase>;
  };
  swatch: {
    light: BrandThemeSwatchColors;
    dark: BrandThemeSwatchColors;
  };
  light: BrandThemeModeTokens;
  dark: BrandThemeModeTokens;
}

export interface BrandThemeDefinition {
  defaultColorMode: BrandColorMode;
  default: BrandDefaultThemeDefinition;
}

export interface BrandWebMobileApps {
  appStoreUrl?: string;
  playStoreUrl?: string;
  androidPackage?: string;
  androidCertFingerprints?: string[];
  androidAppLinkHosts?: string[];
}

export interface BrandWebMarketingLink {
  label: string;
  href: string;
}

export interface BrandWebMarketingLinkGroup {
  heading: string;
  links: BrandWebMarketingLink[];
}

export interface BrandWebMarketing {
  demoUrl: string;
  chatUrl: string;
  legacySiteOrigin: string;
  copyrightHolder: string;
  footerLinkGroups: BrandWebMarketingLinkGroup[];
  footerUtilityLinks: BrandWebMarketingLink[];
  socialLinks: BrandWebMarketingLink[];
  sourceRepository?: BrandSourceRepository;
  canonicalOrigin?: string;
  homebrewCask?: string;
}

export interface BrandSourceRepository {
  url: string;
  license: string;
}

export interface BrandLinuxPackaging {
  maintainerEmail: string;
}

export interface BrandCore {
  schemaVersion: BrandSchemaVersion;
  id: string;
  displayName: string;
  shortName: string;
  internalName: string;
  cliName: string;
  linux?: BrandLinuxPackaging;
  appId: string;
  description: string;
  author: string;
  serverDisplayName: string;
  theme: BrandThemeDefinition;

  storage: {
    buildDataDirNames?: Readonly<Record<ProductBuild, string>>;
    dataDirNames: {
      prod: string[];
      rc: string[];
      dev: string[];
    };
    secureDataDirNames: {
      prod: string;
      rc: string;
      internal: string;
      dev: string;
    };
    configFileNames: string[];
    projectConfigDirNames: string[];
  };

  environment: {
    prefixes: string[];
  };

  tools: {
    namespace: string;
  };

  desktopIntegration: {
    routePrefix: `/${string}`;
    tokenHeaderName: string;
    tokenEnvVar: string;
  };

  copilot?: {
    gitHubAppClientId: string;
  };

  web: {
    hostnames: string[];
    apiNamespace: string;
    wellKnownNamespace: string;
    title: string;
    description: string;
    mobileApps?: BrandWebMobileApps;
    supportEmail?: string;
    legalEmail?: string;
    privacyEmail?: string;
    demoUrl?: string;
    marketing?: BrandWebMarketing;
  };

  release: {
    enabled: BrandReleaseFlavor[];
    artifactPrefix: string;
  };
}

export interface BrandPackManifestAssets {
  logoSvg: string;
  loadingMaskSvg?: string;
  appIconPng: string;
  macIconIcns?: string;
  macIconComposer?: string;
  windowsIconIco?: string;
  linuxIconDir?: string;
  webIconPng?: string;
  faviconLightSvg?: string;
  faviconDarkSvg?: string;
}

export interface BrandPackManifestDefaultThemeDefinition {
  id: 'default';
  label: string;
  recipe: BrandThemeRecipe;
}

export interface BrandPackManifestThemeDefinition {
  defaultColorMode?: BrandColorMode;
  default: BrandPackManifestDefaultThemeDefinition;
}

export interface BrandPackManifest extends Omit<BrandCore, 'theme'> {
  theme: BrandPackManifestThemeDefinition;
  assets: BrandPackManifestAssets;
}

export interface DesktopBrandAssets {
  logoSvg: string;
  loadingMaskSvg?: string;
  logoSvgPath: string;
  appIconPng: string;
  macIconIcns: string;
  windowsIconIco: string;
  linuxIconDir: string;
  webIconPng: string;
}

export interface DesktopBrandRuntime extends BrandCore {
  assets: DesktopBrandAssets;
}

export interface WebBrandAssets {
  logoSvgUrl: string;
  logoSvgContent: string;
  appIconPngUrl: string;
  webIconPngUrl: string;
  faviconSvgUrl?: string;
}

export interface WebBrandRuntime extends BrandCore {
  assets: WebBrandAssets;
}

export interface WebBrandsArtifact {
  readonly WEB_BRANDS: readonly WebBrandRuntime[];
  readonly BRAND_BY_HOSTNAME: ReadonlyMap<string, WebBrandRuntime>;
}

export function getBrandUpdateChannelName(
  brand: Pick<BrandCore, 'id' | 'release'>,
): string {
  return brand.id === 'canopy' ? 'latest' : brand.release.artifactPrefix;
}

export function getBrandUpdateChannelFilename(
  channel: string,
  platform: string,
  arch?: string,
): string {
  if (platform === 'darwin') {
    return `${channel}-mac.yml`;
  }
  if (platform === 'win32') {
    return `${channel}.yml`;
  }

  const archSuffix = arch === undefined || arch === 'x64' ? '' : `-${arch}`;
  return `${channel}-linux${archSuffix}.yml`;
}

export function daemonName(brand: Pick<BrandCore, 'cliName'>): string {
  return `${brand.cliName}d`;
}

export function joinDesktopIntegrationRoute(
  routePrefix: BrandCore['desktopIntegration']['routePrefix'],
  trailing: string,
): string {
  const prefix = routePrefix.endsWith('/')
    ? routePrefix.slice(0, -1)
    : routePrefix;
  const tail = trailing.startsWith('/') ? trailing : `/${trailing}`;
  return `${prefix}${tail}`;
}

export interface DesktopIntegrationRoutes {
  readonly routePrefix: BrandCore['desktopIntegration']['routePrefix'];
  readonly mcpWorktreeSession: string;
  readonly hooksClaudeTerminalWorktreeSession: string;
  readonly hooksClaudeTerminalMcpHeaders: string;
  readonly mcpProxy: string;
}

export function buildDesktopIntegrationRoutes(
  brand: Pick<BrandCore, 'desktopIntegration'>,
): DesktopIntegrationRoutes {
  const prefix = brand.desktopIntegration.routePrefix;
  return {
    routePrefix: prefix,
    mcpWorktreeSession: joinDesktopIntegrationRoute(
      prefix,
      '/mcp/worktree-session',
    ),
    hooksClaudeTerminalWorktreeSession: joinDesktopIntegrationRoute(
      prefix,
      '/hooks/claude-terminal/worktree-session',
    ),
    hooksClaudeTerminalMcpHeaders: joinDesktopIntegrationRoute(
      prefix,
      '/hooks/claude-terminal/mcp-headers',
    ),
    mcpProxy: joinDesktopIntegrationRoute(prefix, '/mcp/proxy'),
  };
}

export interface InjectedToolNamesForBrand {
  readonly claude: {
    readonly askUserQuestion: string;
    readonly getScriptOutput: string;
    readonly getGitPreferences: string;
    readonly saveMemory: string;
    readonly searchMemory: string;
    readonly searchChats: string;
    readonly readChatExcerpt: string;
    readonly readMemory: string;
    readonly readPipelineYaml: string;
    readonly showFiles: string;
    readonly showCapabilities: string;
    readonly showVisual: string;
    readonly previewVisual: string;
    readonly getFileComments: string;
    readonly respondToFileComment: string;
    readonly searchActions: string;
    readonly dispatchAction: string;
    readonly searchWatchers: string;
    readonly setupWatchers: string;
    readonly watchGithubItems: string;
    readonly getGithubPullRequestStatus: string;
    readonly watchCommand: string;
    readonly scheduleWakeup: string;
    readonly deleteWatchers: string;
    readonly setAutoArchive: string;
    readonly setWorkEntryAutoDelete: string;
    readonly setBaseBranch: string;
    readonly startForkedAgent: string;
    readonly startBranchedAgent: string;
    readonly getCodeGraphContext: string;
    readonly buildOrUpdateCodeGraph: string;
    readonly queryCodeGraph: string;
    readonly searchCodeGraph: string;
    readonly explainCodeSymbol: string;
    readonly getImpactRadius: string;
    readonly detectChangedSymbols: string;
    readonly compareChangeImpact: string;
    readonly getReviewContext: string;
    readonly searchDeferredTools: string;
    readonly loadDeferredTools: string;
    readonly addLedgerEntry: string;
    readonly searchLedgerEntries: string;
    readonly updateLedgerEntry: string;
    readonly delegateTask: string;
    readonly getDelegateOutput: string;
    readonly inspectDelegate: string;
    readonly listDelegates: string;
    readonly stopDelegate: string;
    readonly manageDelegateWorktree: string;
    readonly messageDelegate: string;
    readonly requestSteering: string;
    readonly requestSecrets: string;
    readonly runWithSecrets: string;
    readonly writeSecretsFile: string;
  };
  readonly codex: {
    readonly askUserQuestion: string;
    readonly getScriptOutput: string;
    readonly getGitPreferences: string;
    readonly saveMemory: string;
    readonly searchMemory: string;
    readonly searchChats: string;
    readonly readChatExcerpt: string;
    readonly readMemory: string;
    readonly readPipelineYaml: string;
    readonly showFiles: string;
    readonly showCapabilities: string;
    readonly showVisual: string;
    readonly previewVisual: string;
    readonly getFileComments: string;
    readonly respondToFileComment: string;
    readonly searchActions: string;
    readonly dispatchAction: string;
    readonly searchWatchers: string;
    readonly setupWatchers: string;
    readonly watchGithubItems: string;
    readonly getGithubPullRequestStatus: string;
    readonly watchCommand: string;
    readonly scheduleWakeup: string;
    readonly deleteWatchers: string;
    readonly setAutoArchive: string;
    readonly setWorkEntryAutoDelete: string;
    readonly setBaseBranch: string;
    readonly startForkedAgent: string;
    readonly startBranchedAgent: string;
    readonly getCodeGraphContext: string;
    readonly buildOrUpdateCodeGraph: string;
    readonly queryCodeGraph: string;
    readonly searchCodeGraph: string;
    readonly explainCodeSymbol: string;
    readonly getImpactRadius: string;
    readonly detectChangedSymbols: string;
    readonly compareChangeImpact: string;
    readonly getReviewContext: string;
    readonly searchDeferredTools: string;
    readonly loadDeferredTools: string;
    readonly addLedgerEntry: string;
    readonly searchLedgerEntries: string;
    readonly updateLedgerEntry: string;
    readonly delegateTask: string;
    readonly getDelegateOutput: string;
    readonly inspectDelegate: string;
    readonly listDelegates: string;
    readonly stopDelegate: string;
    readonly manageDelegateWorktree: string;
    readonly messageDelegate: string;
    readonly requestSteering: string;
    readonly requestSecrets: string;
    readonly runWithSecrets: string;
    readonly writeSecretsFile: string;
  };
  readonly appAdvisor: {
    readonly claudeNamespacePrefix: string;
    readonly codexNamespacePrefix: string;
  };
}

export function buildInjectedToolNamesForBrand(
  brand: Pick<BrandCore, 'tools'>,
): InjectedToolNamesForBrand {
  const namespace = brand.tools.namespace;
  return {
    claude: {
      askUserQuestion: `mcp__${namespace}_ui__AskUserQuestion`,
      getScriptOutput: `mcp__${namespace}__GetScriptOutput`,
      getGitPreferences: `mcp__${namespace}__GetGitPreferences`,
      saveMemory: `mcp__${namespace}__SaveMemory`,
      searchMemory: `mcp__${namespace}__SearchMemory`,
      searchChats: `mcp__${namespace}__SearchChats`,
      readChatExcerpt: `mcp__${namespace}__ReadChatExcerpt`,
      readMemory: `mcp__${namespace}__ReadMemory`,
      readPipelineYaml: `mcp__${namespace}__ReadPipelineYaml`,
      showFiles: `mcp__${namespace}__ShowFiles`,
      showCapabilities: `mcp__${namespace}__ShowCapabilities`,
      showVisual: `mcp__${namespace}__ShowVisual`,
      previewVisual: `mcp__${namespace}__PreviewVisual`,
      getFileComments: `mcp__${namespace}__GetFileComments`,
      respondToFileComment: `mcp__${namespace}__RespondToFileComment`,
      searchActions: `mcp__${namespace}__SearchActions`,
      dispatchAction: `mcp__${namespace}__DispatchAction`,
      searchWatchers: `mcp__${namespace}__SearchWatchers`,
      setupWatchers: `mcp__${namespace}__SetupWatchers`,
      watchGithubItems: `mcp__${namespace}__WatchGitHubItems`,
      getGithubPullRequestStatus: `mcp__${namespace}__GetGitHubPullRequestStatus`,
      watchCommand: `mcp__${namespace}__WatchCommand`,
      scheduleWakeup: `mcp__${namespace}__ScheduleWakeup`,
      deleteWatchers: `mcp__${namespace}__DeleteWatchers`,
      setAutoArchive: `mcp__${namespace}__SetChatAutoArchive`,
      setWorkEntryAutoDelete: `mcp__${namespace}__SetWorkEntryAutoDelete`,
      setBaseBranch: `mcp__${namespace}__SetBaseBranch`,
      startForkedAgent: `mcp__${namespace}__StartForkedAgent`,
      startBranchedAgent: `mcp__${namespace}__StartBranchedAgent`,
      getCodeGraphContext: `mcp__${namespace}__GetCodeGraphContext`,
      buildOrUpdateCodeGraph: `mcp__${namespace}__BuildOrUpdateCodeGraph`,
      queryCodeGraph: `mcp__${namespace}__QueryCodeGraph`,
      searchCodeGraph: `mcp__${namespace}__SearchCodeGraph`,
      explainCodeSymbol: `mcp__${namespace}__ExplainCodeSymbol`,
      getImpactRadius: `mcp__${namespace}__GetImpactRadius`,
      detectChangedSymbols: `mcp__${namespace}__DetectChangedSymbols`,
      compareChangeImpact: `mcp__${namespace}__CompareChangeImpact`,
      getReviewContext: `mcp__${namespace}__GetReviewContext`,
      searchDeferredTools: `mcp__${namespace}__SearchDeferredTools`,
      loadDeferredTools: `mcp__${namespace}__LoadDeferredTools`,
      addLedgerEntry: `mcp__${namespace}__AddFeedEntry`,
      searchLedgerEntries: `mcp__${namespace}__SearchFeedEntries`,
      updateLedgerEntry: `mcp__${namespace}__UpdateFeedEntry`,
      delegateTask: `mcp__${namespace}__DelegateTask`,
      getDelegateOutput: `mcp__${namespace}__GetDelegateOutput`,
      inspectDelegate: `mcp__${namespace}__InspectDelegate`,
      listDelegates: `mcp__${namespace}__ListDelegates`,
      stopDelegate: `mcp__${namespace}__StopDelegate`,
      manageDelegateWorktree: `mcp__${namespace}__ManageDelegateWorktree`,
      messageDelegate: `mcp__${namespace}__MessageDelegate`,
      requestSteering: `mcp__${namespace}__RequestSteering`,
      requestSecrets: `mcp__${namespace}_ui__RequestSecrets`,
      runWithSecrets: `mcp__${namespace}__RunWithSecrets`,
      writeSecretsFile: `mcp__${namespace}__WriteSecretsFile`,
    },
    codex: {
      askUserQuestion: `${namespace}_ask_user_question`,
      getScriptOutput: `${namespace}_get_script_output`,
      getGitPreferences: `${namespace}_get_git_preferences`,
      saveMemory: `${namespace}_save_memory`,
      searchMemory: `${namespace}_search_memory`,
      searchChats: `${namespace}_search_chats`,
      readChatExcerpt: `${namespace}_read_chat_excerpt`,
      readMemory: `${namespace}_read_memory`,
      readPipelineYaml: `${namespace}_read_pipeline_yaml`,
      showFiles: `${namespace}_show_files`,
      showCapabilities: `${namespace}_show_capabilities`,
      showVisual: `${namespace}_show_visual`,
      previewVisual: `${namespace}_preview_visual`,
      getFileComments: `${namespace}_get_file_comments`,
      respondToFileComment: `${namespace}_respond_to_file_comment`,
      searchActions: `${namespace}_search_actions`,
      dispatchAction: `${namespace}_dispatch_action`,
      searchWatchers: `${namespace}_search_watchers`,
      setupWatchers: `${namespace}_setup_watchers`,
      watchGithubItems: `${namespace}_watch_github_items`,
      getGithubPullRequestStatus: `${namespace}_get_github_pull_request_status`,
      watchCommand: `${namespace}_watch_command`,
      scheduleWakeup: `${namespace}_schedule_wakeup`,
      deleteWatchers: `${namespace}_delete_watchers`,
      setAutoArchive: `${namespace}_set_chat_auto_archive`,
      setWorkEntryAutoDelete: `${namespace}_set_work_entry_auto_delete`,
      setBaseBranch: `${namespace}_set_base_branch`,
      startForkedAgent: `${namespace}_start_forked_agent`,
      startBranchedAgent: `${namespace}_start_branched_agent`,
      getCodeGraphContext: `${namespace}_get_code_graph_context`,
      buildOrUpdateCodeGraph: `${namespace}_build_or_update_code_graph`,
      queryCodeGraph: `${namespace}_query_code_graph`,
      searchCodeGraph: `${namespace}_search_code_graph`,
      explainCodeSymbol: `${namespace}_explain_code_symbol`,
      getImpactRadius: `${namespace}_get_impact_radius`,
      detectChangedSymbols: `${namespace}_detect_changed_symbols`,
      compareChangeImpact: `${namespace}_compare_change_impact`,
      getReviewContext: `${namespace}_get_review_context`,
      searchDeferredTools: `${namespace}_search_deferred_tools`,
      loadDeferredTools: `${namespace}_load_deferred_tools`,
      addLedgerEntry: `${namespace}_add_feed_entry`,
      searchLedgerEntries: `${namespace}_search_feed_entries`,
      updateLedgerEntry: `${namespace}_update_feed_entry`,
      delegateTask: `${namespace}_spawn_delegate`,
      getDelegateOutput: `${namespace}_get_delegate_output`,
      inspectDelegate: `${namespace}_inspect_delegate`,
      listDelegates: `${namespace}_list_delegates`,
      stopDelegate: `${namespace}_stop_delegate`,
      manageDelegateWorktree: `${namespace}_manage_delegate_worktree`,
      messageDelegate: `${namespace}_message_delegate`,
      requestSteering: `${namespace}_request_steering`,
      requestSecrets: `${namespace}_request_secrets`,
      runWithSecrets: `${namespace}_run_with_secrets`,
      writeSecretsFile: `${namespace}_write_secrets_file`,
    },
    appAdvisor: {
      claudeNamespacePrefix: `mcp__${namespace}_app_advisor__`,
      codexNamespacePrefix: `${namespace}_app_advisor_`,
    },
  };
}

export interface BrandPathPrefix {
  readonly api: string;
  readonly wellKnown: string;
}

export function buildBrandPathPrefix(
  brand: Pick<BrandCore, 'web'>,
): BrandPathPrefix {
  return {
    api: `/api/v1/${brand.web.apiNamespace}`,
    wellKnown: `/.well-known/${brand.web.wellKnownNamespace}`,
  };
}

function buildThemeDeclarations(tokens: BrandThemeModeTokens): string {
  return [
    ...Object.entries(tokens.primitives).map(
      ([tokenName, value]) => `  --primitive-${tokenName}: ${value.srgb};`,
    ),
    ...Object.entries(tokens.cssBindings).map(
      ([tokenName, value]) => `  --${tokenName}: ${value};`,
    ),
    `  --radius: ${tokens.radius};`,
  ].join('\n');
}

function buildDisplayP3ThemeDeclarations(tokens: BrandThemeModeTokens): string {
  return [
    ...Object.entries(tokens.primitives).map(
      ([tokenName, value]) => `  --primitive-${tokenName}: ${value.displayP3};`,
    ),
    ...Object.entries(tokens.displayP3CssBindings).map(
      ([tokenName, value]) => `  --${tokenName}: ${value};`,
    ),
  ].join('\n');
}

export function buildBrandDefaultThemeCss(
  theme: BrandDefaultThemeDefinition,
): string {
  return [
    ':root:not([data-theme]) {',
    buildThemeDeclarations(theme.light),
    '}',
    '',
    ':root:not([data-theme]).dark {',
    buildThemeDeclarations(theme.dark),
    '}',
    '',
    '@supports (color: color(display-p3 1 1 1)) {',
    '  :root:not([data-theme]) {',
    buildDisplayP3ThemeDeclarations(theme.light)
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    '  }',
    '',
    '  :root:not([data-theme]).dark {',
    buildDisplayP3ThemeDeclarations(theme.dark)
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    '  }',
    '}',
  ].join('\n');
}

export function buildBrandColorScopeThemeCss(
  theme: BrandDefaultThemeDefinition,
  mode: 'light' | 'dark',
): string {
  const selector = `:root:not([data-theme]) [data-color-scope='${mode}']`;
  const tokens = theme[mode];
  return [
    `${selector} {`,
    buildThemeDeclarations(tokens),
    '}',
    '',
    '@supports (color: color(display-p3 1 1 1)) {',
    `  ${selector} {`,
    buildDisplayP3ThemeDeclarations(tokens)
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n'),
    '  }',
    '}',
  ].join('\n');
}

export interface WebBrandResolverContract {
  resolveBrandFromHost(hostHeader: string | null): WebBrandRuntime;
  requireBrandForRequest(
    requestOrHeaders: Request | Headers,
  ): WebBrandRuntime | Response;
  getBrandPathPrefix(brand: WebBrandRuntime): BrandPathPrefix;
}

export interface CanopyDataDirContract {
  getCanopyDataDir(): string;
  getCanopySecureDataDir(): string;
  getCanopySecureStorageMode(): CanopySecureStorageMode;
  getInternalLegacySharedSecureDataDir(): string | null;
  getBrandDataDirCandidates(): string[];
  getBrandSecureDataDir(): string;
  getPrimaryBrandDataDir(): string;
  getResolvedCanopyDataDir(mode?: CanopyRuntimeMode): {
    path: string;
    source: 'override' | 'primary' | 'fallback' | 'fresh';
    allCandidates: string[];
  };
  getResolvedCanopySecureDataDir(mode?: CanopySecureStorageMode): {
    path: string;
    source: 'override' | 'primary' | 'fresh';
  };
  resetResolvedCanopyDataDirForTests(): void;
}

export interface ResolvedCanopyDataDir {
  path: string;
  source: 'override' | 'primary' | 'fallback' | 'fresh';
  allCandidates: string[];
}

export interface ResolvedCanopySecureDataDir {
  path: string;
  source: 'override' | 'primary' | 'fresh';
}

export interface BrandProjectConfigContract {
  getProjectConfigFileCandidates(repoPath: string): string[];
  getPrimaryProjectConfigFilePath(repoPath: string): string;
  findExistingProjectConfigFile(repoPath: string): Promise<string | null>;
  getProjectActionsDirCandidates(repoPath: string): string[];
  getProjectPipelinesDirCandidates(repoPath: string): string[];
}

export interface BrandEnvContract {
  brandEnvName(suffix: string): string;
  brandEnvCandidates(suffix: string): string[];
  getBrandEnv(
    env: Record<string, string | undefined>,
    suffix: string,
  ): string | undefined;
  setBrandEnv(
    target: Record<string, string>,
    suffix: string,
    value: string,
  ): void;
}

export interface BrandViteDefines {
  __CANOPY_BRAND_ID__: string;
  __CANOPY_BRAND_DISPLAY_NAME__: string;
  __CANOPY_BRAND_CLI_NAME__: string;
}
