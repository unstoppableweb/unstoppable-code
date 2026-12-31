import '../lib/chat-storage-host-ports';
import '../lib/local-git-host';
import { connectExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import { startArchiveIoWorker } from '@canopy/core-runtime/node/archive/io/archive-io-worker';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { FileHandle } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { sep } from 'node:path';

interface ArchiveIoE2eFileSyncConfig {
  workspaceRoot: string;
  observationPath: string;
}

interface ArchiveIoE2eFileSyncObservation {
  flushedFiles: number;
  rejectedReadOnlyFlushes: number;
  quarantineSharingViolations: number;
}

let archiveIoE2eFileSyncInstalled = false;

function installArchiveIoE2eFileSyncInstrumentation(): void {
  if (
    archiveIoE2eFileSyncInstalled ||
    typeof __CANOPY_E2E__ === 'undefined' ||
    !__CANOPY_E2E__
  ) {
    return;
  }
  const raw = process.env.CANOPY_E2E_ARCHIVE_FILE_SYNC_OBSERVATION;
  if (!raw) return;
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    typeof parsed.workspaceRoot !== 'string' ||
    typeof parsed.observationPath !== 'string'
  ) {
    throw new Error('Invalid archive I/O E2E file-sync configuration.');
  }
  archiveIoE2eFileSyncInstalled = true;
  const config: ArchiveIoE2eFileSyncConfig = {
    workspaceRoot: parsed.workspaceRoot,
    observationPath: parsed.observationPath,
  };
  const fs = process.getBuiltinModule('node:fs/promises');
  const syncFs = process.getBuiltinModule('node:fs');
  const originalOpen = fs.open;
  const originalRename = fs.rename;
  const observation: ArchiveIoE2eFileSyncObservation = {
    flushedFiles: 0,
    rejectedReadOnlyFlushes: 0,
    quarantineSharingViolations: 0,
  };
  const persist = (): void => {
    syncFs.writeFileSync(
      config.observationPath,
      JSON.stringify(observation),
      'utf8',
    );
  };
  persist();
  fs.rename = async (
    ...args: Parameters<typeof originalRename>
  ): Promise<void> => {
    if (
      String(args[1]).endsWith('.archive-quarantine') &&
      observation.quarantineSharingViolations === 0
    ) {
      observation.quarantineSharingViolations += 1;
      persist();
      throw Object.assign(
        new Error('Transient Windows quarantine sharing violation'),
        { code: 'EBUSY' },
      );
    }
    return originalRename(...args);
  };
  fs.open = async (
    ...args: Parameters<typeof originalOpen>
  ): Promise<FileHandle> => {
    const handle = await originalOpen(...args);
    if (String(args[0]).startsWith(config.workspaceRoot + sep)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async (): Promise<void> => {
        if ((await handle.stat()).isFile()) {
          if (args[1] === 'r') {
            observation.rejectedReadOnlyFlushes += 1;
            persist();
            throw Object.assign(
              new Error('EPERM: operation not permitted, fsync'),
              { code: 'EPERM', syscall: 'fsync' },
            );
          }
          observation.flushedFiles += 1;
          persist();
        }
        await sync();
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
}

const channel = connectExecutionHostChannel();
if (channel) {
  process.noAsar = true;
  installArchiveIoE2eFileSyncInstrumentation();
  startArchiveIoWorker(channel, (code) => channel.exit(code));
}
