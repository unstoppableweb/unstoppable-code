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

interface CliRecordReadScope {
  readonly images?: ReadonlyMap<string, W5FileImage>;
  readonly capture: number;
  listing?: Promise<readonly SidebarItem[]>;
}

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

export async function readCliRecordFile(filePath: string): Promise<string> {
  const image = capturedImage(filePath);
  return image === 'disk' ? readFile(filePath, 'utf8') : imageText(image);
}

export interface CliRecordDiskReads {
  readonly stat: (
    path: string,
    options: { throwIfNoEntry: false },
  ) => CliRecordStat | undefined;
  readonly read: (path: string, encoding: 'utf8') => string;
}

export function readCliRecordFileSync(
  filePath: string,
  disk: CliRecordDiskReads,
): string {
  const image = capturedImage(filePath);
  return image === 'disk' ? disk.read(filePath, 'utf8') : imageText(image);
}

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

export async function memoizeCliWorkspaceListing(
  list: () => Promise<SidebarItem[]>,
): Promise<SidebarItem[]> {
  const current = scope.getStore();
  if (!current) return list();
  current.listing ??= list();
  return [...(await current.listing)];
}
