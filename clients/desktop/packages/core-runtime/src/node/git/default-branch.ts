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

/** Recorded remote knowledge counts as fresh for this long. */
export const GIT_DEFAULT_BRANCH_HINT_TTL_MS = 5 * 60_000;

/** A recorded remote default branch for the repository's identity. */
export interface GitDefaultBranchHint {
  defaultBranch: string;
  /** ISO 8601 time the remote value was observed. */
  resolvedAt: string;
}

/**
 * The read-only facts default-branch selection consults, in precedence
 * order. Each read is best effort: a rejection counts as "no answer".
 */
export interface GitDefaultBranchFacts {
  readHint(): Promise<GitDefaultBranchHint | null>;
  /** The live remote HEAD (`ls-remote --symref origin HEAD`). */
  readRemoteHead(): Promise<string | null>;
  /** Local `refs/remotes/origin/HEAD`. */
  readLocalOriginHead(): Promise<string | null>;
  /** The first existing `origin/{main,master,develop}`, without the network. */
  readConventional(): Promise<string | null>;
}

export interface GitDefaultBranchSelection {
  /** Only a valid branch name; an invalid reported name counts as no answer. */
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

// CAN-7169: every source is remote-derived or recorded from one, so a name Git
// would not accept as a branch is no answer, never an argument.
const branchOrNull = async (
  read: Promise<string | null>,
  source: InvalidRemoteDefaultSource,
): Promise<GitRefName | null> => {
  const name = await orNull(read);
  return name === null ? null : parseRemoteDefaultBranch(name, source);
};

/**
 * Selects the default branch without side effects. Fresh recorded knowledge
 * wins; otherwise the live remote HEAD, the local origin/HEAD, older recorded
 * knowledge, then the conventional names. `allowRemoteLookup: false` skips
 * the network and trusts recorded knowledge of any age.
 */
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

/**
 * The advisory default-branch freshness store (`git-default-branch-freshness.json`
 * in the data root). CAN-9912: the daemon records remote-verified defaults and
 * Electron main reads them, so every read goes to disk (no process cache), and
 * every write re-reads the file before replacing it atomically. Writes to one
 * file are serialized within a process.
 */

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

/**
 * Missing, corrupt and legacy (version 1) files read as empty; the next
 * record replaces them.
 */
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

/** The identity-matched entry, read from disk after this process's pending writes. */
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
    // All repositories under this data root wait on this one file.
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
