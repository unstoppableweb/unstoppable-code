import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { threadId } from 'node:worker_threads';

export interface PluginCopyReaderEvidence {
  readonly full: boolean;
  readonly texts: readonly string[];
  readonly paths: readonly string[];
}

export type PluginCopyReaderLeases =
  | {
      readonly state: 'known';
      readonly evidence: readonly PluginCopyReaderEvidence[];
    }
  | { readonly state: 'uncertain' };

const leaseVersion = 1;
const leaseName = /^([1-9]\d{0,9})-(\d{1,10})-[0-9a-f]{16}\.json$/;
const maxLeaseBytes = 16 * 1024 * 1024;
const holder = `${process.pid}-${threadId}`;
const leaseFile = `${holder}-${randomBytes(8).toString('hex')}.json`;

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

export function pluginCopyReaderLeaseDirectory(managedRoot: string): string {
  return path.join(
    path.dirname(path.resolve(managedRoot)),
    'plugin-copy-readers',
  );
}

let evidence: (() => PluginCopyReaderEvidence) | undefined;
let generation = 0;
const published = new Map<string, number>();
const pruned = new Set<string>();
let flushing = false;
let retry: ReturnType<typeof setTimeout> | undefined;
let retryDelayMs = 1_000;

export function publishPluginCopyReaderLease(
  managedRoot: string,
  current: () => PluginCopyReaderEvidence,
  changed: boolean,
): void {
  const directory = pluginCopyReaderLeaseDirectory(managedRoot);
  evidence = current;
  if (changed) generation += 1;
  if (!published.has(directory)) published.set(directory, -1);
  void flushLeases();
}

async function writeLease(
  directory: string,
  body: string,
): Promise<'written' | 'gone' | 'failed'> {
  try {
    await fs.promises.mkdir(directory);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'gone';
    if (errorCode(error) !== 'EEXIST') return 'failed';
  }
  try {
    await fs.promises.writeFile(path.join(directory, leaseFile), body, {
      mode: 0o600,
    });
    return 'written';
  } catch {
    return 'failed';
  }
}

async function flushLeases(): Promise<void> {
  if (flushing || !evidence) return;
  flushing = true;
  let failed = false;
  try {
    for (;;) {
      const stale = Array.from(published).filter(
        ([, written]) => written !== generation,
      );
      if (!stale.length) break;
      const target = generation;
      const body = JSON.stringify({ version: leaseVersion, ...evidence() });
      for (const [directory] of stale) {
        const outcome = await writeLease(directory, body);
        if (outcome === 'written') {
          published.set(directory, target);
          if (!pruned.has(directory)) {
            pruned.add(directory);
            void pruneExitedLeases(directory);
          }
        } else if (outcome === 'gone') published.delete(directory);
        else failed = true;
      }
      if (failed) break;
    }
  } finally {
    flushing = false;
  }
  if (!failed) {
    retryDelayMs = 1_000;
    return;
  }
  if (retry) return;
  retry = setTimeout(() => {
    retry = undefined;
    void flushLeases();
  }, retryDelayMs);
  retry.unref?.();
  retryDelayMs = Math.min(retryDelayMs * 2, 60_000);
}

function hasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

async function releaseIfExited(
  directory: string,
  name: string,
  pid: number,
): Promise<boolean> {
  if (!hasExited(pid)) return false;
  await fs.promises
    .rm(path.join(directory, name), { force: true })
    .catch(() => undefined);
  return true;
}

async function pruneExitedLeases(directory: string): Promise<void> {
  const names = await fs.promises.readdir(directory).catch(() => []);
  for (const name of names) {
    const owner = leaseName.exec(name);
    if (owner) await releaseIfExited(directory, name, Number(owner[1]));
  }
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

async function readLease(
  file: string,
): Promise<PluginCopyReaderEvidence | 'missing' | undefined> {
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > maxLeaseBytes) return undefined;
    const value: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    if (
      typeof value !== 'object' ||
      value === null ||
      !('version' in value) ||
      value.version !== leaseVersion ||
      !('full' in value) ||
      typeof value.full !== 'boolean' ||
      !('texts' in value) ||
      !isStringArray(value.texts) ||
      !('paths' in value) ||
      !isStringArray(value.paths)
    )
      return undefined;
    return { full: value.full, texts: value.texts, paths: value.paths };
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? 'missing' : undefined;
  }
}

export async function readOtherPluginCopyReaderLeases(
  managedRoot: string,
): Promise<PluginCopyReaderLeases> {
  const directory = pluginCopyReaderLeaseDirectory(managedRoot);
  let names: string[];
  try {
    names = await fs.promises.readdir(directory);
  } catch (error) {
    return errorCode(error) === 'ENOENT'
      ? { state: 'known', evidence: [] }
      : { state: 'uncertain' };
  }
  const found: PluginCopyReaderEvidence[] = [];
  for (const name of names) {
    const owner = leaseName.exec(name);
    if (!owner) {
      if (name.toLowerCase().endsWith('.json')) return { state: 'uncertain' };
      continue;
    }
    if (`${owner[1]}-${owner[2]}` === holder) continue;
    const pid = Number(owner[1]);
    if (await releaseIfExited(directory, name, pid)) continue;
    const read = await readLease(path.join(directory, name));
    if (read === 'missing' && hasExited(pid)) continue;
    if (read === undefined || read === 'missing') return { state: 'uncertain' };
    found.push(read);
  }
  return { state: 'known', evidence: found };
}
