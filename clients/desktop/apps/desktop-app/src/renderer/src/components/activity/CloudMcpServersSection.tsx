import type { JSX } from 'react';
import { accountMcpSettingsPath } from '@canopy/protocol/marketplace';
import { McpServersSectionBody } from '@canopy/ui-app';
import { RefreshButton } from '@canopy/ui-shared/components';
import { McpServerIcon } from '@canopy/ui-shared/icons';
import {
  PanelSection,
  useActivitySectionChrome,
} from '@/components/shared/panel-section';
import { BrandLogo } from '@/components/BrandLogo';
import { brandText } from '@/lib/brand';
import { useEarlyAccessTitle } from '@/lib/earlyAccessTitles';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';
import {
  useCloudMcpServersHeaderChrome,
  type CloudMcpServersModel,
} from './cloud-mcp-servers-model';

export function CloudMcpServersSectionBody({
  model,
}: {
  readonly model: CloudMcpServersModel;
}): JSX.Element {
  const title = useEarlyAccessTitle('MCP Servers');
  const chrome = useCloudMcpServersHeaderChrome(model);
  const sectionChrome = useActivitySectionChrome();
  return (
    <PanelSection
      icon={<McpServerIcon size="sm" />}
      title={title}
      hasExpandableContent={model.servers.length > 0 || model.error !== null}
      subtitle={chrome.subtitle}
      headerAction={
        sectionChrome === 'body-only' ? undefined : (
          <RefreshButton
            onClick={(): void => {
              void model.refresh();
            }}
            busy={model.loading}
            ariaLabel="Refresh MCP servers"
            dataTestId="mcp-servers-card-refresh"
          />
        )
      }
      collapsedIconColor={chrome.collapsedIconColor}
    >
      <McpServersSectionBody
        servers={model.servers}
        warnings={[]}
        loading={model.loading}
        error={model.error}
        connectingKey={null}
        showProxyToggle={false}
        brandAppName={brandText.appName}
        proxyLogo={<BrandLogo width={14} height={14} />}
        onConnect={(server): void => {
          const item = model.servers.find(
            (candidate) => candidate.key === server.key,
          );
          if (item)
            openAuthenticatedCloudPage(
              accountMcpSettingsPath(item.serverId, item.configId),
            );
        }}
      />
    </PanelSection>
  );
}
