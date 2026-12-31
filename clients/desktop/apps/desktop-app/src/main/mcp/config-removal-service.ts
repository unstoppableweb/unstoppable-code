import type { McpRemovalLeafIdentity } from '@canopy/core-runtime/node/catalog/mcp-removal-evidence';
import type { CatalogMcpServerDeleteScopeFence } from '@canopy/protocol/canopy-core';
import type { McpConfigRepository, McpRemovalPlan } from './config-repository';
import {
  McpRemovalRefusedError,
  validateMcpRemovalId,
} from './config-removal-policy';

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

function sameSource(
  left: McpRemovalLeafIdentity | null,
  right: McpRemovalLeafIdentity | undefined,
): boolean {
  return (
    left !== null &&
    right !== undefined &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.birth === right.birth &&
    left.modified === right.modified &&
    left.size === right.size
  );
}

/** A credential the removal cleared. */
export interface McpClearedCredential {
  /** Stores it again unless a newer one took its place; rejects if it can't. */
  restore(this: void): Promise<void>;
  /** Settles it once the removal no longer needs to restore it. */
  discard(this: void): void;
}

/**
 * Ordinary removal in Electron main. Forced removal runs on core-daemon
 * (CAN-10223, `forced-removal.ts`); this service never writes evidence.
 */
export interface McpConfigRemovalServiceHost {
  repository: McpConfigRepository;
  /** Resolves with how to put the cleared credential back. */
  clearConfigCredentials(
    serverId: string,
    configId: string,
    validateCurrent?: () => Promise<void>,
  ): Promise<McpClearedCredential>;
  /** Publish only confirmed removal; must not perform account deletion or prune refs. */
  removed(serverId: string): Promise<void>;
}

export class McpOrdinaryRemovalError extends Error {
  /**
   * The server file is gone: in process the index update runs only after its
   * unlink resolved, so only that step's failure confirms it (CAN-7362). A
   * daemon delete confirms it before main's token clears (CAN-10242).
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
 * Failures that changed nothing, kept as thrown (CAN-10242): an in-process
 * refusal with every sign-in it cleared stored again (the W5 outage keeps its
 * shape), or a daemon delete that was never sent or served.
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

  /**
   * Reconcile only an already-absent target; never deletes a live server.
   * `admitted` (the route's admission) runs in the index write's disk turn.
   */
  reconcileAbsent(
    serverId: string,
    validateCurrent?: () => Promise<void>,
    admitted?: () => void,
  ): Promise<boolean> {
    validateMcpRemovalId(serverId);
    return this.host.repository.reconcileAbsent(
      serverId,
      () => this.host.removed(serverId).catch((): void => undefined),
      validateCurrent,
      admitted,
    );
  }

  /** Strict ordinary removal; no automatic escalation to evidence-preserving force. */
  remove(
    serverId: string,
    options: McpOrdinaryRemovalOptions = {},
  ): Promise<void> {
    return this.host.repository.withServerMutation(serverId, () =>
      this.removeHeld(serverId, options),
    );
  }

  /**
   * `remove` for a caller that already holds the server lease. `admitted`
   * (the route's admission) runs after the preflight turn, before anything is
   * recorded, and again up to the first publication, as `removeWithinLease`
   * runs it.
   */
  async removeHeld(
    serverId: string,
    options: McpOrdinaryRemovalOptions = {},
    admitted?: () => void,
  ): Promise<void> {
    const repository = this.host.repository;
    let plan: McpRemovalPlan;
    try {
      plan = await repository.prepareRemoval(serverId);
    } catch (error) {
      throw new McpOrdinaryRemovalError(
        'preflight',
        'none',
        error instanceof McpRemovalRefusedError
          ? error.code
          : 'preflight_unavailable',
      );
    }
    admitted?.();
    await options.validateCurrent?.();
    if (
      options.expectedSource !== undefined &&
      plan.source !== null &&
      !sameSource(plan.source, options.expectedSource)
    )
      throw new McpOrdinaryRemovalError('preflight', 'none', 'state_changed');
    if (options.recordRecovery) {
      if (plan.source === null)
        throw new McpOrdinaryRemovalError('preflight', 'none', 'state_changed');
      try {
        await options.recordRecovery(plan.source);
      } catch {
        throw new McpOrdinaryRemovalError(
          'preflight',
          'none',
          'recovery_unavailable',
        );
      }
    }
    await options.validateCurrent?.();
    await this.removeWithinLease(plan, options.validateCurrent, admitted);
  }

  /**
   * Retirement prepares before rewriting refs and calls this without
   * re-locking. `admitted` runs before the token clears and in the disk turn
   * up to the first publication (the unlink, or the index write when the
   * definition was already gone); its refusal is thrown as is, with nothing
   * removed and the credentials already cleared stored again. If one can't
   * be, the token clear's failure is thrown instead. After the first
   * publication the removal completes.
   */
  async removeWithinLease(
    plan: McpRemovalPlan,
    validateCurrent?: () => Promise<void>,
    admitted?: () => void,
  ): Promise<void> {
    const { serverId } = plan;
    await validateCurrent?.();
    try {
      admitted?.();
    } catch (error) {
      throw withNoEffects(error);
    }
    let refusal: { readonly error: unknown } | undefined;
    const admittedToUnlink =
      admitted &&
      ((): void => {
        try {
          admitted();
        } catch (error) {
          refusal = { error };
          throw error;
        }
      });
    const cleared = await Promise.allSettled(
      plan.configIds.map((configId) =>
        Promise.resolve().then(() =>
          this.host.clearConfigCredentials(serverId, configId, validateCurrent),
        ),
      ),
    );
    const taken = cleared.flatMap((entry) =>
      entry.status === 'fulfilled' ? [entry.value] : [],
    );
    try {
      if (taken.length < cleared.length)
        throw new McpOrdinaryRemovalError(
          'tokenClear',
          'unknown',
          'credentials_failed',
        );
      await validateCurrent?.();
      try {
        await this.host.repository.removePrepared(
          plan,
          async (phase, run) => {
            try {
              return await run();
            } catch {
              throw new McpOrdinaryRemovalError(
                phase,
                'unknown',
                'publication_failed',
              );
            }
          },
          validateCurrent,
          admittedToUnlink,
        );
      } catch (error) {
        // A refusal precedes the first publication, even one `observe` wrapped
        // as the index step's failure after an unlink that found nothing, so
        // the server stays installed and must keep its sign-ins.
        if (refusal) {
          const restored = await Promise.allSettled(
            taken.map((credential) => credential.restore()),
          );
          if (restored.every((entry) => entry.status === 'fulfilled'))
            throw withNoEffects(refusal.error);
          throw new McpOrdinaryRemovalError(
            'tokenClear',
            'unknown',
            'credentials_failed',
          );
        }
        if (error instanceof McpOrdinaryRemovalError) throw error;
        throw new McpOrdinaryRemovalError(
          'revalidation',
          'unknown',
          error instanceof McpRemovalRefusedError
            ? error.code
            : 'revalidation_failed',
        );
      }
    } finally {
      for (const credential of taken) credential.discard();
    }
    await this.host.removed(serverId).catch((): void => undefined);
  }
}
