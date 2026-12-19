import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  createDestructiveJournalStore,
  DestructiveJournalRefusedError,
  type DestructiveJournalCrashPoint,
  type DestructiveJournalRecovery,
} from '@canopy/core-runtime/node/w5/destructive-journal-store';
import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_RECOVERY_JOURNAL_QUERY_DEFINITIONS,
  WORKTREE_RECOVERY_JOURNAL_GRANTS,
} from '@canopy/protocol/canopy-core';

export { WORKTREE_RECOVERY_JOURNAL_GRANTS as W5_DESTRUCTIVE_JOURNAL_GRANTS } from '@canopy/protocol/canopy-core';

/** The write instructions this module serves, for the peer worktree allow-list. */
export const W5_DESTRUCTIVE_JOURNAL_WRITE_OPERATIONS: readonly string[] =
  Object.keys(CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS);

/**
 * All ops this module serves, each bound to a lease: the read query to the
 * launching desktop's proven leased peer, the write instruction to the owner.
 */
export const W5_DESTRUCTIVE_JOURNAL_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_WORKTREE_RECOVERY_JOURNAL_QUERY_DEFINITIONS),
  ...W5_DESTRUCTIVE_JOURNAL_WRITE_OPERATIONS,
];

function assertDesktopPeerReadCaller(context: CanopyHandlerContext): void {
  // Bound to a live lease on the launching desktop's proven peer connection.
  if (!context.lease)
    throw new CanopyOperationError({
      kind: 'not_found',
      message:
        'This operation requires a live client lease on this connection.',
      retry: { kind: 'never' },
    });
  if (
    context.caller.principalId !== CANOPY_DAEMON_LEASED_PRINCIPAL_ID ||
    context.caller.interfaceKind !== 'desktop' ||
    !context.caller.grants.includes(WORKTREE_RECOVERY_JOURNAL_GRANTS.read)
  )
    throw canopyPermissionDeniedError();
}

function assertOwnerLeaseCaller(context: CanopyHandlerContext): void {
  // The host binds these operations to a lease; refused without one.
  if (!context.lease)
    throw new CanopyOperationError({
      kind: 'not_found',
      message:
        'This operation requires a live client lease on this connection.',
      retry: { kind: 'never' },
    });
  if (
    context.caller.principalId !== CANOPY_DAEMON_OWNER_PRINCIPAL_ID ||
    context.caller.interfaceKind !== 'desktop'
  )
    throw canopyPermissionDeniedError();
}

/** Upper bound on a single daemon inspection scan (ms). */
export const DESTRUCTIVE_JOURNAL_MAX_INSPECT_MS = 25_000;
/** Drain headroom reserved before the wire `deadlineAt` so the daemon settles and replies before the client's local deadline abandons. */
const DESTRUCTIVE_JOURNAL_DRAIN_MARGIN_MS = 5_000;

function resolveInspectBudgetMs(deadlineAt: string | undefined): number {
  if (deadlineAt === undefined) return DESTRUCTIVE_JOURNAL_MAX_INSPECT_MS;
  const parsed = Date.parse(deadlineAt);
  if (!Number.isFinite(parsed)) return DESTRUCTIVE_JOURNAL_MAX_INSPECT_MS;
  const remainingMs = parsed - Date.now();
  if (remainingMs <= 0) return remainingMs;
  const drainMarginMs = Math.min(
    DESTRUCTIVE_JOURNAL_DRAIN_MARGIN_MS,
    Math.floor(remainingMs / 2),
  );
  return Math.min(
    Math.max(1, remainingMs - drainMarginMs),
    DESTRUCTIVE_JOURNAL_MAX_INSPECT_MS,
  );
}

/**
 * The destructive lifecycle journal's store module on core-daemon (CAN-9912
 * D3-3b-1 / inspect). Writes remain owner-only on the owner's lease; reads run
 * for the launching desktop's proven peer on a live lease. Unreadable entries
 * are restored from their verified backup once, before the first owner write,
 * serialized through the store's exclusive barrier.
 */
