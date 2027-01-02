'use client';

import type {
  HarnessCompatibility,
  ItemHarnessInstalls,
} from '@canopy/protocol/plugins';
import type { PluginMcpNavigationTarget } from '@canopy/ui-shared/components';
import {
  linkRecordedError,
  pluginDisplayName,
  recordedErrorOf,
  type UnifiedEntryAlternative,
  type UnifiedEntryBundledServerRow,
} from '@canopy/ui-shared';
import {
  type JSX,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  BuiltInProviderInstallStatus,
  HarnessCompatibilityHarness,
  MarketplacePluginExternalSource,
  PluginMcpServerInfo,
  PluginProvider,
} from '@canopy/protocol/plugins';
import {
  DetailFact,
  DetailFactError,
  DetailVersionUpdateFact,
  ProviderSupportIcons,
  TextLink,
  type DetailVersionUpdate,
} from '@canopy/ui-shared/components';
import { customizeHarnessTableRows } from './customizeHarnessTable';
import {
  Button,
  ErrorBanner,
  CenteredLoadingSpinner,
  DelayedLoadingPlaceholder,
  LoadingSpinner,
  McpSignInPendingActions,
  McpSignInPendingStatus,
  PluginDetailContent,
  PluginDetailSectionHeading,
  RefreshSpinner,
  StatusLabel,
  ToggleSwitch,
  type PluginDetailContentPlugin,
  type PluginHarnessConnectionRow,
  type MarkdownProps,
  type PluginDetailReadComponent,
} from '@canopy/ui-shared/components';
import {
  DetailActionBar,
  DetailActionSlotsProvider,
  DetailMoreItemsContributionProvider,
  DetailMoreItemsProvider,
  DetailMoreMenu,
  useDetailMoreItemContributions,
  ExecutionActionButton,
  MarketplaceShareButton,
  McpRowHealth,
  Skeleton,
  useDetailActionSlots,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import {
  ownHarnessSource,
  scannedAppConnectors,
  type MarketplaceShareAction,
  type WorksWithSource,
} from '@canopy/ui-shared/lib';
import type { HostAction } from '@canopy/ui-shared/lib/host-action';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  McpConnectActionButton,
  type McpConnectActionPhase,
} from './McpConnectActionButton';
import {
  PluginAlternatives,
  PluginVariantDifferences,
} from './PluginAlternatives';
import { trackCustomizeInstall } from './customizeTelemetry';
import {
  McpServerHealthSection,
  type McpServerHealthSectionProps,
} from './McpServerManagement';
import { Surface } from '@canopy/ui-shared/components';

export type PluginDetailMcpHealthTarget = Pick<
  McpServerHealthSectionProps,
  | 'targetKey'
  | 'status'
  | 'accountConnectionStatus'
  | 'configs'
  | 'testableConfigIds'
  | 'testConnection'
  | 'onTested'
>;

export interface PluginDetailMcpConnection {
  readonly label: string;
  readonly kind: 'connect' | 'reconnect';
  readonly action: HostAction<() => void>;
  readonly phase?: McpConnectActionPhase;
  readonly disabled?: boolean;
  readonly authorizationUrl?: string;
  readonly onCancel?: () => void;
  readonly error?: string | null;
}

export type PluginDetailMcpServerHealth =
  | {
      readonly kind: 'target';
      readonly target: PluginDetailMcpHealthTarget;
      readonly connection?: PluginDetailMcpConnection;
    }
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'unavailable';
      readonly reason: string;
      readonly connected?: boolean;
      readonly connection?: PluginDetailMcpConnection;
    };

export interface PluginDetailMcpHealth {
  readonly resolve: (
    server: PluginMcpServerInfo,
  ) => PluginDetailMcpServerHealth | undefined;
  readonly formatTimestamp?: (iso: string) => string;
}

export interface PluginDetailHostPlugin extends PluginDetailContentPlugin {
  builtIn?: boolean;
  curated?: boolean;
  externalSource?: MarketplacePluginExternalSource | string;
  cachedAt?: string;
  globalInstallStatus?: {
    claude?: BuiltInProviderInstallStatus;
    codex?: BuiltInProviderInstallStatus;
    checkedAt: string;
  };
  harnessInstalls?: Pick<ItemHarnessInstalls, 'companions'>;
}

export type PluginDetailInstallRequest =
  | { kind: 'external' }
  | { kind: 'providers'; providers: PluginProvider[] };

export interface PluginDetailInstallResult {
  plugin: PluginDetailHostPlugin;
  providerOutcomes?: Partial<
    Record<PluginProvider, { installed: boolean; error?: string }>
  >;
}

export interface PluginDetailRelatedItem {
  id: string;
  label: string;
}

