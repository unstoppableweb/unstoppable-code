import {
  getMcpHttpProxyService,
  type McpHttpProxyService,
} from '../mcp/http-proxy-service';

export type DesktopIntegrationServer = McpHttpProxyService;

export function getDesktopIntegrationServer(): DesktopIntegrationServer {
  return getMcpHttpProxyService();
}
