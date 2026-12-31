import type { McpRemovalLeafIdentity } from '@canopy/core-runtime/node/catalog/mcp-removal-evidence';
import type { CatalogMcpServerDeleteScopeFence } from '@canopy/protocol/canopy-core';
import type { McpConfigRepository } from './config-repository';
import { validateMcpRemovalId } from './config-removal-policy';

export interface McpOrdinaryRemovalOptions {
  validateCurrent?(this: void): Promise<void>;
  recordRecovery?(this: void, source: McpRemovalLeafIdentity): Promise<void>;
  expectedSource?: McpRemovalLeafIdentity;
  deleteScope?(this: void): McpDeleteScope;
}

export type McpDeleteScope = Pick<
  CatalogMcpServerDeleteScopeFence,
  'accountId' | 'revision' | 'context' | 'project'
>;

export interface McpConfigRemovalServiceHost {
  repository: McpConfigRepository;
}

export class McpOrdinaryRemovalError extends Error {
  readonly serverUnlinked: boolean;

  constructor(
    readonly phase:
      | 'preflight'
      | 'revalidation'
      | 'tokenClear'
      | 'serverUnlink'
      | 'indexUpdate',
    readonly effects: 'none' | 'unknown',
    readonly code: string,
  ) {
    super(
      effects === 'none'
        ? "Couldn't delete this MCP server safely, so nothing changed. Use repair to check it and remove it."
        : "Couldn't finish deleting this MCP server, and some steps may have run. Use repair to check it before you try again.",
    );
    this.name = 'McpOrdinaryRemovalError';
    this.serverUnlinked = phase === 'indexUpdate';
  }
}

export class McpDeleteScopeChangedError extends Error {
  readonly effects = 'none';

  constructor() {
    super(
      'The account or workspace changed before the MCP server was deleted.',
    );
    this.name = 'McpDeleteScopeChangedError';
  }
}

const refusedWithNoEffects = new WeakSet<object>();

export function withNoEffects(error: unknown): unknown {
  if (typeof error === 'object' && error !== null)
    refusedWithNoEffects.add(error);
  return error;
}

export function removalChangedNothing(error: unknown): boolean {
  return (
    (error instanceof McpOrdinaryRemovalError && error.effects === 'none') ||
    error instanceof McpDeleteScopeChangedError ||
    (typeof error === 'object' &&
      error !== null &&
      refusedWithNoEffects.has(error))
  );
}

export class McpConfigRemovalService {
  constructor(private readonly host: McpConfigRemovalServiceHost) {}

  confirmAbsent(serverId: string): Promise<boolean> {
    validateMcpRemovalId(serverId);
    const repository = this.host.repository;
    return repository.withServerMutation(
      serverId,
      async () =>
        (await repository.readServerForMutation(serverId)) === undefined,
    );
  }
}
