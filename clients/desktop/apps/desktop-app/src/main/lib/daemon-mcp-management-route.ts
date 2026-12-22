import {
  McpServerAccountStartSchema,
  McpServerAccountUpdateSchema,
  type McpServerAccountStartResult,
  type McpServerAccountUpdateResult,
  type McpScopeExclusion,
  type McpScopeExclusionResult,
  type McpServerScopeRead,
  type McpServerScopeResult,
} from '@canopy/protocol/canopy-core';
import { AccountMcpConnectionError } from '@canopy/execution-engine/types/mcp-servers';

function unavailable(): Promise<never> {
  return Promise.reject(new Error('Account MCP connections are unavailable.'));
}

function refused({
  code,
  header,
  ...details
}: Extract<McpServerAccountUpdateResult, { error: unknown }>['error']): never {
  throw new AccountMcpConnectionError(code, header, details);
}

export async function startAccountInDaemon(
  body: unknown,
  expected: string,
): Promise<Exclude<McpServerAccountStartResult, { error: unknown }>> {
  const request = McpServerAccountStartSchema.parse(body);
  const { mainRouteWrite } = await import('./daemon-mcp-account-route');
  const answer = await mainRouteWrite<McpServerAccountStartResult>(
    'core.catalog.mcpServer.account.start',
    (session, _meta, options) => {
      if (_meta.expectedCloudAccountId !== expected)
        return Promise.resolve({ error: { code: 'account-changed' } });
      return session.instruction(
        'core.catalog.mcpServer.account.start',
        { ...request, _meta },
        options,
      );
    },
    unavailable,
  );
  return 'error' in answer ? refused(answer.error) : answer;
}

export async function updateAccountInDaemon(
  id: string,
  change: unknown,
  expected: string,
  beforeSend?: () => Promise<void>,
): Promise<Exclude<McpServerAccountUpdateResult, { error: unknown }>> {
  const request = McpServerAccountUpdateSchema.parse({ id, change });
  const { mainRouteWrite } = await import('./daemon-mcp-account-route');
  const answer = await mainRouteWrite<McpServerAccountUpdateResult>(
    'core.catalog.mcpServer.account.update',
    (session, _meta, options) => {
      if (_meta.expectedCloudAccountId !== expected)
        return Promise.resolve({ error: { code: 'account-changed' } });
      return session.instruction(
        'core.catalog.mcpServer.account.update',
        { ...request, _meta },
        options,
      );
    },
    unavailable,
    { beforeSend },
  );
  return 'error' in answer ? refused(answer.error) : answer;
}

export async function readScopeProjectsInDaemon(
  params: McpServerScopeRead,
  expected: string,
): Promise<McpServerScopeResult> {
  const { mainRouteRead } = await import('./daemon-mcp-account-route');
  return mainRouteRead<McpServerScopeResult>(
    'core.catalog.mcpServer.scopeProjects.read',
    (session, _meta, options) => {
      if (_meta.expectedCloudAccountId !== expected)
        throw new AccountMcpConnectionError('account-changed');
      return session.query(
        'core.catalog.mcpServer.scopeProjects.read',
        { ...params, _meta },
        options,
      );
    },
    unavailable,
  );
}

export async function prepareScopeExclusionsInDaemon(
  params: McpScopeExclusion,
  expected: string,
): Promise<McpScopeExclusionResult> {
  const { mainRouteRead } = await import('./daemon-mcp-account-route');
  return mainRouteRead<McpScopeExclusionResult>(
    'core.catalog.mcpServer.scopeProjects.exclusions',
    (session, _meta, options) => {
      if (_meta.expectedCloudAccountId !== expected)
        throw new AccountMcpConnectionError('account-changed');
      return session.query(
        'core.catalog.mcpServer.scopeProjects.exclusions',
        { ...params, _meta },
        options,
      );
    },
    unavailable,
  );
}
