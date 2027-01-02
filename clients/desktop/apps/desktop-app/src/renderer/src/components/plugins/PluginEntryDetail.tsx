import { ActionFailureBanner } from '@/components/shared/ActionFailureBanner';
import {
  useCustomizeDiscoveryEnabled,
  useCustomizeEntryIdentity,
} from '@canopy/ui-app/capability';
import { Stack } from '@canopy/ui-shared/components';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useCloudOrigin } from '@/lib/cloud-origin';
import {
  marketplaceShareLink,
  marketplaceLinkAccess,
  type SharedByYouFacts,
  type SharedLinkKind,
} from '@canopy/ui-app/sharing';
import {
  mcpAccountProjectsScopeLabel,
  mcpSignInPlacementOutcomeFor,
  McpSignInPlacementNotice,
  useMarketplaceCopyLinkMenuItem,
  useMcpSignInPlacements,
  type McpSignInPlacementChoice,
} from '@canopy/ui-app/capability';
import {
  desktopMcpSignInPlacements,
  useDesktopMcpSignInPlacementScope,
} from '@/lib/mcpSignInPlacement';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import type { PluginMcpNavigationTarget } from '@canopy/ui-shared/components';
import {
  type JSX,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CuratedMcpConnectionDetail } from './CuratedMcpConnectionDetail';
