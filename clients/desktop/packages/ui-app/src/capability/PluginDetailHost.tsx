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

/** The health a plugin's MCP server row shows, read from the host's device index. */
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

/** A bundled server's Connect, or why this host cannot offer it. */
export interface PluginDetailMcpConnection {
  readonly label: string;
  readonly kind: 'connect' | 'reconnect';
  readonly action: HostAction<() => void>;
  readonly phase?: McpConnectActionPhase;
  /** Another server on this page is connecting. */
  readonly disabled?: boolean;
  /** The sign-in page while one waits in the browser. */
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
      /** Signed in: shows the reason with the green connected dot. */
      readonly connected?: boolean;
      readonly connection?: PluginDetailMcpConnection;
    };

/** Host port for the plugin detail's MCP servers rows (CAN-4842). */
export interface PluginDetailMcpHealth {
  /** `undefined` = this device has no configuration for the server. */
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
  /** One Add's record (CAN-6816), with the companion copies it installed. */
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
  /** Omit where Back would only repeat the breadcrumb's parent. */
  onBack?: () => void;
  loadDetail: () => Promise<PluginDetailHostPlugin>;
  readComponent: PluginDetailReadComponent;
  /** Omitted by read-only hosts, which must not show install controls. */
  onInstall?: (
    request: PluginDetailInstallRequest,
  ) => Promise<PluginDetailInstallResult | PluginDetailHostPlugin>;
  onPluginUpdated?: (plugin: PluginDetailHostPlugin) => void;
  /**
   * Share, rendered once in the detail's action bar at the top right of the
   * chrome row, immediately before the primary action, on the overview and
   * on member views alike. Omitted on hosts that cannot share.
   */
  shareAction?: MarketplaceShareAction;
  /** Host secondary actions, placed before the built-in ones and Share. */
  headerActions?: ReactNode;
  /**
   * The host's primary, such as the shared Try it CTA, shown while the detail
   * has no Install action of its own, so the bar keeps exactly one primary.
   * A host whose `installContent` declares its own primary passes this only
   * once that content has none.
   */
  idlePrimaryAction?: ReactNode;
  /** Replaces the header primary while reusing this host's installation flow. */
  renderPrimaryAction?: (action: {
    onInstall: () => void;
    busy: boolean;
  }) => ReactNode;
  /** Shows the catalog instead of full detail while keeping its provider Add live. */
  renderProviderCatalog?: (action: {
    onInstall: () => void;
    busy: boolean;
    /**
     * A failed Add's error, to show under Works with: the summary has no
     * harness row to take it, and it outlives the page the Add opened.
     */
    error?: ReactNode;
  }) => JSX.Element;
  /**
   * Codex installs this listing itself (an official Codex plugin), so Add
   * runs the provider install for Codex, its refusals show as sent, and no
   * Works with row offers the provider install. `takeStart` answers true once,
   * when the page should start the Add itself; the host keeps that answer,
   * because this component unmounts while the plugin's row is missing.
   */
  codexNativeAdd?: { readonly takeStart: () => boolean };
  headerIcon?: ReactNode;
  /** Page hosts own an h1; nested desktop panels retain the default h2. */
  titleAs?: 'h1' | 'h2';
  mcpTarget?: PluginMcpNavigationTarget;
  authorDisplay?: string | null;
  /** A notice right under the metadata, such as an available update. */
  updateNotice?: ReactNode;
  /**
   * New Customize: the tile's line 2 under the title (`customizePublisherText`
   * of the entry the page opened from).
   */
  publisher?: ReactNode;
  /** New Customize: an available update, shown as the Version row. */
  versionUpdate?: DetailVersionUpdate;
  /** New Customize: an Add or harness install failure, under Works with. */
  worksWithNotice?: ReactNode;
  /**
   * The Status row, under the metadata. Its `DetailPageActions` join this
   * detail's action bar, so an Uninstall ⋯ stays in the header.
   */
  statusContent?: ReactNode;
  /** Where the plugin runs, one row per harness, after the Status row. */
  harnessRows?: readonly PluginHarnessConnectionRow[];
  /**
   * The rating sessions load the plugin by (`pluginHarnessCompatibility`),
   * for Works with's support labels: never the catalog's own, which can call
   * a harness native that loads a converted copy.
   */
  harnessCompatibility?: HarnessCompatibility;
  /** The "Shared by you" section, after the install area. */
  sharedContent?: ReactNode;
  /**
   * Health and Test connection for each bundled MCP server row. Omitted by
   * hosts with no device to ask, whose rows read "Not configured yet".
   */
  mcpServerHealth?: PluginDetailMcpHealth;
  /**
   * Host transport's install panel, replacing the built-in one. It declares
   * its page-level buttons with `DetailPageActions`, so they join the
   * standard action bar in this detail's chrome.
   */
  installContent?: ReactNode;
  onToggleCodexCompat?: (disabled: boolean) => Promise<PluginDetailHostPlugin>;
  onOpenRelated?: (id: string) => void;
  /** The same app from other catalogs, linked under the metadata. */
  alternatives?: readonly UnifiedEntryAlternative[];
  /** Opens the catalog this plugin came from. */
  onOpenSource?: () => void;
  /** That catalog's own name, as its page shows it. */
  sourceName?: string;
  /** Opens a linked entry; alternatives render disabled without it. */
  onOpenEntryId?: (entryId: string) => void;
  /**
   * New Customize: installs the native copies an installed plugin is
   * missing for harnesses a copy would serve. Omit where the host can't, and
   * those rows only say what Add brings. Called with the harnesses whose rows
   * offered that Add.
   */
  onAddHarnessCopies?: (
    promised: readonly HarnessCompatibilityHarness[],
  ) => void;
  /**
   * The harnesses the host knows are not set up (CAN-9849): their Works with
   * rows say why instead of promising a copy an Add can't install. Omit
   * where the host can't tell.
   */
  harnessesNotSetUp?: readonly HarnessCompatibilityHarness[];
  /** Installed MCP rows hidden behind this plugin; each opens its settings. */
  bundledServerRows?: readonly UnifiedEntryBundledServerRow[];
  relatedItems?: readonly PluginDetailRelatedItem[];
  relatedContent?: ReactNode;
  /** Host-owned control rendered before the Mods table, when supported. */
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

/** The plugin's source link; nothing when the source names no URL. */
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
  /** Available providers that do not have the plugin yet. */
  installable: PluginProvider[];
  installing: PluginProvider[] | null;
  message: {
    tone: 'success' | 'error';
    text: string;
    /** Main already recorded this failure, so the banner records nothing. */
    recorded?: true;
    /** The one harness provider a failure belongs to. */
    provider?: PluginProvider;
    /** The Works with row that started it (Cursor installs via Claude). */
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
      // Main recorded it; the banner records nothing but links it to this session.
      linkRecordedError(error, 'built-in-install-message');
      setMessage({
        tone: 'error',
        ...(recordedErrorOf(error) ? { recorded: true as const } : {}),
        // Codex may have added it all the same, so the host's text stands alone.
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
  // Rows bodies offer to the ⋯ menu (the web install panel's Reinstall).
  const contributedMore = useDetailMoreItemContributions();

  // Host-local action state is scoped to one plugin; a failed toggle or
  // install message from a previous plugin must not survive an identity
  // change in a reused host instance.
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
      // Main recorded it; the banner records nothing but links it to this session.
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
  // A copy built for a harness this one can't run on sits on that harness's
  // Not supported row. Other copies keep the Other versions row.
  const usedAlternatives = new Set<string>();
  // Customize (Sergii's QA): the table reads the same harness rows a
  // tile's chips do; a harness another copy serves names that copy. A host
  // that sends no per-copy rows (an older paired desktop) keeps the earlier
  // table, with its links to the other copies.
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
        // Codex is the harness that runs them, so its own version says.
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
    // Another copy serves this harness; its row already names that copy.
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
  // The one place a Codex compatibility failure becomes text (CAN-9842). The
  // main process's message can be an internal diagnostic ("Refusing … symlinked
  // source path"), so it is never shown: the row and the footer show fixed copy.
  // The row stands beside the Codex name; the footer banner names Codex.
  const codexCompatFailure = compatError
    ? 'Couldn’t change Codex compatibility mode'
    : compatibilityError
      ? 'Couldn’t install'
      : '';
  const codexCompatFooterFailure =
    !compatError && compatibilityError
      ? 'Couldn’t install for Codex'
      : codexCompatFailure;
  // The toggle and its failure sit on the Codex row of Works with; the
  // footer keeps them only when the table has no Codex row.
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

  // The standard action bar: [secondary…] [Share] [Primary], at the top
  // right of the chrome row on the overview and member views alike.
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
  // Update is a rarer action, so it sits in the ⋯ More menu: the bar keeps at
  // most three visible actions, [⋯ More] [Share] [Primary] (CAN-4686). The
  // Status row's ⋯ (Uninstall) takes it when present; otherwise the host
  // draws its own ⋯ for it.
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

  // A Codex row never reads Installed while preparing its compatible copy
  // failed (CAN-9842). A row another copy serves, or one already not
  // installed or unsupported, keeps its own status, and a recorded failure's
  // "Couldn't install" isn't repeated.
  const withCodexCompat = <Row extends PluginHarnessConnectionRow>(
    plain: Row,
  ): Row & { readonly control?: ReactNode; readonly error?: string } => {
    const servedByCopy = 'support' in plain && plain.support === 'copy';
    const prepareFailed = compatibilityError !== '' && !servedByCopy;
    const status =
      prepareFailed && plain.installation === 'Installed'
        ? { installation: 'Not installed' as const }
        : {};
    // A toggle failure always shows; a prepare failure only on a row it
    // leaves not installed (never beside Not supported) and that doesn't
    // already say "Couldn't install".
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
  // The Works with table is where a provider install starts, so the built-in
  // install lives on its row rather than in a second table.
  const readRows = linkedHarnessRows?.map((plain) =>
    plain.id === 'codex' ? withCodexCompat(plain) : plain,
  );
  const anyHarnessInstalled =
    readRows?.some((row) => row.installation === 'Installed') ?? false;
  const harnessRowsWithActions = readRows?.map((row) => {
    // A host that owns installation (the Portal's install panel) installs
    // there, so the rows offer no built-in install of their own.
    if (!canInstall || !builtInPanel || installContent || codexNativeAdd)
      return row;
    // Another copy serves this harness; its own page installs it.
    if ('support' in row && row.support === 'copy') return row;
    // Cursor and OpenCode load the Claude package when there is one, else the
    // Codex one, so their install is that provider's install.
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
    // A plain Add only where the row's own app is missing a plugin another
    // harness has. Cursor's row names the app it installs to; a row the app
    // recorded itself, or whose converted copy failed, isn't missing it.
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
  // A harness install's result sits with Works with, where it started; a
  // failure for one harness on that harness's row.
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
  // Customize's fact rows, in the shared order.
  const discoveryFacts = {
    source: marketplaceFact,
    otherVersions: otherVersionsFacts,
    // Unknown until the host says more (a changed shared source is an
    // available update): a plugin has no check of its own. The host's
    // version wins only when it has one, so a share without a version
    // still shows the installed one. An installed external plugin's own
    // Update says it is applying while its install call is pending.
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
      // Update re-fetches the repository; its failure stays on this row.
      <DetailFact label="Repository" testId="plugin-detail-repository">
        <ExternalSourceLink source={plugin.externalSource} />
        {/* The failure text can carry Git output (local paths, the
            account name), so it shows under replay's block. */}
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
          // Add's failure on the section it would fill.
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

/**
 * The health a loading row is measured from: a connected server with no
 * recorded check and no configurations to test.
 */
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
  /**
   * Names the controls' hooks and labels. New Customize's Contents row
   * passes none: the name is the plugin config's, and attributes are not
   * private in session replay; the row already shows the name.
   */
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

/** One MCP server row's Status cell; `undefined` reads "Not configured yet". */
function renderMcpServerHealth(
  health: PluginDetailMcpHealth,
  server: PluginMcpServerInfo,
  /** New Customize's Contents list: label and Connect share one line. */
  listRow: boolean,
): ReactNode | undefined {
  const resolved = health.resolve(server);
  if (!resolved) return undefined;
  // In the list row the status sits at the row's end: it wraps only when a
  // long health line or error needs the room.
  const wrapper = listRow
    ? 'flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5'
    : 'flex flex-col gap-1.5';
  // The list row names nothing after the server: its name is the plugin
  // config's, and labels and hooks are not private in session replay. The
  // row it sits in shows the name.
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
