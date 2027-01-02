import { chmodSync, closeSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { rmdirSync, unlinkSync } from 'node:fs';
import {
  chmod,
  mkdtemp,
  open,
  rm,
  rmdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface ScratchFile {
  readonly handle: FileHandle;
  readonly directory: string;
  readonly path: string;
}

export async function openScratchFile(
  prefix: string,
  name: string,
): Promise<ScratchFile> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  const path = join(directory, name);
  let handle: FileHandle | undefined;
  try {
    await chmod(directory, 0o700);
    handle = await open(path, 'wx+', 0o600);
    await unlink(path);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }
  await rmdir(directory).catch(() => undefined);
  return { handle, directory, path };
}

export async function openScratchFileIn(
  directory: string,
  name: string,
): Promise<FileHandle> {
  const path = join(directory, name);
  const handle = await open(path, 'wx+', 0o600);
  try {
    await unlink(path);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  }
  return handle;
}

export interface ScratchDescriptor {
  readonly descriptor: number;
  readonly directory: string;
  readonly path: string;
}

export function openScratchFileSync(
  prefix: string,
  name: string,
): ScratchDescriptor {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const path = join(directory, name);
  let descriptor: number | undefined;
  try {
    chmodSync(directory, 0o700);
    descriptor = openSync(path, 'wx+', 0o600);
    unlinkSync(path);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {}
    }
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {}
    throw error;
  }
  try {
    rmdirSync(directory);
  } catch {}
  return { descriptor, directory, path };
}
