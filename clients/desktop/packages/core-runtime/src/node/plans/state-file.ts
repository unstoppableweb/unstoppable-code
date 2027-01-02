import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { renameReplacing } from '../rename-replacing';

const writeLocks = new Map<string, Promise<void>>();

export async function withPlanStateLock<T>(
  statePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = writeLocks.get(statePath) ?? Promise.resolve();
  let release = (): void => undefined;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  writeLocks.set(statePath, next);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (writeLocks.get(statePath) === next) {
      writeLocks.delete(statePath);
    }
  }
}

function errnoCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function isMissingFile(error: unknown): boolean {
  return errnoCodeOf(error) === 'ENOENT';
}

const READ_RETRY_DELAYS_MS = [25, 50, 100, 150, 200] as const;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function effectivePlatform(platform: string | null | undefined): string | null {
  if (platform !== undefined) return platform;
  return sep === '\\' ? 'win32' : null;
}

export interface PlanStateReadOptions {
  readonly platform?: string | null;
  readonly readFile?: (
    path: string,
    encoding: BufferEncoding,
  ) => Promise<string>;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface PlanStateWriteOptions {
  readonly platform?: string | null;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
}

export async function readPlanStateText(
  statePath: string,
  options?: PlanStateReadOptions,
): Promise<string | null> {
  const isWin32 = effectivePlatform(options?.platform) === 'win32';
  const readText = options?.readFile ?? readFile;
  const sleep = options?.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readText(statePath, 'utf8');
    } catch (error) {
      if (isMissingFile(error)) return null;
      const code = errnoCodeOf(error);
      const wait = isWin32 ? READ_RETRY_DELAYS_MS[attempt] : undefined;
      if (wait === undefined || (code !== 'EPERM' && code !== 'EBUSY')) {
        throw error;
      }
      await sleep(wait);
    }
  }
}

export function planRefreshStage(dataRoot: string, token: string): string {
  return join(dataRoot, `.plan-refresh-${token}.tmp`);
}

export async function writePlanStateText(
  statePath: string,
  content: string,
  reservedStage?: string,
  options?: PlanStateWriteOptions,
): Promise<void> {
  const directory = dirname(statePath);
  await mkdir(directory, { recursive: true });
  const tempPath =
    reservedStage ??
    join(directory, `.${basename(statePath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, content, {
      encoding: 'utf8',
      flag: reservedStage ? 'r+' : 'w',
    });
    await renameReplacing(tempPath, statePath, {
      platform: effectivePlatform(options?.platform),
      ...(options?.rename ? { rename: options.rename } : {}),
      ...(options?.sleep ? { sleep: options.sleep } : {}),
    });
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function removePlanState(statePath: string): Promise<void> {
  await rm(statePath, { force: true });
}
