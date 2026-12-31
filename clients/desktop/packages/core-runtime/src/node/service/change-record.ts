import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ServiceRef } from './backend';
import { errorCode, lstatIfPresent, ServiceLayoutError } from './layout';

export const SERVICE_CHANGE_RECORD = 'background-service.json';
const MAX_BYTES = 16 * 1024;

export type ServiceChangeKind = 'install' | 'remove';

export type ServiceOutcome =
  | 'installed'
  | 'installed_waiting'
  | 'already_installed'
  | 'removed'
  | 'already_absent'
  | 'updated'
  | 'rolled_back'
  | 'failed'
  | 'live_work'
  | 'not_ours'
  | 'other_version'
  | 'busy'
  | 'source_invalid'
  | 'capability_unavailable';

export interface ServiceLiveWork {
  readonly chats: number;
  readonly runs: number;
}

export interface ServiceReply {
  readonly operationId: string;
  readonly kind: ServiceChangeKind;
  readonly outcome: ServiceOutcome;
  readonly code: string | null;
  readonly liveWork?: ServiceLiveWork | 'unknown';
}

export interface ServiceChangeRecord {
  readonly version: 1;
  readonly service: string;
  readonly operationId: string;
  readonly kind: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly outcome: string | null;
  readonly code: string | null;
  readonly staleStart?: string;
}

export type ServiceChangeRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'read'; readonly record: ServiceChangeRecord }
  | { readonly kind: 'unread'; readonly detail: string };

function parseRecord(text: string): ServiceChangeRecord | null {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null) return null;
  const read = (key: string): unknown => Reflect.get(value, key);
  const optional = (key: string): string | null => {
    const found = read(key);
    return typeof found === 'string' ? found : null;
  };
  const service = optional('service');
  const operationId = optional('operationId');
  const kind = optional('kind');
  const startedAt = optional('startedAt');
  const staleStart = optional('staleStart');
  if (
    read('version') !== 1 ||
    service === null ||
    operationId === null ||
    kind === null ||
    startedAt === null
  )
    return null;
  return {
    version: 1,
    service,
    operationId,
    kind,
    startedAt,
    finishedAt: optional('finishedAt'),
    outcome: optional('outcome'),
    code: optional('code'),
    ...(staleStart !== null && { staleStart }),
  };
}

export async function readServiceChange(
  dataRoot: string,
  ref: Pick<ServiceRef, 'name'>,
): Promise<ServiceChangeRead> {
  const file = path.join(dataRoot, SERVICE_CHANGE_RECORD);
  try {
    const stat = await lstatIfPresent(file);
    if (stat === null) return { kind: 'none' };
    if (!stat.isFile() || stat.size > MAX_BYTES)
      return { kind: 'unread', detail: `${file} isn't a service record.` };
    const record = parseRecord(await fs.readFile(file, 'utf8'));
    if (record === null)
      return { kind: 'unread', detail: `${file} isn't a service record.` };
    return record.service === ref.name
      ? { kind: 'read', record }
      : { kind: 'none' };
  } catch (error) {
    return {
      kind: 'unread',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function isRemovalUnfinished(change: ServiceChangeRead): boolean {
  return (
    change.kind === 'read' &&
    change.record.kind === 'remove' &&
    change.record.outcome !== 'removed'
  );
}

export function isInstallUnfinished(change: ServiceChangeRead): boolean {
  return (
    change.kind === 'read' &&
    change.record.kind === 'install' &&
    change.record.outcome === null
  );
}

async function writeRecord(
  dataRoot: string,
  record: ServiceChangeRecord,
): Promise<void> {
  const file = path.join(dataRoot, SERVICE_CHANGE_RECORD);
  const stat = await lstatIfPresent(file);
  if (stat !== null && !stat.isFile())
    throw new ServiceLayoutError(`${file} isn't a file. Move it away.`);
  const temporary = `${file}.tmp`;
  await fs.rm(temporary, { force: true });
  const output = await fs.open(temporary, 'wx', 0o600);
  try {
    await output.writeFile(`${JSON.stringify(record)}\n`);
    await output.sync();
  } finally {
    await output.close();
  }
  await fs.rename(temporary, file);
}

export interface ServiceChangeWriter {
  readonly staleStart: string | undefined;
  readonly markStale: (start: string) => Promise<void>;
  readonly finish: (
    outcome: ServiceOutcome,
    code: string | null,
  ) => Promise<void>;
}

export async function beginServiceChange(
  dataRoot: string,
  ref: Pick<ServiceRef, 'name'>,
  operation: { readonly id: string; readonly kind: ServiceChangeKind },
): Promise<ServiceChangeWriter> {
  const before = await readServiceChange(dataRoot, ref);
  const staleStart =
    before.kind === 'read' ? before.record.staleStart : undefined;
  let started: ServiceChangeRecord = {
    version: 1,
    service: ref.name,
    operationId: operation.id,
    kind: operation.kind,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    outcome: null,
    code: null,
    ...(staleStart !== undefined && { staleStart }),
  };
  await writeRecord(dataRoot, started);
  return {
    staleStart,
    markStale: async (start) => {
      started = { ...started, staleStart: start };
      await writeRecord(dataRoot, started);
    },
    finish: (outcome, code) => {
      const { staleStart: stale, ...ended } = started;
      const isStillOwed = outcome === 'failed' || outcome === 'not_ours';
      return writeRecord(dataRoot, {
        ...ended,
        finishedAt: new Date().toISOString(),
        outcome,
        code,
        ...(isStillOwed && stale !== undefined && { staleStart: stale }),
      });
    },
  };
}

export async function hasDataFolder(dataRoot: string): Promise<boolean> {
  try {
    return (await fs.stat(dataRoot)).isDirectory();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}
