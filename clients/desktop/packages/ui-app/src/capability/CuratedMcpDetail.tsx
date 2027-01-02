'use client';
import { DetailEntityType } from '@canopy/ui-shared/components';

import { useState, type JSX, type ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  curatedMcpProviderOnly,
  type CuratedMcpConnectorProvider,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import {
  Badge,
  CapabilityDetailLayout,
  ComponentSection,
  DetailFact,
  DetailFactError,
  DetailWebsiteFact,
  useItemStateMarks,
  DataTable,
  ErrorBanner,
  Button,
  DelayedLoadingPlaceholder,
  McpServerLogo,
  Notice,
  PluginConfigurationButton,
  PluginConnectionRouteSection,
  Heading,
  Skeleton,
  TextLink,
} from '@canopy/ui-shared/components';
import { McpPlacementSlotProvider } from './McpServerManagement';
import {
  curatedMcpPublishedContents,
  type PublishedMcpContent,
} from './curatedMcpPublishedContents';
import {
  MCP_PROVIDER_CONNECTOR_LABELS,
  mcpProviderOnlyGuidance,
} from './mcpConnectionCopy';

export function McpProviderOnlyGuidance({
  entry,
}: {
  entry: Pick<McpDetailEntry, 'name' | 'providerConnector'>;
}): JSX.Element {
  return (
    <div data-testid="mcp-browse-detail-provider-guidance">
      <Notice intent="neutral">
        {mcpProviderOnlyGuidance(
          entry.name,
          (entry.providerConnector?.providers ?? []).map(
            (provider: CuratedMcpConnectorProvider): string =>
              MCP_PROVIDER_CONNECTOR_LABELS[provider],
          ),
        )}
      </Notice>
    </div>
  );
}

export type McpDetailEntry = Pick<
  CuratedMcpServerEntry,
  'name' | 'shortDescription'
> &
  Partial<
    Pick<
      CuratedMcpServerEntry,
      | 'key'
      | 'url'
      | 'longDescription'
      | 'logoUrl'
      | 'authorName'
      | 'authorUrl'
      | 'docsUrl'
      | 'supportUrl'
      | 'privacyPolicyUrl'
      | 'categories'
      | 'providerConnector'
      | 'oauthHints'
      | 'requiredConfigFields'
    >
  >;

export interface CuratedMcpDetailRoutes {
  own?: { title: string; description: string };
  others: ReactNode;
}

export interface CuratedMcpDetailProps<
  T extends McpDetailEntry = CuratedMcpServerEntry,
> {
  entry: T;
  installedServerId: string | null;
  toolNames: string[] | null;
  toolsLoading: boolean;
  toolsError: string;
  onAdd?: (entry: T) => void;
  onConfigure?: () => void;
  renderLogo?: (entry: T) => ReactNode;
  actions?: ReactNode;
  connectionContent?: ReactNode;
  renderAccounts?: (accountDetails: ReactNode) => ReactNode;
  availability?: ReactNode;
  routes?: CuratedMcpDetailRoutes;
  statusContent?: ReactNode;
  renderManagement?: () => ReactNode;
  flush?: boolean;
  logo?: ReactNode;
  publisher?: ReactNode;
  updated?: string;
  otherVersions?: ReactNode;
  configuration?: ReactNode;
  worksWith?: ReactNode;
  related?: ReactNode;
}

export function CuratedMcpDetail<T extends McpDetailEntry>({
  entry,
  installedServerId,
  toolNames,
  toolsLoading,
  toolsError,
  onAdd,
  onConfigure,
  renderLogo,
  actions,
  connectionContent,
  renderAccounts,
  availability,
  routes,
  statusContent,
  renderManagement,
  flush = false,
  logo,
  publisher,
  updated,
  otherVersions,
  configuration,
  worksWith,
  related,
}: CuratedMcpDetailProps<T>): JSX.Element {
  const layout = useItemStateMarks();
  const providerOnly = curatedMcpProviderOnly(entry);
  const showProviderGuidance = providerOnly && !routes?.others;
  const links: Array<{ href: string; label: string }> = [];
  if (entry.docsUrl)
    links.push({ href: entry.docsUrl, label: 'Documentation' });
  if (entry.supportUrl)
    links.push({ href: entry.supportUrl, label: 'Support' });
  if (entry.privacyPolicyUrl)
    links.push({ href: entry.privacyPolicyUrl, label: 'Privacy policy' });

  const toolsBody = (
    <McpToolsBody
      inlineError={layout}
      published={curatedMcpPublishedContents(entry.url)}
      installed={installedServerId !== null}
      toolNames={toolNames}
      toolsLoading={toolsLoading}
      toolsError={toolsError}
    />
  );
  const tools = (
    <div data-testid="mcp-browse-tools">
      <ComponentSection title="Tools">{toolsBody}</ComponentSection>
    </div>
  );
  const management = renderManagement?.();
  const accounts =
    renderAccounts?.(
      providerOnly ? null : (
        <div className="flex min-w-0 flex-col gap-1">
          {management}
          {connectionContent}
        </div>
      ),
    ) ?? null;
  const accountFactsMoved = renderAccounts !== undefined;
  const pageManagement = accountFactsMoved ? null : management;
  const pageConnectionContent = accountFactsMoved ? null : connectionContent;

  if (layout) {
    return (
      <McpLayoutDetail
        entry={entry}
        renderLogo={renderLogo}
        logo={logo}
        publisher={publisher}
        actions={actions}
        onAdd={onAdd}
        onConfigure={onConfigure}
        installedServerId={installedServerId}
        providerOnly={providerOnly}
        showProviderGuidance={showProviderGuidance}
        links={links}
        statusContent={statusContent}
        management={pageManagement}
        connectionContent={pageConnectionContent}
        accounts={accounts}
        availability={availability}
        routes={routes}
        tools={tools}
        updated={updated}
        otherVersions={otherVersions}
        worksWith={worksWith}
        configuration={configuration}
        related={related}
        flush={flush}
      />
    );
  }
  return (
    <div
      className={`flex flex-1 min-h-0 flex-col gap-6 pb-5 overflow-y-auto focus-rings-inset${flush ? '' : ' px-5'}`}
      data-testid="mcp-browse-detail"
    >
      <div className="flex items-start gap-3">
        {renderLogo?.(entry) ?? (
          <McpServerLogo
            curatedKey={entry.key}
            logoUrl={entry.logoUrl}
            name={entry.name}
            size={40}
            fallback="monogram"
            imgTestId="mcp-curated-logo"
            fallbackTestId="mcp-curated-logo-fallback"
          />
        )}
        <div className="min-w-0 flex-1">
          <Heading level={3} variant="section">
            <span className="inline-flex flex-wrap items-baseline gap-x-2">
              {entry.name}
              <DetailEntityType />
            </span>
          </Heading>
          {entry.authorName && (
            <p className="mt-0.5 text-xs fg-secondary">
              By{' '}
              {entry.authorUrl ? (
                <TextLink
                  href={entry.authorUrl}
                  size="xs"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {entry.authorName}
                </TextLink>
              ) : (
                <span>{entry.authorName}</span>
              )}
            </p>
          )}
        </div>
        {actions ??
          (providerOnly ? null : installedServerId !== null && onConfigure ? (
            <PluginConfigurationButton onConfigure={onConfigure} />
          ) : onAdd ? (
            <Button
              type="button"
              variant="primary"
              size="compact"
              onClick={() => onAdd(entry)}
              data-testid="mcp-browse-detail-add"
            >
              Add
            </Button>
          ) : null)}
      </div>

      <p className="text-s fg-secondary">
        {entry.longDescription ?? entry.shortDescription}
      </p>
      {links.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {links.map((link) => (
            <TextLink
              key={link.label}
              href={link.href}
              size="xs"
              target="_blank"
              rel="noopener noreferrer"
            >
              {link.label}
            </TextLink>
          ))}
        </div>
      )}
      {Boolean(entry.categories?.length) && (
        <div className="flex flex-wrap gap-1.5">
          {entry.categories?.map((category) => (
            <Badge key={category}>{category}</Badge>
          ))}
        </div>
      )}
      {accounts}

      {showProviderGuidance && <McpProviderOnlyGuidance entry={entry} />}
      {routes ? (
        <>
          {statusContent}
          {!providerOnly && routes.own && (
            <PluginConnectionRouteSection
              title={routes.own.title}
              description={routes.own.description}
              dataTestId="mcp-browse-detail-app-route"
            >
              <div className="flex flex-col gap-1 empty:hidden">
                {pageManagement}
                {pageConnectionContent}
                {availability}
              </div>
              {tools}
            </PluginConnectionRouteSection>
          )}
          {routes.others}
        </>
      ) : (
        <>
          <div className="flex flex-col gap-1 empty:hidden">
            {statusContent}
            {!providerOnly && pageManagement}
            {!providerOnly && pageConnectionContent}
            {!providerOnly && availability}
          </div>
          {!providerOnly && tools}
        </>
      )}
    </div>
  );
}

