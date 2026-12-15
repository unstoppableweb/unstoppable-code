import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * CAN-9912 (Ruling G2-store): the acceptance record of one Code Graph output
 * a pinned build publishes. Only core-daemon writes these, one per output
 * under `<data root>/repo-shadows/accepted/`; Electron main never does. An
 * output is accepted only by its record: a missing, unreadable or corrupt
 * record means not accepted.
 */
export interface RepoShadowAcceptance {
  /** The logical output: a workspace's language pair or a repository variant's base. */
  readonly output: string;
  /** Rises by one on every accepted switch of this output. */
  readonly revision: number;
  /** The build attempt whose artifact was accepted. */
  readonly attemptId: string;
  /** The accepted artifact's immutable identity (generation, SHA, fingerprint...). */
  readonly artifact: Readonly<Record<string, string>>;
  /** Unix ms. */
  readonly acceptedAt: number;
}

export interface RepoShadowAcceptanceCommit {
  readonly output: string;
  /** The revision the attempt built on; 0 when it found no accepted record. */
  readonly expectedRevision: number;
  readonly attemptId: string;
  readonly artifact: Readonly<Record<string, string>>;
}

export interface RepoShadowAcceptanceStore {
  /** The accepted record, or null when absent, unreadable or corrupt. */
  read(output: string): RepoShadowAcceptance | null;
  /**
   * Accepts `commit` when `live()` still holds and the output's accepted
   * revision is still `expectedRevision`, all synchronously: the check and
   * the durable write happen with no await between them. False otherwise,
   * leaving the prior record as it was.
   */
  commit(commit: RepoShadowAcceptanceCommit, live: () => boolean): boolean;
}

const MAX_RECORD_BYTES = 64 * 1024;

function isAcceptance(value: unknown): value is RepoShadowAcceptance & {
  readonly version: 1;
} {
  if (typeof value !== 'object' || value === null) return false;
  const record: Record<string, unknown> = { ...value };
  const artifact = record.artifact;
  return (
    record.version === 1 &&
    typeof record.output === 'string' &&
    Number.isSafeInteger(record.revision) &&
    typeof record.revision === 'number' &&
    record.revision > 0 &&
    typeof record.attemptId === 'string' &&
    record.attemptId.length > 0 &&
    typeof record.acceptedAt === 'number' &&
    typeof artifact === 'object' &&
    artifact !== null &&
    !Array.isArray(artifact) &&
    Object.values(artifact).every((entry) => typeof entry === 'string')
  );
}

export function createRepoShadowAcceptanceStore(options: {
  readonly dataRoot: string;
  readonly now?: () => number;
}): RepoShadowAcceptanceStore {
  const now = options.now ?? Date.now;
  const dir = join(options.dataRoot, 'repo-shadows', 'accepted');
  const fileOf = (output: string): string =>
    join(
      dir,
      `${createHash('sha256').update(output).digest('hex').slice(0, 32)}.json`,
    );

  /** No link may redirect the record or its folder. */
  function plain(path: string, directory: boolean): boolean {
    try {
      const stats = lstatSync(path);
      return (
        !stats.isSymbolicLink() &&
        (directory ? stats.isDirectory() : stats.isFile())
      );
    } catch {
      return false;
    }
  }

  function read(output: string): RepoShadowAcceptance | null {
    const file = fileOf(output);
    if (!plain(dir, true) || !plain(file, false)) return null;
    try {
      const raw = readFileSync(file, 'utf8');
      if (raw.length > MAX_RECORD_BYTES) return null;
      const parsed: unknown = JSON.parse(raw);
      return isAcceptance(parsed) && parsed.output === output
        ? {
            output: parsed.output,
            revision: parsed.revision,
            attemptId: parsed.attemptId,
            artifact: { ...parsed.artifact },
            acceptedAt: parsed.acceptedAt,
          }
        : null;
    } catch {
      return null;
    }
  }

  return {
    read,
    commit(commit, live) {
      // Nothing below awaits: the decision and the write are one step.
      if (!live()) return false;
      const file = fileOf(commit.output);
      const prior = read(commit.output);
      const priorRevision = prior?.revision ?? 0;
      // An unreadable or corrupt record over an existing file is never
      // overwritten as if absent.
      if (prior === null && plain(file, false)) return false;
      if (priorRevision !== commit.expectedRevision) return false;
      mkdirSync(dir, { recursive: true });
      if (!plain(dir, true)) return false;
      const record = {
        version: 1,
        output: commit.output,
        revision: priorRevision + 1,
        attemptId: commit.attemptId,
        artifact: { ...commit.artifact },
        acceptedAt: now(),
      };
      const staged = `${file}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        const handle = openSync(staged, 'wx', 0o600);
        try {
          writeSync(handle, JSON.stringify(record));
          fsyncSync(handle);
        } finally {
          closeSync(handle);
        }
        renameSync(staged, file);
      } catch {
        rmSync(staged, { force: true });
        return false;
      }
      try {
        // Best effort: make the rename itself durable where a folder can sync.
        const folder = openSync(dir, 'r');
        try {
          fsyncSync(folder);
        } finally {
          closeSync(folder);
        }
      } catch {
        // Windows cannot open a folder for sync; the rename has happened.
      }
      return true;
    },
  };
}
