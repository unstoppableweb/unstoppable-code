import assert from 'node:assert/strict';
import { it } from 'node:test';
import { STORAGE_OWNERSHIP } from '../../../../packages/core-runtime/src/storage/storage-ownership.generated.ts';
import {
  evaluateStorageWrite,
  STORAGE_WRITER_PRINCIPALS,
} from '../../../../packages/core-runtime/src/storage/writer-authority.ts';

const W5_ROWS = ['workspace_index', 'workspace_manifest', 'worktree_list'].map(
  (id) => ({
    id,
    transitionOwner: 'daemon',
    currentWriters: ['daemon', 'electron_main'],
    schemaVersion: 1,
    backupPolicy: 'required_before_flip',
    workPackage: 'W5',
    backupShape: 'namespace_backup',
  }),
);

it('only the daemon may write the workspace index, manifests and worktree lists', () => {
  assert.deepEqual(
    STORAGE_OWNERSHIP.filter(({ id }) => W5_ROWS.some((row) => row.id === id)),
    W5_ROWS,
  );
  for (const { id } of W5_ROWS)
    for (const writer of STORAGE_WRITER_PRINCIPALS)
      for (const platform of [undefined, 'darwin', 'linux', 'win32'])
        assert.deepEqual(
          evaluateStorageWrite(id, writer, STORAGE_OWNERSHIP, platform),
          writer === 'daemon'
            ? { allowed: true }
            : { allowed: false, reason: 'daemon_owned' },
          `${id} by ${writer} on ${platform}`,
        );
});