function McpLayoutDetail<T extends McpDetailEntry>({
  entry,
  renderLogo,
  logo,
  publisher,
  actions,
  onAdd,
  onConfigure,
  installedServerId,
  providerOnly,
  showProviderGuidance,
  links,
  statusContent,
  management,
  connectionContent,
  accounts,
  availability,
  routes,
  tools,
  updated,
  otherVersions,
  worksWith,
  configuration,
  related,
  flush,
}: Pick<
  CuratedMcpDetailProps<T>,
  | 'entry'
  | 'renderLogo'
  | 'logo'
  | 'publisher'
  | 'actions'
  | 'onAdd'
  | 'onConfigure'
  | 'installedServerId'
  | 'statusContent'
  | 'connectionContent'
  | 'availability'
  | 'routes'
  | 'updated'
  | 'otherVersions'
  | 'worksWith'
  | 'configuration'
  | 'related'
  | 'flush'
> & {
  providerOnly: boolean;
  showProviderGuidance: boolean;
  links: readonly { href: string; label: string }[];
  management: ReactNode;
  accounts: ReactNode;
  tools: ReactNode;
}): JSX.Element {
  const [placementSlot, setPlacementSlot] = useState<HTMLElement | null>(null);
  const defaultAction = providerOnly ? null : installedServerId !== null &&
    onConfigure ? (
    <PluginConfigurationButton onConfigure={onConfigure} />
  ) : onAdd ? (
    <Button
      type="button"
      variant="primary"
      size="compact"
      onClick={() => onAdd(entry)}
      data-testid="mcp-browse-detail-add"
    >
      Add
    </Button>
  ) : null;
  const website = entry.authorUrl ?? entry.docsUrl;
  const otherLinks = links.filter((link) => link.href !== website);
  return (
    <McpPlacementSlotProvider value={placementSlot}>
      <div
        className={`flex flex-1 min-h-0 flex-col gap-6 pb-5 overflow-y-auto focus-rings-inset${flush ? '' : ' px-5'}`}
        data-testid="mcp-browse-detail"
      >
        <CapabilityDetailLayout
          dataTestId="mcp-detail"
          logo={
            logo ??
            renderLogo?.(entry) ?? (
              <McpServerLogo
                curatedKey={entry.key}
                logoUrl={entry.logoUrl}
                name={entry.name}
                size={40}
                fallback="monogram"
                shape="tile"
                plate
                imgTestId="mcp-curated-logo"
                fallbackTestId="mcp-curated-logo-fallback"
              />
            )
          }
          title={entry.name}
          titleId="plugin-detail-title"
          publisher={publisher ?? entry.authorName}
          actions={actions ?? defaultAction}
          description={entry.longDescription ?? entry.shortDescription}
          facts={{
            status: statusContent,
            health:
              !providerOnly && management ? (
                <div className="col-span-2">{management}</div>
              ) : undefined,
            website: website ? (
              <DetailWebsiteFact href={website} testId="mcp-detail-website" />
            ) : undefined,
            otherVersions,
            updated: updated ? (
              <DetailFact label="Updated" testId="mcp-detail-updated">
                {updated}
              </DetailFact>
            ) : undefined,
            entity:
              otherLinks.length > 0 ? (
                <DetailFact label="Links" testId="mcp-detail-links">
                  <span className="inline-flex flex-wrap items-center gap-x-3">
                    {otherLinks.map((link) => (
                      <TextLink
                        key={link.label}
                        href={link.href}
                        size="xs"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {link.label}
                      </TextLink>
                    ))}
                  </span>
                </DetailFact>
              ) : undefined,
          }}
          accounts={accounts}
          factsFooter={
            accounts !== null ? (
              !providerOnly && availability
            ) : !providerOnly ? (
              <>
                {connectionContent}
                {availability}
                <div
                  ref={setPlacementSlot}
                  className="flex flex-col empty:hidden"
                />
              </>
            ) : undefined
          }
          contents={
            showProviderGuidance || routes || !providerOnly ? (
              <>
                {showProviderGuidance && (
                  <McpProviderOnlyGuidance entry={entry} />
                )}
                {!providerOnly && tools}
                {routes?.others}
              </>
            ) : undefined
          }
          worksWith={worksWith}
          settings={configuration}
          related={related}
        />
      </div>
    </McpPlacementSlotProvider>
  );
}

