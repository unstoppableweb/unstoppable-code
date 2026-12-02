import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type {
  W5CaptureResult,
  W5FileImage,
} from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import { w5RecordPathFor } from '@canopy/core-runtime/node/w5/record-port/contract';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import type { SidebarItem } from '../../types';

/*
 * CAN-8359: the W5 files one CLI read command sees. Outside a scope, and in
 * a live scope, they are read from disk as before. In a captured scope they
 * are the core daemon's capture images and nothing else: a W5 file the
 * capture lacks reads as unreadable, never from disk. That includes the
 * worktree row cache behind checkout paths, through this process's row
 * source. Either scope memoizes the command's one workspace listing.
 */

interface CliRecordReadScope {
  /** Captured images by this host's path; absent reads disk. */
  readonly images?: ReadonlyMap<string, W5FileImage>;
  /** Distinguishes this capture's row-cache stamps from every other's. */
  readonly capture: number;
  listing?: Promise<readonly SidebarItem[]>;
}

/** The stat fields the worktree row cache stamps a list with. */
export interface CliRecordStat {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

const scope = new AsyncLocalStorage<CliRecordReadScope>();
let captures = 0;

function workspacesRoot(): string {
  return path.join(getCanopyDataDir(), 'workspaces');
}

/** Runs `work` over `capture`'s images, or over disk when it is undefined. */
export function runCliRecordRead<T>(
  capture: W5CaptureResult | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const root = workspacesRoot();
  const images = capture
    ? new Map(
        capture.files.map((image) => [w5RecordPathFor(root, image), image]),
      )
    : undefined;
  captures += 1;
  return scope.run({ ...(images && { images }), capture: captures }, work);
}

function capturedImage(filePath: string): W5FileImage | 'disk' | undefined {
  const images = scope.getStore()?.images;
  return images ? images.get(filePath) : 'disk';
}

function imageText(image: W5FileImage | undefined): string {
  if (image?.state === 'present')
    return Buffer.from(image.base64, 'base64').toString('utf8');
  if (image?.state === 'absent')
    throw Object.assign(new Error('Project record not found'), {
      code: 'ENOENT',
    });
  throw new Error(
    image
      ? `Project record is unreadable (${image.reason})`
      : 'Project record was not part of the read',
  );
}

/** A W5 file's text; an absent one rejects `ENOENT`, as `readFile` does. */
export async function readCliRecordFile(filePath: string): Promise<string> {
  const image = capturedImage(filePath);
  return image === 'disk' ? readFile(filePath, 'utf8') : imageText(image);
}

/** Disk reads for the worktree row cache, outside a captured scope. */
export interface CliRecordDiskReads {
  readonly stat: (
    path: string,
    options: { throwIfNoEntry: false },
  ) => CliRecordStat | undefined;
  readonly read: (path: string, encoding: 'utf8') => string;
}

/** The row cache's synchronous read of a list file. */
export function readCliRecordFileSync(
  filePath: string,
  disk: CliRecordDiskReads,
): string {
  const image = capturedImage(filePath);
  return image === 'disk' ? disk.read(filePath, 'utf8') : imageText(image);
}

/**
 * The row cache's stamp of a list file. A captured image's stamp is never a
 * disk stat's (no device is -1) and changes with the capture, so the cache
 * holds neither disk rows inside a capture nor captured rows outside it. An
 * unreadable or uncaptured list throws, which the cache reads as no rows.
 */
export function statCliRecordSync(
  filePath: string,
  disk: CliRecordDiskReads,
): CliRecordStat | undefined {
  const image = capturedImage(filePath);
  if (image === 'disk') return disk.stat(filePath, { throwIfNoEntry: false });
  if (image?.state === 'absent') return undefined;
  const text = imageText(image);
  return {
    dev: -1,
    ino: scope.getStore()?.capture ?? 0,
    size: Buffer.byteLength(text),
    mtimeMs: 0,
    ctimeMs: 0,
  };
}

/** Whether a W5 file exists; an uncaptured one counts, so its read fails closed. */
export async function cliRecordFileExists(filePath: string): Promise<boolean> {
  const image = capturedImage(filePath);
  if (image !== 'disk') return image?.state !== 'absent';
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

/** The scope's one workspace listing; outside a scope, `list` runs each time. */
export async function memoizeCliWorkspaceListing(
  list: () => Promise<SidebarItem[]>,
): Promise<SidebarItem[]> {
  const current = scope.getStore();
  if (!current) return list();
  current.listing ??= list();
  // A copy per caller: the listing is shared, its array is not.
  return [...(await current.listing)];
}
