import { mkdir, readdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  SHARED_ARTIFACT_KINDS,
  type SharedArtifactKind,
} from '@canopy/protocol/shared-artifacts';
import {
  getAppWorkspacesRootDir,
  getWorkspacesRootDir,
  getWorktreeDataRootDir,
  getWorktreeSharedArtifactSourcesPath,
} from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';

export interface SharedArtifactSourceIndexEntry {
  readonly artifactId: string;
  readonly kind: SharedArtifactKind;
}

interface StoredEntry extends SharedArtifactSourceIndexEntry {
  readonly updatedAt: number;
}

interface IndexFile {
  readonly version: 1;
  readonly accounts: Readonly<
    Record<string, Readonly<Record<string, StoredEntry>>>
  >;
}

const MAX_ENTRIES_PER_ACCOUNT = 1000;
const MAX_INDEX_FILE_BYTES = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SharedArtifactSourceIndexScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

function isKind(value: unknown): value is SharedArtifactKind {
  return SHARED_ARTIFACT_KINDS.some((kind) => kind === value);
}

function readEntry(value: unknown): StoredEntry | undefined {
  if (!isRecord(value)) return undefined;
  const { artifactId, kind, updatedAt } = value;
  if (
    typeof artifactId !== 'string' ||
    !UUID.test(artifactId) ||
    !isKind(kind) ||
    typeof updatedAt !== 'number' ||
    !Number.isFinite(updatedAt)
  )
    return undefined;
  return { artifactId, kind, updatedAt };
}

function parseIndex(text: string): IndexFile {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.accounts))
    throw new Error('Unsupported shared artifact source index');
  const accounts: Record<string, Record<string, StoredEntry>> = {};
  for (const [accountId, entries] of Object.entries(parsed.accounts)) {
    if (!isRecord(entries)) continue;
    const kept: Record<string, StoredEntry> = {};
    for (const [key, value] of Object.entries(entries)) {
      const entry = readEntry(value);
      if (entry) kept[key] = entry;
    }
    accounts[accountId] = kept;
  }
  return { version: 1, accounts };
}

const EMPTY: IndexFile = { version: 1, accounts: {} };

async function readIndex(path: string): Promise<IndexFile> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return EMPTY;
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_INDEX_FILE_BYTES) return EMPTY;
  try {
    return parseIndex(text);
  } catch {
    logMainProcessWarn(
      '[shared-artifacts] Source index is unreadable; treating it as empty.',
    );
    return EMPTY;
  }
}

const queues = new Map<string, Promise<unknown>>();

function serialized<T>(path: string, run: () => Promise<T>): Promise<T> {
  const previous = queues.get(path) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled = next.catch(() => undefined);
  queues.set(path, settled);
  void settled.then(() => {
    if (queues.get(path) === settled) queues.delete(path);
  });
  return next;
}

async function updateIndex(
  scope: SharedArtifactSourceIndexScope,
  accountId: string,
  change: (
    entries: Record<string, StoredEntry>,
  ) => Record<string, StoredEntry> | undefined,
): Promise<void> {
  const path = getWorktreeSharedArtifactSourcesPath(
    scope.projectId,
    scope.worktreeId,
  );
  await serialized(path, async () => {
    const current = await readIndex(path);
    const next = change({ ...(current.accounts[accountId] ?? {}) });
    if (next === undefined) return;
    const accounts: Record<string, Readonly<Record<string, StoredEntry>>> = {
      ...current.accounts,
    };
    if (Object.keys(next).length === 0) delete accounts[accountId];
    else accounts[accountId] = next;
    await mkdir(dirname(path), { recursive: true });
    const file: IndexFile = { version: 1, accounts };
    await writeFileAtomically(path, JSON.stringify(file), {
      encoding: 'utf8',
      mode: 0o600,
    });
  });
}

export async function readSharedArtifactSourceEntry(
  scope: SharedArtifactSourceIndexScope,
  accountId: string,
  sourceKey: string,
): Promise<SharedArtifactSourceIndexEntry | undefined> {
  const path = getWorktreeSharedArtifactSourcesPath(
    scope.projectId,
    scope.worktreeId,
  );
  const index = await serialized(path, () => readIndex(path)).catch(
    () => EMPTY,
  );
  const entry = index.accounts[accountId]?.[sourceKey];
  return entry ? { artifactId: entry.artifactId, kind: entry.kind } : undefined;
}