export function createDaemonDestructiveJournalModule(options: {
  readonly dataRoot: string;
  readonly onRecovered?: (recovery: DestructiveJournalRecovery) => void;
  /** Test-only crash injection. */
  readonly crashPoint?: (point: DestructiveJournalCrashPoint) => unknown;
  /** Test-only override for the bounded entry-read cap. */
  readonly maxReadBytes?: number;
}): RuntimeModule {
  const store = createDestructiveJournalStore({
    warn: (message, context): void => {
      const fields = ['name', 'renamed', 'restored', 'code', 'spareName'];
      const entry = { level: 'warn', message, context };
      const keys = [...Object.keys(entry), ...fields];
      process.stderr.write(JSON.stringify(entry, keys) + '\n');
    },
    windows: hostOperatingSystem() === 'win32',
    flushDirectory: (path) => flushDirectory(path),
    rename: renameWithRetry,
    ...options,
  });
  let recovered: Promise<void> | undefined;
  const recover = (): Promise<void> =>
    (recovered ??= store.recover().then(
      (recovery) => options.onRecovered?.(recovery),
      (error: unknown) => {
        // Never write past a recovery that did not run; the next write retries.
        recovered = undefined;
        throw error;
      },
    ));
  return defineRuntimeModule({
    name: 'core.worktree.recovery.journal',
    plane: 'core',
    definitions: {
      queries: CORE_WORKTREE_RECOVERY_JOURNAL_QUERY_DEFINITIONS,
      instructions: CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.worktree.recovery.journal.read': async (_params, context) => {
          assertDesktopPeerReadCaller(context);
          if (context.signal.aborted) {
            throw new CanopyOperationError({
              kind: 'cancelled',
              message:
                'The worktree recovery journal inspection was cancelled.',
              retry: { kind: 'never' },
            });
          }
          const budgetMs = resolveInspectBudgetMs(context.metadata.deadlineAt);
          if (budgetMs <= 0) {
            throw new CanopyOperationError({
              kind: 'deadline_exceeded',
              message: 'The worktree recovery journal inspection timed out.',
              retry: { kind: 'same_request' },
            });
          }
          const controller = new AbortController();
          let abortKind: 'cancelled' | 'deadline_exceeded' | undefined;
          const onContextAbort = (): void => {
            if (abortKind !== undefined) return;
            abortKind = 'cancelled';
            controller.abort(
              new Error(
                'The worktree recovery journal inspection was cancelled.',
              ),
            );
          };
          context.signal.addEventListener('abort', onContextAbort, {
            once: true,
          });
          const timer = setTimeout(() => {
            if (abortKind !== undefined) return;
            abortKind = 'deadline_exceeded';
            controller.abort(
              new Error('The worktree recovery journal inspection timed out.'),
            );
          }, budgetMs);
          timer.unref?.();
          try {
            return await store.inspect(controller.signal);
          } catch {
            if (abortKind === 'deadline_exceeded') {
              throw new CanopyOperationError({
                kind: 'deadline_exceeded',
                message: 'The worktree recovery journal inspection timed out.',
                retry: { kind: 'same_request' },
              });
            }
            if (abortKind === 'cancelled' || context.signal.aborted) {
              throw new CanopyOperationError({
                kind: 'cancelled',
                message:
                  'The worktree recovery journal inspection was cancelled.',
                retry: { kind: 'never' },
              });
            }
            // Fixed text: raw filesystem errors name runtime paths.
            throw new CanopyOperationError({
              kind: 'internal',
              message: 'The worktree recovery journal could not be inspected.',
              retry: { kind: 'never' },
            });
          } finally {
            clearTimeout(timer);
            context.signal.removeEventListener('abort', onContextAbort);
          }
        },
      },
      instructions: {
        'core.worktree.recovery.journal.write': async (params, context) => {
          assertOwnerLeaseCaller(context);
          try {
            await recover();
            return await store.write(params);
          } catch (error) {
            // Fixed text: raw filesystem errors name runtime paths.
            if (!(error instanceof DestructiveJournalRefusedError))
              throw new CanopyOperationError({
                kind: 'internal',
                message: 'The journal entry could not be written.',
                retry: { kind: 'never' },
              });
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code:
                error.code === 'journal-conflict'
                  ? 'core.worktree.recovery.journal.conflict'
                  : 'core.worktree.recovery.journal.invalid',
              message: error.message,
              retry: { kind: 'never' },
            });
          }
        },
      },
      streams: {},
    },
  });
}