export interface PluginDetailHostProps {
  plugin: PluginDetailHostPlugin;
  onBack?: () => void;
  loadDetail: () => Promise<PluginDetailHostPlugin>;
  readComponent: PluginDetailReadComponent;
  onInstall?: (
    request: PluginDetailInstallRequest,
  ) => Promise<PluginDetailInstallResult | PluginDetailHostPlugin>;
  onPluginUpdated?: (plugin: PluginDetailHostPlugin) => void;
  shareAction?: MarketplaceShareAction;
  headerActions?: ReactNode;
  idlePrimaryAction?: ReactNode;
  renderPrimaryAction?: (action: {
    onInstall: () => void;
    busy: boolean;
  }) => ReactNode;
  renderProviderCatalog?: (action: {
    onInstall: () => void;
    busy: boolean;
    error?: ReactNode;
  }) => JSX.Element;
  codexNativeAdd?: { readonly takeStart: () => boolean };
  headerIcon?: ReactNode;
  titleAs?: 'h1' | 'h2';
  mcpTarget?: PluginMcpNavigationTarget;
  authorDisplay?: string | null;
  updateNotice?: ReactNode;
  publisher?: ReactNode;
  versionUpdate?: DetailVersionUpdate;
  worksWithNotice?: ReactNode;
  statusContent?: ReactNode;
  harnessRows?: readonly PluginHarnessConnectionRow[];
  harnessCompatibility?: HarnessCompatibility;
  sharedContent?: ReactNode;
  mcpServerHealth?: PluginDetailMcpHealth;
  installContent?: ReactNode;
  onToggleCodexCompat?: (disabled: boolean) => Promise<PluginDetailHostPlugin>;
  onOpenRelated?: (id: string) => void;
  alternatives?: readonly UnifiedEntryAlternative[];
  onOpenSource?: () => void;
  sourceName?: string;
  onOpenEntryId?: (entryId: string) => void;
  onAddHarnessCopies?: (
    promised: readonly HarnessCompatibilityHarness[],
  ) => void;
  harnessesNotSetUp?: readonly HarnessCompatibilityHarness[];
  bundledServerRows?: readonly UnifiedEntryBundledServerRow[];
  relatedItems?: readonly PluginDetailRelatedItem[];
  relatedContent?: ReactNode;
  modsControl?: ReactNode;
  loading?: boolean;
  error?: string;
  truncated?: boolean;
  readme?: { body: string; truncated?: boolean };
  markdownOptions?: MarkdownProps['options'];
  needsInstall?: boolean;
  brandName?: string;
  compatibilityError?: string;
}

