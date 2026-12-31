import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  STORAGE_OWNERSHIP,
  StorageOutcomeUnknownError,
  assertAdmittedWriter,
  type StorageHostPlatform,
  type StorageOwnershipRow,
  type StorageWriterPrincipal,
} from '../../../storage';

export interface DurableInstallClaim {
  readonly namespace:
    | 'pipeline_definitions'
    | 'pipeline_local_metadata'
    | 'pipeline_data'
    | 'pipeline_install_intents'
    | 'terminal_record';
  readonly writer: StorageWriterPrincipal;
  readonly module: string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly platform?: StorageHostPlatform;
}

const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80] as const;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function errorCode(error: unknown): string {
  return error !== null && typeof error === 'object'
    ? String(Reflect.get(error, 'code'))
    : '';
}

export function renameWithRetry(source: string, target: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(source, target);
      return;
    } catch (error) {
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(error))
      )
        throw error;
      sleepSync(delay);
    }
  }
}

export function createDurableAtomicInstall(
  flushDirectorySync: (directory: string) => void,
): (
  filePath: string,
  data: string | Uint8Array,
  claim: DurableInstallClaim,
  mode?: number,
) => void {
  return (filePath, data, claim, mode): void => {
    assertAdmittedWriter(
      claim.namespace,
      claim.writer,
      claim.module,
      claim.ownership ?? STORAGE_OWNERSHIP,
      claim.platform,
    );
    const tempPath = join(
      dirname(filePath),
      `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    let installed = false;
    try {
      const fd = openSync(tempPath, 'wx', mode);
      try {
        writeFileSync(
          fd,
          data,
          typeof data === 'string' ? { encoding: 'utf8' } : {},
        );
        if (mode !== undefined) {
          try {
            fchmodSync(fd, mode);
          } catch {}
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameWithRetry(tempPath, filePath);
      installed = true;
    } finally {
      if (!installed) {
        try {
          unlinkSync(tempPath);
        } catch {}
      }
    }
    try {
      flushDirectorySync(dirname(filePath));
    } catch (error) {
      throw new StorageOutcomeUnknownError('directory_flush', error);
    }
  };
}
