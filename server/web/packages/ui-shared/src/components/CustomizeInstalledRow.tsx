import { Button, ControlButton } from '../primitives/Button';
import { cardOpenClassName } from '../primitives/control-button-shared';
import { ListRowFrame } from '../primitives/ListRow';
import type { UnifiedEntryKind } from '@canopy/protocol/unified-entry';
import type { ComponentType, JSX, MouseEvent, ReactNode } from 'react';
import {
  sourceLabelProvider,
  type UnifiedEntryHarnessInstalls,
  type UnifiedEntryPlacement,
} from '../lib/unified-plugin-entry';
import { mcpPlacementLabel, mcpRowHealthModel } from '../lib/mcp-row-health';
import { formatDateOrEmpty } from '../lib/format-date';
import { ClaudeLogo, CodexLogo } from '../icons';
import {
  PersonIcon,
  RefreshIcon,
  SkillIcon,
  ThumbsUpIcon,
} from '../icons/AppIcons';
import { curatedPluginLogo } from '../lib/curated-plugin-logos';
import { curatedLogoKey } from '../lib/curated-logo-key';
import {
  customizeHarnessInstallWarning,
  customizeHarnessRetryLabel,
  customizeIntegrationInstalledLabel,
  type CustomizeDiscoveryHarness,
  type CustomizeHarnessInstallWarning,
  type CustomizeSkillMatch,
} from '../lib/customize-discovery';
import { MCP_BRAND_LOGOS } from '../lib/mcp-brand-logos';
import { createdByViewer, pendingSignInLabel } from '../lib/customize-row-copy';
import {
  customizeEntrySource,
  customizeHarnessNote,
  customizeSourceDetail,
  customizeSourceText,
  type CustomizeSource,
} from '../lib/customize-source';
import { displayVersion } from '../lib/display-version';
import { INSTALLED_SHARE_UPDATE_AVAILABLE_LABEL } from '../lib/installed-share-copy';
import { REPLAY_MASK_CLASS, REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import type { UnifiedPluginEntry } from '../lib/unified-plugin-entry';
import {
  CustomizeRowMenu,
  type CustomizeRowMenuItem,
} from './CustomizeRowMenu';
import { EntrySurfaceIcon } from './EntrySurfaceIcon';
import { ItemStateMark } from './ItemStateMark';
import { McpRowAttention, McpRowHealth } from './McpRowHealth';
import { McpServerLogo, type McpServerLogoProps } from './McpServerLogo';
import {
  EntrySourceProviderMark,
  entrySourceTextWithoutProvider,
} from './EntrySourceLabel';
import { Tooltip } from '../primitives/Tooltip';
import { MarketplaceTypeLabel } from './MarketplaceTypeLabel';
import { Badge } from '../primitives/Badge';
import {
  CustomizeRowSplitButton,
  type CustomizeRowSplitAction,
} from './CustomizeRowSplitButton';

export interface CustomizeRowNameProps {
  readonly entryId: string;
  readonly name: string;
  readonly description?: string;
  readonly type?: { readonly kind: UnifiedEntryKind; readonly label: string };
  readonly badge?: ReactNode;
  readonly children?: ReactNode;
}

const ROW_PRESS = { content: 'fill', corner: 'large-card' } as const;

export function CustomizeRowName({
  entryId,
  name,
  description,
  type,
  badge,
  children,
}: CustomizeRowNameProps): JSX.Element {
  return (
    <span
      data-testid={`customize-row-name-line-${entryId}`}
      className="@container/customize-row-name relative z-10 flex min-w-0 items-center gap-x-1.5 overflow-hidden"
    >
      <Tooltip
        label={
          description
            ? description.replace(/^[^.]*\bAliases:[^.]*\.\s*/, '')
            : name
        }
        clamp={Boolean(description)}
        whenClipped={!description}
        delay="long"
        allowShrink
        replayBlock
      >
        <span className="min-w-0 truncate text-s font-medium fg-primary">
          {name}
        </span>
      </Tooltip>
      {badge}
      {type !== undefined && (
        <span className="flex shrink-0 @max-[9rem]/customize-row-name:hidden">
          <MarketplaceTypeLabel
            kind={type.kind}
            label={type.label}
            dataTestId={`customize-row-type-${entryId}`}
          />
        </span>
      )}
      {children}
    </span>
  );
}

export function CustomizeRowSubtitle({
  entryId,
  container = false,
  replay = 'record',
  children,
}: {
  readonly entryId: string;
  readonly container?: boolean;
  readonly replay?: CustomizePublisherReplay;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <span
      data-testid={`customize-row-subtitle-${entryId}`}
      className={`pointer-events-none relative z-10 mt-0.5 flex min-h-4 min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap text-xs fg-tertiary ${container ? '@container/customize-row-subtitle ' : ''}${PUBLISHER_REPLAY_CLASSES[replay]}`}
    >
      {children}
    </span>
  );
}

export function CustomizeRowStatusLine({
  entryId,
  children,
}: {
  readonly entryId: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <span
      data-testid={`customize-row-status-${entryId}`}
      className="pointer-events-none relative z-10 flex min-h-4 min-w-0 items-center gap-3 overflow-hidden whitespace-nowrap text-xs fg-tertiary"
    >
      {children}
    </span>
  );
}

export interface CustomizeRowFrameProps {
  readonly entryId: string;
  readonly domId: string;
  readonly testId: string;
  readonly primaryTestId: string;
  readonly logo: ReactNode;
  readonly title: ReactNode;
  readonly lines: ReactNode;
  readonly onSelect?: () => void;
  readonly href?: string;
  readonly selected?: boolean;
  readonly dimmed?: boolean;
  readonly compact?: boolean;
  readonly description: ReactNode;
  readonly controls: ReactNode;
}

export function CustomizeRowFrame({
  entryId,
  domId,
  testId,
  primaryTestId,
  logo,
  title,
  lines,
  onSelect,
  href,
  selected = false,
  dimmed = false,
  compact = false,
  description,
  controls,
}: CustomizeRowFrameProps): JSX.Element {
  const primaryProps = {
    id: domId,
    'aria-describedby': `${domId}-description`,
    'data-marketplace-entry': 'true',
    'data-testid': primaryTestId,
    'data-selected': selected ? 'true' : 'false',
  };
  const onLinkClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    )
      return;
    event.preventDefault();
    onSelect?.();
  };
  function onMetadataClick(event: MouseEvent<HTMLSpanElement>): void {
    const target = event.target;
    if (
      target instanceof Element &&
      !target.closest('a, button, [tabindex="0"], [role="tooltip"]') &&
      !event.defaultPrevented &&
      event.button === 0 &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      onSelect?.();
    }
  }
  return (
    <ListRowFrame
      layout="customize-installed"
      as="li"
      state={compact ? 'compact-control' : 'wrapping-control'}
      data-testid={testId}
      data-dimmed={dimmed ? 'true' : undefined}
    >
      <span
        role="presentation"
        data-testid={`customize-row-content-${entryId}`}
        className={`relative isolate flex flex-1 items-center gap-3 rounded-xl py-2.5 pointer-coarse:min-h-11 ${compact ? 'min-w-0 pl-4 pr-0' : 'min-w-32 px-4'} ${selected ? 'bg-selected' : ''}`}
        onClick={onMetadataClick}
      >
        <span
          className={`pointer-events-none relative inline-flex shrink-0 overflow-visible${dimmed ? ' opacity-60' : ''}`}
        >
          {logo}
        </span>
        <span className={`min-w-0 flex-1${dimmed ? ' opacity-60' : ''}`}>
          {href !== undefined ? (
            <a
              {...primaryProps}
              className={cardOpenClassName(ROW_PRESS)}
              href={href}
              onClick={onLinkClick}
            >
              {title}
            </a>
          ) : (
            <ControlButton
              presentation="card-open"
              appearance={ROW_PRESS}
              {...primaryProps}
              type="button"
              aria-disabled={onSelect === undefined || undefined}
              onClick={onSelect}
            >
              {title}
            </ControlButton>
          )}
          {lines}
        </span>
      </span>
      <span
        id={`${domId}-description`}
        className={`sr-only ${REPLAY_BLOCK_CLASS}`}
      >
        {description}
      </span>
      <div
        data-testid={`customize-row-controls-${entryId}`}
        className={`ml-auto flex min-w-min max-w-full items-center justify-end empty:hidden ${compact ? 'shrink-0 flex-nowrap gap-2' : 'flex-wrap gap-2'}`}
      >
        {controls}
      </div>
    </ListRowFrame>
  );
}