export async function writeSharedArtifactSourceEntry(
  scope: SharedArtifactSourceIndexScope,
  accountId: string,
  sourceKey: string,
  entry: SharedArtifactSourceIndexEntry,
): Promise<void> {
  const now = Date.now();
  await updateIndex(scope, accountId, (entries) => {
    entries[sourceKey] = { ...entry, updatedAt: now };
    const keys = Object.keys(entries);
    if (keys.length > MAX_ENTRIES_PER_ACCOUNT) {
      keys
        .sort(
          (left, right) =>
            (entries[left]?.updatedAt ?? 0) - (entries[right]?.updatedAt ?? 0),
        )
        .slice(0, keys.length - MAX_ENTRIES_PER_ACCOUNT)
        .forEach((key) => {
          delete entries[key];
        });
    }
    return entries;
  });
}

export async function dropSharedArtifactSourceEntries(
  scope: SharedArtifactSourceIndexScope,
  accountId: string,
  match: { readonly sourceKey: string } | { readonly artifactId: string },
): Promise<void> {
  await updateIndex(scope, accountId, (entries) => {
    let changed = false;
    for (const [key, entry] of Object.entries(entries)) {
      if (
        'sourceKey' in match
          ? key === match.sourceKey
          : entry.artifactId === match.artifactId
      ) {
        delete entries[key];
        changed = true;
      }
    }
    return changed ? entries : undefined;
  });
}

export interface SharedArtifactSourceIndexMatch {
  readonly scope: SharedArtifactSourceIndexScope;
  readonly sourceKey: string;
  readonly kind: SharedArtifactKind;
}

const FIND_READ_CONCURRENCY = 8;

async function childDirectories(path: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function sourceIndexScopes(): Promise<SharedArtifactSourceIndexScope[]> {
  const projectIds = new Set<string>();
  for (const root of [getWorkspacesRootDir, getAppWorkspacesRootDir]) {
    let dir: string;
    try {
      dir = root();
    } catch {
      continue;
    }
    for (const projectId of await childDirectories(dir))
      projectIds.add(projectId);
  }
  const scopes: SharedArtifactSourceIndexScope[] = [];
  for (const projectId of projectIds) {
    let dataRoot: string;
    try {
      dataRoot = getWorktreeDataRootDir(projectId);
    } catch {
      continue;
    }
    const worktreeIds = new Set<string>();
    for (const storageKey of await childDirectories(dataRoot))
      worktreeIds.add(worktreeIdForStorageKey(projectId, storageKey));
    for (const worktreeId of worktreeIds)
      scopes.push({ projectId, worktreeId });
  }
  return scopes;
}

async function matchesIn(
  scope: SharedArtifactSourceIndexScope,
  accountId: string,
  artifactId: string,
): Promise<(SharedArtifactSourceIndexMatch & { updatedAt: number })[]> {
  let path: string;
  try {
    path = getWorktreeSharedArtifactSourcesPath(
      scope.projectId,
      scope.worktreeId,
    );
  } catch {
    return [];
  }
  const index = await serialized(path, () => readIndex(path)).catch(
    () => EMPTY,
  );
  return Object.entries(index.accounts[accountId] ?? {})
    .filter(([, entry]) => entry.artifactId === artifactId)
    .map(([sourceKey, entry]) => ({
      scope,
      sourceKey,
      kind: entry.kind,
      updatedAt: entry.updatedAt,
    }));
}

export async function findSharedArtifactSourceEntries(
  accountId: string,
  artifactId: string,
): Promise<readonly SharedArtifactSourceIndexMatch[]> {
  try {
    const scopes = await sourceIndexScopes();
    const found: (SharedArtifactSourceIndexMatch & { updatedAt: number })[] =
      [];
    for (let start = 0; start < scopes.length; start += FIND_READ_CONCURRENCY) {
      const batch = scopes.slice(start, start + FIND_READ_CONCURRENCY);
      for (const matches of await Promise.all(
        batch.map((scope) => matchesIn(scope, accountId, artifactId)),
      ))
        found.push(...matches);
    }
    return found
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(({ scope, sourceKey, kind }) => ({ scope, sourceKey, kind }));
  } catch {
    return [];
  }
}
