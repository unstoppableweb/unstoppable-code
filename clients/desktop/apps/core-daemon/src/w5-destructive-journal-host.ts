import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
  defineRuntimeModule,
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
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';

export { WORKTREE_RECOVERY_JOURNAL_GRANTS as W5_DESTRUCTIVE_JOURNAL_GRANTS } from '@canopy/protocol/canopy-core';

/** The ops this module serves, each bound to the owner's lease. */
export const W5_DESTRUCTIVE_JOURNAL_OPERATIONS: readonly string[] = Object.keys(
  CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
);

/**
 * The destructive lifecycle journal's writer on core-daemon (CAN-9912
 * D3-3b-1). Electron main still runs the lifecycles and requests
 * quarantine, so the only caller is the proven desktop owner,
 * on its lease. Unreadable entries are restored from their verified backup
 * once, before the first owner write, so only an admitted daemon restores.
 */
export function createDaemonDestructiveJournalModule(options: {
  readonly dataRoot: string;
  readonly onRecovered?: (recovery: DestructiveJournalRecovery) => void;
  /** Test-only crash injection. */
  readonly crashPoint?: (point: DestructiveJournalCrashPoint) => unknown;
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
      queries: {},
      instructions: CORE_WORKTREE_RECOVERY_JOURNAL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.worktree.recovery.journal.write': async (params, context) => {
          // The host binds this operation to a lease; refused without one.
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
