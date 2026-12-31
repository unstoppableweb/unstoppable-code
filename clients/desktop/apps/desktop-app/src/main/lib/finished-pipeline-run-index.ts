import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { installItemFile } from '@canopy/core-platform/item-file-install';
import { executionStateSignature } from '@canopy/execution-engine/node/pipelines/executor/execution-state-signature';

const INDEX_VERSION = 1;
const SETTLE_WINDOW_MS = 3_000;
const FINISHED_STATUSES: readonly unknown[] = [
  'success',
  'failure',
  'cancelled',
];

interface FinishedRun {
  readonly signature: string;
  readonly commitsWithGit: boolean;
}

export interface FinishedRunIndex {
  signatureOf(statePath: string): Promise<string | null>;
  find(fileName: string, signature: string | null): FinishedRun | undefined;
  remember(
    fileName: string,
    signature: string | null,
    status: unknown,
    commitsWithGit: boolean,
  ): void;
  save(): Promise<string[]>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readStoredRuns(indexPath: string): Promise<{
  runs: Map<string, FinishedRun>;
  replaceable: boolean;
  problem?: string;
}> {
  const runs = new Map<string, FinishedRun>();
  let text: string;
  try {
    text = await readFile(indexPath, 'utf8');
  } catch (error) {
    return record(error) && error.code === 'ENOENT'
      ? { runs, replaceable: true }
      : { runs, replaceable: false, problem: `Read: ${String(error)}` };
  }
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch (error) {
    return { runs, replaceable: true, problem: `Parse: ${String(error)}` };
  }
  if (!record(stored)) return { runs, replaceable: true };
  if (stored.version !== INDEX_VERSION)
    return {
      runs,
      replaceable: !(
        typeof stored.version === 'number' && stored.version > INDEX_VERSION
      ),
    };
  if (!record(stored.runs)) return { runs, replaceable: true };
  for (const [fileName, run] of Object.entries(stored.runs)) {
    if (
      record(run) &&
      typeof run.signature === 'string' &&
      typeof run.commitsWithGit === 'boolean'
    )
      runs.set(fileName, {
        signature: run.signature,
        commitsWithGit: run.commitsWithGit,
      });
  }
  return { runs, replaceable: true };
}

async function settledSignature(statePath: string): Promise<string | null> {
  const now = Date.now();
  const stats = await stat(statePath, { bigint: true });
  if (stats.ino === 0n || stats.ctimeNs === 0n) return null;
  const changedNs =
    stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs;
  return now - Number(changedNs / 1_000_000n) < SETTLE_WINDOW_MS
    ? null
    : executionStateSignature(stats);
}

export async function openFinishedRunIndex(
  indexPath: string,
): Promise<FinishedRunIndex> {
  const {
    runs: stored,
    replaceable,
    problem,
  } = await readStoredRuns(indexPath);
  const problems = problem === undefined ? [] : [problem];
  const current = new Map<string, FinishedRun>();
  let changed = false;
  return {
    signatureOf: settledSignature,
    find(fileName, signature) {
      const run = stored.get(fileName);
      if (!run || run.signature !== signature) return undefined;
      current.set(fileName, run);
      return run;
    },
    remember(fileName, signature, status, commitsWithGit) {
      if (signature === null || !FINISHED_STATUSES.includes(status)) return;
      current.set(fileName, { signature, commitsWithGit });
      changed = true;
    },
    async save() {
      if (!replaceable || (!changed && current.size === stored.size))
        return problems;
      try {
        await mkdir(dirname(indexPath), { recursive: true });
        await installItemFile(
          indexPath,
          JSON.stringify({
            version: INDEX_VERSION,
            runs: Object.fromEntries(current),
          }),
        );
      } catch (error) {
        problems.push(`Write: ${String(error)}`);
      }
      return problems;
    },
  };
}
