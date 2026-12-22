import {
  CATALOG_GRANTS,
  ORGANIZATION_LAYER_PEER_GRANT,
  OrganizationReceiptsSchema,
  type OrganizationSetupRead,
} from '@canopy/protocol/canopy-core';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { ConnectorScope } from '@canopy/desktop-shared/lib/connector-scope';
import type {
  AllowedOrganizationItems,
  OrganizationCapabilityScope,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import type { OrganizationCapabilityCache } from '../organization-capabilities/service';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  IN_PROCESS,
  onDaemonSession,
  daemonUnavailableError,
  selectDaemonMcpCuratedPeer,
  WRITE_GRANTS,
} from './daemon-mcp-curated-route';
import { peekCanopyCloudAccountId } from './canopy-cloud-account-store';

async function onPeer<T>(
  send: (client: ElectronDaemonClient) => Promise<T>,
  write = false,
): Promise<T> {
  if (!selectDaemonMcpCuratedPeer()) throw daemonUnavailableError();
  const answer = await onDaemonSession(send, [
    ...(write ? WRITE_GRANTS : [CATALOG_GRANTS.read]),
    ORGANIZATION_LAYER_PEER_GRANT,
  ]);
  if (answer === IN_PROCESS) throw daemonUnavailableError();
  return answer;
}

export function readConnectorScopeInDaemon(
  workspaceId: string,
): Promise<ConnectorScope> {
  return onPeer((session) =>
    session.query('core.catalog.connectorScope.get', { workspaceId }),
  );
}

export function fetchOrganizationSetupInDaemon(
  scope: OrganizationCapabilityScope,
  expectedCloudAccountId: string,
): Promise<OrganizationSetupRead> {
  return onPeer((session) =>
    session.query(
      'core.catalog.organizationLayer.fetch',
      { ...scope },
      { metadata: { expectedCloudAccountId } },
    ),
  );
}

export async function readOrganizationReceiptsInDaemon(forWorkspace?: {
  workspaceId: string;
  scope: ConnectorScope;
  accountId: string;
}): Promise<OrganizationCapabilityCache> {
  const { revision, receipts } = await onPeer((session) =>
    session.query(
      'core.catalog.organizationLayer.receipts',
      forWorkspace
        ? {
            forWorkspace: {
              workspaceId: forWorkspace.workspaceId,
              scope: forWorkspace.scope,
            },
          }
        : {},
      forWorkspace
        ? { metadata: { expectedCloudAccountId: forWorkspace.accountId } }
        : {},
    ),
  );
  return {
    revision,
    snapshots: receipts.snapshots,
    pendingAgentRemovals: receipts.pendingAgentRemovals ?? [],
  };
}

export async function publishOrganizationReceiptsInDaemon(
  cache: OrganizationCapabilityCache,
): Promise<string> {
  const { revision, snapshots, pendingAgentRemovals } = cache;
  const receipts = OrganizationReceiptsSchema.parse({
    version: 1,
    snapshots,
    ...(pendingAgentRemovals.length > 0 && { pendingAgentRemovals }),
  });
  const next = await onPeer(
    (session) =>
      session.instruction('core.catalog.organizationLayer.publish', {
        revision,
        receipts,
      }),
    true,
  );
  return next.revision;
}

export async function readInstalledOverlayInDaemon(
  workspaceId: string,
  scope: ConnectorScope,
  global: ChatTabPluginSelections,
): Promise<{
  selections: ChatTabPluginSelections;
  allowed?: AllowedOrganizationItems;
} | null> {
  const expectedCloudAccountId = peekCanopyCloudAccountId();
  const result = await onPeer((session) =>
    session.query(
      'core.catalog.organizationLayer.overlay',
      { workspaceId, scope, global },
      expectedCloudAccountId ? { metadata: { expectedCloudAccountId } } : {},
    ),
  );
  return expectedCloudAccountId === peekCanopyCloudAccountId() ? result : null;
}
