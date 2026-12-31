import { type JSX, type ReactNode, useEffect, useState } from 'react';
import {
  curatedMcpProviderOnly,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import { McpServerLogo } from '../shared/McpServerLogo';
import {
  CuratedMcpDetail,
  type CuratedMcpDetailProps,
  type CuratedMcpDetailRoutes,
  type McpDetailEntry,
} from '@canopy/ui-app/capability';

interface CuratedLogoProps {
  curatedKey?: string;
  logoUrl?: string;
  name?: string;
  size: number;
  className?: string;
}

function CuratedLogo({
  curatedKey,
  logoUrl,
  name,
  size,
  className = '',
}: CuratedLogoProps): JSX.Element {
  return (
    <McpServerLogo
      curatedKey={curatedKey}
      logoUrl={logoUrl}
      size={size}
      fallback="monogram"
      name={name}
      className={className}
      imgTestId="mcp-curated-logo"
      fallbackTestId="mcp-curated-logo-fallback"
    />
  );
}

export interface CuratedDetailProps<
  T extends McpDetailEntry = CuratedMcpServerEntry,
> extends Pick<
  CuratedMcpDetailProps<T>,
  | 'logo'
  | 'publisher'
  | 'updated'
  | 'otherVersions'
  | 'configuration'
  | 'related'
  | 'worksWith'
  | 'renderAccounts'
  | 'availability'
> {
  entry: T;
  installedServerId: string | null;
  onAdd?: (entry: T) => void;
  onConfigure?: () => void;
  actions?: ReactNode;
  connectionContent?: ReactNode;
  routes?: CuratedMcpDetailRoutes;
  toolsRevision?: number;
  statusContent?: ReactNode;
  renderManagement?: () => ReactNode;
  flush?: boolean;
}

export function CuratedDetail<T extends McpDetailEntry>({
  entry,
  installedServerId,
  onAdd,
  onConfigure,
  actions,
  connectionContent,
  routes,
  toolsRevision,
  statusContent,
  renderManagement,
  flush,
  ...layoutSlots
}: CuratedDetailProps<T>): JSX.Element {
  const providerOnly = curatedMcpProviderOnly(entry);
  const [tools, setTools] = useState<string[] | null>(null);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsError, setToolsError] = useState('');

  useEffect(() => {
    if (!installedServerId || providerOnly) {
      setTools(null);
      setToolsLoading(false);
      setToolsError('');
      return;
    }
    let cancelled = false;
    setTools(null);
    setToolsLoading(true);
    setToolsError('');
    void window.mcpServers
      .getTools(installedServerId)
      .then((result) => {
        if (!cancelled) {
          setTools(result?.tools ?? []);
          setToolsLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setToolsError('Unable to load tools.');
          setToolsLoading(false);
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, [installedServerId, toolsRevision, providerOnly]);

  return (
    <CuratedMcpDetail
      entry={entry}
      installedServerId={installedServerId}
      toolNames={tools}
      toolsLoading={toolsLoading}
      toolsError={toolsError}
      onAdd={onAdd}
      onConfigure={onConfigure}
      actions={actions}
      connectionContent={connectionContent}
      routes={routes}
      statusContent={statusContent}
      renderManagement={renderManagement}
      flush={flush}
      {...layoutSlots}
      renderLogo={(catalogEntry) => (
        <CuratedLogo
          curatedKey={catalogEntry.key}
          logoUrl={catalogEntry.logoUrl}
          name={catalogEntry.name}
          size={40}
        />
      )}
    />
  );
}
