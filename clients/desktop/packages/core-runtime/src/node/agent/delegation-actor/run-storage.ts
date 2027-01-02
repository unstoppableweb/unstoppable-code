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
    private readonly rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  ) {
    super(directory, options);
  }

  override async commit(
    ...args: Parameters<FileDelegationStorage['commit']>
  ): Promise<void> {
    this.assertWritable();
    return super.commit(...args);
  }

  override async prepareDirectory({ create = true } = {}): Promise<boolean> {
    if (create) this.assertWritable();
    return super.prepareDirectory({ create });
  }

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
