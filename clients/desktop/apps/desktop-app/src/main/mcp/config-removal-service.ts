import type { McpRemovalLeafIdentity } from '@canopy/core-runtime/node/catalog/mcp-removal-evidence';
import type { CatalogMcpServerDeleteScopeFence } from '@canopy/protocol/canopy-core';
import type { McpConfigRepository } from './config-repository';
import { validateMcpRemovalId } from './config-removal-policy';

export interface McpOrdinaryRemovalOptions {
  validateCurrent?(this: void): Promise<void>;
  recordRecovery?(this: void, source: McpRemovalLeafIdentity): Promise<void>;
  expectedSource?: McpRemovalLeafIdentity;
  /**
   * The scope `validateCurrent` checks, for the daemon delete's commit
   * (CAN-10242). The route adds the core's context instance and account
   * epoch, read right before the send.
   */
  deleteScope?(this: void): McpDeleteScope;
}

/**
 * Main's part of a daemon delete's scope fence (CAN-10242): the account,
 * main's context revision and the requested scope, as just checked, and an
 * agent's calling project with its saved owner.
 */
export type McpDeleteScope = Pick<
  CatalogMcpServerDeleteScopeFence,
  'accountId' | 'revision' | 'context' | 'project'
>;

/**
 * Ordinary removal runs on core-daemon (CAN-10242 W2b); main keeps only the
 * read that confirms a removed server is gone. Forced removal runs there too
 * (CAN-10223, `forced-removal.ts`).
 */
export interface McpConfigRemovalServiceHost {
  repository: McpConfigRepository;
}

export class McpOrdinaryRemovalError extends Error {
  /**
   * The server file is gone: by default only an index-step failure confirms
   * it (CAN-7362). A daemon delete confirms it before main's token clears
   * (CAN-10242).
   */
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
    serverUnlinked: boolean = phase === 'indexUpdate',
  ) {
    super(
      effects === 'none'
        ? "Couldn't delete this MCP server safely, so nothing changed. Use repair to check it and remove it."
        : "Couldn't finish deleting this MCP server, and some steps may have run. Use repair to check it before you try again.",
    );
    this.name = 'McpOrdinaryRemovalError';
    this.serverUnlinked = serverUnlinked;
  }
}

/**
 * A daemon delete refused for its scope, by main before the send or by the
 * core's fence at its commit (CAN-10242): nothing changed, as with an
 * `McpOrdinaryRemovalError` whose effects are `none`. The route classifies
 * it `external.state_changed`.
 */
export class McpDeleteScopeChangedError extends Error {
  readonly effects = 'none';

  constructor() {
    super(
      'The account or workspace changed before the MCP server was deleted.',
    );
    this.name = 'McpDeleteScopeChangedError';
  }
}

/**
 * Failures that changed nothing, kept as thrown (CAN-10242): a daemon delete
 * that was never sent or served.
 */
const refusedWithNoEffects = new WeakSet<object>();

/** Marks `error` as a removal failure that changed nothing. */
export function withNoEffects(error: unknown): unknown {
  if (typeof error === 'object' && error !== null)
    refusedWithNoEffects.add(error);
  return error;
}

/**
 * True when a removal failed with nothing changed (CAN-10242): an
 * effects-free removal failure, a scope refusal, or a failure marked by
 * `withNoEffects`. A daemon uninstall then stores its sign-ins again, and its
 * caller drops a recovery receipt it just saved.
 */
export function removalChangedNothing(error: unknown): boolean {
  return (
    (error instanceof McpOrdinaryRemovalError && error.effects === 'none') ||
    error instanceof McpDeleteScopeChangedError ||
    (typeof error === 'object' &&
      error !== null &&
      refusedWithNoEffects.has(error))
  );
}

/** One authority. Interfaces must project this through the core catalog boundary. */
export class McpConfigRemovalService {
  constructor(private readonly host: McpConfigRemovalServiceHost) {}

  /** Confirms ordinary removal under the same lease used by server writers. */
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
