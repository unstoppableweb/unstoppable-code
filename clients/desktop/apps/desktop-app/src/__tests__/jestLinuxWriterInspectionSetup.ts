import type * as Fs from 'node:fs';
import type * as Inspection from '../main/lib/linux-writer-inspection';
import type * as ProcessCleanup from '../main/lib/worktree-process-cleanup';

jest.mock('../main/lib/worktree-process-cleanup', () => {
  const cleanup = jest.requireActual<typeof ProcessCleanup>(
    '../main/lib/worktree-process-cleanup',
  );
  const { inspectLinuxWritersSync } = jest.requireActual<typeof Inspection>(
    '../main/lib/linux-writer-inspection',
  );
  const fs = jest.requireActual<typeof Fs>('node:fs');
  cleanup.__setLinuxWriterInspectorForTests((input) =>
    Promise.resolve(
      inspectLinuxWritersSync(input, {
        readFile: (path) => fs.readFileSync(path, 'utf8'),
        readlink: (path) => fs.readlinkSync(path),
        readdir: (path) => fs.readdirSync(path),
      }),
    ),
  );
  return cleanup;
});