function ToolChips({
  toolNames,
}: {
  toolNames: readonly string[];
}): JSX.Element {
  return (
    <div className="flex flex-wrap gap-1">
      {toolNames.map((tool) => (
        <Badge key={tool} data-testid="mcp-browse-tool-chip">
          {tool}
        </Badge>
      ))}
    </div>
  );
}

const SAMPLE_TOOL_NAMES: readonly string[] = [
  'search_issues',
  'create_issue',
  'list_projects',
  'add_comment',
];

function McpToolsBody({
  installed,
  toolNames,
  toolsLoading,
  toolsError,
  inlineError = false,
  published,
}: {
  inlineError?: boolean;
  published?: PublishedMcpContent;
  installed: boolean;
  toolNames: string[] | null;
  toolsLoading: boolean;
  toolsError: string;
}): JSX.Element {
  if (!installed && published)
    return (
      <div
        className="flex min-w-0 flex-col gap-3"
        data-testid="mcp-published-contents"
      >
        <p className="text-xs fg-secondary">
          Published by {published.publisher}. Workspace permissions determine
          which tools your account can use.
        </p>
        <DataTable
          caption="Published tools and capabilities"
          rows={[...published.tools]}
          rowKey={(tool): string => tool.name}
          columns={[
            {
              key: 'name',
              header: 'Capability',
              overflow: 'wrap',
              render: (tool): JSX.Element => (
                <span className="text-xs font-medium">{tool.name}</span>
              ),
            },
            {
              key: 'description',
              header: 'Description',
              overflow: 'wrap',
              render: (tool): JSX.Element => (
                <span className="text-xs fg-secondary">{tool.description}</span>
              ),
            },
          ]}
        />
        <TextLink
          href={published.sourceUrl}
          target="_blank"
          rel="noopener noreferrer"
          size="xs"
        >
          Read the publisher’s full documentation
        </TextLink>
      </div>
    );
  if (!installed)
    return (
      <p className="text-xs fg-secondary">
        The publisher hasn’t provided a tool inventory for this server.
      </p>
    );
  if (toolsLoading)
    return (
      <DelayedLoadingPlaceholder slowNote="Still loading tools…">
        <Skeleton
          loading
          label="Loading tools"
          testId="mcp-browse-tools-loading"
        >
          <ToolChips toolNames={SAMPLE_TOOL_NAMES} />
        </Skeleton>
      </DelayedLoadingPlaceholder>
    );
  if (toolsError && inlineError)
    return (
      <DetailFactError error={toolsError} testId="mcp-browse-tools-error" />
    );
  if (toolsError)
    return (
      <ErrorBanner
        errorSource="mcp-browse-tools-error"
        className=""
        error={toolsError}
        testId="mcp-browse-tools-error"
      />
    );
  return (
    <DataTable
      caption="Tools"
      rows={toolNames ?? []}
      rowKey={(tool: string): string => tool}
      emptyLabel="No tools discovered yet"
      columns={[
        {
          key: 'name',
          header: 'Name',
          overflow: 'wrap',
          render: (tool: string): JSX.Element => (
            <span
              data-testid="mcp-browse-tool-chip"
              className={`font-mono text-xs${inlineError ? ` ${REPLAY_BLOCK_CLASS}` : ''}`}
            >
              {tool}
            </span>
          ),
        },
      ]}
    />
  );
}
