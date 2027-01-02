import { canonicalizeLedgerInstant } from './store/time';
import { isRecord } from '../type-guards';
import type { LedgerLifecycleIntentFile } from './lifecycle-intents';

export interface LedgerGuestRebind {
  readonly fromAccountId: string;
  readonly toAccountId: string;
}

interface LedgerGuestRebindIntent extends LedgerGuestRebind {
  readonly recordedAt: string;
}

const JOURNAL_VERSION = 1;

function sameRebind(
  left: LedgerGuestRebind,
  right: LedgerGuestRebind,
): boolean {
  return (
    left.fromAccountId === right.fromAccountId &&
    left.toAccountId === right.toAccountId
  );
}

function parseIntent(value: unknown): LedgerGuestRebindIntent | null {
  if (
    !isRecord(value) ||
    typeof value.fromAccountId !== 'string' ||
    typeof value.toAccountId !== 'string' ||
    typeof value.recordedAt !== 'string'
  ) {
    return null;
  }
  return {
    fromAccountId: value.fromAccountId,
    toAccountId: value.toAccountId,
    recordedAt: value.recordedAt,
  };
}

interface LedgerGuestRebindJournalState {
  readonly rebinds: readonly LedgerGuestRebindIntent[];
  readonly unreadable: readonly unknown[];
  readonly damagedAt?: string;
}

function parseJournal(
  raw: string,
): LedgerGuestRebindJournalState | 'corrupt' | 'newer' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'corrupt';
  }
  if (!isRecord(parsed)) return 'corrupt';
  if (parsed.version !== JOURNAL_VERSION) {
    return typeof parsed.version === 'number' &&
      parsed.version > JOURNAL_VERSION
      ? 'newer'
      : 'corrupt';
  }
  if (!Array.isArray(parsed.rebinds)) return 'corrupt';
  const damagedAt = parsed.damagedAt;
  if (
    damagedAt !== undefined &&
    (typeof damagedAt !== 'string' ||
      canonicalizeLedgerInstant(damagedAt) === null)
  ) {
    return 'corrupt';
  }
  const entries: readonly unknown[] = parsed.rebinds;
  const rebinds: LedgerGuestRebindIntent[] = [];
  const unreadable: unknown[] = [];
  for (const entry of entries) {
    const intent = parseIntent(entry);
    if (intent === null) unreadable.push(entry);
    else rebinds.push(intent);
  }
  return damagedAt === undefined
    ? { rebinds, unreadable }
    : { rebinds, unreadable, damagedAt };
}

function serializeJournal(state: LedgerGuestRebindJournalState): string {
  return `${JSON.stringify(
    {
      version: JOURNAL_VERSION,
      rebinds: [...state.rebinds, ...state.unreadable],
      ...(state.damagedAt === undefined ? {} : { damagedAt: state.damagedAt }),
    },
    null,
    2,
  )}\n`;
}

export interface LedgerGuestRebindJournal {
  record(rebind: LedgerGuestRebind): Promise<void>;
  pending(): Promise<readonly LedgerGuestRebind[]>;
  remove(rebind: LedgerGuestRebind): Promise<void>;
}

export class LedgerGuestRebindIntentError extends Error {
  readonly reason = 'INTENT_JOURNAL_NEWER';

  constructor() {
    super('Ledger guest rebind intent journal refused: INTENT_JOURNAL_NEWER');
    this.name = 'LedgerGuestRebindIntentError';
  }
}

export interface LedgerGuestRebindJournalOptions {
  readonly now?: () => Date;
  readonly onJournalFailure?: (
    detail:
      | 'INTENT_JOURNAL_QUARANTINED'
      | 'INTENT_JOURNAL_NEWER'
      | 'INTENT_ENTRIES_UNREADABLE',
  ) => void;
}

