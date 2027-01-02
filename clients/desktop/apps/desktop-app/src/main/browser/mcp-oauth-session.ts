import { session } from 'electron';

export const MCP_OAUTH_BROWSER_PARTITION = 'mcp-oauth';

export async function clearMcpOAuthBrowserSession(): Promise<void> {
  await session.fromPartition(MCP_OAUTH_BROWSER_PARTITION).clearStorageData();
}