const PUBLISHER_SUFFIX = /-(inc|llc|ltd|corp|corporation|co|hq)$/;

export function customizePublisherLogoKey(
  entry: Pick<UnifiedPluginEntry, 'authorName'>,
): string | undefined {
  const slug = entry.authorName
    ?.trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[\s_./]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!slug) return undefined;
  return [slug, slug.replace(PUBLISHER_SUFFIX, '')].find((key) =>
    Object.prototype.hasOwnProperty.call(MCP_BRAND_LOGOS, key),
  );
}

export function customizeEntryLogo(entry: UnifiedPluginEntry): {
  readonly curatedKey: string | undefined;
  readonly logoUrl: string | undefined;
  readonly bundledLogo: string | undefined;
  readonly brandMark: boolean | undefined;
} {
  return {
    curatedKey:
      curatedLogoKey(entry) ??
      ((!entry.logoUrl || entry.logoDerived === true) &&
      entry.bundledLogo === undefined &&
      entry.brandMark !== true
        ? customizePublisherLogoKey(entry)
        : undefined),
    logoUrl: entry.logoUrl,
    bundledLogo: curatedPluginLogo(entry) ?? entry.bundledLogo,
    brandMark: entry.brandMark,
  };
}

export function CustomizeEntryLogo({
  entry,
  size = 40,
  McpServerLogoComponent = McpServerLogo,
}: {
  readonly entry: UnifiedPluginEntry;
  readonly size?: number;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
}): JSX.Element {
  return (
    <McpServerLogoComponent
      {...customizeEntryLogo(entry)}
      name={entry.name}
      size={size}
      fallback="monogram"
      shape="tile"
      plate
      fit="contain"
    />
  );
}

export function customizePublisherText(entry: UnifiedPluginEntry): string {
  const source = compactMetadata(entry).source;
  return (
    (source ? entrySourceTextWithoutProvider(entry, source) : undefined) ||
    discoveryFallbackSource(entry)
  );
}

export function customizePublisherReplayClass(
  entry: UnifiedPluginEntry,
): string {
  return PUBLISHER_REPLAY_CLASSES[customizePublisherReplay(entry)];
}

type CustomizePublisherReplay = 'record' | 'mask' | 'block';

const PUBLISHER_REPLAY_CLASSES: Readonly<
  Record<CustomizePublisherReplay, string>
> = { record: '', mask: REPLAY_MASK_CLASS, block: REPLAY_BLOCK_CLASS };