export function createLedgerGuestRebindJournal(
  file: LedgerLifecycleIntentFile,
  {
    now = (): Date => new Date(),
    onJournalFailure,
  }: LedgerGuestRebindJournalOptions = {},
): LedgerGuestRebindJournal {
  let tail: Promise<void> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = tail.then(operation);
    tail = result.then(
      (): void => undefined,
      (): void => undefined,
    );
    return result;
  };
  const read = async (): Promise<LedgerGuestRebindJournalState> => {
    const raw = await file.read();
    if (raw === null) return { rebinds: [], unreadable: [] };
    const state = parseJournal(raw);
    if (state === 'newer') {
      onJournalFailure?.('INTENT_JOURNAL_NEWER');
      throw new LedgerGuestRebindIntentError();
    }
    if (state === 'corrupt') {
      const damagedAt = now().toISOString();
      await file.preserveDamaged(raw, damagedAt);
      const fresh: LedgerGuestRebindJournalState = {
        rebinds: [],
        unreadable: [],
        damagedAt,
      };
      await file.replace(serializeJournal(fresh));
      onJournalFailure?.('INTENT_JOURNAL_QUARANTINED');
      return fresh;
    }
    if (state.unreadable.length > 0) {
      onJournalFailure?.('INTENT_ENTRIES_UNREADABLE');
    }
    return state;
  };

  return {
    record: (rebind) =>
      serialize(async (): Promise<void> => {
        const state = await read();
        const rebinds = state.rebinds;
        if (rebinds.some((existing) => sameRebind(existing, rebind))) return;
        await file.replace(
          serializeJournal({
            ...state,
            rebinds: [
              ...rebinds,
              {
                fromAccountId: rebind.fromAccountId,
                toAccountId: rebind.toAccountId,
                recordedAt: now().toISOString(),
              },
            ],
          }),
        );
      }),
    pending: () =>
      serialize(async (): Promise<readonly LedgerGuestRebind[]> =>
        (await read()).rebinds.map(({ fromAccountId, toAccountId }) => ({
          fromAccountId,
          toAccountId,
        })),
      ),
    remove: (rebind) =>
      serialize(async (): Promise<void> => {
        const state = await read();
        const rebinds = state.rebinds;
        const next = rebinds.filter(
          (existing) => !sameRebind(existing, rebind),
        );
        if (next.length < rebinds.length) {
          await file.replace(serializeJournal({ ...state, rebinds: next }));
        }
      }),
  };
}

export interface LedgerGuestRebinderOptions {
  readonly journal: LedgerGuestRebindJournal;
  readonly databaseExists: () => Promise<boolean>;
  readonly rebind: (rebind: LedgerGuestRebind) => Promise<void>;
  readonly onRebindError: (error: unknown) => void;
  readonly onJournalFailure: (detail: string) => void;
}

export interface LedgerGuestRebinder {
  record(fromAccountId: string, toAccountId: string): Promise<void>;
  replay(): Promise<void>;
}

export function createLedgerGuestRebinder(
  options: LedgerGuestRebinderOptions,
): LedgerGuestRebinder {
  const apply = async (rebind: LedgerGuestRebind): Promise<void> => {
    try {
      await options.rebind(rebind);
    } catch (error) {
      options.onRebindError(error);
      return;
    }
    await options.journal.remove(rebind).catch((): void => {
      options.onJournalFailure('INTENT_NOT_REMOVED');
    });
  };

  return {
    record: async (fromAccountId, toAccountId): Promise<void> => {
      const rebind: LedgerGuestRebind = {
        fromAccountId: fromAccountId.trim(),
        toAccountId: toAccountId.trim(),
      };
      if (
        rebind.fromAccountId.length === 0 ||
        rebind.toAccountId.length === 0 ||
        rebind.fromAccountId === rebind.toAccountId
      ) {
        return;
      }
      if (!(await options.databaseExists().catch((): boolean => false))) {
        return;
      }
      try {
        await options.journal.record(rebind);
      } catch {
        options.onJournalFailure('INTENT_NOT_RECORDED');
      }
      void apply(rebind);
    },
    replay: async (): Promise<void> => {
      if (!(await options.databaseExists().catch((): boolean => false))) {
        return;
      }
      let pending: readonly LedgerGuestRebind[];
      try {
        pending = await options.journal.pending();
      } catch {
        options.onJournalFailure('INTENT_UNREADABLE');
        return;
      }
      for (const rebind of pending) await apply(rebind);
    },
  };
}
