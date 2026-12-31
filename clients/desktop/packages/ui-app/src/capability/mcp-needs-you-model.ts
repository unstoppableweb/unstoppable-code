import type { RecommendedConnectorScopeEntry } from '@canopy/protocol/canopy-core';

export interface McpNeedsYouAccount {
  readonly connectionId: string;
  readonly serverKey: string;
  readonly configId: string;
  readonly name: string;
  readonly label: string | null;
  readonly state:
    | 'expired'
    | 'unusable'
    | 'disabled'
    | 'unavailable'
    | 'connected';
  readonly isDefault: boolean;
  readonly signingIn?: boolean;
}

export type ProjectSelection = boolean | 'unknown' | null;

export type McpNeedsYouAccounts =
  | readonly McpNeedsYouAccount[]
  | 'unknown'
  | null;

export function recommendedScopeKey(
  scope: RecommendedConnectorScopeEntry,
): string {
  return scope.kind === 'project'
    ? `project:${scope.projectId}`
    : `organization:${scope.organizationId}`;
}