import { MarketplaceSkillDetail } from '../share/MarketplaceSkillDetail';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import {
  PluginDetailView,
  type OfficialCodexAdd,
} from '../pages/PluginDetailView';
import { SharedSkillDetailModal } from '../pages/SkillsTab';
import { InstalledSkillDetail } from '../skills/InstalledSkillDetail';
import {
  CollectionModal,
  SharedCollectionDetailModal,
} from '../pages/CollectionsTab';
import { CapabilityRelatedSections } from './CapabilityRelatedSections';
import { DetailBackButton } from '../shared/DetailBackButton';
import { CloseButton, DialogModal } from '../shared';
import { McpServerLogo } from '../shared/McpServerLogo';
import {
  MarketplaceDetailPageShell,
  McpAccountControls,
  type McpAccountDeviceEffect,
  type McpAccountSelection,
  MarketplaceUnshareAction,
  PluginCatalogAddAction,
  PluginCatalogDetail,
  pluginNotAddedYet,
  pluginOpensCatalogSummary,
  CustomizeRelatedSection,
  CustomizeMcpVersions,
  CustomizeOtherVersionsSection,
  CustomizeManifestPreview,
  customizeCatalogContents,
  customizeWorkflowAvailability,
  customizeWorkflowSource,
  type CustomizeWorkflowActions,
  useMarketplaceUnshare,
  useResourceContext,
  type MarketplaceDetailPageHeader,
  type UseMarketplaceUnshareOptions,
} from '@canopy/ui-app/capability';
import {
  marketplaceUnsharedNotice,
  marketplaceUnshareMenuLabel,
  type MarketplaceUnshareKind,
} from '@canopy/ui-shared/lib/marketplace-unshare';
import { publicLinkRemovedNotice } from '@canopy/ui-shared/lib/shared-by-you';
import {
  sharedByYouAudienceCount,
  type SharedByYouAudience,
} from '@canopy/ui-app/sharing';
import { SharedByYou } from './SharedByYou';
import {
  followMarketplaceUnshare,
  unshareMarketplaceResource,
  unshareOwnerName,
} from '@/lib/marketplaceUnshare';
import { postShareToast } from '@/lib/share-toast';
import {
  SHARED_AGENTS_CHANGED_EVENT,
  SHARED_PLUGINS_CHANGED_EVENT,
} from '@/hooks/useSharedMarketplaceShares';
import { WORKFLOW_RUN_UNAVAILABLE_HERE } from '@canopy/ui-app/workflows';
import {
  AgentReadDetail,
  DetailRelatedProvider,
  Button as LayoutButton,
  CenteredLoadingSpinner,
  CustomizeEntryLogo,
  CustomizeEntryWorksWith,
  CustomizePublisher,
  DelayedLoadingPlaceholder,
  type PluginDetailComponentContent,
  type PluginDetailFacetSlot,
  type PluginDetailReadComponent,
  DetailEntityTypeProvider,
  DetailFactError,
} from '@canopy/ui-shared/components';
import { TrashIcon } from '@canopy/ui-shared';
import {
  DetailActionBar,
  DetailActionSlotsProvider,
  DetailHeaderActionsProvider,
  useDetailHeaderActionsHost,
  DetailMoreItemsContributionProvider,
  DetailMoreItemsProvider,
  DetailMoreMenu,
  orderDetailMoreItems,
  DetailPageActions,
  ErrorBanner,
  ExecutionActionButton,
  MarketplaceShareButton,
  useDetailActionSlots,
  useDetailMoreItemContributions,
  Notice,
  NoticeButton,
  type DetailMoreMenuItem,
} from '@canopy/ui-shared/components';
import {
  marketplaceDisplayName,
  pluginStandInCandidate,
  scannedAppConnectors,
  type MarketplaceShareAction,
} from '@canopy/ui-shared/lib';
import { applyPluginUpdateToMarketplaceCaches } from '../../hooks/useMarketplaceList';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import type { PipelineEditDeepLink } from '@/stores/navigationStore';
import type { PipelineLookupRequest } from '@canopy/execution-engine/types/pipeline';
import type {
  UnifiedEntryRef,
  UnifiedPluginEntry,
} from '../../lib/unifiedPluginEntries';
import {
  CURATED_PLUGIN_MARKETPLACE_ID,
  type MarketplaceInfo,
  type PluginInfo,
  type PluginProviderFacet,
} from '@canopy/execution-engine/types/plugins';
import type {
  McpServerIndexEntry,
  McpHttpAuthHandler,
  ProviderConnectorListResult,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  curatedMcpDesktopOnly,
  curatedMcpSignsInOnDevice,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import type {
  CollectionIndexEntry,
  SharedCollectionDetail,
  SharedCollectionSummary,
} from '@canopy/desktop-shared/types/collections';
import type {
  InstalledSkillInfo,
  SharedSkillDetail,
  SharedSkillSummary,
} from '@canopy/desktop-shared/types/skills';
import { ClaudeCodeMcpDetail } from '@canopy/ui-app';
import { ProviderConnectorDetail } from './ProviderConnectorDetail';
import { TryItPrimaryCta } from './TryItPrimaryCta';
import { useDesktopMcpAccountActions } from '../mcp/useDesktopMcpAccountActions';
import type { AccountMcpDetailSignIn } from '../mcp/useAccountMcpActionRequests';
import { accountMcpConnectionKey } from '@/hooks/useAccountMcpActions';
import { pluginHarnessSupport } from '@/lib/tryItRuntime';
import {
  loadedHarnessCompatibility,
  officialCodexListing,
} from '@/lib/pluginInstallStatus';
import {
  buildTryItPrompt,
  CURATED_MCP_TRY_IT_SOURCE_ID,
  LOCAL_MCP_TRY_IT_SOURCE_ID,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import { CUSTOM_SKILL_SOURCE_ID } from '@/lib/sharedSkillImport';
import { entryIdForSelection } from '@/lib/relatedCapabilities';
import { PipelineCatalogDetail } from '../pipeline/PipelineCatalogDetail';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { DesktopPublisherSkill } from '@canopy/desktop-shared/types/skills';
import {
  AutomationCatalogDetail,
  CuratedAutomationMarketplaceDetail,
  LocalAutomationLayoutDetail,
  SharedAutomationMarketplaceDetail,
  type AutomationDetailIdentity,
} from '../automations/AutomationCatalogDetail';
import type { CuratedAutomationsController } from '@/hooks/useCuratedAutomations';
import type {
  AgentModelDefinition,
  SharedAgentSummary,
} from '@canopy/execution-engine/types/agent-models';
import {
  LocalAgentInstalledAction,
  LocalAgentMarketplaceDetail,
} from './LocalAgentMarketplaceDetail';
import {
  getShareablePluginRefKey,
  type SharedPluginSummary,
} from '@canopy/protocol/plugins';
import { computePluginShareableRef } from '@/hooks/useUnifiedTableData';
import { ownShareRefKeys } from '@canopy/execution-engine/plugin-refs';
import type { WorkspaceTemplateShareSummary } from '@canopy/protocol/workspace-templates';
import {
  SharedAgentLayoutDetail,
  SharedAgentMarketplaceDetail,
  SharedBlueprintMarketplaceDetail,
  SharedPluginMarketplaceDetail,
} from './SharedResourceMarketplaceDetail';
import {
  sharedAgentDetailHeader,
  sharedBlueprintDetailHeader,
  sharedPluginDetailHeader,
} from './sharedResourceDetailHeaders';
import {
  useNavigationStore,
  type CapabilityMarketplaceReturnTarget,
} from '@/stores/navigationStore';
import { sharedResourceInstallLink } from '@/lib/sharedResourceInstallLink';
import { InstalledEntryStatusSection } from './InstalledEntryStatusSection';
import { PluginLiveWorksWith } from './PluginHarnessStatus';

export interface PluginEntryDetailProps {
  entry: UnifiedPluginEntry;
  presentation?: 'modal' | 'page';
  initialIntent?: 'view' | 'add';
  officialCodexAdd?: Pick<OfficialCodexAdd, 'refresh'> & {
    readonly startNow: boolean;
  };
  mcpTarget?: PluginMcpNavigationTarget;
  shareAction?: MarketplaceShareAction;
  preferCatalogDetail?: boolean;
  marketplaces: MarketplaceInfo[];
  mcpServers: McpServerIndexEntry[];
  mcpAuthDefault: McpHttpAuthHandler | null;
  accountConnectionsAvailable?: boolean;
  accountSignIn?: AccountMcpDetailSignIn;
  sharedCollectionEditAvailable?: boolean;
  curatedMcpServers: CuratedMcpServerEntry[];
  localCollections: CollectionIndexEntry[];
  sharedCollections: SharedCollectionSummary[];
  sharedSkills: SharedSkillSummary[];
  pipelines: PipelineInfo[];
  automationActivities: ScheduledActivity[];
  curatedAutomations: Pick<
    CuratedAutomationsController,
    'selectedKey' | 'detail' | 'detailLoading' | 'detailError' | 'onSelectKey'
  >;
  onOpenAutomation: (activityId: string) => void;
  localAgents?: AgentModelDefinition[];
  localAgentsLoading?: boolean;
  localAgentsError?: string | null;
  onRetryLocalAgents?: () => void;
  onEditLocalAgent?: (agent: AgentModelDefinition) => void;
  onDeleteLocalAgent?: (agent: AgentModelDefinition) => void;
  sharedAgents: SharedAgentSummary[];
  sharedPlugins: SharedPluginSummary[];
  ownSharedPlugins?: SharedPluginSummary[];
  sharedBlueprints?: WorkspaceTemplateShareSummary[];
  providerConnectors: ProviderConnectorListResult[];
  providerConnectorsLoading: boolean;
  onProviderConnectorsChanged: () => void;
  onClose: () => void;
  onOpenEntry?: (entryId: string, intent?: 'view' | 'add') => void;
  onOpenMarketplaceSource?: (sourceId: string) => void;
  onOpenPipeline?: (link: PipelineEditDeepLink) => void;
  workflowActions?: CustomizeWorkflowActions;
  relatedEntries?: readonly UnifiedPluginEntry[];
  publisherSkills?: readonly DesktopPublisherSkill[];
  returnToMarketplace?: CapabilityMarketplaceReturnTarget;
  onNavigateBack?: () => void;
  onLoginEnded?: (reason: string) => void;
  onHoldReturn?: (held: boolean) => void;
  onServersChanged: () => Promise<void>;
  installedSkills: InstalledSkillInfo[];
  onInstalledSkillRenamed?: (skill: { sourceId: string; name: string }) => void;
  onOpenAccountSettings?: () => void;
  initialSkillFilePath?: string;
  skillEditing?: boolean;
  onSkillEditingChange?: (editing: boolean) => void;
  onLocalCollectionsChanged: () => Promise<void>;
  onSharedSkillsChanged: () => Promise<void>;
  onSharedCollectionsChanged: () => Promise<void>;
  onSharedResourceUnshared?: (kind: MarketplaceUnshareKind, id: string) => void;
  onDisplayNameChange?: (name: string) => void;
}

interface ResolvedPlugin {
  marketplace: MarketplaceInfo;
  plugin: PluginInfo;
}

function catalogFacets(plugin: PluginInfo): PluginDetailFacetSlot[] {
  const slots: PluginDetailFacetSlot[] = [];
  if (plugin.facets.claude?.details)
    slots.push({ kind: 'claude', facet: plugin.facets.claude });
  if (plugin.facets.codex?.details)
    slots.push({ kind: 'codex', facet: plugin.facets.codex });
  return slots;
}

function catalogDefaultFacet(
  plugin: PluginInfo,
): PluginProviderFacet | undefined {
  return plugin.facets.claude?.details
    ? plugin.facets.claude
    : (plugin.facets.codex ?? plugin.facets.claude);
}

function catalogFacetCheckout(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
  facet: PluginProviderFacet | undefined,
): { readonly checkout: string; readonly sourcePath: string } {
  const status = facet && marketplace.providerStatus?.[facet.provider];
  return {
    checkout:
      status?.state === 'valid' && status.installLocation
        ? status.installLocation
        : marketplace.installLocation,
    sourcePath: facet?.sourcePath ?? plugin.sourcePath,
  };
}

function catalogSourceKey(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
): string {
  const { checkout, sourcePath } = catalogFacetCheckout(
    plugin,
    marketplace,
    catalogDefaultFacet(plugin),
  );
  const versions = (['claude', 'codex'] as const).map((kind) => {
    const facet = plugin.facets[kind];
    if (!facet) return null;
    const read = catalogFacetCheckout(plugin, marketplace, facet);
    return [kind, read.checkout, read.sourcePath];
  });
  return JSON.stringify([
    marketplace.id,
    plugin.name,
    marketplace.sourceType,
    marketplace.sourceUrl,
    checkout,
    sourcePath,
    plugin.externalSource ?? null,
    versions,
  ]);
}

function readCheckoutComponent(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
): PluginDetailReadComponent {
  const unversioned = catalogFacetCheckout(
    plugin,
    marketplace,
    catalogDefaultFacet(plugin),
  );
  const versions = new Map(
    catalogFacets(plugin).map(({ kind, facet }) => [
      kind,
      catalogFacetCheckout(plugin, marketplace, facet),
    ]),
  );
  return async (
    _componentType,
    componentFile,
    activeFacet,
  ): Promise<PluginDetailComponentContent | null> => {
    const read = activeFacet ? versions.get(activeFacet.kind) : unversioned;
    if (!read) return null;
    const result = await window.plugins.readComponentContent(
      read.checkout,
      read.sourcePath,
      componentFile,
      'catalog-checkout',
    );
    if (result.success && result.data) return result.data;
    if (result.error) throw new Error(result.error);
    return null;
  };
}

function findMarketplace(
  marketplaces: MarketplaceInfo[],
  ref: UnifiedEntryRef,
): MarketplaceInfo | undefined {
  if (ref.type === 'marketplace-plugin') {
    return marketplaces.find(
      (marketplace) => marketplace.id === ref.marketplaceId,
    );
  }
  return marketplaces.find(
    (marketplace) =>
      marketplace.curated === true ||
      marketplace.id === CURATED_PLUGIN_MARKETPLACE_ID,
  );
}

function resolvePlugin(
  marketplaces: MarketplaceInfo[],
  ref: UnifiedEntryRef,
): ResolvedPlugin | null {
  if (ref.type !== 'curated-plugin' && ref.type !== 'marketplace-plugin') {
    return null;
  }
  const marketplace = findMarketplace(marketplaces, ref);
  if (!marketplace) return null;
  const pluginName = ref.type === 'curated-plugin' ? ref.key : ref.pluginName;
  const plugin = marketplace.plugins.find(
    (candidate) => candidate.name === pluginName,
  );
  return plugin ? { marketplace, plugin } : null;
}

function entryInstallation(
  entry: Pick<UnifiedPluginEntry, 'state'>,
): 'installed' | 'not-installed' {
  return entry.state === 'available' ? 'not-installed' : 'installed';
}

function DetailShell({
  title,
  presentation,
  onClose,
  onNavigateBack,
  shareAction,
  primaryAction,
  children,
  header,
  moreItems,
  privateTitle = false,
}: {
  privateTitle?: boolean;
  header?: MarketplaceDetailPageHeader;
  moreItems?: readonly DetailMoreMenuItem[];
  title: string;
  presentation: 'modal' | 'page';
  onClose: () => void;
  onNavigateBack?: () => void;
  shareAction?: MarketplaceShareAction;
  primaryAction?: JSX.Element;
  children: JSX.Element;
}): JSX.Element {
  const slots = useDetailActionSlots();
  const contributedMore = useDetailMoreItemContributions();
  const menuName = privateTitle ? 'this page' : title;
  const menuRows = orderDetailMoreItems(moreItems ?? [], contributedMore.items);
  const fallbackMore =
    slots.moreDeclared === 0 && menuRows.length > 0 ? (
      <DetailMoreMenu
        name={menuName}
        items={menuRows}
        triggerTestId="plugins-entry-detail-more"
        menuTestId="plugins-entry-detail-menu"
        placement="bottom-right"
      />
    ) : undefined;
  const shareButton = shareAction ? (
    <MarketplaceShareButton
      action={shareAction}
      name={title}
      placement="detail"
      dataTestId="plugins-entry-detail-share"
    />
  ) : undefined;
  const modalBar = (
    <DetailActionBar
      more={fallbackMore}
      share={shareButton}
      primary={primaryAction}
      slots={slots}
    />
  );
  const headerActionsHost = useDetailHeaderActionsHost(modalBar);
  if (presentation === 'page') {
    return (
      <MarketplaceDetailPageShell
        title={title}
        privateTitle={privateTitle}
        onNavigateBack={onNavigateBack}
        share={shareButton}
        header={header}
        moreItems={moreItems}
      >
        {primaryAction ? (
          <>
            <DetailPageActions primary={primaryAction} />
            {children}
          </>
        ) : (
          children
        )}
      </MarketplaceDetailPageShell>
    );
  }

  const modalBody = (
    <>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto px-6 pb-6">
        {headerActionsHost.claimed ? (
          <div className="flex items-start justify-between gap-2 pt-5">
            {onNavigateBack ? (
              <DetailBackButton onNavigateBack={onNavigateBack} />
            ) : (
              <span />
            )}
            <CloseButton onClick={onClose} />
          </div>
        ) : (
          (onNavigateBack ||
            shareButton ||
            primaryAction ||
            fallbackMore ||
            slots.declared > 0) && (
            <div className="flex items-start justify-between gap-2">
              {onNavigateBack ? (
                <DetailBackButton onNavigateBack={onNavigateBack} />
              ) : (
                <span />
              )}
              {modalBar}
            </div>
          )
        )}
        <ActionFailureBanner place="page:customize" inset="dialog" />
        <DetailActionSlotsProvider slots={slots}>
          <DetailMoreItemsContributionProvider
            contribute={contributedMore.contribute}
          >
            <DetailMoreItemsProvider items={contributedMore.items}>
              <DetailHeaderActionsProvider host={headerActionsHost.host}>
                {children}
              </DetailHeaderActionsProvider>
            </DetailMoreItemsProvider>
          </DetailMoreItemsContributionProvider>
        </DetailActionSlotsProvider>
      </div>
    </>
  );
  return headerActionsHost.claimed ? (
    <DialogModal
      header="content"
      titleId="plugin-detail-title"
      inset="flush"
      onClose={onClose}
      maxWidth="3xl"
      dataTestId="plugins-entry-detail"
      scrollableBody={false}
    >
      {modalBody}
    </DialogModal>
  ) : (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title={title}
      titleId="plugins-entry-detail-title"
      maxWidth="3xl"
      headerBorder={false}
      dataTestId="plugins-entry-detail"
      scrollableBody={false}
    >
      {modalBody}
    </DialogModal>
  );
}

function SharedDetailShell({
  unshare,
  audienceCount = 0,
  copyTarget,
  ...shell
}: Parameters<typeof DetailShell>[0] & {
  unshare: UseMarketplaceUnshareOptions | null;
  audienceCount?: number;
  copyTarget?: {
    kind: SharedLinkKind;
    itemId: string;
    facts: SharedByYouFacts;
  };
}): JSX.Element {
  const origin = useCloudOrigin();
  const { personalOrganizationId } = useResourceContext();
  const link = copyTarget
    ? marketplaceShareLink(origin, copyTarget.kind, copyTarget.itemId)
    : null;
  const access = copyTarget
    ? marketplaceLinkAccess(copyTarget.facts, personalOrganizationId)
    : null;
  const copy = useMarketplaceCopyLinkMenuItem(
    link && access ? { link, access } : null,
    { write: copyTextToClipboard, notify: postShareToast },
  );
  const moreItems = copy ? [copy] : [];
  if (unshare === null) return <DetailShell {...shell} moreItems={moreItems} />;
  return (
    <SharedDetailShellWithUnshare
      unshare={unshare}
      audienceCount={audienceCount}
      {...shell}
      moreItems={moreItems}
    />
  );
}

function SharedDetailShellWithUnshare({
  unshare: options,
  audienceCount,
  ...shell
}: Parameters<typeof DetailShell>[0] & {
  unshare: UseMarketplaceUnshareOptions;
  audienceCount: number;
}): JSX.Element {
  const unshare = useMarketplaceUnshare(options);
  return (
    <>
      <DetailShell
        {...shell}
        moreItems={[
          ...(shell.moreItems ?? []),
          {
            ...unshare.item,
            label: marketplaceUnshareMenuLabel(audienceCount),
          },
        ]}
      />
      {unshare.dialog}
    </>
  );
}

export function PluginEntryDetail(props: PluginEntryDetailProps): JSX.Element {
  const discoveryEnabled = useCustomizeDiscoveryEnabled();
  const { relatedEntries, onOpenEntry } = props;
  const content = (
    <DetailEntityTypeProvider kind={props.entry.kind}>
      <PluginEntryDetailContent {...props} />
    </DetailEntityTypeProvider>
  );
  if (!discoveryEnabled || !relatedEntries) return content;
  return (
    <DetailRelatedProvider
      related={
        <>
          {onOpenEntry && (
            <CustomizeOtherVersionsSection
              entry={props.entry}
              entries={relatedEntries}
              onOpenEntryId={onOpenEntry}
            />
          )}
          <CustomizeRelatedSection
            subject={props.entry}
            entries={relatedEntries}
            McpServerLogoComponent={McpServerLogo}
            onOpenEntry={(entry) => onOpenEntry?.(entry.id)}
          />
        </>
      }
    >
      {content}
    </DetailRelatedProvider>
  );
}

function PluginEntryDetailContent({
  entry,
  presentation = 'modal',
  initialIntent = 'view',
  officialCodexAdd,
  mcpTarget,
  shareAction,
  preferCatalogDetail = false,
  marketplaces,
  mcpServers,
  mcpAuthDefault,
  accountConnectionsAvailable,
  accountSignIn,
  sharedCollectionEditAvailable = false,
  curatedMcpServers,
  localCollections,
  sharedCollections,
  sharedSkills,
  pipelines,
  automationActivities,
  curatedAutomations,
  onOpenAutomation,
  localAgents = [],
  localAgentsLoading = false,
  localAgentsError = null,
  onRetryLocalAgents,
  onEditLocalAgent,
  onDeleteLocalAgent,
  sharedAgents,
  sharedPlugins,
  ownSharedPlugins = [],
  sharedBlueprints = [],
  onClose,
  onOpenEntry,
  relatedEntries,
  publisherSkills,
  onOpenMarketplaceSource,
  onOpenPipeline,
  returnToMarketplace,
  onNavigateBack,
  onLoginEnded,
  onHoldReturn,
  onServersChanged,
  installedSkills,
  onInstalledSkillRenamed,
  onOpenAccountSettings,
  initialSkillFilePath,
  skillEditing,
  onSkillEditingChange,
  onLocalCollectionsChanged,
  onSharedSkillsChanged,
  onSharedCollectionsChanged,
  onSharedResourceUnshared,
  onDisplayNameChange,
  providerConnectors,
  providerConnectorsLoading,
  onProviderConnectorsChanged,
  workflowActions,
}: PluginEntryDetailProps): JSX.Element | null {
  const shownLogo = useCustomizeEntryIdentity(entry);
  const customizeLogoPlate = useCustomizeDiscoveryEnabled();
  const useCuratedInstallEvidence =
    customizeLogoPlate && entry.ref.type === 'curated-plugin';
  const layoutIdentity: AutomationDetailIdentity | undefined =
    customizeLogoPlate
      ? {
          entry: shownLogo,
          logo: (
            <CustomizeEntryLogo
              entry={shownLogo}
              McpServerLogoComponent={McpServerLogo}
            />
          ),
          publisher: <CustomizePublisher entry={shownLogo} />,
        }
      : undefined;
  const [updatedPlugin, setUpdatedPlugin] = useState<PluginInfo | null>(null);
  const [pluginAddOpen, setPluginAddOpen] = useState(false);
  const officialAddStarted = useRef(false);
  const [curatedEditorOpen, setCuratedEditorOpen] = useState(false);
  const [curatedDetailBusy, setCuratedDetailBusy] = useState(false);
  const detailOpen = useRef(false);
  useLayoutEffect(() => {
    detailOpen.current = true;
    return (): void => {
      detailOpen.current = false;
    };
  }, []);
  const closeAfterUninstall = (): void => {
    if (detailOpen.current) onClose();
  };
  const [selectedAccountConnectionId, setSelectedAccountConnectionId] =
    useState<string | null | undefined>(undefined);
  const [foldedPluginInstallRequest, setFoldedPluginInstallRequest] =
    useState(0);
  const foldedPluginKey = entry.integration?.plugin?.key;
  const connectorConnected = entry.integration?.connector?.connected === true;
  useEffect(() => {
    if (initialIntent === 'add' && foldedPluginKey && connectorConnected)
      setFoldedPluginInstallRequest((count) => count + 1);
  }, [connectorConnected, foldedPluginKey, initialIntent]);
  const [editingSharedSkill, setEditingSharedSkill] = useState(false);
  const [editingCollection, setEditingCollection] = useState(false);
  const { personalOrganizationId } = useResourceContext();
  const [sharedSkillOverride, setSharedSkillOverride] =
    useState<SharedSkillDetail | null>(null);
  const [sharedCollectionOverride, setSharedCollectionOverride] =
    useState<SharedCollectionDetail | null>(null);

  const refreshSharedList = (kind: MarketplaceUnshareKind): void => {
    if (kind === 'skill') void onSharedSkillsChanged().catch(() => {});
    if (kind === 'collection')
      void onSharedCollectionsChanged().catch(() => {});
    if (kind === 'agent')
      window.dispatchEvent(new Event(SHARED_AGENTS_CHANGED_EVENT));
    if (kind === 'plugin')
      window.dispatchEvent(new Event(SHARED_PLUGINS_CHANGED_EVENT));
  };
  const afterUnshared = (
    kind: MarketplaceUnshareKind,
    shareId: string,
    name: string,
  ): void => {
    onSharedResourceUnshared?.(kind, shareId);
    followMarketplaceUnshare(kind, name, {
      sharedSkills: onSharedSkillsChanged,
      sharedCollections: onSharedCollectionsChanged,
    });
    onClose();
  };
  const afterPublicLinkRemoved = (
    kind: MarketplaceUnshareKind,
    name: string,
  ): void => {
    refreshSharedList(kind);
    postShareToast({
      tone: 'success',
      message: publicLinkRemovedNotice(name),
      blockMessageFromReplay: true,
    });
  };
  const sharedByYouUnshared =
    (kind: MarketplaceUnshareKind, shareId: string, name: string) =>
    (audience: SharedByYouAudience): void => {
      if (audience.id === 'public') afterPublicLinkRemoved(kind, name);
      else afterUnshared(kind, shareId, name);
    };
  const unshareOptions = (share: {
    kind: MarketplaceUnshareKind;
    shareId: string;
    name: string;
    owner: { type: string; name?: string | null };
    canDelete: boolean | undefined;
  }): UseMarketplaceUnshareOptions | null => {
    if (share.canDelete !== true) return null;
    const { kind, shareId, name } = share;
    return {
      kind,
      name,
      ownerName: unshareOwnerName(share.owner),
      onUnshare: () => unshareMarketplaceResource(kind, shareId),
      onUnshared: (): void => afterUnshared(kind, shareId, name),
    };
  };
  const renderUnshare = (
    share: Parameters<typeof unshareOptions>[0],
  ): JSX.Element | null => {
    const options = unshareOptions(share);
    return options === null ? null : (
      <MarketplaceUnshareAction
        key={`${options.kind}:${share.shareId}`}
        {...options}
      />
    );
  };

  const onDisplayNameChangeRef = useRef(onDisplayNameChange);
  useEffect(() => {
    onDisplayNameChangeRef.current = onDisplayNameChange;
  });
  const overrideDisplayName =
    sharedSkillOverride?.name ?? sharedCollectionOverride?.name ?? null;
  useEffect(() => {
    if (overrideDisplayName !== null) {
      onDisplayNameChangeRef.current?.(overrideDisplayName);
    }
  }, [overrideDisplayName]);

  const ref = entry.ref;
  const enabledShareAction =
    shareAction?.status === 'shareable' ? shareAction : undefined;

  useCurrentUiStateReporter(
    'plugins.entryDetail',
    useMemo(
      () => ({
        open: true,
        entryId: entry.id,
        kind: entry.kind,
        state: entry.state,
        refType: ref.type,
        mcpEditorOpen: curatedEditorOpen,
        editingSharedSkill,
        editingCollection,
      }),
      [
        curatedEditorOpen,
        editingCollection,
        editingSharedSkill,
        entry.id,
        entry.kind,
        entry.state,
        ref.type,
      ],
    ),
  );

  const resolved = useMemo(
    () => resolvePlugin(marketplaces, ref),
    [marketplaces, ref],
  );
  const pluginOverride =
    updatedPlugin?.name === resolved?.plugin.name ? updatedPlugin : null;
  const catalogReadComponent = useMemo(():
    | PluginDetailReadComponent
    | undefined => {
    if (!customizeLogoPlate || !resolved) return undefined;
    const plugin = pluginOverride ?? resolved.plugin;
    if (
      !pluginNotAddedYet({
        state: entry.state,
        plugin,
        useCuratedInstallEvidence,
      })
    )
      return undefined;
    return plugin.externalSource
      ? undefined
      : readCheckoutComponent(plugin, resolved.marketplace);
  }, [
    customizeLogoPlate,
    entry.state,
    pluginOverride,
    resolved,
    useCuratedInstallEvidence,
  ]);
  const openSource = (sourceId: string): (() => void) | undefined =>
    onOpenMarketplaceSource &&
    marketplaces.some((marketplace) => marketplace.id === sourceId)
      ? (): void => onOpenMarketplaceSource(sourceId)
      : undefined;
  const ownPluginShare = useMemo(() => {
    if (!resolved) return undefined;
    const shareableRef = computePluginShareableRef(
      pluginOverride ?? resolved.plugin,
      resolved.marketplace,
    );
    if (!shareableRef) return undefined;
    const refKey = getShareablePluginRefKey(shareableRef);
    const refKeys = ownShareRefKeys(
      pluginOverride ?? resolved.plugin,
      resolved.marketplace,
    );
    const own = ownSharedPlugins.filter((share) => share.canDelete === true);
    return (
      own.find((share) => share.refKey === refKey) ??
      own.find((share) => refKeys.includes(share.refKey))
    );
  }, [ownSharedPlugins, pluginOverride, resolved]);

  const resolvedLocalServer = useMemo(
    () =>
      ref.type === 'local-mcp'
        ? flattenMcpServerRows(mcpServers).find(
            (server) =>
              server.id === ref.serverId &&
              (ref.configId === undefined ||
                server.accountConnection?.configId === ref.configId),
          )
        : undefined,
    [mcpServers, ref],
  );
  const [retainedLocalServer, setRetainedLocalServer] =
    useState<typeof resolvedLocalServer>(undefined);
  useEffect(() => {
    if (resolvedLocalServer || !curatedDetailBusy)
      setRetainedLocalServer(resolvedLocalServer);
  }, [curatedDetailBusy, resolvedLocalServer]);
  const localServer =
    resolvedLocalServer ??
    (curatedDetailBusy ? retainedLocalServer : undefined);
  const curatedEntry = useMemo(() => {
    const key = ref.type === 'curated-mcp' ? ref.key : localServer?.curatedKey;
    return key
      ? curatedMcpServers.find((candidate) => candidate.key === key)
      : undefined;
  }, [curatedMcpServers, localServer, ref]);
  const accountConnections = useMemo(
    () =>
      ref.type === 'curated-mcp'
        ? flattenMcpServerRows(mcpServers).flatMap((row) =>
            row.scope === 'account' &&
            row.curatedKey === ref.key &&
            row.accountConnection
              ? [row.accountConnection]
              : [],
          )
        : [],
    [mcpServers, ref],
  );
  const selectedAccountConnection = accountConnections.find(
    (connection) => connection.id === selectedAccountConnectionId,
  );
  const installedCurated = useMemo(() => {
    if (ref.type !== 'curated-mcp')
      return { deviceId: null, accountId: null, accountFileId: null };
    const rows = flattenMcpServerRows(mcpServers).filter(
      (server) => server.curatedKey === ref.key,
    );
    return {
      deviceId: rows.find((server) => server.scope !== 'account')?.id ?? null,
      accountId: rows.find((server) => server.scope === 'account')?.id ?? null,
      accountFileId:
        rows.find(
          (server) => server.scope === 'account' && server.updatedAt !== '',
        )?.id ?? null,
    };
  }, [mcpServers, ref]);
  const installedCuratedServerId = installedCurated.deviceId;
  const curatedDesktopOnly =
    ref.type === 'curated-mcp' &&
    curatedEntry !== undefined &&
    curatedMcpDesktopOnly(curatedEntry);
  const curatedSignsInOnDevice =
    ref.type === 'curated-mcp' &&
    curatedEntry !== undefined &&
    curatedMcpSignsInOnDevice(curatedEntry);
  const firstCloudAccountBesideDevice =
    ref.type === 'curated-mcp' &&
    accountConnectionsAvailable === true &&
    installedCurated.deviceId !== null &&
    accountConnections.length === 0 &&
    !curatedDesktopOnly &&
    !curatedSignsInOnDevice;
  const placementScope = useDesktopMcpSignInPlacementScope(
    ref.type === 'curated-mcp' &&
      accountConnectionsAvailable === true &&
      !curatedDesktopOnly &&
      !curatedSignsInOnDevice
      ? ref.key
      : null,
    accountConnections,
  );
  const [firstPlacement, setFirstPlacement] =
    useState<McpSignInPlacementChoice>('all');
  const firstSignInPlacement = useMemo(
    () =>
      placementScope && accountConnections.length === 0
        ? {
            offer: {
              scopeLabel: placementScope.scopeLabel,
              holderName: null,
              choice: firstPlacement,
              onChoice: setFirstPlacement,
            },
            begin: (configId: string): string | null =>
              placementScope.begin(configId, firstPlacement),
          }
        : null,
    [accountConnections.length, firstPlacement, placementScope],
  );
  const placementOrganizations = useWorkspaceContextStore(
    (store) => store.state.organizations,
  );
  const placementOutcome = mcpSignInPlacementOutcomeFor(
    useMcpSignInPlacements(desktopMcpSignInPlacements),
    placementScope?.accountKey ?? null,
    ref.type === 'curated-mcp' ? ref.key : '',
    accountConnections,
  );
  const accountControls = useDesktopMcpAccountActions({
    serverKey:
      ref.type === 'curated-mcp' &&
      (accountConnections.length > 0 || firstCloudAccountBesideDevice)
        ? ref.key
        : null,
    firstOpen: firstCloudAccountBesideDevice,
    refresh: onServersChanged,
    placement: placementScope,
  });
  const accountServerId =
    localServer?.scope === 'account'
      ? localServer.id
      : ref.type === 'curated-mcp' &&
          installedCurated.deviceId === null &&
          !curatedDesktopOnly
        ? installedCurated.accountId
        : null;

  if (
    ref.type === 'public-share' &&
    (ref.shareKind === 'skill' || ref.shareKind === 'plugin')
  ) {
    return (
      <MarketplaceSkillDetail
        entity={ref.shareKind}
        externalId={ref.externalId}
        name={entry.name}
        onClose={onClose}
        shareAction={shareAction}
      />
    );
  }
  if (ref.type === 'pipeline') {
    const pipeline = pipelines.find(
      (candidate) =>
        candidate.id === ref.pipelineId && candidate.source === ref.source,
    );
    if (!pipeline) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
        shareAction={enabledShareAction}
        privateTitle={customizeLogoPlate}
      >
        <PipelineCatalogDetail
          pipeline={pipeline}
          onOpenEntry={onOpenEntry}
          {...(customizeLogoPlate
            ? {
                layout: {
                  title: entry.name,
                  description: entry.description,
                  logo: (
                    <CustomizeEntryLogo
                      entry={shownLogo}
                      McpServerLogoComponent={McpServerLogo}
                    />
                  ),
                  publisher: <CustomizePublisher entry={shownLogo} />,
                  ...(customizeWorkflowSource(shownLogo)
                    ? {
                        source: customizeWorkflowSource(shownLogo),
                        ...(shownLogo.workflow?.sourceIsPerson
                          ? { sourceIsPerson: true }
                          : {}),
                      }
                    : {}),
                  lookupFor: (
                    cwd: string | null,
                  ): PipelineLookupRequest | null =>
                    ref.source === 'project'
                      ? ref.filePath && cwd
                        ? { id: ref.pipelineId, cwd, filePath: ref.filePath }
                        : null
                      : ref.source === 'shared'
                        ? ref.remoteId
                          ? {
                              source: 'shared' as const,
                              remoteId: ref.remoteId,
                            }
                          : null
                        : { id: ref.pipelineId, source: ref.source },
                  run: workflowRun(entry, workflowActions),
                },
              }
            : {})}
          onOpenEditor={() =>
            onOpenPipeline?.({
              pipelineId: ref.pipelineId,
              ...(ref.source === 'bundled' || ref.source === 'user'
                ? { source: ref.source }
                : {}),
              ...(ref.source === 'project' && ref.filePath
                ? { filePath: ref.filePath }
                : {}),
              ...(ref.source === 'shared' && ref.remoteId
                ? { sharedRemoteId: ref.remoteId }
                : {}),
              ...(returnToMarketplace ? { returnToMarketplace } : {}),
            })
          }
        />
      </DetailShell>
    );
  }

  if (ref.type === 'automation') {
    const activity = automationActivities.find(
      (candidate) => candidate.id === ref.activityId,
    );
    if (!activity) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
        shareAction={enabledShareAction}
        privateTitle={layoutIdentity !== undefined}
      >
        {layoutIdentity ? (
          <LocalAutomationLayoutDetail
            activity={activity}
            identity={layoutIdentity}
            updateAvailable={entry.updateAvailable === true}
            onOpenInAutomations={() => onOpenAutomation(activity.id)}
            {...(workflowActions ? { workflowActions } : {})}
          />
        ) : (
          <AutomationCatalogDetail
            activity={activity}
            summary={entry.description}
            updateAvailable={entry.updateAvailable === true}
            onOpenInAutomations={() => onOpenAutomation(activity.id)}
          />
        )}
      </DetailShell>
    );
  }

  if (ref.type === 'shared-automation') {
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
        privateTitle={layoutIdentity !== undefined}
      >
        <SharedAutomationMarketplaceDetail
          automationId={ref.automationId}
          activities={automationActivities}
          onOpenInAutomations={onOpenAutomation}
          {...(layoutIdentity
            ? { layout: layoutIdentity, workflowActions }
            : {})}
          onNameLoaded={(name): void => onDisplayNameChangeRef.current?.(name)}
        />
      </DetailShell>
    );
  }

  if (ref.type === 'local-agent' && layoutIdentity) {
    const agent = localAgents.find((item) => item.id === ref.agentId);
    const loadFailed = Boolean(localAgentsError) && !localAgentsLoading;
    if (!agent && !loadFailed && !localAgentsLoading) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
        {...(agent ? { shareAction: enabledShareAction } : {})}
        privateTitle
        moreItems={
          agent
            ? [
                {
                  id: 'delete',
                  label: 'Delete',
                  icon: <TrashIcon />,
                  testId: 'local-agent-detail-delete',
                  onSelect: (): void => onDeleteLocalAgent?.(agent),
                  destructive: true,
                },
              ]
            : []
        }
      >
        {agent ? (
          <LocalAgentMarketplaceDetail
            agent={agent}
            onEdit={(): void => onEditLocalAgent?.(agent)}
            onDelete={(): void => onDeleteLocalAgent?.(agent)}
            editDisabled={localAgentsLoading || Boolean(localAgentsError)}
            layout={{
              ...layoutIdentity,
              loadFailed,
              ...(onRetryLocalAgents ? { onRetry: onRetryLocalAgents } : {}),
              ...(relatedEntries && onOpenEntry
                ? {
                    entries: relatedEntries,
                    ...(publisherSkills ? { publisherSkills } : {}),
                    onOpenEntry: (picked: UnifiedPluginEntry): void =>
                      onOpenEntry(picked.id),
                  }
                : {}),
            }}
          />
        ) : (
          <AgentReadDetail
            dataTestId="local-agent-marketplace-detail"
            name={layoutIdentity.entry.name}
            description={layoutIdentity.entry.description}
            logo={layoutIdentity.logo}
            publisher={layoutIdentity.publisher}
            actions={
              <DetailActionBar
                primary={
                  <LocalAgentInstalledAction entry={layoutIdentity.entry} />
                }
              />
            }
            source={layoutIdentity.entry.sourceLabel}
            items={[]}
            instructions=""
            contentsNotice={
              loadFailed ? (
                <span className="inline-flex flex-wrap items-center gap-1.5 text-s">
                  <DetailFactError
                    error="Couldn't load your model presets"
                    testId="local-agent-detail-error"
                  />
                  {onRetryLocalAgents && (
                    <>
                      <span aria-hidden>·</span>
                      <LayoutButton variant="link" onClick={onRetryLocalAgents}>
                        Try again
                      </LayoutButton>
                    </>
                  )}
                </span>
              ) : (
                <div data-testid="local-agent-detail-loading">
                  <DelayedLoadingPlaceholder slowNote="Still loading model preset…">
                    <CenteredLoadingSpinner spacing="section" />
                  </DelayedLoadingPlaceholder>
                </div>
              )
            }
          />
        )}
      </DetailShell>
    );
  }

  if (ref.type === 'local-agent') {
    const agent = localAgents.find((item) => item.id === ref.agentId);
    const loadError =
      localAgentsError && !localAgentsLoading ? (
        <Notice
          errorSource="local-agent-detail-error"
          intent="destructive"
          data-testid="local-agent-detail-error"
          actions={
            <NoticeButton onClick={onRetryLocalAgents}>Try again</NoticeButton>
          }
        >
          Couldn't load your model presets.
        </Notice>
      ) : null;
    if (!agent) {
      if (loadError) {
        return (
          <DetailShell
            title={entry.name}
            presentation={presentation}
            onClose={onClose}
            onNavigateBack={onNavigateBack}
          >
            {loadError}
          </DetailShell>
        );
      }
      if (localAgentsLoading) {
        return (
          <DetailShell
            title={entry.name}
            presentation={presentation}
            onClose={onClose}
            onNavigateBack={onNavigateBack}
          >
            <p
              className="text-s fg-secondary"
              data-testid="local-agent-detail-loading"
            >
              Loading model preset…
            </p>
          </DetailShell>
        );
      }
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
        shareAction={enabledShareAction}
      >
        <LocalAgentMarketplaceDetail
          agent={agent}
          onEdit={(): void => onEditLocalAgent?.(agent)}
          onDelete={(): void => onDeleteLocalAgent?.(agent)}
          editDisabled={localAgentsLoading || Boolean(localAgentsError)}
          notice={loadError}
        />
      </DetailShell>
    );
  }

  if (ref.type === 'shared-agent') {
    const agent = sharedAgents.find((item) => item.id === ref.agentId);
    if (!agent) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    const agentAudienceCount = sharedByYouAudienceCount(
      agent,
      personalOrganizationId,
    );
    const agentUnshare = unshareOptions({
      kind: 'agent',
      shareId: agent.id,
      name: agent.name,
      owner: agent.owner,
      canDelete: agent.canDelete,
    });
    const agentSharedByYou = (
      <SharedByYou
        kind="agent"
        shareId={agent.id}
        name={agent.name}
        facts={agent}
        onUnshared={sharedByYouUnshared('agent', agent.id, agent.name)}
      />
    );
    if (layoutIdentity) {
      return (
        <SharedDetailShell
          title={entry.name}
          presentation={presentation}
          onClose={onClose}
          privateTitle
          unshare={agentUnshare}
          audienceCount={agentAudienceCount}
          copyTarget={{ kind: 'agent', itemId: agent.id, facts: agent }}
        >
          <SharedAgentLayoutDetail
            agent={agent}
            identity={layoutIdentity}
            settings={agentSharedByYou}
          />
        </SharedDetailShell>
      );
    }
    return (
      <SharedDetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        header={sharedAgentDetailHeader(agent, personalOrganizationId, {
          audienceListedBelow: agentAudienceCount > 0,
        })}
        unshare={agentUnshare}
        audienceCount={agentAudienceCount}
        copyTarget={{ kind: 'agent', itemId: agent.id, facts: agent }}
      >
        <Stack gap="section">
          <SharedAgentMarketplaceDetail agent={agent} />
          {agentSharedByYou}
        </Stack>
      </SharedDetailShell>
    );
  }

  if (ref.type === 'shared-plugin') {
    const plugin = sharedPlugins.find(
      (item) => item.externalId === ref.pluginId,
    );
    if (!plugin) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    const pluginAudienceCount = sharedByYouAudienceCount(
      plugin,
      personalOrganizationId,
    );
    return (
      <SharedDetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        shareAction={shareAction}
        header={sharedPluginDetailHeader(plugin, personalOrganizationId, {
          audienceListedBelow: pluginAudienceCount > 0,
        })}
        unshare={unshareOptions({
          kind: 'plugin',
          shareId: plugin.externalId,
          name: plugin.name,
          owner: plugin.owner,
          canDelete: plugin.canDelete,
        })}
        audienceCount={pluginAudienceCount}
        copyTarget={{
          kind: 'plugin',
          itemId: plugin.externalId,
          facts: plugin,
        }}
      >
        <Stack gap="section">
          <SharedPluginMarketplaceDetail plugin={plugin} />
          <SharedByYou
            kind="plugin"
            shareId={plugin.externalId}
            name={plugin.name}
            facts={plugin}
            onUnshared={sharedByYouUnshared(
              'plugin',
              plugin.externalId,
              plugin.name,
            )}
          />
        </Stack>
      </SharedDetailShell>
    );
  }

  if (ref.type === 'shared-blueprint') {
    const blueprint = sharedBlueprints.find(
      (item) => item.externalId === ref.blueprintId,
    );
    if (!blueprint) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    return (
      <SharedDetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        header={sharedBlueprintDetailHeader(blueprint, personalOrganizationId)}
        unshare={null}
      >
        <SharedBlueprintMarketplaceDetail blueprint={blueprint} />
      </SharedDetailShell>
    );
  }

  if (ref.type === 'curated-automation') {
    const selected = curatedAutomations.selectedKey === ref.key;
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
      >
        <CuratedAutomationMarketplaceDetail
          name={entry.name}
          detail={selected ? curatedAutomations.detail : null}
          loading={!selected || curatedAutomations.detailLoading}
          error={selected ? curatedAutomations.detailError : null}
          onRetry={() => curatedAutomations.onSelectKey(ref.key)}
          activities={automationActivities}
          onOpenInAutomations={onOpenAutomation}
          {...(layoutIdentity
            ? { layout: layoutIdentity, workflowActions }
            : {})}
        />
      </DetailShell>
    );
  }

  const handlePluginUpdated = (
    marketplaceId: string,
    marketplacePluginName: string,
    updated: PluginInfo,
  ): void => {
    setUpdatedPlugin(updated);
    applyPluginUpdateToMarketplaceCaches(
      marketplaceId,
      marketplacePluginName,
      updated,
    );
  };

  if (ref.type === 'provider-connector') {
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
      >
        <ProviderConnectorDetail
          displayName={ref.displayName}
          results={providerConnectors}
          curatedMcpServers={curatedMcpServers}
          loading={providerConnectorsLoading}
          onConnected={onProviderConnectorsChanged}
        />
      </DetailShell>
    );
  }

  if (ref.type === 'claude-code-mcp') {
    const { serverName } = ref;
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
      >
        <ClaudeCodeMcpDetail
          key={serverName}
          name={entry.name}
          serverName={serverName}
          onPairedComputer={readRemoteControlContext().mode === 'remote'}
          server={providerConnectors
            .flatMap((result) => result.claudeCodeServers ?? [])
            .find((server) => server.name === serverName)}
          checking={providerConnectorsLoading}
          curatedKey={ref.curatedKey}
          logoUrl={entry.logoUrl}
          McpServerLogoComponent={McpServerLogo}
          onSignIn={async (signInId) =>
            (
              await window.mcpServers.signInClaudeCodeServer({
                signInId,
                serverName,
              })
            ).status
          }
          onCancelSignIn={(signInId) =>
            window.mcpServers.cancelClaudeCodeSignIn(signInId)
          }
          onRecheck={onProviderConnectorsChanged}
          otherVersions={
            relatedEntries &&
            onOpenEntry && (
              <CustomizeMcpVersions
                entry={entry}
                entries={relatedEntries}
                onOpenEntryId={onOpenEntry}
              />
            )
          }
        />
      </DetailShell>
    );
  }

  if (ref.type === 'curated-plugin' || ref.type === 'marketplace-plugin') {
    if (!resolved) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    const marketplacePluginName = resolved.plugin.name;
    const pluginInstallation = entryInstallation(entry);
    const pluginTryIt = (
      onInstall: () => void = () => setPluginAddOpen(true),
      busy = false,
    ): JSX.Element => (
      <TryItPrimaryCta
        capability={{
          kind: 'plugin',
          sourceId: resolved.marketplace.id,
          catalogId: marketplacePluginName,
          name: entry.name,
        }}
        prompt={buildTryItPrompt({
          kind: 'plugin',
          name: entry.name,
          description: entry.description,
          tryNowPrompt: (pluginOverride ?? resolved.plugin).tryNowPrompt,
        })}
        installation={pluginInstallation}
        harnessSupport={pluginHarnessSupport(pluginOverride ?? resolved.plugin)}
        runtimeSelections={
          pluginInstallation === 'installed'
            ? {
                skillRefs: [],
                pluginRefs: [
                  {
                    marketplaceId: resolved.marketplace.id,
                    pluginName: marketplacePluginName,
                  },
                ],
              }
            : undefined
        }
        onInstall={onInstall}
        installBusy={busy}
        guestInstallAction={
          <ExecutionActionButton
            label="Install"
            ariaLabel={`Install ${entry.name}`}
            placement="detail"
            onClick={onInstall}
            disabled={busy}
            dataTestId="plugin-catalog-detail-add"
            stopKeyDownPropagation={false}
          />
        }
      />
    );
    const currentPlugin = pluginOverride ?? resolved.plugin;
    const notAddedYet = pluginNotAddedYet({
      state: entry.state,
      plugin: currentPlugin,
      useCuratedInstallEvidence,
    });
    const catalogFirst = pluginOpensCatalogSummary({
      preferCatalogDetail,
      discovery: customizeLogoPlate,
      notAddedYet,
    });
    const codexListing = officialCodexListing(
      officialCodexAdd !== undefined,
      resolved.marketplace,
      currentPlugin,
    );
    const showCatalog =
      catalogFirst &&
      notAddedYet &&
      (codexListing !== undefined ||
        (mcpTarget === undefined &&
          initialIntent === 'view' &&
          !pluginAddOpen));
    const providerAdd =
      customizeLogoPlate &&
      !currentPlugin.externalSource &&
      (currentPlugin.curated === true ||
        currentPlugin.builtIn === true ||
        codexListing !== undefined);
    const catalogSource = catalogSourceKey(currentPlugin, resolved.marketplace);
    const catalogVersions = catalogFacets(currentPlugin);
    const catalogScanned =
      catalogVersions.length > 0 ? catalogVersions : currentPlugin.details;
    const renderCatalog = (installError?: ReactNode): JSX.Element => (
      <CustomizeManifestPreview
        key={customizeLogoPlate ? entry.id : undefined}
        entry={shownLogo}
        enabled={customizeLogoPlate}
        notAddedYet={notAddedYet}
        sourceKey={catalogSource}
        load={async ({ retry }) => {
          const read = await window.plugins.previewManifest(
            resolved.marketplace.id,
            resolved.plugin.name,
            ...(retry ? [{ retry }] : []),
          );
          return read.success ? (read.data ?? null) : null;
        }}
      >
        {(shown, checking, preview, contentsRead) => (
          <PluginCatalogDetail
            entry={{
              name: entry.name,
              author: entry.authorName ?? currentPlugin.author,
              description: entry.description,
              homepage: currentPlugin.homepage,
              logoUrl: shownLogo.logoUrl,
              bundledLogo: shownLogo.bundledLogo,
              brandMark: shownLogo.brandMark,
              categories: entry.categories,
              components: entry.components,
              ...(customizeLogoPlate
                ? {
                    publisher: <CustomizePublisher entry={shownLogo} />,
                    items: customizeCatalogContents(
                      shownLogo,
                      preview,
                      catalogScanned,
                    ),
                    ...(preview?.readme ? { readme: preview.readme } : {}),
                  }
                : {}),
            }}
            {...(customizeLogoPlate
              ? {
                  layout: true,
                  readComponent: catalogReadComponent,
                  sourceKey: catalogSource,
                  contentsRead,
                  logo: (
                    <CustomizeEntryLogo
                      entry={shownLogo}
                      McpServerLogoComponent={McpServerLogo}
                    />
                  ),
                  worksWith: (
                    <>
                      <CustomizeEntryWorksWith
                        entry={shown}
                        checking={checking}
                        notAddedYet={notAddedYet}
                        source={{
                          marketplace: {
                            name: marketplaceDisplayName(
                              resolved.marketplace.name,
                            ),
                            onOpen: openSource(resolved.marketplace.id),
                          },
                          compatibility: loadedHarnessCompatibility(
                            currentPlugin,
                            shown.harnessCompatibility,
                          ),
                          appConnectors:
                            preview?.rootApp === true
                              ? true
                              : (preview?.apps?.length ?? 0) ||
                                scannedAppConnectors(
                                  currentPlugin.facets.codex?.details ??
                                    currentPlugin.details,
                                ),
                        }}
                        onOpenEntryId={onOpenEntry}
                      />
                      {installError}
                    </>
                  ),
                  status: (
                    <InstalledEntryStatusSection
                      entry={entry}
                      onUninstalled={closeAfterUninstall}
                      onManageSource={openSource(resolved.marketplace.id)}
                      sourceName={marketplaceDisplayName(
                        resolved.marketplace.name,
                      )}
                    />
                  ),
                }
              : {})}
            alternatives={entry.alsoAvailableFrom}
            onOpenEntryId={onOpenEntry}
            McpServerLogoComponent={McpServerLogo}
          />
        )}
      </CustomizeManifestPreview>
    );
    const catalogAdd = (onInstall?: () => void, busy = false): JSX.Element => (
      <PluginCatalogAddAction
        entry={entry}
        busy={busy}
        onAdd={(listing): void => {
          if (listing.id !== entry.id) {
            onOpenEntry?.(listing.id, 'add');
            return;
          }
          setPluginAddOpen(true);
          onInstall?.();
        }}
      />
    );
    return (
      <DetailShell
        title={entry.name}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={showCatalog ? onNavigateBack : undefined}
        shareAction={showCatalog ? shareAction : undefined}
        primaryAction={
          showCatalog && !providerAdd
            ? customizeLogoPlate
              ? catalogAdd()
              : pluginTryIt()
            : undefined
        }
      >
        {showCatalog && !providerAdd ? (
          renderCatalog()
        ) : (
          <PluginDetailView
            mcpTarget={mcpTarget}
            {...(entry.chatGptAppStandIn !== undefined
              ? { standIn: pluginStandInCandidate(entry.chatGptAppStandIn) }
              : {})}
            autoInstall={initialIntent === 'add' || pluginAddOpen}
            {...(officialCodexAdd && codexListing
              ? {
                  officialCodexAdd: {
                    listing: codexListing,
                    refresh: officialCodexAdd.refresh,
                    takeStart: (): boolean => {
                      if (
                        !officialCodexAdd.startNow ||
                        officialAddStarted.current
                      )
                        return false;
                      officialAddStarted.current = true;
                      return true;
                    },
                  },
                }
              : {})}
            plugin={currentPlugin}
            renderProviderCatalog={
              showCatalog && providerAdd
                ? ({ onInstall, busy, error }): JSX.Element => (
                    <>
                      <DetailPageActions
                        primary={catalogAdd(onInstall, busy)}
                      />
                      {renderCatalog(error)}
                    </>
                  )
                : undefined
            }
            sharedContent={
              ownPluginShare ? (
                <SharedByYou
                  kind="plugin"
                  shareId={ownPluginShare.externalId}
                  name={ownPluginShare.name}
                  facts={ownPluginShare}
                  onUnshared={(audience): void => {
                    if (audience.id === 'public') {
                      afterPublicLinkRemoved('plugin', ownPluginShare.name);
                      return;
                    }
                    onSharedResourceUnshared?.(
                      'plugin',
                      ownPluginShare.externalId,
                    );
                    refreshSharedList('plugin');
                    postShareToast({
                      tone: 'success',
                      message: marketplaceUnsharedNotice(ownPluginShare.name),
                      blockMessageFromReplay: true,
                    });
                  }}
                />
              ) : undefined
            }
            headerIcon={
              customizeLogoPlate ? (
                <CustomizeEntryLogo
                  entry={shownLogo}
                  McpServerLogoComponent={McpServerLogo}
                />
              ) : (
                <McpServerLogo
                  logoUrl={shownLogo.logoUrl}
                  bundledLogo={shownLogo.bundledLogo}
                  brandMark={shownLogo.brandMark}
                  name={entry.name}
                  size={40}
                  fallback="monogram"
                  fit="contain"
                />
              )
            }
            {...(customizeLogoPlate
              ? {
                  publisher: <CustomizePublisher entry={shownLogo} />,
                  ...(entry.shareUpdateAvailable === true
                    ? { versionUpdate: { version: entry.version } }
                    : {}),
                }
              : {})}
            marketplace={resolved.marketplace}
            shareAction={shareAction}
            renderPrimaryAction={({ onInstall, busy }) =>
              customizeLogoPlate && notAddedYet ? (
                <PluginCatalogAddAction
                  entry={entry}
                  busy={busy}
                  onAdd={(listing) =>
                    listing.id === entry.id
                      ? onInstall()
                      : onOpenEntry?.(listing.id)
                  }
                />
              ) : (
                pluginTryIt(onInstall, busy)
              )
            }
            alternatives={entry.alsoAvailableFrom}
            onOpenSource={openSource(resolved.marketplace.id)}
            onOpenEntryId={onOpenEntry}
            bundledServerRows={entry.bundledServerRows}
            onBack={
              catalogFirst &&
              initialIntent === 'view' &&
              (!customizeLogoPlate ||
                (notAddedYet && pluginAddOpen && !mcpTarget))
                ? (): void => setPluginAddOpen(false)
                : (onNavigateBack ??
                  (presentation === 'page' ? undefined : onClose))
            }
            onPluginUpdated={(updated) =>
              handlePluginUpdated(
                resolved.marketplace.id,
                marketplacePluginName,
                updated,
              )
            }
            statusContent={
              <InstalledEntryStatusSection
                entry={entry}
                onUninstalled={closeAfterUninstall}
                onManageSource={openSource(resolved.marketplace.id)}
                sourceName={marketplaceDisplayName(resolved.marketplace.name)}
              />
            }
            relatedContent={
              <CapabilityRelatedSections
                flush
                presentation="list"
                subject={{
                  kind: 'plugin',
                  marketplaceId: resolved.marketplace.id,
                  pluginName: marketplacePluginName,
                }}
                subjectEntryId={entry.id}
                onBeforeNavigate={onClose}
                onOpenEntry={onOpenEntry}
                onOpenPipeline={onOpenPipeline}
              />
            }
          />
        )}
      </DetailShell>
    );
  }

  if (ref.type === 'skill') {
    return (
      <InstalledSkillDetail
        displayName={entry.name}
        skill={{
          sourceId: ref.sourceId,
          name: ref.skillName,
          ...(initialSkillFilePath ? { filePath: initialSkillFilePath } : {}),
        }}
        installedSkill={installedSkills.find(
          (skill) =>
            skill.sourceId === ref.sourceId && skill.name === ref.skillName,
        )}
        presentation={presentation}
        onClose={onClose}
        onNavigateBack={onNavigateBack}
        onRenamed={
          onInstalledSkillRenamed
            ? (name): void =>
                onInstalledSkillRenamed({ sourceId: ref.sourceId, name })
            : undefined
        }
        editing={skillEditing}
        onEditingChange={onSkillEditingChange}
        onSharedSkillsChanged={onSharedSkillsChanged}
        onOpenAccountSettings={onOpenAccountSettings}
        {...(customizeLogoPlate
          ? {
              identity: {
                logo: (
                  <CustomizeEntryLogo
                    entry={shownLogo}
                    McpServerLogoComponent={McpServerLogo}
                  />
                ),
                publisher: <CustomizePublisher entry={shownLogo} />,
                worksWith: <CustomizeEntryWorksWith entry={shownLogo} />,
              },
              statusContent: (
                <InstalledEntryStatusSection
                  entry={entry}
                  onUninstalled={closeAfterUninstall}
                  headerOwnsRemoval
                />
              ),
            }
          : {})}
        relatedContent={
          <>
            {!customizeLogoPlate && (
              <InstalledEntryStatusSection
                entry={entry}
                onUninstalled={closeAfterUninstall}
                headerOwnsRemoval
              />
            )}
            <CapabilityRelatedSections
              presentation="list"
              subject={{
                kind: 'skill',
                sourceId: ref.sourceId,
                skillName: ref.skillName,
              }}
              subjectEntryId={entry.id}
              onBeforeNavigate={onClose}
              onOpenEntry={onOpenEntry}
              onOpenPipeline={onOpenPipeline}
            />
          </>
        }
      />
    );
  }

  if (ref.type === 'shared-skill') {
    const summary =
      sharedSkillOverride ??
      sharedSkills.find((skill) => skill.id === ref.skillId);
    if (!summary) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    const skillInstallLink = sharedResourceInstallLink({
      entity: 'skill',
      externalId: summary.id,
      scope: summary.shareScope,
    });
    return (
      <>
        <SharedSkillDetailModal
          key={`${summary.id}:${summary.contentHash}`}
          mode="view"
          summary={summary}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
          onUpdated={(updated) => setSharedSkillOverride(updated)}
          onSwitchToEdit={() => setEditingSharedSkill(true)}
          shareAction={shareAction}
          unshareOptions={(detail) =>
            unshareOptions({
              kind: 'skill',
              shareId: detail.id,
              name: detail.name,
              owner: detail.owner,
              canDelete: detail.canDelete,
            })
          }
          renderSharedByYou={(detail, refresh, refreshAfterPublish) => (
            <SharedByYou
              kind="skill"
              shareId={detail.id}
              name={detail.name}
              facts={detail}
              onRefresh={refreshAfterPublish}
              onUnshared={(audience): void => {
                if (audience.id === 'public') void refresh();
                sharedByYouUnshared('skill', detail.id, detail.name)(audience);
              }}
            />
          )}
          {...(skillInstallLink !== null
            ? {
                onAdd: (): void => {
                  useNavigationStore
                    .getState()
                    .openShareInstall(skillInstallLink, 'in-app');
                },
              }
            : {})}
          {...(onOpenEntry
            ? {
                onOpenInstalled: (skillName: string): void =>
                  onOpenEntry(
                    entryIdForSelection(
                      {
                        kind: 'skill',
                        sourceId: CUSTOM_SKILL_SOURCE_ID,
                        skillName,
                      },
                      marketplaces,
                    ),
                  ),
              }
            : {})}
        />
        {editingSharedSkill && (
          <SharedSkillDetailModal
            mode="edit"
            summary={summary}
            onClose={() => setEditingSharedSkill(false)}
            onUpdated={(updated) => {
              setSharedSkillOverride(updated);
              setEditingSharedSkill(false);
              void onSharedSkillsChanged();
            }}
            onSwitchToEdit={() => undefined}
          />
        )}
      </>
    );
  }

  if (ref.type === 'local-collection') {
    const collection = localCollections.find(
      (candidate) => candidate.id === ref.collectionId,
    );
    if (!collection) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    return (
      <CollectionModal
        key={`${collection.id}:${collection.updatedAt}`}
        collectionId={collection.id}
        presentation={presentation}
        readOnly
        onNavigateBack={onNavigateBack}
        onClose={onClose}
        onSaved={onLocalCollectionsChanged}
        onDeleted={onClose}
        onEditorOpenChange={setEditingCollection}
        onShare={enabledShareAction?.onShare}
        {...(customizeLogoPlate
          ? {
              identity: {
                logo: (
                  <CustomizeEntryLogo
                    entry={shownLogo}
                    McpServerLogoComponent={McpServerLogo}
                  />
                ),
                publisher: <CustomizePublisher entry={shownLogo} />,
              },
            }
          : {})}
      />
    );
  }

  if (ref.type === 'shared-collection') {
    const summary =
      sharedCollectionOverride ??
      sharedCollections.find(
        (collection) => collection.id === ref.collectionId,
      );
    if (!summary) {
      return (
        <MissingEntryDetail
          name={entry.name}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
        />
      );
    }
    const collectionInstallLink = sharedResourceInstallLink({
      entity: 'collection',
      externalId: summary.id,
      scope: summary.shareScope,
    });
    return (
      <>
        <SharedCollectionDetailModal
          key={`${summary.id}:${summary.contentHash}`}
          mode="view"
          summary={summary}
          presentation={presentation}
          onNavigateBack={onNavigateBack}
          onClose={onClose}
          onUpdated={(updated) => setSharedCollectionOverride(updated)}
          {...(sharedCollectionEditAvailable
            ? { onSwitchToEdit: (): void => setEditingCollection(true) }
            : {})}
          renderUnshare={(detail) =>
            renderUnshare({
              kind: 'collection',
              shareId: detail.id,
              name: detail.name,
              owner: detail.owner,
              canDelete: detail.canDelete,
            })
          }
          renderSharedByYou={(detail, refresh, refreshAfterPublish) => (
            <SharedByYou
              kind="collection"
              shareId={detail.id}
              name={detail.name}
              facts={detail}
              onRefresh={refreshAfterPublish}
              onUnshared={(audience): void => {
                if (audience.id === 'public') void refresh();
                sharedByYouUnshared(
                  'collection',
                  detail.id,
                  detail.name,
                )(audience);
              }}
            />
          )}
          {...(collectionInstallLink !== null
            ? {
                onAdd: (): Promise<void> => {
                  useNavigationStore
                    .getState()
                    .openShareInstall(collectionInstallLink, 'in-app');
                  return Promise.resolve();
                },
              }
            : {})}
        />
        {sharedCollectionEditAvailable && editingCollection && (
          <SharedCollectionDetailModal
            mode="edit"
            summary={summary}
            onClose={() => setEditingCollection(false)}
            onUpdated={(updated) => {
              setSharedCollectionOverride(updated);
              setEditingCollection(false);
              void onSharedCollectionsChanged();
            }}
          />
        )}
      </>
    );
  }

  const accountConnection =
    selectedAccountConnection ??
    localServer?.accountConnection ??
    (ref.type !== 'curated-mcp'
      ? undefined
      : curatedDesktopOnly
        ? (accountConnections.find(
            (connection) => connection.status !== 'DISCONNECTED',
          ) ?? accountConnections[0])
        : accountServerId !== null
          ? accountConnections[0]
          : undefined);
  const accountConnectionBehindDevice =
    ref.type === 'curated-mcp' &&
    installedCurated.deviceId !== null &&
    !curatedDesktopOnly
      ? flattenMcpServerRows(mcpServers).find(
          (server) =>
            server.scope === 'account' && server.curatedKey === ref.key,
        )?.accountConnection
      : undefined;
  const accountSelection: McpAccountSelection | null = selectedAccountConnection
    ? { kind: 'account', id: selectedAccountConnection.id }
    : installedCuratedServerId !== null
      ? { kind: 'device' }
      : accountConnection
        ? { kind: 'account', id: accountConnection.id }
        : null;
  const keyNamedDeviceServer =
    ref.type === 'curated-mcp'
      ? flattenMcpServerRows(mcpServers).find(
          (server) => server.scope !== 'account' && server.id === ref.key,
        )
      : undefined;
  let deviceAccountEffects: Record<string, McpAccountDeviceEffect> | undefined;
  if (keyNamedDeviceServer) {
    deviceAccountEffects = {};
    for (const connection of accountConnections)
      deviceAccountEffects[connection.id] = keyNamedDeviceServer.configs.some(
        (config) => config.id === connection.configId && config.enabled,
      )
        ? 'replaced'
        : 'skipped';
  }

  const connectionSource = curatedEntry
    ? { entry: curatedEntry }
    : localServer
      ? { localServer }
      : null;
  if (!connectionSource) {
    return (
      <MissingEntryDetail
        name={entry.name}
        presentation={presentation}
        onNavigateBack={onNavigateBack}
        onClose={onClose}
      />
    );
  }
  const foldedConnector = entry.integration?.connector;
  const mcpName = localServer?.name ?? curatedEntry?.name ?? entry.name;
  const mcpCapability: TryItCapability = curatedEntry
    ? {
        kind: 'mcp',
        sourceId: CURATED_MCP_TRY_IT_SOURCE_ID,
        catalogId: curatedEntry.key,
        name: mcpName,
      }
    : {
        kind: 'mcp',
        sourceId: LOCAL_MCP_TRY_IT_SOURCE_ID,
        catalogId: localServer?.id ?? entry.id,
        name: mcpName,
      };
  const mcpPrompt = buildTryItPrompt({
    kind: 'mcp',
    name: mcpName,
    description: curatedEntry?.shortDescription ?? entry.description,
    tryNowPrompt: curatedEntry?.tryNowPrompt,
  });
  const requestFoldedPluginInstall = (): void => {
    if (initialIntent === 'add' && foldedPluginKey)
      setFoldedPluginInstallRequest((count) => count + 1);
  };
  return (
    <DetailShell
      title={mcpName}
      presentation={presentation}
      onClose={onClose}
      onNavigateBack={onNavigateBack}
      shareAction={shareAction}
    >
      <>
        {accountControls.signIn.dialogs}
        <CuratedMcpConnectionDetail
          otherVersions={
            customizeLogoPlate && relatedEntries && onOpenEntry ? (
              <CustomizeMcpVersions
                entry={entry}
                entries={relatedEntries}
                onOpenEntryId={onOpenEntry}
              />
            ) : undefined
          }
          renderAccounts={
            (accountConnections.length > 0 || firstCloudAccountBesideDevice) &&
            !curatedDesktopOnly
              ? (accountDetails): ReactNode => (
                  <>
                    <McpAccountControls
                      serverName={mcpName}
                      connections={accountConnections}
                      selected={accountSelection}
                      actions={accountControls.actions}
                      onSelect={(selection): void =>
                        setSelectedAccountConnectionId(
                          selection.kind === 'device' ? null : selection.id,
                        )
                      }
                      details={accountDetails}
                      device={installedCuratedServerId !== null}
                      deviceEffects={deviceAccountEffects}
                      deviceCopy={firstCloudAccountBesideDevice}
                      disabled={
                        curatedDetailBusy ||
                        accountControls.signIn.setupOpen ||
                        (installedCuratedServerId !== null &&
                          accountSignIn?.isPending(
                            accountConnection
                              ? accountMcpConnectionKey(accountConnection)
                              : installedCuratedServerId,
                          ) === true)
                      }
                      addPending={accountControls.addPending}
                      addPlacement={placementScope}
                      placementNotice={
                        placementOutcome ? (
                          <McpSignInPlacementNotice
                            outcome={placementOutcome.outcome}
                            scopeLabel={mcpAccountProjectsScopeLabel(
                              placementOutcome.scopeKey,
                              placementOrganizations,
                            )}
                            onDismiss={(): void =>
                              desktopMcpSignInPlacements.dismiss(
                                placementOutcome.attemptId,
                              )
                            }
                          />
                        ) : null
                      }
                    />
                    <ErrorBanner
                      className=""
                      error={accountControls.signIn.error}
                      errorSource="mcp-account-add"
                      testId="mcp-account-add-error"
                      onDismiss={accountControls.signIn.clearError}
                    />
                  </>
                )
              : undefined
          }
          key={`${entry.id}:${selectedAccountConnection?.id ?? 'primary'}`}
          {...connectionSource}
          mcpServers={mcpServers}
          mcpAuthDefault={mcpAuthDefault}
          {...(customizeLogoPlate
            ? {
                identity: {
                  logo: (
                    <CustomizeEntryLogo
                      entry={shownLogo}
                      McpServerLogoComponent={McpServerLogo}
                    />
                  ),
                  publisher: <CustomizePublisher entry={shownLogo} />,
                  worksWith: <PluginLiveWorksWith entry={shownLogo} />,
                },
              }
            : {})}
          statusContent={
            <InstalledEntryStatusSection
              entry={entry}
              onUninstalled={closeAfterUninstall}
              onManageSource={
                entry.ref.type === 'marketplace-plugin'
                  ? openSource(entry.ref.marketplaceId)
                  : undefined
              }
            />
          }
          installedServerId={
            curatedDesktopOnly
              ? installedCuratedServerId
              : accountConnection
                ? null
                : ref.type === 'local-mcp'
                  ? localServer?.updatedAt === ''
                    ? null
                    : ref.serverId
                  : (installedCuratedServerId ?? installedCurated.accountFileId)
          }
          autoConnect={
            initialIntent === 'add' &&
            selectedAccountConnectionId === undefined &&
            foldedConnector === undefined &&
            (curatedDesktopOnly || accountConnection?.status !== 'CONNECTED')
          }
          accountConnectionsAvailable={accountConnectionsAvailable}
          signInPlacement={
            initialIntent === 'add' ? null : firstSignInPlacement
          }
          accountSignIn={accountSignIn}
          onLoginEnded={onLoginEnded}
          onHoldReturn={onHoldReturn}
          accountConnection={accountConnection}
          accountConnectionBehindDevice={accountConnectionBehindDevice}
          foldedPlugin={entry.integration?.plugin}
          installFoldedPluginRequest={foldedPluginInstallRequest}
          providerConnections={
            foldedConnector && (
              <div
                className="min-w-0"
                data-testid="plugins-entry-connector-binding"
              >
                <ProviderConnectorDetail
                  variant="section"
                  displayName={foldedConnector.displayName}
                  results={providerConnectors}
                  curatedMcpServers={curatedMcpServers}
                  loading={providerConnectorsLoading}
                  onConnectStarted={requestFoldedPluginInstall}
                  onConnected={onProviderConnectorsChanged}
                />
              </div>
            )
          }
          renderPrimaryAction={(primary) => (
            <TryItPrimaryCta
              capability={mcpCapability}
              prompt={mcpPrompt}
              installation={primary.installation}
              runtimeSelections={
                primary.mcpServerRef
                  ? {
                      skillRefs: [],
                      pluginRefs: [],
                      mcpServerRefs: [primary.mcpServerRef],
                    }
                  : undefined
              }
              onInstall={primary.onInstall}
              installLabel={primary.installLabel}
              installBusy={primary.installBusy}
              installDisabled={primary.installDisabled}
              installBusyLabel="Connecting…"
              guestInstallAction={primary.secondaryInstallAction}
            />
          )}
          onServersChanged={onServersChanged}
          onEditorOpenChange={setCuratedEditorOpen}
          onBusyChange={setCuratedDetailBusy}
          onDeleted={(): void => {
            if (detailOpen.current) (onNavigateBack ?? onClose)();
          }}
        />
      </>
    </DetailShell>
  );
}

function workflowRun(
  entry: UnifiedPluginEntry,
  actions: CustomizeWorkflowActions | undefined,
): {
  available: boolean;
  reason?: string;
  onRun: () => void | Promise<void>;
} {
  const state = actions
    ? customizeWorkflowAvailability(entry, actions).run
    : { available: false, reason: WORKFLOW_RUN_UNAVAILABLE_HERE };
  return {
    available: state.available,
    ...(state.reason ? { reason: state.reason } : {}),
    onRun: () => actions?.onRun?.(entry),
  };
}

function MissingEntryDetail({
  name,
  presentation,
  onNavigateBack,
  onClose,
}: {
  name: string;
  presentation: 'modal' | 'page';
  onNavigateBack?: () => void;
  onClose: () => void;
}): JSX.Element {
  return (
    <DetailShell
      title={name}
      presentation={presentation}
      onNavigateBack={onNavigateBack}
      onClose={onClose}
    >
      <p className="text-s fg-secondary">
        This item is no longer available. Refresh and try again.
      </p>
    </DetailShell>
  );
}
