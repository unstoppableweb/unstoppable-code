import type { AuthDependencyFailure } from './types';
import { toAuthDiagnosticDetail } from './auth-diagnostic-detail';

export interface McpAuthFailureInput {
  serverId: string;
  configId: string;
  displayName: string;
  statusCode: number;
  diagnostic: string;
}

export function classifyMcpAuthFailure(
  input: McpAuthFailureInput,
): AuthDependencyFailure | null {
  const { serverId, configId, displayName, statusCode } = input;
  const detail = toAuthDiagnosticDetail(input.diagnostic);
  const dependencyId = `${serverId}:${configId}`;

  if (statusCode === 401) {
    return {
      dependencyClass: 'mcp',
      dependencyId,
      displayName,
      failureClass: 'expired',
      recovery: { kind: 'mcp_oauth', serverId, configId },
      detail,
    };
  }

  if (statusCode === 403) {
    return {
      dependencyClass: 'mcp',
      dependencyId,
      displayName,
      failureClass: 'insufficient_scope',
      recovery: { kind: 'none' },
      detail,
    };
  }

  return null;
}
