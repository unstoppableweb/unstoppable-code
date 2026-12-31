import { TextLink } from '../primitives/TextLink';
import { Badge } from '../primitives/Badge';
import { Stack } from '../primitives/Stack';
import type { JSX } from 'react';

import { DelayedLoadingPlaceholder } from './DelayedLoadingPlaceholder';
import { Skeleton } from '../primitives/Skeleton';
import { EmptyStateText, ErrorBanner } from '../primitives/StatusBlocks';
import { Surface } from '../primitives/Surface';
import { Fact, FactList } from '../primitives/FactList';
import { pluginDisplayAuthor } from '../lib/official-marketplace-products';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { Heading } from '../primitives/Heading';

export interface McpPluginSectionServer {
  readonly pluginName?: string;
  readonly marketplaceId?: string;
}

export interface McpPluginSectionPlugin {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly author?: string;
  readonly category?: string;
  readonly homepage?: string;
  readonly externalSource?: {
    readonly url?: string;
    readonly sha?: string;
  };
}

export interface McpPluginSectionMarketplace {
  readonly name: string;
  readonly description?: string;
  readonly sourceType?: string;
  readonly sourceUrl?: string;
}

export interface McpPluginSectionContext {
  readonly marketplace: McpPluginSectionMarketplace | null;
  readonly plugin: McpPluginSectionPlugin | null;
}

export interface McpStandaloneConfig {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly enabled: boolean;
  readonly envVars: Readonly<Record<string, unknown>>;
  readonly extraArgs: readonly string[];
  readonly extraHeaders: Readonly<Record<string, unknown>>;
  readonly authToken?: unknown;
}

export interface McpStandaloneConfigsData {
  readonly configs: readonly McpStandaloneConfig[];
}

function pluginSectionAuthor(
  server: McpPluginSectionServer,
  plugin: McpPluginSectionPlugin | null | undefined,
): string | undefined {
  return plugin ? pluginDisplayAuthor(server.marketplaceId, plugin) : undefined;
}

const SAMPLE_PLUGIN_SERVER: McpPluginSectionServer = {};

const SAMPLE_PLUGIN_CONTEXT: McpPluginSectionContext = {
  plugin: {
    name: 'Issue tracker',
    version: '1.2.0',
    description: 'Reads and updates issues in your tracker',
    author: 'Example',
  },
  marketplace: {
    name: 'Team plugins',
    description: 'Plugins shared across the team',
  },
};

function PluginSectionCard({
  server,
  context,
}: {
  server: McpPluginSectionServer;
  context: McpPluginSectionContext;
}): JSX.Element {
  const author = pluginSectionAuthor(server, context.plugin);
  return (
    <Surface variant="subtle" padding="default" gap="inline">
      <FactList labelWidth="6rem" rowGap="2" labelTone="secondary">
        <Fact label="Plugin">
          {context.plugin?.name ?? server.pluginName ?? '—'}
          {context.plugin?.version ? ` · v${context.plugin.version}` : ''}
        </Fact>
        {context.plugin?.description && (
          <Fact label="Description">{context.plugin.description}</Fact>
        )}
        {author && <Fact label="Author">{author}</Fact>}
        {context.plugin?.category && (
          <Fact label="Category">{context.plugin.category}</Fact>
        )}
        {context.plugin?.homepage && (
          <Fact label="Homepage" fit="break-all">
            <TextLink
              href={context.plugin.homepage}
              target="_blank"
              rel="noreferrer"
            >
              {context.plugin.homepage}
            </TextLink>
          </Fact>
        )}
        {context.plugin?.externalSource?.url && (
          <Fact label="Source" fit="break-all" mono>
            <TextLink
              href={context.plugin.externalSource.url}
              target="_blank"
              rel="noreferrer"
            >
              {context.plugin.externalSource.url}
            </TextLink>
            {context.plugin.externalSource.sha && (
              <span className="pl-2 fg-secondary">
                @{context.plugin.externalSource.sha.slice(0, 7)}
              </span>
            )}
          </Fact>
        )}
      </FactList>
      <FactList labelWidth="6rem" rowGap="2" labelTone="secondary" divided>
        <Fact label="Marketplace">
          {context.marketplace?.name ?? server.marketplaceId ?? '—'}
        </Fact>
        {context.marketplace?.description && (
          <Fact label="About">{context.marketplace.description}</Fact>
        )}
        {context.marketplace?.sourceUrl && (
          <Fact label="Source" fit="break-all" mono>
            {context.marketplace.sourceType === 'github' ? (
              <TextLink
                href={`https://github.com/${context.marketplace.sourceUrl}`}
                target="_blank"
                rel="noreferrer"
              >
                {context.marketplace.sourceUrl}
              </TextLink>
            ) : (
              context.marketplace.sourceUrl
            )}
          </Fact>
        )}
      </FactList>
    </Surface>
  );
}

export function PluginSection({
  server,
  loading,
  error,
  context,
}: {
  server: McpPluginSectionServer;
  loading: boolean;
  error: string | null;
  context: McpPluginSectionContext | null;
}): JSX.Element {
  return (
    <Stack gap="inline" data-testid="mcp-server-details-plugin-section">
      <Heading level={3} variant="title">
        Plugin & marketplace
      </Heading>
      <div>
        {loading && (
          <DelayedLoadingPlaceholder slowNote="Still loading the plugin…">
            <Skeleton
              loading
              label="Loading plugin"
              testId="mcp-server-details-plugin-loading"
            >
              <PluginSectionCard
                server={SAMPLE_PLUGIN_SERVER}
                context={SAMPLE_PLUGIN_CONTEXT}
              />
            </Skeleton>
          </DelayedLoadingPlaceholder>
        )}
        <ErrorBanner errorSource="plugin-section" className="" error={error} />
        {!loading && !error && context && (
          <PluginSectionCard server={server} context={context} />
        )}
        {!loading && !error && !context && (
          <p className="text-s">
            <EmptyStateText title="Plugin details aren't available." />
          </p>
        )}
      </div>
    </Stack>
  );
}

