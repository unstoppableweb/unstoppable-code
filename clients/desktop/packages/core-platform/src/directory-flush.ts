import { closeSync, fsyncSync, openSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { hostOperatingSystem } from './host-platform';

export const WINDOWS_DIRECTORY_FLUSH_LABEL =
  'API-level flush; namespace ordering undocumented; power-loss unverified';

export type DirectoryFlushStage = 'open' | 'flush' | 'close';

export class DirectoryFlushError extends Error {
  public readonly code: string;
  public readonly stage: DirectoryFlushStage;
  declare public readonly cause: unknown;

  public constructor(stage: DirectoryFlushStage, cause: unknown) {
    const code = errnoCode(cause) ?? 'EUNKNOWN';
    super(`Directory ${stage} failed: ${causeMessage(cause) ?? code}`);
    this.name = 'DirectoryFlushError';
    this.code = code;
    this.stage = stage;
    this.cause = cause;
  }
}

export interface DirectoryFlushHandle {
  sync(): Promise<void>;
  close(): Promise<void>;
}

function stringField(error: unknown, field: string): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value: unknown = Reflect.get(error, field);
  return typeof value === 'string' ? value : undefined;
}

const errnoCode = (error: unknown): string | undefined =>
  stringField(error, 'code');
const causeMessage = (error: unknown): string | undefined =>
  stringField(error, 'message');

const windowsHost = (os: PlatformOperatingSystem | null): boolean =>
  os === 'win32';

export function directoryFlushOpenFlags(
  os: PlatformOperatingSystem | null,
): 'r' | 'r+' {
  return windowsHost(os) ? 'r+' : 'r';
}

export function openDirectoryForFlush(
  directoryPath: string,
  os: PlatformOperatingSystem | null = hostOperatingSystem(),
): Promise<DirectoryFlushHandle> {
  return open(directoryPath, directoryFlushOpenFlags(os));
}

export async function flushDirectory(
  directoryPath: string,
  options: {
    readonly os?: PlatformOperatingSystem | null;
    readonly openDirectory?: (path: string) => Promise<DirectoryFlushHandle>;
  } = {},
): Promise<'flushed'> {
  const os = options.os === undefined ? hostOperatingSystem() : options.os;
  let handle: DirectoryFlushHandle;
  try {
    handle = await (options.openDirectory
      ? options.openDirectory(directoryPath)
      : openDirectoryForFlush(directoryPath, os));
  } catch (error) {
    throw new DirectoryFlushError('open', error);
  }
  try {
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw new DirectoryFlushError('flush', error);
  }
  try {
    await handle.close();
  } catch (error) {
    throw new DirectoryFlushError('close', error);
  }
  return 'flushed';
}

export function flushDirectorySync(
  directoryPath: string,
  options: { readonly os?: PlatformOperatingSystem | null } = {},
): 'flushed' {
  const os = options.os === undefined ? hostOperatingSystem() : options.os;
  let fd: number;
  try {
    fd = openSync(directoryPath, directoryFlushOpenFlags(os));
  } catch (error) {
    throw new DirectoryFlushError('open', error);
  }
  try {
    fsyncSync(fd);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {}
    throw new DirectoryFlushError('flush', error);
  }
  try {
    closeSync(fd);
  } catch (error) {
    throw new DirectoryFlushError('close', error);
  }
  return 'flushed';
}
