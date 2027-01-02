import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorkerGitDefaultBranchSource } from '@canopy/protocol/canopy-core';
import {
  parseGitBranchName,
  parseRemoteDefaultBranch,
  type GitRefName,
  type InvalidRemoteDefaultSource,
} from './ref-name';

export const GIT_DEFAULT_BRANCH_HINT_TTL_MS = 5 * 60_000;

export interface GitDefaultBranchHint {
  defaultBranch: string;
  resolvedAt: string;
}

export interface GitDefaultBranchFacts {
  readHint(): Promise<GitDefaultBranchHint | null>;
  readRemoteHead(): Promise<string | null>;
  readLocalOriginHead(): Promise<string | null>;
  readConventional(): Promise<string | null>;
}

export interface GitDefaultBranchSelection {
  defaultBranch: GitRefName | null;
  source: WorkerGitDefaultBranchSource | null;
}

export function isGitDefaultBranchHintFresh(
  hint: GitDefaultBranchHint,
  now: number,
): boolean {
  const resolvedAt = Date.parse(hint.resolvedAt);
  return (
    Number.isFinite(resolvedAt) &&
    resolvedAt <= now &&
    now - resolvedAt < GIT_DEFAULT_BRANCH_HINT_TTL_MS
  );
}

const orNull = <Value>(read: Promise<Value | null>): Promise<Value | null> =>
  read.catch(() => null);

const branchOrNull = async (
  read: Promise<string | null>,
  source: InvalidRemoteDefaultSource,
): Promise<GitRefName | null> => {
  const name = await orNull(read);
  return name === null ? null : parseRemoteDefaultBranch(name, source);
};

export async function selectGitDefaultBranch(
  facts: GitDefaultBranchFacts,
  options: { now: number; allowRemoteLookup?: boolean },
): Promise<GitDefaultBranchSelection> {
  const hint = await orNull(facts.readHint());
  const hintBranch = hint
    ? parseRemoteDefaultBranch(hint.defaultBranch, 'recorded-hint')
    : null;
  const fresh =
    hint !== null &&
    hintBranch !== null &&
    isGitDefaultBranchHintFresh(hint, options.now);
  if (hintBranch && (options.allowRemoteLookup === false || fresh))
    return {
      defaultBranch: hintBranch,
      source: fresh ? 'hint' : 'stale-hint',
    };
  if (options.allowRemoteLookup !== false) {
    const remoteHead = await branchOrNull(
      facts.readRemoteHead(),
      'remote-head',
    );
    if (remoteHead) return { defaultBranch: remoteHead, source: 'remote' };
  }
  const localOriginHead = await branchOrNull(
    facts.readLocalOriginHead(),
    'origin-head',
  );
  if (localOriginHead)
    return { defaultBranch: localOriginHead, source: 'local-origin-head' };
  if (hintBranch) return { defaultBranch: hintBranch, source: 'stale-hint' };
  const conventionalName = await orNull(facts.readConventional());
  const conventional =
    conventionalName === null ? null : parseGitBranchName(conventionalName);
  return conventional
    ? { defaultBranch: conventional, source: 'conventional' }
    : { defaultBranch: null, source: null };
}

const FILE_VERSION = 2;
const MAX_ENTRIES = 2_000;

export interface GitDefaultBranchFreshnessIdentity {
  commonDir: string;
  originUrl: string;
}

export interface GitDefaultBranchFreshnessEntry extends GitDefaultBranchFreshnessIdentity {
  defaultBranch: string;
  resolvedAt: string;
}

interface PersistedEntry {
  commonDir: string;
  originHash: string;
  defaultBranch: string;
  resolvedAt: string;
}

type Entries = Record<string, PersistedEntry>;

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

const writeChains = new Map<string, Promise<unknown>>();

function parseEntry(value: unknown): PersistedEntry | null {
  const field = (key: string): unknown => Reflect.get(Object(value), key);
  const [commonDir, originHash, defaultBranch, resolvedAt] = [
    field('commonDir'),
    field('originHash'),
    field('defaultBranch'),
    field('resolvedAt'),
  ];
  return typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof commonDir === 'string' &&
    typeof originHash === 'string' &&
    typeof defaultBranch === 'string' &&
    defaultBranch !== '' &&
    typeof resolvedAt === 'string' &&
    Number.isFinite(Date.parse(resolvedAt))
    ? { commonDir, originHash, defaultBranch, resolvedAt }
    : null;
}

async function load(filePath: string): Promise<Entries> {
  const entries: Entries = {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return entries;
  }
  const version: unknown = Reflect.get(Object(parsed), 'version');
  const raw: unknown = Reflect.get(Object(parsed), 'entries');
  if (version === FILE_VERSION && typeof raw === 'object' && raw !== null)
    for (const [key, value] of Object.entries(raw)) {
      const entry = parseEntry(value);
      if (entry) entries[key] = entry;
    }
  return entries;
}

async function persist(filePath: string, entries: Entries): Promise<void> {
  const keys = Object.keys(entries);
  if (keys.length > MAX_ENTRIES)
    keys
      .sort(
        (left, right) =>
          Date.parse(entries[left]?.resolvedAt ?? '') -
          Date.parse(entries[right]?.resolvedAt ?? ''),
      )
      .slice(0, keys.length - MAX_ENTRIES)
      .forEach((key) => delete entries[key]);
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      tempPath,
      `${JSON.stringify({ version: FILE_VERSION, entries }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    await rename(tempPath, filePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

function serialized<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const next = (writeChains.get(filePath) ?? Promise.resolve())
    .catch(() => undefined)
    .then(task);
  writeChains.set(filePath, next);
  return next;
}

export async function readGitDefaultBranchFreshnessAt(
  filePath: string,
  identity: GitDefaultBranchFreshnessIdentity,
): Promise<GitDefaultBranchFreshnessEntry | null> {
  await writeChains.get(filePath)?.catch(() => undefined);
  const entry = (await load(filePath))[sha256(identity.commonDir)];
  return entry &&
    entry.commonDir === identity.commonDir &&
    entry.originHash === sha256(identity.originUrl)
    ? {
        ...identity,
        defaultBranch: entry.defaultBranch,
        resolvedAt: entry.resolvedAt,
      }
    : null;
}

export function recordGitDefaultBranchAt(
  filePath: string,
  args: {
    identity: GitDefaultBranchFreshnessIdentity;
    defaultBranch: string;
    resolvedAt: number;
    signal?: AbortSignal;
  },
): Promise<void> {
  return serialized(filePath, async () => {
    args.signal?.throwIfAborted();
    const entries = await load(filePath);
    entries[sha256(args.identity.commonDir)] = {
      commonDir: args.identity.commonDir,
      originHash: sha256(args.identity.originUrl),
      defaultBranch: args.defaultBranch,
      resolvedAt: new Date(args.resolvedAt).toISOString(),
    };
    await persist(filePath, entries);
  });
}
