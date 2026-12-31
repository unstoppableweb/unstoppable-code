/**
 * CAN-9909 S4 D: delegation record storage that checks the `delegation_records`
 * ownership row before every write, so exactly one principal writes a scope's
 * records. Electron main writes as `electron_main` while the row is legacy;
 * the core daemon writes as `daemon` only once the row names it. A refused
 * write throws `StorageWriteRefusedError` before any directory is made or any
 * file renamed. Reads that never create storage are not checked. The row
 * covers a scope's `delegation/runs` directory and its record files, not the
 * lifetime baseline beside it.
 *
 * The compiled row is legacy with Electron main its only current writer
 * (B4-0), so Electron main writes and the daemon is refused
 * (`unlisted_writer`). It must not list the daemon while it is legacy:
 * `evaluateDaemonStorageWrite` would then admit a second writer, so this
 * guard decides with `evaluateStorageWrite`. Without a row (injected tables),
 * Electron main keeps writing and the daemon is refused, as chat storage's
 * guard does (`assertChatStorageWriteAllowed`).
 */
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
} from '../../../storage';
import { FileDelegationStorage } from '../../chat/delegation/storage';

export type DelegationRecordsWriter = 'daemon' | 'electron_main';

type FileDelegationStorageOptions = ConstructorParameters<
  typeof FileDelegationStorage
>[1];

export class GuardedDelegationStorage extends FileDelegationStorage {
  constructor(
    directory: string,
    private readonly writer: DelegationRecordsWriter,
    options: FileDelegationStorageOptions = {},
    /** The ownership rows to decide by; tests inject them. */
    private readonly rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  ) {
    super(directory, options);
  }

  /** Commits, and so `commitWithOutcome`, refuse before preparing the directory. */
  override async commit(
    ...args: Parameters<FileDelegationStorage['commit']>
  ): Promise<void> {
    this.assertWritable();
    return super.commit(...args);
  }

  /** Creating the directory (also `load()`'s) is a write; validating it is not. */
  override async prepareDirectory({ create = true } = {}): Promise<boolean> {
    if (create) this.assertWritable();
    return super.prepareDirectory({ create });
  }

  /** Throws `StorageWriteRefusedError` unless this principal may write records. */
  assertWritable(): void {
    const decision = evaluateStorageWrite(
      'delegation_records',
      this.writer,
      this.rows,
    );
    if (
      decision.allowed ||
      (decision.reason === 'unknown_namespace' &&
        this.writer === 'electron_main')
    )
      return;
    throw new StorageWriteRefusedError(
      'delegation_records',
      this.writer,
      decision.reason,
    );
  }
}
