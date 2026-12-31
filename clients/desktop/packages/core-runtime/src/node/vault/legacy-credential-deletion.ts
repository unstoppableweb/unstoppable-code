import { createHash, randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { legacyPatCiphertextGeneration } from './legacy-pat-generation';
import type { MigrationDeletionResult } from './migration-ports';
import type { MigrationDeletion } from './repository/migration-codec';
import type { LegacyDeletionJournal } from './repository/read-repository';

export type { LegacyDeletionJournal };

export type LegacyCredentialDeletionTrigger =
  | { readonly kind: 'import'; readonly generation: string }
  | { readonly kind: 'supersede'; readonly generation?: string | null };

export interface LegacyCredentialDeletionOptions {
  readonly journal: () => Promise<LegacyDeletionJournal>;
  readonly paths: readonly string[];
  readonly syncDirectory: (
    directory: string,
  ) => Promise<'flushed' | 'unsupported'>;
  readonly readFile?: (path: string) => Promise<Uint8Array>;
  readonly unlink?: (path: string) => Promise<void>;
}

export interface LegacyCredentialDeletion {
  remove(
    trigger: LegacyCredentialDeletionTrigger,
  ): Promise<MigrationDeletionResult>;
  reconcile(): Promise<MigrationDeletionResult | null>;
}

export type LegacyDeletionPhase = MigrationDeletion['phase'] | 'abandoned';

export interface LegacyDeletionRecord extends Pick<
  MigrationDeletion,
  'id' | 'completionId'
> {
  readonly version: 1;
  readonly trigger: LegacyCredentialDeletionTrigger['kind'];
  readonly phase: LegacyDeletionPhase;
  readonly pathsDigest: string;
  readonly generations: readonly (string | null)[];
}

export function legacyCredentialDeletionSlot(family: string): string {
  return `${family}-deletion`;
}

const MAX_PATHS = 8;
const GENERATION = /^[0-9a-f]{64}$/;
const RECORD_ID = /^[0-9A-Za-z-]{1,128}$/;
const RECORD_FIELDS = [
  'version',
  'id',
  'trigger',
  'phase',
  'completionId',
  'pathsDigest',
  'generations',
] as const;

function invalid(): never {
  throw new Error('Legacy deletion metadata is unavailable.');
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  return choices.find((item) => item === value) ?? invalid();
}

function recordId(value: unknown): string {
  return typeof value === 'string' && RECORD_ID.test(value) ? value : invalid();
}

export function decodeLegacyDeletionRecord(
  stored: string,
): LegacyDeletionRecord {
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return invalid();
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== RECORD_FIELDS.length ||
    RECORD_FIELDS.some(
      (key) => !Object.prototype.hasOwnProperty.call(value, key),
    )
  )
    return invalid();
  const row: Record<string, unknown> = Object.fromEntries(
    Object.entries(value),
  );
  const phase = choice(row.phase, [
    'authorized',
    'submitted',
    'completed',
    'abandoned',
  ] as const);
  const generations = row.generations;
  if (
    row.version !== 1 ||
    !Array.isArray(generations) ||
    generations.length < 1 ||
    generations.length > MAX_PATHS
  )
    return invalid();
  if (typeof row.pathsDigest !== 'string' || !GENERATION.test(row.pathsDigest))
    return invalid();
  const hashes = generations.map((item: unknown): string | null =>
    item === null || (typeof item === 'string' && GENERATION.test(item))
      ? item
      : invalid(),
  );
  if (hashes.every((item) => item === null)) return invalid();
  const completionId =
    phase === 'completed'
      ? recordId(row.completionId)
      : row.completionId === null
        ? null
        : invalid();
  return {
    version: 1,
    id: recordId(row.id),
    trigger: choice(row.trigger, ['import', 'supersede'] as const),
    phase,
    completionId,
    pathsDigest: row.pathsDigest,
    generations: hashes,
  };
}

