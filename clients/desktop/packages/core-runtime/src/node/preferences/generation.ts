import { isRecord } from '../w5/commit-log/is-record';
import { isMissingDocumentError, type PreferencesDocument } from './document';
import type { LastGoodRefresher } from './last-good-refresh';
import {
  PreferencesGenerationUnknownError,
  PreferencesGenerationExhaustedError,
} from './errors';

export type PreferencesGenerationRead =
  | { status: 'ok'; generation: number }
  | { status: 'absent' }
  | { status: 'unreadable' };

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 0 without a `generation` (before CAN-5154). Null when one is present but
 * invalid or unsafe: it may hide a newer generation, so it never counts as 0.
 */
export interface PreferencesEnablementChain {
  readonly lastEnablementAwareGeneration: number | null;
  readonly enablementChainSinceGeneration: number | null;
}

export interface PreferencesEnablementSnapshot {
  readonly status: 'ok' | 'absent' | 'unreadable';
  readonly generation: number;
  readonly lastEnablementAwareGeneration: number | null;
  readonly enablementChainSinceGeneration: number | null;
  readonly disabledPipelineIds: readonly string[];
}

export interface ExpectedEnablementGeneration {
  readonly generation: number;
  readonly lastEnablementAwareGeneration: number | null;
  readonly existed: boolean;
}

export function documentGeneration(
  parsed: Record<string, unknown>,
): number | null {
  if (parsed.generation === undefined) return 0;
  return isGeneration(parsed.generation) ? parsed.generation : null;
}

/**
 * Extracts enablement-chain tracking fields written by CAN-8244-aware builds.
 * Older builds omit both fields, causing both to read as `null` (breaking the
 * chain on the next aware save).
 */
export function documentEnablementChain(
  parsed: Record<string, unknown>,
): PreferencesEnablementChain {
  const lastAware = isGeneration(parsed.lastEnablementAwareGeneration)
    ? parsed.lastEnablementAwareGeneration
    : null;
  const chainSince = isGeneration(parsed.enablementChainSinceGeneration)
    ? parsed.enablementChainSinceGeneration
    : null;
  return {
    lastEnablementAwareGeneration: lastAware,
    enablementChainSinceGeneration:
      lastAware !== null && chainSince !== null && chainSince <= lastAware
        ? chainSince
        : null,
  };
}

export function expectedEnablementGenerationFromSnapshot(
  snapshot: PreferencesEnablementSnapshot,
): ExpectedEnablementGeneration | null {
  if (snapshot.status === 'unreadable') return null;
  return {
    generation: snapshot.status === 'absent' ? 0 : snapshot.generation,
    lastEnablementAwareGeneration:
      snapshot.status === 'absent'
        ? null
        : snapshot.lastEnablementAwareGeneration,
    existed: snapshot.status === 'ok',
  };
}

/**
 * True only when no older-build preference save and no `disabledPipelineIds`
 * change could have occurred between `expected` and `current`.
 */
export function isPreferencesEnablementChainUnbroken(
  expected: ExpectedEnablementGeneration,
  current: PreferencesEnablementSnapshot,
): boolean {
  if (current.status === 'unreadable') return false;
  if (current.status === 'absent') {
    return !expected.existed && expected.generation === 0;
  }
  if (current.generation < expected.generation) return false;
  if (current.generation === expected.generation) {
    return (
      expected.existed &&
      current.lastEnablementAwareGeneration ===
        expected.lastEnablementAwareGeneration
    );
  }
  if (
    expected.existed &&
    expected.lastEnablementAwareGeneration !== expected.generation
  ) {
    return false;
  }
  return (
    current.lastEnablementAwareGeneration === current.generation &&
    current.enablementChainSinceGeneration !== null &&
    current.enablementChainSinceGeneration <= expected.generation
  );
}

/**
 * The enablement snapshot a save's updater sees inside the serialized commit
 * (`PreferencesUpdateContext`): the stored generation and chain, never a read
 * taken before the commit. `generation` null is a document whose generation
 * is unreadable, which no chain check accepts.
 */
export function enablementSnapshotOfCommit(
  context: {
    readonly persisted: boolean;
    readonly generation: number | null;
  } & PreferencesEnablementChain,
  disabledPipelineIds: readonly string[],
): PreferencesEnablementSnapshot {
  if (!context.persisted)
    return {
      status: 'absent',
      generation: 0,
      lastEnablementAwareGeneration: null,
      enablementChainSinceGeneration: null,
      disabledPipelineIds,
    };
  if (context.generation === null)
    return {
      status: 'unreadable',
      generation: 0,
      lastEnablementAwareGeneration: null,
      enablementChainSinceGeneration: null,
      disabledPipelineIds: [],
    };
  return {
    status: 'ok',
    generation: context.generation,
    lastEnablementAwareGeneration: context.lastEnablementAwareGeneration,
    enablementChainSinceGeneration: context.enablementChainSinceGeneration,
    disabledPipelineIds,
  };
}

/** Only `ENOENT` is absent: any other failure may hide a newer generation. */
export async function readPreferencesGeneration(
  document: PreferencesDocument,
): Promise<PreferencesGenerationRead> {
  let raw: string;
  try {
    raw = await document.readText('generation');
  } catch (error) {
    return isMissingDocumentError(error)
      ? { status: 'absent' }
      : { status: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.version === 1 &&
      isGeneration(parsed.generation)
    )
      return { status: 'ok', generation: parsed.generation };
  } catch {
    // A torn record proves nothing about last-good.
  }
  return { status: 'unreadable' };
}

/**
 * Records `generation` durably before main is replaced. Main never holds a
 * generation the record lacks, so a last-good behind the record is stale.
 */
export async function writePreferencesGeneration(
  document: PreferencesDocument,
  generation: number,
): Promise<void> {
  await document.install(
    'generation',
    JSON.stringify({ version: 1, generation }),
  );
}

/**
 * The floor last-good sets for a save: its generation, or 0 when it is
 * missing or is not a JSON object (no reader can restore those bytes, and
 * only a later write replaces them). Null, refusing the save, when a read
 * fails other than `ENOENT` or its generation is invalid: either may hide a
 * newer generation.
 */
async function readLastGoodFloor(
  document: PreferencesDocument,
  refresher: LastGoodRefresher,
): Promise<number | null> {
  await refresher.wait(document);
  let raw: string;
  try {
    raw = await document.readText('lastGood');
  } catch (error) {
    return isMissingDocumentError(error) ? 0 : null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  return isRecord(parsed) ? documentGeneration(parsed) : 0;
}

/**
 * Above main's and the record's: after a downgrade, main may lag the record.
 * Without a readable record, last-good may be ahead of main too, and a record
 * below it would make it look current. A generation that cannot be known
 * refuses the save.
 */
export async function nextPreferencesGeneration(
  document: PreferencesDocument,
  refresher: LastGoodRefresher,
  mainGeneration: number | null,
): Promise<number> {
  if (mainGeneration === null) throw new PreferencesGenerationUnknownError();
  const recorded = await readPreferencesGeneration(document);
  const floor =
    recorded.status === 'ok'
      ? recorded.generation
      : await readLastGoodFloor(document, refresher);
  if (floor === null) throw new PreferencesGenerationUnknownError();
  const next = Math.max(mainGeneration, floor) + 1;
  // Reads reject an unsafe generation, so writing one would lose the record.
  if (!Number.isSafeInteger(next))
    throw new PreferencesGenerationExhaustedError();
  return next;
}
