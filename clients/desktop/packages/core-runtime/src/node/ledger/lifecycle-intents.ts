import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { canonicalizeLedgerInstant } from './store/time';
import { isRecord } from '../type-guards';
import type { LedgerContainerIncarnation } from './lifecycle';
import { isSafeLedgerContainerId } from './lifecycle-containers';
import { ledgerContainerKey } from './scope-bindings';

export type LedgerLifecycleIntentKind = 'rebind' | 'move';

export interface LedgerLifecycleIntent {
  readonly kind: LedgerLifecycleIntentKind;
  readonly from: LedgerContainerIncarnation;
  readonly to: LedgerContainerIncarnation;
  readonly recordedAt: string;
  readonly conflicted?: true;
}

export type LedgerLifecycleIntentKey = Pick<
  LedgerLifecycleIntent,
  'kind' | 'from' | 'to'
>;

export type LedgerLifecycleIntentAddResult = 'recorded' | 'full';

export type LedgerIntentJournalGap =
  | { readonly kind: 'none' }
  | { readonly kind: 'created_by'; readonly since: string }
  | { readonly kind: 'any' };

export type LedgerLifecycleIntentRead =
  | {
      readonly status: 'ok';
      readonly intents: readonly LedgerLifecycleIntent[];
      readonly gap: LedgerIntentJournalGap;
    }
  | { readonly status: 'unreadable' };

export function ledgerIntentGapCovers(
  gap: LedgerIntentJournalGap,
  scopeCreatedAt: string,
): boolean {
  if (gap.kind === 'none') return false;
  if (gap.kind === 'any') return true;
  const created = Date.parse(scopeCreatedAt);
  const since = Date.parse(gap.since);
  if (!Number.isFinite(created) || !Number.isFinite(since)) return true;
  return created <= since;
}

export interface LedgerLifecycleIntentFile {
  read(): Promise<string | null>;
  replace(content: string): Promise<void>;
  preserveDamaged(content: string, detectedAt: string): Promise<void>;
}

export interface LedgerLifecycleIntentJournalOptions {
  readonly file: LedgerLifecycleIntentFile;
  readonly maxIntents?: number;
  readonly onQuarantine?: () => void;
  readonly now?: () => Date;
}