export function encodeLegacyDeletionRecord(
  record: LegacyDeletionRecord,
): string {
  return JSON.stringify({
    version: 1,
    id: record.id,
    trigger: record.trigger,
    phase: record.phase,
    completionId: record.completionId,
    pathsDigest: record.pathsDigest,
    generations: [...record.generations],
  });
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

const UNAVAILABLE: MigrationDeletionResult = Object.freeze({
  kind: 'unavailable',
});
const OUTCOME_UNKNOWN: MigrationDeletionResult = Object.freeze({
  kind: 'outcome_unknown',
});
function result(
  kind: 'absent' | 'changed' | 'unreadable',
): MigrationDeletionResult {
  return { kind };
}

type JournalRead =
  | {
      readonly kind: 'read';
      readonly stored: string | null;
      readonly record: LegacyDeletionRecord | null;
    }
  | { readonly kind: 'unavailable' };

type Advance =
  | { readonly kind: 'written'; readonly stored: string }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unknown' };

export function createLegacyCredentialDeletion(
  options: LegacyCredentialDeletionOptions,
): LegacyCredentialDeletion {
  const paths: string[] = [];
  for (const path of options.paths) {
    if (!isAbsolute(path))
      throw new TypeError('A legacy credential path must be absolute.');
    const normalized = resolve(path);
    if (!paths.includes(normalized)) paths.push(normalized);
  }
  if (paths.length < 1 || paths.length > MAX_PATHS)
    throw new TypeError('A legacy credential deletion needs 1 to 8 paths.');
  const pathsDigest = createHash('sha256')
    .update(JSON.stringify(paths))
    .digest('hex');
  const read = options.readFile ?? readFile;
  const unlinkPath = options.unlink ?? unlink;

  let issued: LegacyDeletionJournal | undefined;
  let tail: Promise<unknown> = Promise.resolve();
  let reconciling: Promise<MigrationDeletionResult | null> | undefined;

  function enqueue<T>(task: () => Promise<T>, failed: T): Promise<T> {
    const run = tail.then(task).catch(() => failed);
    tail = run;
    return run;
  }

  async function journal(): Promise<LegacyDeletionJournal | null> {
    if (issued) return issued;
    try {
      issued = await options.journal();
      return issued;
    } catch {
      return null;
    }
  }

  function readRecord(target: LegacyDeletionJournal): JournalRead {
    try {
      const stored = target.readStored();
      return {
        kind: 'read',
        stored,
        record: stored === null ? null : decodeLegacyDeletionRecord(stored),
      };
    } catch {
      return { kind: 'unavailable' };
    }
  }

  function advance(
    target: LegacyDeletionJournal,
    expected: string | null,
    record: LegacyDeletionRecord,
  ): Advance {
    const next = encodeLegacyDeletionRecord(record);
    let landed = false;
    try {
      landed = target.write(expected, next);
    } catch {
      landed = false;
    }
    if (landed) return { kind: 'written', stored: next };
    try {
      const now = target.readStored();
      if (now === next) return { kind: 'written', stored: next };
      return { kind: 'refused' };
    } catch {
      return { kind: 'unknown' };
    }
  }

  async function hashAll(): Promise<(string | null)[] | null> {
    const hashes: (string | null)[] = [];
    for (const path of paths) {
      try {
        hashes.push(legacyPatCiphertextGeneration(await read(path)));
      } catch (error) {
        if (!isMissing(error)) return null;
        hashes.push(null);
      }
    }
    return hashes;
  }

  function terminal(
    target: LegacyDeletionJournal,
    stored: string,
    record: LegacyDeletionRecord,
    outcome: MigrationDeletionResult,
    unlinked = false,
  ): MigrationDeletionResult {
    const written = advance(target, stored, {
      ...record,
      phase: 'abandoned',
      completionId: null,
    });
    if (written.kind === 'written') return outcome;
    return written.kind === 'unknown' || unlinked
      ? OUTCOME_UNKNOWN
      : UNAVAILABLE;
  }

  async function settle(
    target: LegacyDeletionJournal,
    stored: string,
    record: LegacyDeletionRecord,
  ): Promise<MigrationDeletionResult> {
    if (
      record.pathsDigest !== pathsDigest ||
      record.generations.length !== paths.length
    )
      return terminal(target, stored, record, result('changed'));
    const current = await hashAll();
    if (current === null)
      return record.phase === 'submitted'
        ? OUTCOME_UNKNOWN
        : terminal(target, stored, record, result('unreadable'));
    const matches = record.generations.map(
      (generation, index) =>
        current[index] === null || current[index] === generation,
    );
    let submitted = stored;
    if (record.phase === 'authorized') {
      if (!matches.every(Boolean))
        return terminal(target, stored, record, result('changed'));
      const written = advance(target, stored, {
        ...record,
        phase: 'submitted',
      });
      if (written.kind !== 'written')
        return written.kind === 'unknown' ? OUTCOME_UNKNOWN : UNAVAILABLE;
      submitted = written.stored;
    }
    try {
      for (const [index, path] of paths.entries())
        if (matches[index] && current[index] !== null)
          await unlinkPath(path).catch((error: unknown) => {
            if (!isMissing(error)) throw error;
          });
      const directories = new Set(
        paths
          .filter((_path, index) => record.generations[index] !== null)
          .map((path) => dirname(path)),
      );
      for (const directory of directories)
        await options.syncDirectory(directory).catch((error: unknown) => {
          if (!isMissing(error)) throw error;
        });
    } catch {
      return OUTCOME_UNKNOWN;
    }
    if (!matches.every(Boolean))
      return terminal(target, submitted, record, result('changed'), true);
    const completionId = randomUUID();
    const completed = advance(target, submitted, {
      ...record,
      phase: 'completed',
      completionId,
    });
    if (completed.kind !== 'written') return OUTCOME_UNKNOWN;
    return {
      kind: 'completed',
      operationId: record.id,
      generation:
        record.generations.find((generation) => generation !== null) ?? '',
      completionId,
    };
  }

  function unfinished(
    record: LegacyDeletionRecord | null,
  ): record is LegacyDeletionRecord {
    return record?.phase === 'authorized' || record?.phase === 'submitted';
  }

  async function run(
    trigger: LegacyCredentialDeletionTrigger,
  ): Promise<MigrationDeletionResult> {
    const target = await journal();
    if (!target) return UNAVAILABLE;
    let state = readRecord(target);
    if (state.kind === 'unavailable') return UNAVAILABLE;
    if (state.stored !== null && unfinished(state.record)) {
      const finished = await settle(target, state.stored, state.record);
      state = readRecord(target);
      if (state.kind === 'unavailable')
        return finished.kind === 'outcome_unknown' ? finished : UNAVAILABLE;
      if (unfinished(state.record)) return finished;
    }
    const current = await hashAll();
    if (current === null) return result('unreadable');
    const first = current.find((generation) => generation !== null);
    if (first === undefined) return result('absent');
    if (trigger.generation !== undefined && first !== trigger.generation)
      return result('changed');
    const record: LegacyDeletionRecord = {
      version: 1,
      id: randomUUID(),
      trigger: trigger.kind,
      phase: 'authorized',
      completionId: null,
      pathsDigest,
      generations: current,
    };
    const authorized = advance(target, state.stored, record);
    if (authorized.kind !== 'written')
      return authorized.kind === 'unknown' ? OUTCOME_UNKNOWN : UNAVAILABLE;
    return settle(target, authorized.stored, record);
  }

  return {
    remove: (trigger) => enqueue(() => run(trigger), OUTCOME_UNKNOWN),
    reconcile(): Promise<MigrationDeletionResult | null> {
      reconciling ??= enqueue(async () => {
        const target = await journal();
        if (!target) return UNAVAILABLE;
        const state = readRecord(target);
        if (state.kind === 'unavailable') return UNAVAILABLE;
        if (state.stored === null || !unfinished(state.record)) return null;
        return settle(target, state.stored, state.record);
      }, OUTCOME_UNKNOWN);
      return reconciling;
    },
  };
}
