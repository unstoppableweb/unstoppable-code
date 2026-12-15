import {
  CATALOG_GRANTS,
  type CanopyCallerDescriptor,
  type McpProxyState,
} from '@canopy/protocol/canopy-core';
import { getDesktopCanopyRuntime } from './desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-mcp-proxy',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [CATALOG_GRANTS.read, CATALOG_GRANTS.write],
};

export function getProxyStateThroughCore(): Promise<McpProxyState> {
  return getDesktopCanopyRuntime().query(
    'core.catalog.mcpServer.proxy.getState',
    {},
    { caller },
  );
}

export function applyProxyPortThroughCore(
  port: number,
): Promise<McpProxyState> {
  return getDesktopCanopyRuntime().instruction(
    'core.catalog.mcpServer.proxy.applyPort',
    { port },
    { caller },
  );
}
