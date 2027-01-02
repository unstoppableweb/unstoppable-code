import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  MAX_LIVE_ARTIFACT_PORT,
  MIN_LIVE_ARTIFACT_PORT,
  type LiveArtifactWorkspace,
} from '@canopy/protocol/shared-artifacts';
import { isRecord } from '../type-guards';

export interface LiveArtifactShareRecord {
  readonly artifactId: string;
  readonly deviceId: string;
  readonly workspace: LiveArtifactWorkspace;
  readonly port: number;
  readonly mode: 'agent' | 'person';
  readonly roots: readonly string[];
  readonly program: string | null;
  readonly updatedAt: number;
}

interface StoreFile {
  readonly version: 1;
  readonly accounts: Readonly<
    Record<string, Readonly<Record<string, LiveArtifactShareRecord>>>
  >;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_RECORDS_PER_ACCOUNT = 100;

function readWorkspace(value: unknown): LiveArtifactWorkspace | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, taskId } = value;
  if (typeof taskId !== 'string' || taskId === '') return undefined;
  if (kind === 'project' && typeof value.projectId === 'string')
    return { kind, projectId: value.projectId, taskId };
  if (kind === 'bot' && typeof value.botId === 'string')
    return { kind, botId: value.botId, taskId };
  return undefined;
}

function readRecord(value: unknown): LiveArtifactShareRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { artifactId, deviceId, port, mode, roots, program, updatedAt } = value;
  const workspace = readWorkspace(value.workspace);
  if (
    typeof artifactId !== 'string' ||
    !UUID.test(artifactId) ||
    typeof deviceId !== 'string' ||
    workspace === undefined ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < MIN_LIVE_ARTIFACT_PORT ||
    port > MAX_LIVE_ARTIFACT_PORT ||
    (mode !== 'agent' && mode !== 'person') ||
    !Array.isArray(roots) ||
    !roots.every((root): root is string => typeof root === 'string') ||
    (program !== null && typeof program !== 'string') ||
    typeof updatedAt !== 'number'
  )
    return undefined;
  if (mode === 'agent' && roots.length === 0) return undefined;
  return {
    artifactId: artifactId.toLowerCase(),
    deviceId,
    workspace,
    port,
    mode,
    roots,
    program,
    updatedAt,
  };
}

function parse(text: string): StoreFile {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.accounts))
    throw new Error('Unsupported live artifact store');
  const accounts: Record<string, Record<string, LiveArtifactShareRecord>> = {};
  for (const [accountId, entries] of Object.entries(parsed.accounts)) {
    if (!isRecord(entries)) continue;
    const records: Record<string, LiveArtifactShareRecord> = {};
    for (const entry of Object.values(entries)) {
      const record = readRecord(entry);
      if (record) records[record.artifactId] = record;
    }
    accounts[accountId] = records;
  }
  return { version: 1, accounts };
}

const EMPTY: StoreFile = { version: 1, accounts: {} };

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

const SHARES_FILE = 'live-artifact-shares.json';

export interface LiveArtifactShareStoreOptions {
  readonly dataRoot: string;
  readonly rename: (source: string, target: string) => Promise<void>;
}

export class LiveArtifactShareStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: LiveArtifactShareStoreOptions) {}

  async list(accountId: string): Promise<LiveArtifactShareRecord[]> {
    const file = await this.read(false).catch(() => EMPTY);
    return Object.values(file.accounts[accountId] ?? {});
  }

  put(accountId: string, record: LiveArtifactShareRecord): Promise<void> {
    return this.update((file) => {
      const records = { ...file.accounts[accountId] };
      records[record.artifactId] = record;
      const kept = Object.values(records)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_RECORDS_PER_ACCOUNT);
      return {
        version: 1,
        accounts: {
          ...file.accounts,
          [accountId]: Object.fromEntries(
            kept.map((entry) => [entry.artifactId, entry]),
          ),
        },
      };
    });
  }

  remove(accountId: string, artifactId: string): Promise<void> {
    return this.update((file) => {
      const records = { ...file.accounts[accountId] };
      if (!(artifactId in records)) return null;
      delete records[artifactId];
      return {
        version: 1,
        accounts: { ...file.accounts, [accountId]: records },
      };
    });
  }

  async settled(): Promise<void> {
    let last: Promise<unknown>;
    do {
      last = this.queue;
      await last;
    } while (last !== this.queue);
  }

  private get path(): string {
    return join(this.options.dataRoot, SHARES_FILE);
  }

  private async replace(text: string): Promise<void> {
    const path = this.path;
    const folder = dirname(path);
    await mkdir(folder, { recursive: true });
    const temporary = join(folder, `.${SHARES_FILE}.${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(text, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.options.rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async read(setAside: boolean): Promise<StoreFile> {
    const path = this.path;
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (isMissing(error)) return EMPTY;
      throw error;
    }
    try {
      if (text.length > MAX_FILE_BYTES) throw new Error('too large');
      return parse(text);
    } catch {
      if (setAside)
        await rename(path, `${path}.unreadable-${String(Date.now())}`);
      return EMPTY;
    }
  }

  private update(change: (file: StoreFile) => StoreFile | null): Promise<void> {
    const next = this.queue.then(async () => {
      const updated = change(await this.read(true));
      if (updated === null) return;
      await this.replace(JSON.stringify(updated));
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}