function ExternalSourceLink({
  source,
}: {
  source: NonNullable<PluginDetailHostPlugin['externalSource']>;
}): JSX.Element | null {
  const url = typeof source === 'string' ? source : source.url;
  if (url === undefined) return null;
  return (
    <TextLink
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      variant="quiet"
    >
      {url}
    </TextLink>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function providerLabel(provider: PluginProvider): string {
  return provider === 'claude' ? 'Claude' : 'Codex';
}

function installedPlugin(
  result: PluginDetailInstallResult | PluginDetailHostPlugin,
): PluginDetailHostPlugin {
  return 'plugin' in result ? result.plugin : result;
}

function providerOutcomes(
  result: PluginDetailInstallResult | PluginDetailHostPlugin,
): PluginDetailInstallResult['providerOutcomes'] {
  return 'plugin' in result ? result.providerOutcomes : undefined;
}

interface ProviderRow {
  provider: PluginProvider;
  applicable: boolean;
  available: boolean;
  installed: boolean;
  statusText: string;
}

const PROVIDERS: readonly PluginProvider[] = ['claude', 'codex'];

function providerRow(
  provider: PluginProvider,
  status: BuiltInProviderInstallStatus | undefined,
  hasFacet: boolean,
): ProviderRow {
  const applicable = hasFacet || status !== undefined;
  const available = status?.available ?? hasFacet;
  if (!available) {
    return {
      provider,
      applicable,
      available,
      installed: false,
      statusText: 'Not available for this plugin',
    };
  }
  if (!status) {
    return {
      provider,
      applicable,
      available,
      installed: false,
      statusText: 'Status unavailable',
    };
  }
  return {
    provider,
    applicable,
    available,
    installed: status.installed,
    statusText: status.installed
      ? status.enabled === false
        ? 'Installed, disabled'
        : 'Installed'
      : 'Not installed',
  };
}

interface BuiltInInstall {
  visibleRows: ProviderRow[];
  installable: PluginProvider[];
  installing: PluginProvider[] | null;
  message: {
    tone: 'success' | 'error';
    text: string;
    recorded?: true;
    provider?: PluginProvider;
    harness?: string;
  } | null;
  install: (providers: PluginProvider[], harness?: string) => Promise<void>;
}

function useBuiltInInstall(
  plugin: PluginDetailHostPlugin,
  onInstall: PluginDetailHostProps['onInstall'],
  onPluginUpdated: PluginDetailHostProps['onPluginUpdated'],
  codexNative: boolean,
): BuiltInInstall {
  const [installing, setInstalling] = useState<PluginProvider[] | null>(null);
  const [message, setMessage] = useState<BuiltInInstall['message']>(null);
  const rows = useMemo(
    () =>
      PROVIDERS.map((provider) =>
        providerRow(
          provider,
          plugin.globalInstallStatus?.[provider],
          provider === 'claude'
            ? plugin.facets?.claude !== undefined
            : plugin.facets?.codex !== undefined ||
                plugin.facets?.codexCompatibility !== undefined,
        ),
      ),
    [plugin],
  );
  const visibleRows = rows.some((row) => row.applicable)
    ? rows.filter((row) => row.applicable)
    : rows;
  const installable = visibleRows
    .filter((row) => row.available && !row.installed)
    .map((row) => row.provider);

  useEffect(() => {
    setInstalling(null);
    setMessage(null);
  }, [plugin.marketplaceId, plugin.name]);

  const install = async (
    providers: PluginProvider[],
    harness?: string,
  ): Promise<void> => {
    if (!onInstall) return;
    setInstalling(providers);
    setMessage(null);
    try {
      const request: PluginDetailInstallRequest = {
        kind: 'providers',
        providers,
      };
      const result = await trackCustomizeInstall(
        plugin,
        request,
        () => onInstall(request),
        providerOutcomes,
      );
      onPluginUpdated?.(installedPlugin(result));
      const outcomes = providerOutcomes(result);
      const failures = providers.filter(
        (provider) => outcomes?.[provider]?.installed === false,
      );
      if (failures.length > 0) {
        const failure = failures[0];
        setMessage({
          tone: 'error',
          ...(failures.length === 1 ? { provider: failure } : {}),
          ...(failures.length === 1 && harness !== undefined
            ? { harness }
            : {}),
          text:
            failures.length === providers.length && providers.length > 1
              ? `Could not install plugin: ${outcomes?.[failure]?.error ?? 'Unknown error.'}`
              : `Could not install to ${providerLabel(failure)}: ${outcomes?.[failure]?.error ?? 'Unknown error.'}`,
        });
      } else {
        setMessage({
          tone: 'success',
          text: `Installed to ${providers.map(providerLabel).join(' and ')}.`,
        });
      }
    } catch (error) {
      linkRecordedError(error, 'built-in-install-message');
      setMessage({
        tone: 'error',
        ...(recordedErrorOf(error) ? { recorded: true as const } : {}),
        text: codexNative
          ? errorMessage(error)
          : `Could not install plugin: ${errorMessage(error)}`,
      });
    } finally {
      setInstalling(null);
    }
  };

  return { visibleRows, installable, installing, message, install };
}

function BuiltInInstallMessage({
  state,
}: {
  state: BuiltInInstall;
}): JSX.Element | null {
  const { message } = state;
  if (!message) return null;
  return message.tone === 'success' ? (
    <p
      className="text-xs fg-secondary"
      data-testid="built-in-install-message"
      role="status"
    >
      {message.text}
    </p>
  ) : (
    <ErrorBanner
      errorSource="built-in-install-message"
      errorRecordingDisabled={message.recorded === true}
      error={message.text}
      testId="built-in-install-message"
    />
  );
}

export function PluginDetailHost({
  plugin,
  onBack,
  loadDetail,
  readComponent,
  onInstall,
  onPluginUpdated,
  shareAction,
  headerActions,
  idlePrimaryAction,
  renderPrimaryAction,
  renderProviderCatalog,
  codexNativeAdd,
  headerIcon,
  titleAs = 'h2',
  authorDisplay,
  onOpenSource,
  sourceName,
  mcpTarget,
  updateNotice,
  publisher,
  versionUpdate,
  worksWithNotice,
  statusContent,
  harnessRows,
  harnessCompatibility,
  sharedContent,
  mcpServerHealth,
  installContent,
  onToggleCodexCompat,
  onOpenRelated,
  alternatives,
  onOpenEntryId,
  onAddHarnessCopies,
  harnessesNotSetUp,
  bundledServerRows,
  relatedItems = [],
  relatedContent,
  modsControl,
  loading = false,
  error,
  truncated = false,
  readme,
  markdownOptions,
  needsInstall = false,
  brandName = 'the app',
  compatibilityError = '',
}: PluginDetailHostProps): JSX.Element {
  const Title = titleAs;
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState('');
  const [compatError, setCompatError] = useState('');
  const [compatBusy, setCompatBusy] = useState(false);
  const builtIn = useBuiltInInstall(
    plugin,
    onInstall,
    onPluginUpdated,
    codexNativeAdd !== undefined,
  );
  const providerAddInFlight = useRef(false);
  const installToProviders = (): void => {
    if (
      !onInstall ||
      builtIn.installable.length === 0 ||
      builtIn.installing !== null ||
      providerAddInFlight.current
    )
      return;
    providerAddInFlight.current = true;
    void builtIn.install(builtIn.installable).finally(() => {
      providerAddInFlight.current = false;
    });
  };
  useEffect(() => {
    if (codexNativeAdd?.takeStart()) installToProviders();
  });
  const actionSlots = useDetailActionSlots();
  const contributedMore = useDetailMoreItemContributions();

  useEffect(() => {
    setInstalling(false);
    setInstallError('');
    setCompatError('');
    setCompatBusy(false);
  }, [plugin.marketplaceId, plugin.name]);

  if (loading) {
    return (
      <div data-testid="plugin-detail-loading">
        <Title id="plugin-detail-title" className="sr-only">
          {pluginDisplayName(plugin)}
        </Title>
        <DelayedLoadingPlaceholder slowNote="Still loading plugin…">
          <CenteredLoadingSpinner spacing="section" />
        </DelayedLoadingPlaceholder>
      </div>
    );
  }
  if (error) {
    return (
      <div data-testid="plugin-detail-error">
        <Title id="plugin-detail-title" className="sr-only">
          {pluginDisplayName(plugin)}
        </Title>
        <ErrorBanner errorSource="plugin-detail-host" error={error} />
        <div className="pt-3 empty:hidden">
          <Button
            type="button"
            onClick={() => void loadDetail()}
            data-testid="plugin-detail-retry"
          >
            Try again
          </Button>
        </div>
      </div>
    );
  }

  const installExternal = async (): Promise<void> => {
    if (!onInstall) return;
    setInstalling(true);
    setInstallError('');
    try {
      const request: PluginDetailInstallRequest = { kind: 'external' };
      const result = await trackCustomizeInstall(
        plugin,
        request,
        () => onInstall(request),
        () => undefined,
      );
      onPluginUpdated?.(installedPlugin(result));
    } catch (installFailure) {
      linkRecordedError(installFailure, 'plugin-detail-host-install');
      setInstallError(errorMessage(installFailure));
    } finally {
      setInstalling(false);
    }
  };

  const nativeProviders = [
    plugin.providerSupport.claude === 'native' ? 'Claude' : undefined,
    plugin.providerSupport.codex === 'native' ? 'Codex' : undefined,
  ].filter((provider): provider is string => provider !== undefined);
  const usedAlternatives = new Set<string>();
  const copiesHaveRows =
    (alternatives ?? []).length === 0 ||
    (alternatives ?? []).some((copy) => copy.harnessRows !== undefined);
  const discoveryTable =
    harnessRows && copiesHaveRows
      ? customizeHarnessTableRows(
          harnessRows,
          alternatives,
          onOpenEntryId,
          onAddHarnessCopies,
          harnessesNotSetUp,
        )
      : undefined;
  for (const entryId of discoveryTable?.usedCopies ?? [])
    usedAlternatives.add(entryId);
  const mcpServerVia = discoveryTable?.mcpServerVia ?? [];
  const worksWithSource: WorksWithSource | undefined = sourceName
    ? {
        marketplace: {
          name: sourceName,
          ...(onOpenSource ? { onOpen: onOpenSource } : {}),
        },
        compatibility: harnessCompatibility,
        appConnectors: scannedAppConnectors(
          plugin.facets?.codex?.details ?? plugin.details,
        ),
      }
    : undefined;
  const linkedRows =
    discoveryTable?.rows ??
    harnessRows?.map((row) => {
      if (
        row.installation !== 'Not supported' &&
        row.installation !== 'Unknown until added'
      )
        return row;
      const copy = alternatives?.find((alternative) =>
        (alternative.marketplaceVariant?.provider ?? alternative.label)
          .toLowerCase()
          .startsWith(row.name.toLowerCase()),
      );
      if (!copy || !onOpenEntryId) return row;
      usedAlternatives.add(copy.entryId);
      return {
        ...row,
        alternative: {
          label: `Use ${copy.label}`,
          onOpen: (): void => onOpenEntryId(copy.entryId),
        },
      };
    });
  const linkedHarnessRows = linkedRows?.map((row) =>
    'support' in row && row.support === 'copy'
      ? row
      : { ...row, ...ownHarnessSource(row, worksWithSource) },
  );
  const otherAlternatives = alternatives?.filter(
    (alternative) =>
      !alternative.marketplaceVariant &&
      !usedAlternatives.has(alternative.entryId),
  );
  const marketplaceFact =
    nativeProviders.length > 0 ? (
      <DetailFact label="Marketplace" testId="plugin-detail-provider">
        <ProviderSupportIcons
          support={{
            claude:
              plugin.providerSupport.claude === 'native' ? 'native' : 'none',
            codex:
              plugin.providerSupport.codex === 'native' ? 'native' : 'none',
          }}
          size={14}
        />
        {onOpenSource ? (
          <Button
            variant="link"
            data-testid="plugin-detail-source-link"
            onClick={onOpenSource}
          >
            {sourceName ?? nativeProviders.join(' and ')}
          </Button>
        ) : (
          (sourceName ?? nativeProviders.join(' and '))
        )}
      </DetailFact>
    ) : undefined;
  const otherVersionsFacts = (
    <>
      {(otherAlternatives?.length ?? 0) > 0 && (
        <DetailFact label="Other versions">
          <PluginAlternatives
            alternatives={otherAlternatives}
            onOpenEntryId={onOpenEntryId}
            testIdPrefix="plugin-detail-also-available"
            linksOnly
          />
        </DetailFact>
      )}
      <PluginVariantDifferences
        alternatives={alternatives}
        onOpenEntryId={onOpenEntryId}
      />
    </>
  );
  const metadataFacts =
    nativeProviders.length > 0 || (alternatives?.length ?? 0) > 0 ? (
      <>
        {marketplaceFact}
        {otherVersionsFacts}
      </>
    ) : undefined;
  const compatToggle =
    plugin.providerSupport.codex === 'compat' && onToggleCodexCompat ? (
      <ToggleSwitch
        label="Codex compatibility mode"
        checked={plugin.codexCompatDisabled !== true}
        disabled={compatBusy}
        onChange={() => {
          setCompatBusy(true);
          setCompatError('');
          void onToggleCodexCompat(plugin.codexCompatDisabled !== true)
            .then((updated) => onPluginUpdated?.(updated))
            .catch((toggleFailure: unknown) =>
              setCompatError(errorMessage(toggleFailure)),
            )
            .finally(() => setCompatBusy(false));
        }}
        dataTestId="plugin-detail-codex-compat-disable-toggle"
      />
    ) : undefined;
  const codexCompatFailure = compatError
    ? 'Couldn’t change Codex compatibility mode'
    : compatibilityError
      ? 'Couldn’t install'
      : '';
  const codexCompatFooterFailure =
    !compatError && compatibilityError
      ? 'Couldn’t install for Codex'
      : codexCompatFailure;
  const codexRowTakesCompat =
    linkedHarnessRows?.some((row) => row.id === 'codex') ?? false;
  const metadataFooter = codexRowTakesCompat ? undefined : (
    <>
      <div className="pt-2 empty:hidden">
        <ErrorBanner
          errorSource="plugin-detail-host-compat"
          className=""
          error={codexCompatFooterFailure}
        />
      </div>
      {compatToggle && (
        <div className="pt-4 empty:hidden">
          <Surface variant="subtle">
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="pr-3">
                <p className="text-xs font-medium fg-primary">
                  Codex compatibility mode
                </p>
                <p className="text-xs fg-secondary">
                  When off, this Claude plugin is not used under Codex.
                </p>
              </div>
              {compatToggle}
            </div>
          </Surface>
        </div>
      )}
    </>
  );

  const canInstall = onInstall !== undefined;
  const showInstallPrompt = canInstall && needsInstall;
  const builtInPanel =
    plugin.builtIn === true ||
    plugin.curated === true ||
    codexNativeAdd !== undefined;
  if (renderProviderCatalog && builtInPanel && !showInstallPrompt)
    return renderProviderCatalog({
      onInstall: installToProviders,
      busy: builtIn.installing !== null,
      ...(builtIn.message?.tone === 'error'
        ? { error: <BuiltInInstallMessage state={builtIn} /> }
        : {}),
    });
  const installAction =
    !canInstall || installContent ? undefined : showInstallPrompt ||
      installing ? (
      <ExecutionActionButton
        placement="detail"
        label={installing ? 'Installing…' : 'Install'}
        ariaLabel="Install plugin"
        variant="primary"
        onClick={() => void installExternal()}
        disabled={installing}
        dataTestId="plugin-detail-install"
        stopKeyDownPropagation={false}
      />
    ) : builtInPanel &&
      (builtIn.installable.length > 0 || builtIn.installing !== null) ? (
      <ExecutionActionButton
        placement="detail"
        label={builtIn.installing !== null ? 'Installing…' : 'Install'}
        ariaLabel={`Install to ${builtIn.installable.map(providerLabel).join(' and ')}`}
        variant="primary"
        onClick={() => void builtIn.install(builtIn.installable)}
        disabled={builtIn.installing !== null}
        dataTestId="plugin-detail-install"
        stopKeyDownPropagation={false}
      />
    ) : undefined;
  const primaryAction = renderPrimaryAction
    ? renderPrimaryAction({
        onInstall: (): void => {
          if (builtInPanel && !showInstallPrompt) installToProviders();
          else void installExternal();
        },
        busy: installing || builtIn.installing !== null,
      })
    : (installAction ?? idlePrimaryAction);
  const moreItems: readonly DetailMoreMenuItem[] = [
    ...(canInstall && !installContent && plugin.externalSource && !needsInstall
      ? [
          {
            id: 'update',
            label: installing ? 'Updating…' : 'Update',
            icon: <RefreshSpinner spinning={installing} />,
            testId: 'plugin-detail-update',
            onSelect: (): void => void installExternal(),
            disabled: installing,
          },
        ]
      : []),
    ...contributedMore.items,
  ];
  const hostMoreMenu =
    moreItems.length > 0 && actionSlots.moreDeclared === 0 ? (
      <DetailMoreMenu
        name={pluginDisplayName(plugin)}
        items={moreItems}
        triggerTestId="plugin-detail-more"
        menuTestId="plugin-detail-menu"
      />
    ) : undefined;
  const chromeActions = (
    <DetailActionBar
      more={hostMoreMenu}
      secondary={headerActions}
      share={
        shareAction ? (
          <MarketplaceShareButton
            action={shareAction}
            name={pluginDisplayName(plugin)}
            placement="detail"
            dataTestId="plugin-detail-share"
          />
        ) : undefined
      }
      primary={primaryAction}
      slots={actionSlots}
    />
  );

  const hasInstallActions = (canInstall && builtInPanel) || installing;
  const installActions = hasInstallActions ? (
    <>
      {installing && (
        <div className="flex flex-col items-center justify-center py-12 text-center gap-3">
          <LoadingSpinner tone="accent" />
          <p className="text-s fg-secondary">Installing plugin&hellip;</p>
        </div>
      )}
    </>
  ) : undefined;

  const sharedRelatedContent =
    relatedContent ??
    (relatedItems.length > 0 && onOpenRelated ? (
      <section data-testid="plugin-detail-related">
        <PluginDetailSectionHeading>Related</PluginDetailSectionHeading>
        <div className="flex flex-col items-start text-s">
          {relatedItems.map((item) => (
            <Button
              key={item.id}
              variant="link"
              onClick={() => onOpenRelated(item.id)}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </section>
    ) : undefined);

  const withCodexCompat = <Row extends PluginHarnessConnectionRow>(
    plain: Row,
  ): Row & { readonly control?: ReactNode; readonly error?: string } => {
    const servedByCopy = 'support' in plain && plain.support === 'copy';
    const prepareFailed = compatibilityError !== '' && !servedByCopy;
    const status =
      prepareFailed && plain.installation === 'Installed'
        ? { installation: 'Not installed' as const }
        : {};
    const showsPrepareFailure =
      prepareFailed &&
      (plain.installation === 'Installed' ||
        plain.installation === 'Not installed') &&
      plain.failureDetail === undefined;
    return {
      ...plain,
      ...status,
      control: compatToggle,
      error:
        compatError || showsPrepareFailure ? codexCompatFailure : undefined,
    };
  };
  const readRows = linkedHarnessRows?.map((plain) =>
    plain.id === 'codex' ? withCodexCompat(plain) : plain,
  );
  const anyHarnessInstalled =
    readRows?.some((row) => row.installation === 'Installed') ?? false;
  const harnessRowsWithActions = readRows?.map((row) => {
    if (!canInstall || !builtInPanel || installContent || codexNativeAdd)
      return row;
    if ('support' in row && row.support === 'copy') return row;
    const direct: PluginProvider | undefined =
      row.id === 'claude' ? 'claude' : row.id === 'codex' ? 'codex' : undefined;
    if (!direct && row.installation !== 'Not installed') return row;
    const providerId: PluginProvider =
      direct ?? (plugin.facets?.claude ? 'claude' : 'codex');
    const provider = builtIn.visibleRows.find(
      (candidate) => candidate.provider === providerId,
    );
    if (!provider?.available || row.installation === 'Not supported')
      return row;
    const label = providerLabel(provider.provider);
    const installing = builtIn.installing?.includes(provider.provider) === true;
    const plainAdd =
      direct !== undefined &&
      !provider.installed &&
      row.installation === 'Not installed' &&
      !(direct === 'codex' && compatibilityError !== '') &&
      anyHarnessInstalled;
    return {
      ...row,
      alternative: {
        label: plainAdd
          ? installing
            ? 'Adding…'
            : 'Add'
          : installing
            ? `Installing to ${label}…`
            : provider.installed
              ? `Reinstall in ${label}`
              : `Install to ${label}`,
        iconOnly: provider.installed,
        onOpen: (): void => {
          if (builtIn.installing === null)
            void builtIn.install([provider.provider], row.id);
        },
      },
    };
  });
  const rowInstallError =
    builtIn.message?.tone === 'error' && builtIn.message.provider !== undefined
      ? builtIn.message
      : undefined;
  const shownHarnessRows = rowInstallError
    ? harnessRowsWithActions?.map((row) =>
        row.id === (rowInstallError.harness ?? rowInstallError.provider)
          ? { ...row, error: rowInstallError.text }
          : row,
      )
    : harnessRowsWithActions;
  const rowTakesError =
    rowInstallError !== undefined &&
    (shownHarnessRows ?? []).some(
      (row) => row.id === (rowInstallError.harness ?? rowInstallError.provider),
    );
  const shownWorksWithNotice =
    canInstall && builtInPanel && builtIn.message && !rowTakesError ? (
      <>
        {worksWithNotice}
        <BuiltInInstallMessage state={builtIn} />
      </>
    ) : (
      worksWithNotice
    );
  const updating: DetailVersionUpdate | undefined =
    installing && !showInstallPrompt ? { state: 'applying' } : undefined;
  const discoveryFacts = {
    source: marketplaceFact,
    otherVersions: otherVersionsFacts,
    version: (
      <DetailVersionUpdateFact
        update={{
          state: versionUpdate ? 'available' : 'unknown',
          ...versionUpdate,
          ...updating,
          version: versionUpdate?.version ?? plugin.version,
          versionReplay: 'block',
        }}
      />
    ),
    entity: plugin.externalSource ? (
      <DetailFact label="Repository" testId="plugin-detail-repository">
        <ExternalSourceLink source={plugin.externalSource} />
        {!showInstallPrompt && !installing && installError && (
          <DetailFactError
            error="Couldn’t update"
            detail={installError}
            testId="plugin-detail-update-error"
          />
        )}
      </DetailFact>
    ) : undefined,
  };
  return (
    <div data-testid="plugin-detail-host">
      {truncated && (
        <div className="pb-4 empty:hidden">
          <Surface variant="subtle">
            <p
              role="note"
              data-testid="plugin-detail-truncated"
              className="px-4 py-3 text-s fg-secondary"
            >
              Some content was truncated. Open this plugin in {brandName} for
              the full detail.
            </p>
          </Surface>
        </div>
      )}
      <PluginDetailContent
        plugin={plugin}
        titleAs={titleAs}
        authorDisplay={authorDisplay}
        mcpTarget={mcpTarget}
        headerIcon={headerIcon}
        onBack={onBack}
        onReadComponent={readComponent}
        readme={readme}
        markdownOptions={markdownOptions}
        metadataFooter={metadataFooter}
        metadataFacts={metadataFacts}
        updateNotice={updateNotice}
        publisher={publisher}
        facts={discoveryFacts}
        worksWithNotice={
          showInstallPrompt && !installing && installError ? (
            <>
              {shownWorksWithNotice}
              <DetailFactError
                error="Couldn’t install"
                detail={installError}
                testId="plugin-detail-host-install-error"
              />
            </>
          ) : (
            shownWorksWithNotice
          )
        }
        statusContent={
          statusContent ? (
            <DetailActionSlotsProvider slots={actionSlots}>
              <DetailMoreItemsProvider items={moreItems}>
                {statusContent}
              </DetailMoreItemsProvider>
            </DetailActionSlotsProvider>
          ) : undefined
        }
        harnessRows={shownHarnessRows}
        installActions={
          installContent || installActions ? (
            <DetailActionSlotsProvider slots={actionSlots}>
              <DetailMoreItemsContributionProvider
                contribute={contributedMore.contribute}
              >
                {installContent ?? installActions}
              </DetailMoreItemsContributionProvider>
            </DetailActionSlotsProvider>
          ) : undefined
        }
        sharedContent={
          sharedContent ? (
            <DetailActionSlotsProvider slots={actionSlots}>
              {sharedContent}
            </DetailActionSlotsProvider>
          ) : undefined
        }
        modsControl={modsControl}
        hideComponents={
          (showInstallPrompt || installing) && mcpTarget === undefined
        }
        relatedContent={sharedRelatedContent}
        headerActions={chromeActions}
        bundledServerRows={bundledServerRows}
        onOpenEntryId={onOpenEntryId}
        mcpServerVia={mcpServerVia}
        {...(mcpServerHealth
          ? {
              renderMcpServerStatus: (server: PluginMcpServerInfo) =>
                renderMcpServerHealth(mcpServerHealth, server, true),
            }
          : {})}
      />
    </div>
  );
}

const SAMPLE_MCP_HEALTH: PluginDetailMcpHealthTarget = {
  targetKey: 'plugin-detail-mcp-health-skeleton',
  accountConnectionStatus: 'CONNECTED',
  configs: [],
};

function PluginMcpConnectionControls({
  connection,
  serverName,
}: {
  connection: PluginDetailMcpConnection;
  serverName?: string;
}): JSX.Element {
  const { action, authorizationUrl, onCancel, phase = 'idle' } = connection;
  const hook = (prefix: string): string =>
    serverName === undefined ? prefix : `${prefix}-${serverName}`;
  return (
    <div
      data-testid={hook('plugin-detail-mcp-connection')}
      className="flex flex-col items-start gap-1.5"
    >
      {!action.available ? (
        <span className="text-xs fg-tertiary">{action.reason}</span>
      ) : authorizationUrl !== undefined ? (
        <div className="flex flex-wrap items-center gap-2">
          <McpSignInPendingStatus serviceName={serverName} />
          <McpSignInPendingActions
            serviceName={serverName}
            variant="compact"
            authorizationUrl={authorizationUrl}
            onCancel={onCancel}
            dataTestId={hook('plugin-detail-mcp-sign-in')}
          />
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <McpConnectActionButton
            action={connection.kind}
            label={connection.label}
            phase={phase}
            size="compact"
            variant="secondary"
            disabled={connection.disabled === true}
            onClick={action.run}
            data-testid={hook('plugin-detail-mcp-connect')}
          />
          {phase !== 'idle' && onCancel !== undefined && (
            <Button
              type="button"
              size="compact"
              variant="ghost"
              aria-label={
                serverName === undefined
                  ? 'Cancel login'
                  : `Cancel ${serverName} login`
              }
              data-testid={hook('plugin-detail-mcp-connect-cancel')}
              onClick={onCancel}
            >
              Cancel
            </Button>
          )}
        </div>
      )}
      {connection.error && (
        <StatusLabel size="2xs">
          <span className={REPLAY_BLOCK_CLASS}>{connection.error}</span>
        </StatusLabel>
      )}
    </div>
  );
}

function renderMcpServerHealth(
  health: PluginDetailMcpHealth,
  server: PluginMcpServerInfo,
  listRow: boolean,
): ReactNode | undefined {
  const resolved = health.resolve(server);
  if (!resolved) return undefined;
  const wrapper = listRow
    ? 'flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5'
    : 'flex flex-col gap-1.5';
  const name = listRow ? undefined : server.name;
  const healthLabel = name === undefined ? 'Health' : `Health for ${name}`;
  switch (resolved.kind) {
    case 'target':
      return (
        <div className={wrapper}>
          <McpServerHealthSection
            presentation="inline"
            label={healthLabel}
            {...resolved.target}
            formatTimestamp={health.formatTimestamp}
          />
          {resolved.connection && (
            <PluginMcpConnectionControls
              connection={resolved.connection}
              serverName={name}
            />
          )}
        </div>
      );
    case 'loading':
      return (
        <Skeleton
          loading
          label={
            name === undefined ? 'Loading health' : `Loading health for ${name}`
          }
        >
          <McpServerHealthSection
            presentation="inline"
            label={healthLabel}
            {...SAMPLE_MCP_HEALTH}
          />
        </Skeleton>
      );
    case 'unavailable':
      return (
        <div className={wrapper}>
          {resolved.connected ? (
            <McpRowHealth
              name={name ?? 'this server'}
              model={{
                text: resolved.reason,
                tone: 'positive',
                action: null,
              }}
              testId="plugin-detail-mcp-status-connected"
            />
          ) : (
            <span
              data-testid="plugin-detail-mcp-status-unavailable"
              className="text-xs fg-tertiary"
            >
              {resolved.reason}
            </span>
          )}
          {resolved.connection && (
            <PluginMcpConnectionControls
              connection={resolved.connection}
              serverName={name}
            />
          )}
        </div>
      );
  }
}
