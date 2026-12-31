export interface CoreItemStoreWorktreeScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
}

export type CoreItemStorePurgeTarget =
  | ({ readonly scope: 'worktree' } & CoreItemStoreWorktreeScope)
  | {
      readonly scope: 'workspace';
      readonly workspaceId: string;
      readonly stage: 'items';
    }
  | {
      readonly scope: 'workspace';
      readonly workspaceId: string;
      readonly stage: 'folder';
      readonly worktreeIds: readonly string[];
    };

export interface CoreItemStoreHostPurge {
  readonly target: CoreItemStorePurgeTarget;
  readonly keepStores: readonly string[];
}

export type CoreItemStoreRelocationSource =
  | ({ readonly kind: 'worktree' } & CoreItemStoreWorktreeScope)
  | {
      readonly kind: 'archived-container';
      readonly workspaceId: string;
      readonly containerId: string;
    };

export interface CoreItemStoreRelocationDestination extends CoreItemStoreWorktreeScope {
  readonly repoId?: string;
}

export interface CoreItemStoreRelocationScope {
  readonly mode: 'move' | 'copy';
  readonly source: CoreItemStoreRelocationSource;
  readonly destinations: readonly CoreItemStoreRelocationDestination[];
}

export interface CoreItemStoreRelocateRequest<
  Plan,
> extends CoreItemStoreRelocationScope {
  readonly plan: Plan;
}

export interface CoreItemStoreRelocationDestinationRevertResult {
  readonly preserved: boolean;
}

export interface CoreItemStoreRelocation {
  commit(): Promise<void>;
  revert(): Promise<void>;
  markKept?(options: { readonly retainRecovery: boolean }): Promise<void>;
  revertDestination(
    destination: CoreItemStoreRelocationDestination,
  ): Promise<CoreItemStoreRelocationDestinationRevertResult | void>;
}

export const CORE_ITEM_STORE_SOURCE_UNCHANGED: CoreItemStoreRelocation =
  Object.freeze({
    commit: (): Promise<void> => Promise.resolve(),
    revert: (): Promise<void> => Promise.resolve(),
    revertDestination:
      (): Promise<CoreItemStoreRelocationDestinationRevertResult> =>
        Promise.resolve({ preserved: false }),
  });

export interface CoreItemStore<Plan> {
  purge(target: CoreItemStorePurgeTarget): Promise<void>;
  relocate(
    request: CoreItemStoreRelocateRequest<Plan>,
  ): Promise<CoreItemStoreRelocation>;
}

export interface CoreItemStoreHost<Plan> {
  purge(purge: CoreItemStoreHostPurge): Promise<void>;
  relocate(
    request: CoreItemStoreRelocateRequest<Plan>,
  ): Promise<CoreItemStoreRelocation>;
}

export interface CoreItemStoreParticipant {
  readonly store: string;
  purge(target: CoreItemStorePurgeTarget): Promise<void>;
  relocate?(
    scope: CoreItemStoreRelocationScope,
  ): Promise<CoreItemStoreRelocation>;
}

export class CoreItemStoreErrors extends Error {
  readonly errors: readonly unknown[];
  constructor(errors: readonly unknown[], message: string) {
    super(message);
    this.name = 'CoreItemStoreErrors';
    this.errors = errors;
  }
}

export class CoreItemStoreRelocationRollbackError extends CoreItemStoreErrors {
  constructor(errors: readonly unknown[]) {
    super(errors, 'Item store relocation failed and could not be taken back');
    this.name = 'CoreItemStoreRelocationRollbackError';
  }
}

async function runEvery(
  steps: readonly (() => Promise<void>)[],
  message: string,
): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new CoreItemStoreErrors(errors, message);
}

function composeRelocations(
  host: CoreItemStoreRelocation,
  participants: readonly CoreItemStoreRelocation[],
): CoreItemStoreRelocation {
  const reverted = [host, ...[...participants].reverse()];
  return {
    commit: () =>
      runEvery(
        [host, ...participants].map((relocation) => () => relocation.commit()),
        'Item store relocation commit failed',
      ),
    revert: () =>
      runEvery(
        reverted.map((relocation) => () => relocation.revert()),
        'Item store relocation revert failed',
      ),
    markKept: (options) =>
      runEvery(
        [host, ...participants].map(
          (relocation) => () =>
            relocation.markKept?.(options) ?? Promise.resolve(),
        ),
        'Item store relocation keep failed',
      ),
    revertDestination: async (destination) => {
      const errors: unknown[] = [];
      let preserved = false;
      for (const relocation of reverted) {
        try {
          const outcome = await relocation.revertDestination(destination);
          if (outcome?.preserved === true) preserved = true;
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw new CoreItemStoreErrors(
          errors,
          'Item store relocation revert failed',
        );
      return { preserved };
    },
  };
}

export function composeCoreItemStore<Plan>(
  host: CoreItemStoreHost<Plan>,
  participants: readonly CoreItemStoreParticipant[],
): CoreItemStore<Plan> {
  const keepStores = participants.map((participant) => participant.store);
  return {
    purge: async (target) => {
      for (const participant of participants) await participant.purge(target);
      await host.purge({ target, keepStores });
    },
    relocate: async (request) => {
      const relocated: CoreItemStoreRelocation[] = [];
      const scope: CoreItemStoreRelocationScope = {
        mode: request.mode,
        source: request.source,
        destinations: request.destinations,
      };
      try {
        for (const participant of participants)
          if (participant.relocate)
            relocated.push(await participant.relocate(scope));
        const hostRelocation = await host.relocate(request);
        return relocated.length === 0
          ? hostRelocation
          : composeRelocations(hostRelocation, relocated);
      } catch (error) {
        const rollbackErrors: unknown[] = [];
        for (const relocation of [...relocated].reverse())
          await relocation.revert().catch((rollbackError: unknown) => {
            rollbackErrors.push(rollbackError);
          });
        if (rollbackErrors.length > 0)
          throw new CoreItemStoreRelocationRollbackError([
            error,
            ...rollbackErrors,
          ]);
        throw error;
      }
    },
  };
}
