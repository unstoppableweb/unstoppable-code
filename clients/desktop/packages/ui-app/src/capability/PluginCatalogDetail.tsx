import type { CustomizeContentsRead } from './CustomizeManifestPreview';
import {
  type ComponentType,
  type JSX,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { PluginInfo } from '@canopy/protocol/plugins';
import type { RemoteControlPluginCatalogMemberSummary } from '@canopy/protocol/remote-control/shell';
import {
  McpServerLogo,
  type McpServerLogoProps,
  type UnifiedEntryAlternative,
  type UnifiedPluginEntry,
} from '@canopy/ui-shared';
import { customizeRowAction } from './customizeRowAction';
import { hasCuratedPluginInstallEvidence } from './unifiedPluginEntries';
import { ChevronLeftMediumIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  Badge,
  Button,
  CapabilityDetailLayout,
  ComponentContentView,
  ComponentSection,
  DataTable,
  PluginContentsTable,
  PluginDetailTabs,
  PluginPreloadedReadme,
  focusPluginContentsOpener,
  type PluginContentsRow,
  type PluginDetailReadComponent,
  MenuItem,
  Menu,
  type CustomizeRowMenuItem,
  DetailFact,
  DetailEntityType,
  DetailWebsiteFact,
  ExecutionActionButton,
  Heading,
  TextLink,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  PluginAlternatives,
  PluginVariantDifferences,
} from './PluginAlternatives';
import { Divider } from '@canopy/ui-shared/components';

export interface PluginCatalogDetailModel {
  name: PluginInfo['name'];
  author?: PluginInfo['author'];
  description?: PluginInfo['description'];
  homepage?: PluginInfo['homepage'];
  logoUrl?: PluginInfo['logoUrl'];
  bundledLogo?: string;
  brandMark?: boolean;
  categories: readonly string[];
  components: Pick<
    RemoteControlPluginCatalogMemberSummary,
    'skills' | 'mcpServers' | 'commands' | 'agents'
  >;
  publisher?: ReactNode;
  items?: readonly PluginContentsRow[];
  readme?: { body: string; truncated?: boolean };
}

export function pluginNotAddedYet({
  state,
  plugin,
  useCuratedInstallEvidence = false,
}: {
  readonly state: UnifiedPluginEntry['state'];
  readonly useCuratedInstallEvidence?: boolean;
  readonly plugin: Pick<
    PluginInfo,
    | 'curated'
    | 'builtIn'
    | 'externalSource'
    | 'parked'
    | 'globalInstallStatus'
    | 'codexCompatDisabled'
    | 'harnessInstalls'
  >;
}): boolean {
  if (useCuratedInstallEvidence)
    return !hasCuratedPluginInstallEvidence(plugin);
  const status = plugin.globalInstallStatus;
  if (
    plugin.parked !== true &&
    status &&
    !plugin.externalSource &&
    (plugin.curated === true || plugin.builtIn === true)
  )
    return !status.claude?.installed && !status.codex?.installed;
  return state === 'available';
}

export function pluginOpensCatalogSummary({
  preferCatalogDetail,
  discovery,
  notAddedYet,
}: {
  readonly preferCatalogDetail: boolean;
  readonly discovery: boolean;
  readonly notAddedYet: boolean;
}): boolean {
  return preferCatalogDetail || (discovery && notAddedYet);
}

export interface PluginCatalogDetailProps {
  entry: PluginCatalogDetailModel;
  alternatives?: readonly UnifiedEntryAlternative[];
  onOpenEntryId?: (entryId: string) => void;
  McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  logo?: ReactNode;
  layout?: boolean;
  status?: ReactNode;
  worksWith?: ReactNode;
  readComponent?: PluginDetailReadComponent;
  contentsRead?: CustomizeContentsRead;
  sourceKey?: string;
}

export function PluginCatalogAddButton({
  onAdd,
  busy = false,
  unavailableReason,
}: {
  onAdd: () => void;
  busy?: boolean;
  unavailableReason?: string;
}): JSX.Element {
  if (unavailableReason !== undefined)
    return (
      <Tooltip label={unavailableReason}>
        <span tabIndex={0} className="inline-flex">
          <ExecutionActionButton
            label="Add"
            ariaLabel={`Add: ${unavailableReason}`}
            variant="primary"
            placement="detail"
            onClick={onAdd}
            disabled
            dataTestId="plugin-catalog-detail-add"
            stopKeyDownPropagation={false}
          />
        </span>
      </Tooltip>
    );
  return (
    <ExecutionActionButton
      label={busy ? 'Adding…' : 'Add'}
      ariaLabel="Add"
      variant="primary"
      placement="detail"
      onClick={onAdd}
      disabled={busy}
      dataTestId="plugin-catalog-detail-add"
      stopKeyDownPropagation={false}
    />
  );
}

export function PluginCatalogAddAction({
  entry,
  onAdd,
  busy = false,
}: {
  entry: UnifiedPluginEntry;
  onAdd: (listing: UnifiedPluginEntry) => void;
  busy?: boolean;
}): JSX.Element {
  const action = customizeRowAction({
    entry,
    installed: false,
    add: onAdd,
    statuses: [],
    pendingKeys: new Set(),
  });
  const choices = action.leadingItems ?? [];
  if (choices.length > 0)
    return (
      <PluginCatalogAddChoices
        name={entry.name}
        choices={choices}
        busy={busy}
      />
    );
  return (
    <PluginCatalogAddButton
      onAdd={() => action.onPrimary?.()}
      busy={busy}
      {...(action.reason !== undefined
        ? { unavailableReason: action.reason }
        : {})}
    />
  );
}

function PluginCatalogAddChoices({
  name,
  choices,
  busy,
}: {
  name: string;
  choices: readonly CustomizeRowMenuItem[];
  busy: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  return (
    <span ref={anchorRef} className="inline-flex">
      <ExecutionActionButton
        label={busy ? 'Adding…' : 'Add'}
        ariaLabel={`Add ${name}`}
        aria-haspopup="menu"
        variant="primary"
        placement="detail"
        onClick={() => setOpen((value) => !value)}
        disabled={busy}
        dataTestId="plugin-catalog-detail-add"
        stopKeyDownPropagation={false}
      />
      <Menu
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        placement="bottom-right"
        aria-label={`Add ${name} from`}
        data-testid="plugin-catalog-detail-add-menu"
        className="min-w-40"
      >
        {choices.map((choice) => (
          <MenuItem
            key={choice.id}
            disabled={choice.disabled}
            onClick={() => {
              setOpen(false);
              choice.onSelect();
            }}
          >
            {choice.label}
          </MenuItem>
        ))}
      </Menu>
    </span>
  );
}

function unnamedNote(
  entry: PluginCatalogDetailModel,
  read: CustomizeContentsRead['state'] | undefined,
): string | null {
  if (read === 'checking') return null;
  const named = (type: string): number =>
    (entry.items ?? []).filter((item) => item.type === type).length;
  const counted = (count: number, noun: string): string | null =>
    count > 0 ? `${count} ${noun}${count === 1 ? '' : 's'}` : null;
  const left = [
    counted(entry.components.skills - named('Skill'), 'skill'),
    counted(entry.components.mcpServers - named('MCP server'), 'MCP server'),
    counted(entry.components.commands - named('Command'), 'command'),
    counted(entry.components.agents - named('Agent'), 'agent'),
  ].filter((part): part is string => part !== null);
  if (left.length === 0) return null;
  return read === 'partial' || read === 'unavailable'
    ? `The listing also counts ${left.join(', ')}.`
    : `Also ${left.join(', ')}, named once it's added.`;
}

const CONTENT_KINDS: readonly {
  readonly key: keyof PluginCatalogDetailModel['components'];
  readonly label: string;
}[] = [
  { key: 'skills', label: 'Skills' },
  { key: 'agents', label: 'Agents' },
  { key: 'commands', label: 'Commands' },
  { key: 'mcpServers', label: 'MCP servers' },
];

const LISTING_NAMES_NO_CONTENTS =
  "This plugin's listing doesn't name its contents.";

function ContentCountsTable({
  components,
  loading = false,
  emptyLabel,
}: {
  components: PluginCatalogDetailModel['components'];
  loading?: boolean;
  emptyLabel?: string;
}): JSX.Element {
  return (
    <DataTable
      caption="Contents"
      testId="plugin-catalog-detail-contents"
      rows={CONTENT_KINDS.filter(({ key }) => components[key] > 0)}
      rowKey={({ key }) => key}
      loading={loading}
      loadingRows={2}
      emptyLabel={emptyLabel}
      columns={[
        {
          key: 'kind',
          header: 'Kind',
          render: ({ label }): string => label,
        },
        {
          key: 'count',
          header: 'Count',
          align: 'right',
          render: ({ key }): number => components[key],
        },
      ]}
    />
  );
}

export function PluginCatalogDetail({
  entry,
  alternatives,
  onOpenEntryId,
  McpServerLogoComponent = McpServerLogo,
  logo,
  layout = false,
  status,
  worksWith,
  readComponent,
  sourceKey = '',
  contentsRead,
}: PluginCatalogDetailProps): JSX.Element {
  const [viewing, setViewing] = useState<{
    readonly key: string;
    readonly name: string;
    readonly component: NonNullable<PluginContentsRow['component']>;
    readonly source: string;
  } | null>(null);
  const shown = viewing?.source === sourceKey ? viewing : null;
  const summary = useRef<HTMLDivElement>(null);
  const opener = useRef<{
    readonly source: string;
    readonly key: string;
  } | null>(null);
  const current = useRef<{
    readonly source: string;
    readonly items: readonly PluginContentsRow[];
  }>({ source: sourceKey, items: [] });
  useEffect((): void => {
    current.current = { source: sourceKey, items: entry.items ?? [] };
  });
  useEffect((): void => {
    if (viewing && !shown) setViewing(null);
  }, [viewing, shown]);
  useEffect((): void => {
    if (shown || opener.current === null) return;
    const opened = opener.current;
    opener.current = null;
    const { source, items } = current.current;
    focusPluginContentsOpener(
      summary.current,
      opened.source === source ? items : [],
      opened.key,
    );
  }, [shown]);
  const componentCount = Object.values(entry.components).reduce(
    (total, count) => total + count,
    0,
  );
  const includedNote =
    componentCount > 0
      ? `${componentCount} plugin component${componentCount === 1 ? '' : 's'} available after adding.`
      : 'Plugin capabilities become available after adding.';
  const logoMark = logo ?? (
    <McpServerLogoComponent
      logoUrl={entry.logoUrl}
      bundledLogo={entry.bundledLogo}
      brandMark={entry.brandMark}
      size={40}
      fallback="monogram"
      name={entry.name}
      shape="tile"
      fit="contain"
      plate
    />
  );
  if (layout) {
    const otherVersions = alternatives?.filter(
      (alternative) => !alternative.marketplaceVariant,
    );
    const { readme } = entry;
    const rows = entry.items?.map((row) => {
      const { component } = row;
      return component && readComponent
        ? {
            ...row,
            onOpen: (): void => {
              opener.current = { source: sourceKey, key: row.key };
              setViewing({
                key: row.key,
                name: row.name,
                component,
                source: sourceKey,
              });
            },
          }
        : row;
    });
    const hasContents = componentCount > 0 || (entry.items?.length ?? 0) > 0;
    const contentsEmptyLabel =
      contentsRead === undefined
        ? includedNote
        : contentsRead.state === 'read'
          ? "This plugin doesn't list any contents."
          : contentsRead.state === 'listing'
            ? LISTING_NAMES_NO_CONTENTS
            : undefined;
    const contentsUnavailable = contentsRead?.state === 'unavailable';
    const contentsIncomplete =
      contentsUnavailable || contentsRead?.state === 'partial';
    const named = (rows?.length ?? 0) > 0;
    const incompleteNote = !contentsIncomplete
      ? null
      : !contentsUnavailable
        ? "Only part of this plugin's contents could be read."
        : named
          ? "Couldn't load this plugin's contents. Its listing's items are shown."
          : hasContents
            ? "Couldn't load this plugin's contents. Its listing's counts are shown."
            : "Couldn't load this plugin's contents.";
    const unnamed = unnamedNote(entry, contentsRead?.state);
    const checkingNote = contentsRead?.state === 'checking' && (
      <p
        role="status"
        className="text-xs fg-tertiary"
        data-testid="plugin-catalog-detail-contents-checking"
      >
        Checking this plugin&apos;s contents…
      </p>
    );
    const contentsInner = (
      <>
        {rows && named ? (
          <>
            <PluginContentsTable rows={rows} />
            {unnamed && <p className="text-xs fg-tertiary">{unnamed}</p>}
          </>
        ) : (
          !(contentsIncomplete && !hasContents) && (
            <ContentCountsTable
              components={entry.components}
              loading={contentsRead?.state === 'checking' && !hasContents}
              emptyLabel={contentsEmptyLabel}
            />
          )
        )}
        {hasContents && checkingNote}
        {incompleteNote && (
          <div
            className="flex flex-wrap items-center gap-2"
            data-testid="plugin-catalog-detail-contents-unavailable"
          >
            <p className="text-xs fg-secondary">{incompleteNote}</p>
            {contentsRead?.retry && (
              <Button
                variant="secondary"
                size="compact"
                onClick={contentsRead.retry}
                data-testid="plugin-catalog-detail-contents-retry"
              >
                Try again
              </Button>
            )}
          </div>
        )}
      </>
    );
    if (shown && readComponent) {
      return (
        <div
          data-testid="plugin-catalog-detail"
          className="flex min-w-0 flex-col gap-6"
        >
          <div className="flex min-w-0 items-center">
            <Button
              variant="ghost"
              size="compact"
              className="-ml-3"
              onClick={() => setViewing(null)}
              data-testid="plugin-catalog-detail-component-back"
            >
              <ChevronLeftMediumIcon size={14} aria-hidden="true" />
              Back
            </Button>
          </div>
          <ComponentContentView
            catalogPreview
            name={shown.name}
            componentType={shown.component.componentType}
            componentFile={shown.component.file}
            activeFacet={shown.component.facet}
            readKey={`${sourceKey}|${entry.name}|${shown.key}|${shown.component.facet?.kind ?? ''}`}
            onReadComponent={readComponent}
          />
        </div>
      );
    }
    return (
      <div ref={summary} data-testid="plugin-catalog-detail">
        <CapabilityDetailLayout
          dataTestId="plugin-catalog-detail-layout"
          logo={logoMark}
          title={entry.name}
          titleId="plugin-detail-title"
          publisher={entry.publisher ?? entry.author}
          description={entry.description}
          facts={{
            status,
            website: entry.homepage ? (
              <DetailWebsiteFact
                href={entry.homepage}
                testId="plugin-detail-links"
              />
            ) : undefined,
            otherVersions:
              (otherVersions?.length ?? 0) > 0 ||
              (alternatives?.length ?? 0) > 0 ? (
                <>
                  {(otherVersions?.length ?? 0) > 0 && (
                    <DetailFact label="Other versions">
                      <PluginAlternatives
                        alternatives={otherVersions}
                        onOpenEntryId={onOpenEntryId}
                        testIdPrefix="plugin-catalog-detail-also-available"
                        linksOnly
                      />
                    </DetailFact>
                  )}
                  <PluginVariantDifferences
                    alternatives={alternatives}
                    onOpenEntryId={onOpenEntryId}
                  />
                </>
              ) : undefined,
          }}
          worksWith={worksWith}
          contents={
            readme && !hasContents && !incompleteNote ? (
              checkingNote ? (
                <div className="flex min-w-0 flex-col gap-2">
                  {checkingNote}
                  <PluginPreloadedReadme {...readme} bare={false} />
                </div>
              ) : (
                <PluginPreloadedReadme {...readme} bare={false} />
              )
            ) : readme ? (
              <PluginDetailTabs
                contents={contentsInner}
                renderReadme={() => <PluginPreloadedReadme {...readme} />}
              />
            ) : (
              <ComponentSection title="Contents">
                {contentsInner}
              </ComponentSection>
            )
          }
        />
      </div>
    );
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-4"
      data-testid="plugin-catalog-detail"
    >
      <div className="flex items-start gap-3">
        {logoMark}
        <div className="min-w-0 flex-1">
          <Heading level={3} variant="section">
            <span className="inline-flex flex-wrap items-baseline gap-x-2">
              {entry.name}
              <DetailEntityType />
            </span>
          </Heading>
          {entry.author && (
            <p className="mt-0.5 text-xs fg-secondary">By {entry.author}</p>
          )}
        </div>
      </div>

      {(entry.description || (alternatives?.length ?? 0) > 0) && (
        <div>
          {entry.description && (
            <p className="text-s fg-secondary">{entry.description}</p>
          )}
          <PluginAlternatives
            alternatives={alternatives?.filter(
              (alternative) => !alternative.marketplaceVariant,
            )}
            onOpenEntryId={onOpenEntryId}
            testIdPrefix="plugin-catalog-detail-also-available"
          />
          <PluginVariantDifferences
            alternatives={alternatives}
            onOpenEntryId={onOpenEntryId}
          />
        </div>
      )}
      {entry.homepage && (
        <p className="text-xs">
          <TextLink href={entry.homepage} target="_blank" rel="noreferrer">
            Website
          </TextLink>
        </p>
      )}
      {entry.categories.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {entry.categories.map((category) => (
            <Badge key={category}>{category}</Badge>
          ))}
        </div>
      )}
      <div>
        <Divider />
        <div className="pt-4 flex flex-col gap-1">
          <Heading level={4} variant="title">
            Included
          </Heading>
          <ContentCountsTable
            components={entry.components}
            emptyLabel={LISTING_NAMES_NO_CONTENTS}
          />
        </div>
      </div>
    </div>
  );
}