function customizePublisherReplay(
  entry: UnifiedPluginEntry,
): CustomizePublisherReplay {
  return entry.origin === 'shared' ||
    entry.installedFrom ||
    entry.sharedSource ||
    entry.collectionProvenanceUnknown
    ? 'block'
    : entry.workflow?.sourceIsPerson ||
        (entry.providedBy?.projects.length ?? 0) > 0
      ? 'mask'
      : 'record';
}

export function CustomizePublisher({
  entry,
}: {
  readonly entry: UnifiedPluginEntry;
}): JSX.Element {
  const replayClass = customizePublisherReplayClass(entry);
  return (
    <span className={replayClass || undefined}>
      {customizePublisherText(entry)}
    </span>
  );
}

const INTERNAL_SOURCE_LABELS = new Set([
  'Curated',
  'Local',
  'Shared',
  'Project',
]);

function discoveryFallbackSource(entry: UnifiedPluginEntry): string {
  if (entry.ref.type === 'local-mcp' && !entry.marketplaceSourceName)
    return 'Custom MCP server';
  const marketplace = entry.marketplaceSourceName?.trim();
  if (marketplace) return marketplace;
  const catalog = entry.sourceLabel?.trim();
  if (catalog && !INTERNAL_SOURCE_LABELS.has(catalog)) return catalog;
  return 'Unknown publisher';
}

export interface CustomizeRowSignIn {
  readonly accessibleName: string;
  readonly busy?: boolean;
  readonly run: () => void;
}

export interface CustomizeRowFailure {
  readonly label: string;
  readonly reason: string;
  readonly tone: 'attention' | 'destructive';
  readonly retry?: () => void;
  readonly retryLabel?: string;
  readonly retryBusyLabel?: string;
  readonly retryBusy?: boolean;
  readonly alongsideSignIn?: boolean;
}

export function CustomizeRowFailureStatus({
  entryId,
  name,
  failure,
}: {
  readonly entryId: string;
  readonly name: string;
  readonly failure: CustomizeRowFailure;
}): JSX.Element {
  const mark = (
    <ItemStateMark
      tone={failure.tone === 'destructive' ? 'failed' : 'sign-in'}
    />
  );
  return (
    <span
      data-testid={`customize-row-failure-${entryId}`}
      className="pointer-events-auto inline-flex min-w-0 items-center gap-1"
    >
      {mark}
      <Tooltip
        label={failure.reason}
        clamp
        replayBlock
        showOnPress={failure.retry === undefined}
      >
        {failure.retry !== undefined ? (
          <ControlButton
            presentation="mcp-card-title"
            appearance={{ text: 'medium', touch: 'wide' }}
            data-testid={`customize-row-failure-${entryId}-retry`}
            aria-label={`${failure.retryLabel ?? 'Try again'} for ${name}`}
            aria-busy={failure.retryBusy || undefined}
            aria-disabled={failure.retryBusy || undefined}
            onClick={failure.retryBusy ? undefined : failure.retry}
          >
            {failure.retryBusy
              ? (failure.retryBusyLabel ?? 'Working…')
              : (failure.retryLabel ?? 'Try again')}
          </ControlButton>
        ) : (
          <span className="truncate fg-primary" tabIndex={0}>
            {failure.label}
          </span>
        )}
      </Tooltip>
    </span>
  );
}

export interface CustomizeRowUpdate {
  readonly busy?: boolean;
  readonly run?: () => void;
}

export function CustomizeRowSignInStatus({
  entryId,
  signIn,
}: {
  readonly entryId: string;
  readonly signIn: CustomizeRowSignIn;
}): JSX.Element {
  return (
    <span
      data-testid={`customize-row-sign-in-${entryId}`}
      className="pointer-events-auto inline-flex shrink-0 items-center gap-1"
    >
      <ItemStateMark tone="sign-in" />
      <ControlButton
        presentation="mcp-card-title"
        appearance={{ text: 'medium', touch: 'wide' }}
        data-testid={`customize-row-sign-in-${entryId}-action`}
        aria-label={signIn.accessibleName}
        aria-busy={signIn.busy || undefined}
        aria-disabled={signIn.busy || undefined}
        onClick={signIn.busy ? undefined : signIn.run}
      >
        {signIn.busy ? 'Logging in…' : 'Log in'}
      </ControlButton>
    </span>
  );
}