export function McpConfigFacts({
  config,
}: {
  config: McpStandaloneConfig;
}): JSX.Element {
  return (
    <FactList rowGap="2" labelTone="secondary">
      {Object.keys(config.envVars).length > 0 && (
        <Fact label="Env vars">{Object.keys(config.envVars).join(', ')}</Fact>
      )}
      {config.extraArgs.length > 0 && (
        <Fact label="Extra args" mono fit="break-all">
          <span className={REPLAY_BLOCK_CLASS}>
            {config.extraArgs.join(' ')}
          </span>
        </Fact>
      )}
      {Object.keys(config.extraHeaders).length > 0 && (
        <Fact label="Extra headers">
          {Object.keys(config.extraHeaders).join(', ')}
        </Fact>
      )}
      {config.authToken !== undefined && config.authToken !== '' && (
        <Fact label="Auth token">configured</Fact>
      )}
    </FactList>
  );
}

export interface McpConnectionFactsProps {
  readonly source?: string | undefined;
  readonly pluginServerName?: string | undefined;
  readonly type: 'command' | 'http';
  readonly url?: string | undefined;
  readonly commandLine?: string | undefined;
  readonly oauth?: boolean | undefined;
}

export function McpConnectionFacts({
  source,
  pluginServerName,
  type,
  url,
  commandLine,
  oauth,
}: McpConnectionFactsProps): JSX.Element {
  return (
    <FactList
      rowGap="2"
      labelTone="secondary"
      dataTestId="mcp-server-connection-facts"
    >
      {source !== undefined && <Fact label="Source">{source}</Fact>}
      {pluginServerName && (
        <Fact label="Plugin server">{pluginServerName}</Fact>
      )}
      <Fact label="Type">
        {type === 'command' ? 'Command (stdio)' : 'HTTP'}
      </Fact>
      {type === 'http' && url && (
        <Fact label="URL" mono fit="break-all">
          {url}
        </Fact>
      )}
      {commandLine && (
        <Fact label="Command" mono fit="break-all">
          <span className={REPLAY_BLOCK_CLASS}>{commandLine}</span>
        </Fact>
      )}
      {oauth !== undefined && (
        <Fact label="OAuth">{oauth ? 'configured' : 'not configured'}</Fact>
      )}
    </FactList>
  );
}

const SAMPLE_CONFIGS: readonly McpStandaloneConfig[] = [
  {
    id: 'mcp-config-sample-1',
    name: 'Default',
    description: 'Connects with the shared workspace token',
    enabled: true,
    envVars: { API_URL: '' },
    extraArgs: [],
    extraHeaders: {},
  },
  {
    id: 'mcp-config-sample-2',
    name: 'Staging',
    description: 'Points at the staging server',
    enabled: false,
    envVars: { API_URL: '' },
    extraArgs: [],
    extraHeaders: {},
  },
];

function StandaloneConfigCards({
  configs,
}: {
  configs: readonly McpStandaloneConfig[];
}): JSX.Element {
  return (
    <Stack gap="inline">
      {configs.map((config) => (
        <Surface key={config.id} variant="subtle" padding="compact" gap="tight">
          <div className="flex items-center gap-2">
            <span className="text-s font-medium fg-primary">{config.name}</span>
            <Badge tone={config.enabled ? 'success' : 'neutral'}>
              {config.enabled ? 'Enabled' : 'Disabled'}
            </Badge>
          </div>
          {config.description && (
            <p className="text-xs fg-secondary">{config.description}</p>
          )}
          <McpConfigFacts config={config} />
        </Surface>
      ))}
    </Stack>
  );
}

export function StandaloneConfigsSection({
  loading,
  error,
  serverData,
}: {
  loading: boolean;
  error: string | null;
  serverData: McpStandaloneConfigsData | null;
}): JSX.Element {
  return (
    <Stack gap="inline">
      <Heading level={3} variant="title">
        Configurations
        {serverData ? ` (${serverData.configs.length})` : ''}
      </Heading>
      <div>
        {loading && (
          <DelayedLoadingPlaceholder slowNote="Still loading configurations…">
            <Skeleton
              loading
              label="Loading configurations"
              testId="mcp-server-details-configs-loading"
            >
              <StandaloneConfigCards configs={SAMPLE_CONFIGS} />
            </Skeleton>
          </DelayedLoadingPlaceholder>
        )}
        <ErrorBanner
          errorSource="standalone-configs-section"
          className=""
          error={error}
        />
        {!loading && !error && serverData && (
          <>
            {serverData.configs.length === 0 ? (
              <p className="text-xs">
                <EmptyStateText title="No configurations." tone="secondary" />
              </p>
            ) : (
              <StandaloneConfigCards configs={serverData.configs} />
            )}
          </>
        )}
        {!loading && !error && !serverData && (
          <p className="text-xs">
            <EmptyStateText title="Configurations aren't available." />
          </p>
        )}
      </div>
    </Stack>
  );
}
