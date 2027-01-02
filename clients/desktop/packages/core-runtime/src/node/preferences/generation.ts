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

export async function readPreferencesGeneration(
  document: Pick<PreferencesDocument, 'readText'>,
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
  } catch {}
  return { status: 'unreadable' };
}

export async function isPreferencesCopyCurrent(
  document: Pick<PreferencesDocument, 'readText'>,
  copyGeneration: number,
  parsedMain: unknown,
): Promise<boolean> {
  const recorded = await readPreferencesGeneration(document);
  if (recorded.status === 'ok') return copyGeneration >= recorded.generation;
  return (
    recorded.status === 'absent' &&
    copyGeneration === 0 &&
    !(isRecord(parsedMain) && documentGeneration(parsedMain) !== 0)
  );
}

export async function writePreferencesGeneration(
  document: PreferencesDocument,
  generation: number,
): Promise<void> {
  await document.install(
    'generation',
    JSON.stringify({ version: 1, generation }),
  );
}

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
  if (!Number.isSafeInteger(next))
    throw new PreferencesGenerationExhaustedError();
  return next;
}