function compactMetadata(
  entry: UnifiedPluginEntry,
  appName?: string,
): {
  source: string | undefined;
  named: CustomizeSource | undefined;
  version: string | null;
  tooltip: string;
  visibleCounts: readonly (readonly [
    number | undefined,
    'plugin' | 'skill' | 'app' | 'agent',
    string,
  ])[];
  triggerSummary: string | undefined;
} {
  const version = displayVersion(entry.version);
  const own = createdByViewer(entry) && !entry.installedFrom;
  const owner = own
    ? 'You'
    : entry.sharedSource?.sharedBy?.trim() ||
      entry.installedFrom?.sharedByName?.trim() ||
      entry.installedFrom?.ownerName?.trim() ||
      entry.authorName?.trim();
  const catalog = entry.sourceLabel?.trim();
  const named = customizeEntrySource(entry, appName);
  const source = named
    ? customizeSourceText(named)
    : entry.workflow?.sourceText?.replace(/^Shared by /, '') ||
      entry.ownershipLabel?.trim() ||
      (!entry.marketplaceProviders &&
      catalog &&
      !INTERNAL_SOURCE_LABELS.has(catalog)
        ? catalog
        : undefined);
  const workflow = entry.workflow;
  const triggers = workflow?.triggers ?? [];
  const triggerSummary =
    workflow?.schedule?.label ||
    (triggers.length > 1
      ? `${triggers.length} triggers`
      : triggers[0]?.label) ||
    workflow?.triggerText;
  const scope = entry.sharedWith;
  const scopeLabel = scope
    ? scope.personal
      ? 'Personal'
      : scope.name || (scope.audience === 'team' ? 'Team' : 'Organization')
    : undefined;
  const receiptContextNames = entry.installedFrom
    ? [
        ...new Set([
          entry.installedFrom.teamName?.trim(),
          entry.installedFrom.ownerName?.trim(),
        ]),
      ].filter(
        (name): boolean =>
          Boolean(name) && name !== owner && name !== scopeLabel?.trim(),
      )
    : [];
  const edited = formatDateOrEmpty(entry.editedAt);
  const tooltip = [
    owner ? `Created by ${own ? 'you' : owner}` : undefined,
    scopeLabel ? `shared to ${scopeLabel}` : undefined,
    ...receiptContextNames,
    entry.publicShare ? 'Public link' : undefined,
    entry.workflow?.sourceText,
    entry.workflow?.triggerText,
    ...(entry.workflow?.triggers?.map(
      (trigger) => `${trigger.label}: ${trigger.explainer}`,
    ) ?? []),
    entry.workflow?.schedule?.tooltip,
    entry.workflow?.stepCount !== undefined
      ? `${entry.workflow.stepCount} steps`
      : undefined,
    edited ? `Edited ${edited}` : undefined,
    entry.workflow?.lastRun
      ? `Last run: ${entry.workflow.lastRun.state}${entry.workflow.lastRun.errorMessage ? `: ${entry.workflow.lastRun.errorMessage}` : ''}`
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
  const counts = [
    [entry.components.plugins, 'plugin', 'plugins'],
    [entry.components.skills, 'skill', 'skills'],
    [entry.components.mcpServers, 'app', 'MCP servers'],
    [entry.components.agents, 'agent', 'agents'],
  ] as const;
  const visibleCounts =
    entry.kind === 'collection'
      ? counts.filter(
          ([count]) =>
            count !== undefined && Number.isSafeInteger(count) && count > 0,
        )
      : [];
  return { source, named, version, tooltip, visibleCounts, triggerSummary };
}

function CompactMetadata({
  entry,
  metadata,
  health,
  attentionLabel,
  updateBadge = false,
  worksWith = false,
  harnessWarning,
  dimmed = false,
  signIn,
  failure,
  part = 'all',
  statusExtra,
  metaExtra,
  sourceTooltip,
  harnessesInUse,
}: {
  harnessesInUse?: readonly CustomizeDiscoveryHarness[];
  entry: UnifiedPluginEntry;
  metadata: ReturnType<typeof compactMetadata>;
  health?: ReactNode;
  attentionLabel?: string;
  updateBadge?: boolean;
  worksWith?: boolean;
  harnessWarning?: CustomizeHarnessInstallWarning;
  dimmed?: boolean;
  signIn?: CustomizeRowSignIn;
  failure?: CustomizeRowFailure;
  part?: 'all' | 'meta' | 'status';
  statusExtra?: ReactNode;
  metaExtra?: ReactNode;
  sourceTooltip?: string;
}): JSX.Element | null {
  const { tooltip, visibleCounts, triggerSummary } = metadata;
  const version = worksWith ? null : metadata.version;
  const failureShown = worksWith && failure !== undefined;
  const signInShown = !failureShown && worksWith && signIn !== undefined;
  const harnessNote = worksWith
    ? customizeHarnessNote(entry, harnessesInUse)
    : undefined;
  const hasWorksWith = harnessNote !== undefined;
  const sourceTip =
    sourceTooltip ??
    (worksWith
      ? metadata.named
        ? (customizeSourceDetail(metadata.named, entry.state === 'available') ??
          '')
        : ''
      : undefined);
  const hasHarnessIcons =
    !worksWith &&
    entry.integrationCopies?.installed === undefined &&
    (entry.installedHarnesses?.claude === true ||
      entry.installedHarnesses?.codex === true);
  const hasSourceMark =
    !worksWith &&
    !entry.marketplaceProviders &&
    entry.kind === 'plugin' &&
    (entry.origin === 'marketplace'
      ? Boolean(sourceLabelProvider(entry.sourceLabel))
      : entry.origin === 'shared' && Boolean(entry.sharedSourceProvider));
  const healthConnection = entry.connection ?? entry.aggregateConnection;
  const fallbackModel =
    !health &&
    !signInShown &&
    !failureShown &&
    !(worksWith && (dimmed || healthConnection?.disabled === true)) &&
    healthConnection &&
    (healthConnection.status !== 'unknown' ||
      healthConnection.signIn ||
      healthConnection.disabled)
      ? mcpRowHealthModel(healthConnection)
      : undefined;
  const fallbackHealth =
    worksWith &&
    fallbackModel !== undefined &&
    fallbackModel.tone !== 'attention' &&
    fallbackModel.tone !== 'destructive'
      ? undefined
      : fallbackModel;
  const hasIndependentSignIn =
    (entry.pendingSignIns ?? 0) > 0 &&
    healthConnection?.status === 'unreachable' &&
    !healthConnection.signIn &&
    !healthConnection.disabled;
  const warning =
    !signInShown &&
    (!failureShown ||
      (hasIndependentSignIn && failure?.alongsideSignIn === true)) &&
    (hasIndependentSignIn || (!health && !fallbackHealth))
      ? attentionLabel
      : undefined;
  const statusShown =
    failureShown ||
    Boolean(health) ||
    fallbackHealth !== undefined ||
    warning !== undefined ||
    harnessWarning !== undefined;
  const sourceText = metadata.source
    ? entrySourceTextWithoutProvider(entry, metadata.source)
    : metadata.source;
  const source =
    worksWith &&
    !sourceText &&
    !entry.bundledBy &&
    !triggerSummary &&
    visibleCounts.length === 0
      ? discoveryFallbackSource(entry)
      : sourceText;
  const sourceReplayClass =
    worksWith && statusShown ? ` ${REPLAY_BLOCK_CLASS}` : '';
  const providerBadges = worksWith ? undefined : entry.marketplaceProviders;
  const hasSubtitle = Boolean(
    hasHarnessIcons ||
    hasWorksWith ||
    source ||
    version ||
    visibleCounts.length > 0 ||
    triggerSummary ||
    hasSourceMark ||
    providerBadges?.length ||
    (entry.shareUpdateAvailable && !updateBadge && !worksWith),
  );
  const warningTestId =
    attentionLabel === undefined
      ? `plugins-connection-status-${entry.id}`
      : `customize-row-sign-in-${entry.id}`;
  const statusNodes = (
    <>
      {failureShown && failure !== undefined && (
        <CustomizeRowFailureStatus
          entryId={entry.id}
          name={entry.name}
          failure={failure}
        />
      )}
      {!signInShown && !failureShown && health}
      {fallbackHealth && (
        <McpRowHealth
          name={entry.name}
          model={fallbackHealth}
          testId={
            fallbackHealth.tone === 'attention'
              ? warningTestId
              : `plugins-connection-status-${entry.id}`
          }
        />
      )}
      {fallbackHealth && healthConnection?.provider === true && (
        <span
          className="text-3xs fg-secondary"
          data-testid={`plugins-connection-provider-${entry.id}`}
        >
          Agent provider
        </span>
      )}
      {warning !== undefined && (
        <McpRowAttention
          name={entry.name}
          label={warning}
          action={(entry.pendingSignIns ?? 0) > 0 ? 'connect' : null}
          showLabel={worksWith}
          testId={warningTestId}
        />
      )}
      {harnessWarning !== undefined && (
        <McpRowAttention
          name={entry.name}
          label={harnessWarning.label}
          instruction={harnessWarning.instruction}
          blockedDetail={harnessWarning.blockedDetail}
          action={null}
          showLabel={worksWith}
          testId={`customize-row-harness-install-failed-${entry.id}`}
        />
      )}
    </>
  );
  if (part === 'status') {
    if (!statusShown && statusExtra === undefined) return null;
    return (
      <CustomizeRowStatusLine entryId={entry.id}>
        {statusNodes}
        {statusExtra}
      </CustomizeRowStatusLine>
    );
  }
  if (!hasSubtitle && (part === 'meta' || !statusShown)) return null;
  return (
    <CustomizeRowSubtitle
      entryId={entry.id}
      container={worksWith}
      replay={customizePublisherReplay(entry)}
    >
      {part === 'all' && statusNodes}
      {providerBadges?.map((provider) => (
        <Tooltip
          key={provider}
          label={`Available from the ${provider} marketplace`}
        >
          <Badge>{provider}</Badge>
        </Tooltip>
      ))}
      {entry.shareUpdateAvailable === true && !updateBadge && !worksWith && (
        <Badge
          tone="info"
          icon={RefreshIcon}
          className="shrink-0"
          data-testid={`customize-row-update-available-${entry.id}`}
        >
          {INSTALLED_SHARE_UPDATE_AVAILABLE_LABEL}
        </Badge>
      )}
      {hasHarnessIcons ? (
        <HarnessIcons entry={entry} />
      ) : (
        hasSourceMark &&
        entry.origin !== 'shared' && <EntrySourceProviderMark entry={entry} />
      )}
      {source && (
        <Tooltip
          label={
            <span className={REPLAY_BLOCK_CLASS}>
              {sourceTip ??
                (tooltip.includes(source)
                  ? tooltip
                  : [source, tooltip].filter(Boolean).join(' · '))}
            </span>
          }
          disabled={sourceTip === ''}
          allowShrink
          className="pointer-events-auto"
        >
          <span
            data-testid={`customize-row-source-${entry.id}`}
            className={`min-w-0 truncate${sourceReplayClass}`}
          >
            {source}
          </span>
        </Tooltip>
      )}
      {!hasHarnessIcons && !worksWith && entry.origin === 'shared' && (
        <EntrySourceProviderMark entry={entry} />
      )}
      {source && version && <span aria-hidden>·</span>}
      {version && (
        <span
          data-testid={`customize-row-version-${entry.id}`}
          className="shrink-0"
        >
          {version}
        </span>
      )}
      {(source || version) && visibleCounts.length > 0 && (
        <span aria-hidden>·</span>
      )}
      {visibleCounts.length > 0 && (
        <span className="flex shrink-0 items-center gap-2">
          {visibleCounts.map(([count, kind, label]) => (
            <Tooltip
              key={kind}
              className="pointer-events-auto"
              label={`${count} ${count === 1 ? (label === 'MCP servers' ? 'MCP server' : label.slice(0, -1)) : label}`}
            >
              <span>
                <span aria-hidden="true">
                  <MarketplaceTypeLabel kind={kind} label={String(count)} />
                </span>
                <span className="sr-only">{`${count} ${count === 1 ? (label === 'MCP servers' ? 'MCP server' : label.slice(0, -1)) : label}`}</span>
              </span>
            </Tooltip>
          ))}
        </span>
      )}
      {(source || version || visibleCounts.length > 0) && triggerSummary && (
        <span aria-hidden>·</span>
      )}
      {triggerSummary && (
        <Tooltip
          label={
            <span className={REPLAY_BLOCK_CLASS}>
              {tooltip || triggerSummary}
            </span>
          }
          clamp={false}
          className="pointer-events-auto"
        >
          <span
            data-testid={`customize-row-trigger-${entry.id}`}
            className="min-w-0 truncate"
          >
            {triggerSummary}
          </span>
        </Tooltip>
      )}
      {hasWorksWith &&
        (source || version || visibleCounts.length > 0 || triggerSummary) && (
          <span aria-hidden>·</span>
        )}
      {harnessNote && (
        <Tooltip
          label={harnessNote.detail}
          disabled={harnessNote.detail === undefined}
          className="pointer-events-auto"
        >
          <span
            data-testid={`customize-row-harnesses-${entry.id}`}
            className="shrink-0"
          >
            {harnessNote.label}
          </span>
        </Tooltip>
      )}
      {metaExtra && (
        <>
          <span aria-hidden>·</span>
          {metaExtra}
        </>
      )}
    </CustomizeRowSubtitle>
  );
}

function CustomItemBadge({
  entry,
  selected,
}: {
  readonly entry: UnifiedPluginEntry;
  readonly selected: boolean;
}): JSX.Element {
  const creator = entry.authorName?.trim();
  const kind = entry.typeLabel?.toLowerCase() || entry.kind;
  const label = creator ? `Custom ${kind} by ${creator}` : `Custom ${kind}`;
  return (
    <span
      className={`pointer-events-auto absolute ${entry.kind === 'collection' ? '-bottom-1.5 -right-1.5' : '-bottom-1 -right-1'} z-10 inline-flex overflow-visible`}
    >
      <Tooltip
        label={
          <span className={creator ? REPLAY_BLOCK_CLASS : undefined}>
            {label}
          </span>
        }
      >
        <span
          data-testid={`customize-row-custom-${entry.id}`}
          role="img"
          aria-label={label}
          className={`inline-flex size-4 items-center justify-center rounded-full bg-fg-primary [color:var(--bg-primary)] ring-2 ${
            selected
              ? 'ring-selected'
              : 'ring-[var(--bg-primary)] group-hover/skill-row:ring-subtle'
          } ${creator ? REPLAY_BLOCK_CLASS : ''}`}
        >
          <PersonIcon size="xs" drawnStrokeWidth={1.4} aria-hidden="true" />
        </span>
      </Tooltip>
    </span>
  );
}

export function customizeRowDomId(sectionId: string, entryId: string): string {
  return `customize-${encodeURIComponent(sectionId)}-${encodeURIComponent(entryId)}`;
}

function customizeRowTypeLabel(entry: UnifiedPluginEntry): string {
  return entry.kind === 'app' ? 'MCP' : (entry.typeLabel ?? '');
}

const RECOMMENDED_HINT = 'Preferred MCP listing for this integration';

function CustomizeRecommendedMark({
  entryId,
}: {
  readonly entryId: string;
}): JSX.Element {
  return (
    <Tooltip label={RECOMMENDED_HINT}>
      <span
        data-testid={`customize-row-recommended-${entryId}`}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center fg-tertiary"
      >
        <ThumbsUpIcon size="xs" ariaHidden />
        <span className="sr-only">Recommended</span>
      </span>
    </Tooltip>
  );
}

export interface CustomizeInstalledRowProps {
  readonly entry: UnifiedPluginEntry;
  readonly brandName?: string;
  readonly sectionId: string;
  readonly primaryTestId?: string;
  readonly menuTestId?: string;
  readonly selected?: boolean;
  readonly showEntryType?: boolean;
  readonly onSelect?: (entry: UnifiedPluginEntry) => void;
  readonly lineTwo?: ReactNode;
  readonly lineThree?: ReactNode;
  readonly href?: string;
  readonly menuItems?: readonly CustomizeRowMenuItem[];
  readonly status?: ReactNode;
  readonly values?: ReactNode;
  readonly actions?: ReactNode;
  readonly health?: ReactNode;
  readonly inlineAction?: ReactNode;
  readonly metaExtra?: ReactNode;
  readonly sourceTooltip?: string;
  readonly harnessesInUse?: readonly CustomizeDiscoveryHarness[];
  readonly placement?: UnifiedEntryPlacement;
  readonly onConnect?: (entry: UnifiedPluginEntry) => void;
  readonly connectName?: string;
  readonly dimmed?: boolean;
  readonly updateBadge?: boolean;
  readonly skillMatch?: CustomizeSkillMatch;
  readonly recommended?: boolean;
  readonly discovery?: boolean;
  readonly splitAction?: CustomizeRowSplitAction | null;
  readonly onRetryHarnessInstall?: (
    entry: UnifiedPluginEntry,
    failure: UnifiedEntryHarnessInstalls['failed'][number],
  ) => void;
  readonly signIn?: CustomizeRowSignIn;
  readonly update?: CustomizeRowUpdate;
  readonly failure?: CustomizeRowFailure;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
}

function SkillMatchLine({
  entryId,
  match,
}: {
  entryId: string;
  match: CustomizeSkillMatch;
}): JSX.Element | null {
  const [first] = match.names;
  if (first === undefined) return null;
  const more = match.names.length - 1 + match.moreCount;
  return (
    <span
      data-testid={`customize-row-skill-match-${entryId}`}
      className="pointer-events-none relative z-10 flex min-w-0 max-w-full items-center gap-1 overflow-hidden whitespace-nowrap text-xs leading-5 fg-secondary"
    >
      <span className="inline-flex shrink-0">
        <SkillIcon size="xs" ariaHidden />
      </span>
      <span className="shrink-0">Includes</span>
      <mark className="min-w-0 truncate rounded bg-accent-subtle px-1 font-medium fg-primary">
        {first}
      </mark>
      {more > 0 && <span className="shrink-0">{`+${more} more`}</span>}
    </span>
  );
}

function IntegrationInstalledLine({
  entry,
}: {
  entry: UnifiedPluginEntry;
}): JSX.Element | null {
  const installed = customizeIntegrationInstalledLabel(entry);
  if (installed === undefined) return null;
  return (
    <span
      data-testid={`customize-row-installed-copies-${entry.id}`}
      className="pointer-events-none relative z-10 block min-w-0 truncate text-xs leading-5 fg-tertiary"
    >
      {installed.label}
      {installed.moreLabel !== undefined && ` · ${installed.moreLabel}`}
    </span>
  );
}

function HarnessIcons({
  entry,
}: {
  entry: UnifiedPluginEntry;
}): JSX.Element | null {
  const harnesses = entry.installedHarnesses;
  if (harnesses?.claude !== true && harnesses?.codex !== true) return null;
  return (
    <span
      data-testid={`customize-row-harnesses-${entry.id}`}
      className="flex shrink-0 items-center gap-1"
    >
      {harnesses.claude === true && (
        <Tooltip label="Installed for Claude">
          <ClaudeLogo
            width={12}
            height={12}
            role="img"
            aria-label="Installed for Claude"
            className="shrink-0 fg-secondary"
          />
        </Tooltip>
      )}
      {harnesses.codex === true && (
        <Tooltip label="Installed for Codex">
          <CodexLogo
            width={12}
            height={12}
            role="img"
            aria-label="Installed for Codex"
            className="shrink-0 fg-secondary"
          />
        </Tooltip>
      )}
    </span>
  );
}

export function CustomizeInstalledRow({
  entry,
  sectionId,
  primaryTestId,
  menuTestId,
  selected = false,
  showEntryType = false,
  onSelect,
  href,
  lineTwo,
  lineThree,
  menuItems = [],
  status,
  values,
  actions,
  health,
  inlineAction,
  metaExtra,
  sourceTooltip,
  harnessesInUse,
  placement,
  onConnect,
  connectName,
  dimmed = false,
  updateBadge = false,
  skillMatch,
  recommended = false,
  discovery = false,
  splitAction,
  onRetryHarnessInstall,
  signIn,
  update,
  failure,
  McpServerLogoComponent = McpServerLogo,
  brandName,
}: CustomizeInstalledRowProps): JSX.Element {
  const domId = customizeRowDomId(sectionId, entry.id);
  const metadata = compactMetadata(entry, brandName);
  const compactMcp = health !== undefined || entry.installedVia !== undefined;
  const signInCount = entry.pendingSignIns ?? 0;
  const attentionLabel =
    signInCount > 0
      ? pendingSignInLabel(signInCount)
      : entry.state === 'needs-auth'
        ? 'Needs attention'
        : undefined;
  const connectMenuItems =
    health === undefined &&
    attentionLabel !== undefined &&
    onConnect &&
    !menuItems?.some((item) => item.id === 'connect')
      ? [
          ...(menuItems ?? []),
          {
            id: 'connect',
            label:
              connectName && connectName !== entry.name
                ? `Connect ${connectName}`
                : 'Connect',
            onSelect: (): void => onConnect(entry),
          },
        ]
      : menuItems;
  const harnessFailures = discovery
    ? (entry.harnessInstalls?.failed ?? [])
    : [];
  const harnessWarning = customizeHarnessInstallWarning(
    harnessFailures,
    onRetryHarnessInstall !== undefined,
  );
  const rowMenuItems: readonly CustomizeRowMenuItem[] =
    onRetryHarnessInstall && harnessFailures.length > 0
      ? [
          ...connectMenuItems,
          ...harnessFailures.map((failure): CustomizeRowMenuItem => ({
            id: `retry-harness-install-${failure.harness}`,
            label: customizeHarnessRetryLabel(failure.harness),
            onSelect: (): void => onRetryHarnessInstall(entry, failure),
          })),
        ]
      : connectMenuItems;
  const title = (
    <CustomizeRowName
      entryId={entry.id}
      name={entry.name}
      description={entry.description}
      type={
        showEntryType && entry.typeLabel
          ? { kind: entry.kind, label: customizeRowTypeLabel(entry) }
          : undefined
      }
      badge={
        updateBadge ? (
          <Badge
            tone="info"
            className="shrink-0"
            data-testid={`customize-row-update-badge-${entry.id}`}
          >
            Update
          </Badge>
        ) : undefined
      }
    >
      {recommended && <CustomizeRecommendedMark entryId={entry.id} />}
      {!discovery && placement !== undefined && placement !== 'account' && (
        <EntrySurfaceIcon
          surface="desktop"
          label={mcpPlacementLabel('desktop')}
          testId={`customize-row-placement-${entry.id}`}
        />
      )}
      {!discovery && placement !== undefined && placement !== 'desktop' && (
        <EntrySurfaceIcon
          surface="cloud"
          label={mcpPlacementLabel('account')}
          testId={`customize-row-placement-cloud-${entry.id}`}
        />
      )}
      {!discovery && placement === undefined && entry.surface && (
        <EntrySurfaceIcon
          surface={entry.surface}
          testId={`plugins-surface-${entry.id}`}
        />
      )}
    </CustomizeRowName>
  );
  const metadataProps = {
    entry,
    metadata,
    health,
    attentionLabel,
    updateBadge,
    worksWith: discovery,
    harnessWarning,
    dimmed,
    signIn: discovery ? signIn : undefined,
    failure: discovery ? failure : undefined,
    metaExtra:
      metaExtra ??
      (!discovery ? undefined : signIn !== undefined ? (
        <Badge tone="warning" className="shrink-0">
          Signed out
        </Badge>
      ) : update !== undefined ? (
        <span
          data-testid={`customize-row-update-line-${entry.id}`}
          className="shrink-0"
        >
          {entry.latestVersion
            ? `${displayVersion(entry.latestVersion) ?? entry.latestVersion} available`
            : 'Update available'}
        </span>
      ) : entry.surface === 'desktop' ? (
        <span className="shrink-0">Desktop only</span>
      ) : entry.state === 'available' &&
        entry.kind === 'plugin' &&
        entry.components.skills > 0 ? (
        <span className="shrink-0">
          {`Includes ${entry.components.skills} ${entry.components.skills === 1 ? 'skill' : 'skills'}`}
        </span>
      ) : undefined),
    sourceTooltip,
    harnessesInUse,
  };
  const metadataLine = (
    <CompactMetadata {...metadataProps} part={discovery ? 'meta' : 'all'} />
  );
  const statusLine = discovery ? (
    <CompactMetadata {...metadataProps} part="status" />
  ) : undefined;
  const installedLine = discovery ? undefined : (
    <IntegrationInstalledLine entry={entry} />
  );
  const discoveryLogo = discovery ? customizeEntryLogo(entry) : undefined;
  const logoKey = discoveryLogo
    ? discoveryLogo.curatedKey
    : curatedLogoKey(entry);
  const logo = (
    <>
      <McpServerLogoComponent
        curatedKey={logoKey}
        logoUrl={entry.logoUrl}
        bundledLogo={discoveryLogo?.bundledLogo ?? entry.bundledLogo}
        brandMark={entry.brandMark}
        size={28}
        fallback="monogram"
        name={entry.name}
        shape={discovery ? 'tile' : 'circle'}
        plate={discovery}
        fit="contain"
      />
      {!discovery && createdByViewer(entry) && !entry.installedFrom && (
        <CustomItemBadge entry={entry} selected={selected} />
      )}
    </>
  );
  const lines =
    lineTwo !== undefined ? (
      <span className="flex min-w-0 flex-col gap-0.5">
        <CustomizeRowSubtitle entryId={entry.id}>
          {lineTwo}
        </CustomizeRowSubtitle>
        {lineThree !== undefined && lineThree !== null && (
          <CustomizeRowStatusLine entryId={entry.id}>
            {lineThree}
          </CustomizeRowStatusLine>
        )}
      </span>
    ) : skillMatch ||
      statusLine != null ||
      (installedLine !== undefined && entry.integrationCopies?.installed) ? (
      <span
        className={`flex min-w-0 flex-col ${discovery ? 'gap-0.5' : 'gap-1'}`}
      >
        {metadataLine}
        {skillMatch && (!discovery || update === undefined) && (
          <SkillMatchLine entryId={entry.id} match={skillMatch} />
        )}
        {installedLine}
        {statusLine}
      </span>
    ) : (
      metadataLine
    );
  return (
    <CustomizeRowFrame
      entryId={entry.id}
      domId={domId}
      testId={`customize-${sectionId}-row-${entry.id}`}
      primaryTestId={primaryTestId ?? `customize-row-${entry.id}`}
      logo={logo}
      title={title}
      lines={lines}
      onSelect={onSelect ? (): void => onSelect(entry) : undefined}
      href={href}
      selected={selected}
      dimmed={dimmed}
      compact={compactMcp}
      description={[
        entry.description,
        metadata.tooltip,
        recommended ? RECOMMENDED_HINT : undefined,
      ]
        .filter(Boolean)
        .join(' · ')}
      controls={
        <>
          {discovery && signIn !== undefined && (
            <Button
              type="button"
              size="compact"
              variant="secondary"
              data-testid={`customize-row-sign-in-${entry.id}-action`}
              aria-label={signIn.accessibleName}
              aria-busy={signIn.busy || undefined}
              aria-disabled={signIn.busy || undefined}
              onClick={signIn.busy ? undefined : signIn.run}
            >
              {signIn.busy ? 'Logging in…' : 'Log in'}
            </Button>
          )}
          {discovery && update?.run !== undefined && (
            <Button
              type="button"
              size="compact"
              variant="secondary"
              data-testid={`customize-update-${entry.id}`}
              aria-label={`Update ${entry.name}`}
              aria-busy={update.busy || undefined}
              aria-disabled={update.busy || undefined}
              onClick={update.busy ? undefined : update.run}
            >
              {update.busy ? 'Updating…' : 'Update'}
            </Button>
          )}
          {inlineAction}
          {values}
          {splitAction != null && (
            <CustomizeRowSplitButton
              entryName={entry.name}
              idPrefix={domId}
              action={splitAction}
              items={rowMenuItems.filter(
                (item) => !splitAction.omitItemIds?.includes(item.id),
              )}
              testId={menuTestId ?? `customize-row-menu-${entry.id}`}
            />
          )}
          {splitAction === undefined && status}
          {splitAction === undefined && actions && (
            <span className="flex shrink-0 items-center justify-end">
              {actions}
            </span>
          )}
          {splitAction === undefined && rowMenuItems.length > 0 && (
            <span className="flex w-7 shrink-0 justify-end pointer-coarse:w-11">
              <CustomizeRowMenu
                entryName={entry.name}
                idPrefix={domId}
                items={rowMenuItems}
                testId={menuTestId ?? `customize-row-menu-${entry.id}`}
              />
            </span>
          )}
        </>
      }
    />
  );
}