export class LedgerLifecycleIntentError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Ledger lifecycle intent journal refused: ${reason}`);
    this.name = 'LedgerLifecycleIntentError';
    this.reason = reason;
  }
}

export const DEFAULT_MAX_INTENTS = 1024;
const JOURNAL_VERSION = 1;
const UNREADABLE: LedgerLifecycleIntentRead = { status: 'unreadable' };
const INTENT_KINDS: readonly LedgerLifecycleIntentKind[] = ['rebind', 'move'];

function canonicalInstant(value: string): string {
  return canonicalizeLedgerInstant(value) ?? value;
}

export function ledgerIncarnationKey(
  incarnation: LedgerContainerIncarnation,
): string {
  return JSON.stringify([
    ledgerContainerKey(incarnation.container),
    canonicalInstant(incarnation.containerCreatedAt),
  ]);
}

export function ledgerIntentIdentity(intent: LedgerLifecycleIntentKey): string {
  return JSON.stringify([
    intent.kind,
    ledgerIncarnationKey(intent.from),
    ledgerIncarnationKey(intent.to),
  ]);
}

function safeId(value: unknown): string | null {
  return typeof value === 'string' && isSafeLedgerContainerId(value)
    ? value
    : null;
}

function parseContainer(value: unknown): LedgerContainer | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'code_worktree': {
      const workspaceId = safeId(value.workspaceId);
      const worktreeId = safeId(value.worktreeId);
      return workspaceId === null || worktreeId === null
        ? null
        : { kind: 'code_worktree', workspaceId, worktreeId };
    }
    case 'cowork_entry': {
      const workspaceId = safeId(value.workspaceId);
      const entryId = safeId(value.entryId);
      return workspaceId === null || entryId === null
        ? null
        : { kind: 'cowork_entry', workspaceId, entryId };
    }
    case 'advisor_entry': {
      const entryId = safeId(value.entryId);
      return value.appWorkspaceId !== APP_ADVISOR_PROJECT_ID || entryId === null
        ? null
        : {
            kind: 'advisor_entry',
            appWorkspaceId: APP_ADVISOR_PROJECT_ID,
            entryId,
          };
    }
    default:
      return null;
  }
}

function parseIncarnation(value: unknown): LedgerContainerIncarnation | null {
  if (!isRecord(value)) return null;
  const container = parseContainer(value.container);
  const createdAt = value.containerCreatedAt;
  if (
    container === null ||
    typeof createdAt !== 'string' ||
    canonicalizeLedgerInstant(createdAt) === null
  ) {
    return null;
  }
  return { container, containerCreatedAt: createdAt };
}

function parseIntent(value: unknown): LedgerLifecycleIntent | null {
  if (!isRecord(value) || typeof value.recordedAt !== 'string') return null;
  const kind = INTENT_KINDS.find((candidate) => candidate === value.kind);
  const from = parseIncarnation(value.from);
  const to = parseIncarnation(value.to);
  if (kind === undefined || from === null || to === null) return null;
  return {
    kind,
    from,
    to,
    recordedAt: value.recordedAt,
    ...(value.conflicted === true ? { conflicted: true } : {}),
  };
}

interface LedgerIntentJournalState {
  readonly intents: LedgerLifecycleIntent[];
  readonly unreadable: readonly unknown[];
  readonly damagedAt?: string;
}

function parseJournal(
  raw: string,
): LedgerIntentJournalState | 'corrupt' | 'newer' {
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
  if (!Array.isArray(parsed.intents)) return 'corrupt';
  const damagedAt = parsed.damagedAt;
  if (
    damagedAt !== undefined &&
    (typeof damagedAt !== 'string' ||
      canonicalizeLedgerInstant(damagedAt) === null)
  ) {
    return 'corrupt';
  }
  const entries: readonly unknown[] = parsed.intents;
  const intents: LedgerLifecycleIntent[] = [];
  const unreadable: unknown[] = [];
  for (const entry of entries) {
    const intent = parseIntent(entry);
    if (intent === null) unreadable.push(entry);
    else intents.push(intent);
  }
  return damagedAt === undefined
    ? { intents, unreadable }
    : { intents, unreadable, damagedAt };
}

function serializeJournal(state: LedgerIntentJournalState): string {
  return `${JSON.stringify(
    {
      version: JOURNAL_VERSION,
      intents: [...state.intents, ...state.unreadable],
      ...(state.damagedAt === undefined ? {} : { damagedAt: state.damagedAt }),
    },
    null,
    2,
  )}\n`;
}

function gapOf(state: LedgerIntentJournalState): LedgerIntentJournalGap {
  if (state.unreadable.length > 0) return { kind: 'any' };
  return state.damagedAt === undefined
    ? { kind: 'none' }
    : { kind: 'created_by', since: state.damagedAt };
}

export class LedgerLifecycleIntentJournal {
  private readonly file: LedgerLifecycleIntentFile;
  private readonly maxIntents: number;
  private readonly onQuarantine: (() => void) | undefined;
  private readonly now: () => Date;
  private tail: Promise<void> = Promise.resolve();
  private state: LedgerIntentJournalState | undefined;

  constructor(options: LedgerLifecycleIntentJournalOptions) {
    this.file = options.file;
    this.maxIntents = Math.max(1, options.maxIntents ?? DEFAULT_MAX_INTENTS);
    this.onQuarantine = options.onQuarantine;
    this.now = options.now ?? ((): Date => new Date());
  }

  read(): Promise<LedgerLifecycleIntentRead> {
    return this.serialize(async (): Promise<LedgerLifecycleIntentRead> => {
      try {
        const state = await this.load();
        return state === null
          ? UNREADABLE
          : { status: 'ok', intents: [...state.intents], gap: gapOf(state) };
      } catch {
        return UNREADABLE;
      }
    });
  }

  add(intent: LedgerLifecycleIntent): Promise<LedgerLifecycleIntentAddResult> {
    return this.serialize(async (): Promise<LedgerLifecycleIntentAddResult> => {
      const state = await this.load();
      if (state === null) {
        throw new LedgerLifecycleIntentError('INTENT_JOURNAL_NEWER');
      }
      const identity = ledgerIntentIdentity(intent);
      const next = state.intents.filter(
        (existing) => ledgerIntentIdentity(existing) !== identity,
      );
      if (next.length + state.unreadable.length >= this.maxIntents) {
        return next.length < state.intents.length ? 'recorded' : 'full';
      }
      next.push(intent);
      await this.write({ ...state, intents: next });
      return 'recorded';
    });
  }

  markConflicted(
    intent: LedgerLifecycleIntentKey,
    recordedAt: string,
  ): Promise<LedgerLifecycleIntentAddResult> {
    return this.serialize(async (): Promise<LedgerLifecycleIntentAddResult> => {
      const state = await this.load();
      if (state === null) {
        throw new LedgerLifecycleIntentError('INTENT_JOURNAL_NEWER');
      }
      const intents = state.intents;
      const identity = ledgerIntentIdentity(intent);
      const index = intents.findIndex(
        (existing) => ledgerIntentIdentity(existing) === identity,
      );
      const existing = index === -1 ? undefined : intents[index];
      if (existing?.conflicted === true) return 'recorded';
      if (
        existing === undefined &&
        intents.length + state.unreadable.length >= this.maxIntents
      ) {
        return 'full';
      }
      const conflicted: LedgerLifecycleIntent = {
        kind: intent.kind,
        from: intent.from,
        to: intent.to,
        recordedAt: existing?.recordedAt ?? recordedAt,
        conflicted: true,
      };
      const next =
        existing === undefined
          ? [...intents, conflicted]
          : intents.map((entry, position) =>
              position === index ? conflicted : entry,
            );
      await this.write({ ...state, intents: next });
      return 'recorded';
    });
  }

  remove(intent: LedgerLifecycleIntentKey): Promise<boolean> {
    return this.removeAll([intent]).then((removed) => removed > 0);
  }

  removeAll(intents: readonly LedgerLifecycleIntentKey[]): Promise<number> {
    return this.serialize(async (): Promise<number> => {
      const state = await this.load();
      if (state === null) return 0;
      const removing = new Set(intents.map(ledgerIntentIdentity));
      const next = state.intents.filter(
        (existing) => !removing.has(ledgerIntentIdentity(existing)),
      );
      const removed = state.intents.length - next.length;
      if (removed > 0) await this.write({ ...state, intents: next });
      return removed;
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(
      (): void => undefined,
      (): void => undefined,
    );
    return result;
  }

  private async load(): Promise<LedgerIntentJournalState | null> {
    if (this.state !== undefined) return this.state;
    const raw = await this.file.read();
    if (raw === null) {
      this.state = { intents: [], unreadable: [] };
      return this.state;
    }
    const parsed = parseJournal(raw);
    if (parsed === 'newer') return null;
    if (parsed === 'corrupt') return this.setAsideDamaged(raw);
    this.state = parsed;
    return this.state;
  }

  private async setAsideDamaged(
    raw: string,
  ): Promise<LedgerIntentJournalState> {
    const damagedAt = this.now().toISOString();
    await this.file.preserveDamaged(raw, damagedAt);
    const fresh: LedgerIntentJournalState = {
      intents: [],
      unreadable: [],
      damagedAt,
    };
    await this.write(fresh);
    this.onQuarantine?.();
    return fresh;
  }

  private async write(state: LedgerIntentJournalState): Promise<void> {
    try {
      await this.file.replace(serializeJournal(state));
    } catch (error) {
      this.state = undefined;
      throw error;
    }
    this.state = state;
  }
}
