import { basename } from 'node:path';
import {
  clearRemovalProcessLock,
  endRemovalProcesses,
  listRemovalProcessLocks,
  permitRemovalProcesses,
  readRemovalOwner,
  type RemovalProcessLockFile,
} from '@canopy/core-platform/removal-process-lock';
import type { RemovalProcessPermit } from '@canopy/core-platform/removal-process-join';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  inspectDestructiveJournals,
  lifecycleJournalSlotName,
} from '@canopy/core-runtime/node/w5/destructive-journal';
import {
  DESTRUCTIVE_JOURNAL_DIRECTORY,
  destructiveJournalDigest,
  type DestructiveJournalStore,
  type OwnedDestructiveJournal,
} from '@canopy/core-runtime/node/w5/destructive-journal-store';
import {
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  journalSchema,
  type DestructiveRecoveryRecord,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';

export const DAEMON_REMOVAL_PHASE = 'core-daemon-removal';
export const WORKTREE_REMOVAL_HELD_MESSAGE =
  'This worktree is being archived. Retry after archiving finishes.';
const LEFTOVER_RECHECK_MS = 5_000;

interface SlotOwner {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly references: readonly string[];
  readonly createdAt: string;
}

function parseOwner(saved: string): SlotOwner {
  const value: unknown = JSON.parse(saved);
  const field = (name: string): unknown => Reflect.get(Object(value), name);
  const text = (name: string): string => {
    const found = field(name);
    if (typeof found !== 'string' || found === '')
      throw new Error(`The owner has no ${name}.`);
    return found;
  };
  const references = field('references');
  if (
    !Array.isArray(references) ||
    !references.every((entry): entry is string => typeof entry === 'string')
  )
    throw new Error('The owner has no references.');
  return {
    operationId: text('operationId'),
    workspaceId: text('workspaceId'),
    worktreeId: text('worktreeId'),
    references,
    createdAt: text('createdAt'),
  };
}

export type WorktreeRemovalSlotRefusal =
  | 'held'
  | 'being-removed'
  | 'unfinished-removal'
  | 'journal-unreadable'
  | 'process-running'
  | 'released';

const REFUSALS: Readonly<Record<WorktreeRemovalSlotRefusal, string>> = {
  held: WORKTREE_REMOVAL_HELD_MESSAGE,
  'being-removed': 'Another removal of this worktree is already under way.',
  'unfinished-removal':
    'This worktree or its project has an unfinished removal.',
  'journal-unreadable': 'The removal journal could not be read.',
  'process-running':
    'A process that this removal started may still be changing files.',
  released: 'This removal no longer holds its journal slot.',
};

export class WorktreeRemovalSlotError extends Error {
  constructor(readonly reason: WorktreeRemovalSlotRefusal) {
    super(REFUSALS[reason]);
    this.name = 'WorktreeRemovalSlotError';
  }
}

export interface WorktreeRemovalScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface HeldWorktreeRemoval {
  readonly operationId: string;
  readonly worktreeId: string;
  readonly createdAt: string;
}

export interface WorktreeRemovalSlot {
  readonly operationId: string;
  readonly processes: RemovalProcessPermit;
  save(record: DestructiveRecoveryRecord): Promise<void>;
  withdraw(): Promise<void>;
  release(): Promise<void>;
}

export type TakenRemovalRecord = DestructiveRecoveryRecord & {
  readonly worktreeId: string;
  readonly createdAt: string;
};

export interface WorktreeRemovalSlots {
  take(
    record: TakenRemovalRecord,
    options?: { readonly savedReferences?: readonly string[] },
  ): Promise<WorktreeRemovalSlot>;
  settled(): Promise<void>;
  holds(workspaceId: string, worktreeId?: string): boolean;
  journalHeldBy(
    name: string,
    records: readonly DestructiveRecoveryRecord[],
  ): string | null;
  operationIds(): ReadonlySet<string>;
  list(workspaceId: string): readonly HeldWorktreeRemoval[];
  close(): void;
}

export interface WorktreeRemovalSlotsOptions {
  readonly dataRoot: string;
  readonly journal: () => DestructiveJournalStore;
  readonly recoverJournal?: () => Promise<void>;
  readonly isBeingRemoved?: (scope: WorktreeRemovalScope) => boolean;
  readonly warn?: (message: string, context: Record<string, unknown>) => void;
}

interface HeldSlot {
  readonly slot: string;
  readonly owner: SlotOwner | null;
  readonly leftover?: RemovalProcessLockFile;
  readonly giveBack?: (journal: OwnedDestructiveJournal) => Promise<void>;
}

const slotOf = (workspaceId: string, worktreeId?: string): string =>
  lifecycleJournalSlotName(workspaceId, worktreeId).slice(0, -'.json'.length);

function serialize(record: DestructiveRecoveryRecord, owned: boolean): string {
  const steps = record.steps.filter(
    ({ phase }) => phase !== DAEMON_REMOVAL_PHASE,
  );
  return JSON.stringify({
    ...record,
    steps:
      owned && record.state !== 'completed'
        ? [{ phase: DAEMON_REMOVAL_PHASE, state: 'pending' }, ...steps]
        : steps,
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function worktreeRemovalHeldError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: WORKTREE_REMOVAL_HELD_MESSAGE,
    details: { reason: 'removal_held' },
    retry: { kind: 'never' },
  });
}

export function createWorktreeRemovalSlots(
  options: WorktreeRemovalSlotsOptions,
): WorktreeRemovalSlots {
  const held = new Map<string, HeldSlot>();
  const warn = options.warn ?? ((): void => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let settling: Promise<void> | undefined;
  let scanned = false;

  const readOwner = (lockPath: string): SlotOwner | null => {
    try {
      const saved = readRemovalOwner(lockPath);
      return saved === null ? null : parseOwner(saved);
    } catch (error) {
      warn('The owner of an earlier worktree removal could not be read', {
        error: describeError(error),
      });
      return null;
    }
  };

  const giveBack = async (
    journal: OwnedDestructiveJournal,
    name: string,
  ): Promise<void> => {
    const bytes = await journal.read(name);
    if (bytes === null) return;
    let record: DestructiveRecoveryRecord;
    try {
      record = journalSchema.parse(JSON.parse(bytes.toString('utf8')));
    } catch (error) {
      warn('An earlier removal left an unreadable journal', {
        name,
        error: describeError(error),
      });
      return;
    }
    if (record.steps.some(({ phase }) => phase === DAEMON_REMOVAL_PHASE))
      await journal.replace(name, serialize(record, false));
  };

  const settleLeftover = async (
    lock: RemovalProcessLockFile,
  ): Promise<void> => {
    const { slot, lockPath } = lock;
    const known = held.get(slot);
    if (known && !known.leftover) return;
    const leftover: HeldSlot = {
      ...known,
      slot,
      owner: known?.owner ?? readOwner(lockPath),
      leftover: lock,
    };
    try {
      if ((await endRemovalProcesses(lockPath)) === 'ended') {
        await options.recoverJournal?.();
        await options
          .journal()
          .runAsOwner(
            leftover.giveBack ??
              ((journal): Promise<void> => giveBack(journal, `${slot}.json`)),
          );
        await clearRemovalProcessLock(lockPath);
        held.delete(slot);
        return;
      }
    } catch (error) {
      warn('An earlier worktree removal could not be checked', {
        slot,
        error: describeError(error),
      });
    }
    held.set(slot, leftover);
  };

  const leftovers = (): RemovalProcessLockFile[] =>
    [...held.values()].flatMap(({ leftover }) => (leftover ? [leftover] : []));

  const recheckLater = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (closed || leftovers().length === 0) return;
    timer = setTimeout(() => {
      settled().catch((error: unknown) =>
        warn('Earlier worktree removals could not be checked', {
          error: describeError(error),
        }),
      );
    }, LEFTOVER_RECHECK_MS);
    timer.unref?.();
  };

  const settleLeftovers = async (): Promise<void> => {
    const locks = new Map(
      [
        ...leftovers(),
        ...(scanned ? [] : await listRemovalProcessLocks(options.dataRoot)),
      ].map((lock) => [lock.slot, lock]),
    );
    for (const lock of locks.values()) await settleLeftover(lock);
    scanned = true;
    recheckLater();
  };

  const settled = (): Promise<void> => {
    if (settling) return settling;
    if (scanned && leftovers().length === 0) return Promise.resolve();
    const attempt = settleLeftovers().finally(() => {
      settling = undefined;
    });
    settling = attempt;
    return attempt;
  };

  const holdsAny = (
    workspaceId: string,
    references: readonly string[],
  ): boolean =>
    references.some(
      (reference) =>
        held.has(slotOf(workspaceId, reference)) ||
        [...held.values()].some(
          ({ owner }) =>
            owner?.workspaceId === workspaceId &&
            owner.references.includes(reference),
        ),
    );

  const slots: WorktreeRemovalSlots = {
    async take(record, { savedReferences = [] } = {}) {
      const { workspaceId, worktreeId, createdAt, operationId } = record;
      if (
        closed ||
        record.operation === 'workspace-delete' ||
        record.state !== 'active' ||
        record.steps.length === 0
      )
        throw new Error('A removal slot needs an active worktree removal.');
      const references = [...new Set([worktreeId, ...savedReferences])];
      await options.recoverJournal?.();
      await settled();
      return options.journal().runAsOwner(async (journal) => {
        const evidence = await inspectDestructiveJournals(options.dataRoot);
        if (
          evidence.issues.some(
            ({ path }) =>
              path === DESTRUCTIVE_JOURNAL_DIRECTORY ||
              LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(basename(path)),
          )
        )
          throw new WorktreeRemovalSlotError('journal-unreadable');
        const earlier = evidence.records.filter(
          ({ name, record: other }) =>
            other.workspaceId === workspaceId &&
            references.some(
              (reference) =>
                name === lifecycleJournalSlotName(workspaceId, reference),
            ),
        );
        if (earlier.length > 1)
          throw new WorktreeRemovalSlotError('journal-unreadable');
        const saved = earlier[0]?.record;
        const savedId = saved?.worktreeId ?? worktreeId;
        const slot = slotOf(workspaceId, savedId);
        const name = `${slot}.json`;
        const before = await journal.read(name);
        if (holdsAny(workspaceId, references))
          throw new WorktreeRemovalSlotError('held');
        if (
          evidence.records.some(
            ({ record: other }) =>
              other.workspaceId === workspaceId &&
              other.state !== 'completed' &&
              (other.worktreeId === undefined ||
                references.includes(other.worktreeId)),
          )
        )
          throw new WorktreeRemovalSlotError('unfinished-removal');
        if (
          references.some((reference) =>
            options.isBeingRemoved?.({
              projectId: workspaceId,
              worktreeId: reference,
            }),
          )
        )
          throw new WorktreeRemovalSlotError('being-removed');
        const owner: SlotOwner = {
          operationId,
          workspaceId,
          worktreeId,
          references,
          createdAt,
        };
        const mine: HeldSlot = { slot, owner };
        held.set(slot, mine);
        const copyName =
          saved && before !== null ? `${saved.operationId}.json` : undefined;
        let written = serialize({ ...record, worktreeId: savedId }, true);
        let processes: RemovalProcessPermit | null = null;
        try {
          processes = await permitRemovalProcesses(
            options.dataRoot,
            slot,
            JSON.stringify(owner),
          );
          if (processes === null)
            throw new WorktreeRemovalSlotError('process-running');
          if (copyName) await journal.replace(copyName, before);
          await journal.replace(name, written);
        } catch (error) {
          held.delete(slot);
          if (processes) await endRemovalProcesses(processes.lockPath);
          scanned = false;
          throw error;
        }
        const permit = processes;
        let last: DestructiveRecoveryRecord = record;
        let withdrawn = false;
        const assertHeld = (): void => {
          if (held.get(slot) !== mine)
            throw new WorktreeRemovalSlotError('released');
        };
        const store = async (
          owned: OwnedDestructiveJournal,
          next: string,
        ): Promise<void> => {
          const current = await owned.read(name);
          if (
            destructiveJournalDigest(current) !==
            destructiveJournalDigest(written)
          )
            warn('A held removal journal was changed and is written again', {
              operationId,
              workspaceId,
              worktreeId,
            });
          await owned.replace(name, next);
          written = next;
        };
        const giveBackLast = async (
          owned: OwnedDestructiveJournal,
        ): Promise<void> => {
          if (!withdrawn && last.state !== 'completed')
            await store(
              owned,
              serialize({ ...last, worktreeId: savedId }, false),
            );
        };
        return {
          operationId,
          processes: permit,
          save: (next) =>
            options.journal().runAsOwner(async (owned) => {
              assertHeld();
              if (
                withdrawn ||
                next.operationId !== operationId ||
                next.workspaceId !== workspaceId ||
                next.operation !== record.operation
              )
                throw new Error('The record belongs to another removal.');
              await store(
                owned,
                serialize({ ...next, worktreeId: savedId }, true),
              );
              last = next;
            }),
          withdraw: () =>
            options.journal().runAsOwner(async (owned) => {
              assertHeld();
              if ((await endRemovalProcesses(permit.lockPath)) === 'running')
                throw new WorktreeRemovalSlotError('process-running');
              await owned.replace(name, before);
              if (copyName) await owned.replace(copyName, null);
              withdrawn = true;
            }),
          async release() {
            if (held.get(slot) === mine) {
              try {
                await options.journal().runAsOwner(async (owned) => {
                  if (held.get(slot) !== mine) return;
                  if (
                    (await endRemovalProcesses(permit.lockPath)) === 'running'
                  )
                    throw new WorktreeRemovalSlotError('process-running');
                  await giveBackLast(owned);
                  await clearRemovalProcessLock(permit.lockPath);
                  held.delete(slot);
                });
              } catch (error) {
                if (held.get(slot) === mine) {
                  held.set(slot, {
                    ...mine,
                    leftover: { slot, lockPath: permit.lockPath },
                    giveBack: giveBackLast,
                  });
                  recheckLater();
                }
                throw error;
              }
            } else if (held.get(slot)?.owner === owner) await settled();
            if (held.get(slot)?.owner === owner)
              throw new WorktreeRemovalSlotError('process-running');
          },
        };
      });
    },
    settled,
    holds: (workspaceId, worktreeId) =>
      worktreeId === undefined
        ? [...held.values()].some(
            ({ owner }) => owner?.workspaceId === workspaceId,
          )
        : holdsAny(workspaceId, [worktreeId]),
    journalHeldBy(name, records) {
      const taken = [...held.values()].some(
        ({ slot, owner }) =>
          name === `${slot}.json` ||
          (owner !== null &&
            (name === `${owner.operationId}.json` ||
              name === lifecycleJournalSlotName(owner.workspaceId) ||
              owner.references.some(
                (reference) =>
                  name ===
                  lifecycleJournalSlotName(owner.workspaceId, reference),
              ) ||
              records.some(
                (record) =>
                  record.workspaceId === owner.workspaceId &&
                  (record.worktreeId === undefined ||
                    owner.references.includes(record.worktreeId)),
              ))),
      );
      return taken ? WORKTREE_REMOVAL_HELD_MESSAGE : null;
    },
    operationIds: () =>
      new Set(
        [...held.values()].flatMap(({ owner }) =>
          owner ? [owner.operationId] : [],
        ),
      ),
    list: (workspaceId) =>
      [...held.values()].flatMap(({ owner }) =>
        owner?.workspaceId === workspaceId
          ? [
              {
                operationId: owner.operationId,
                worktreeId: owner.worktreeId,
                createdAt: owner.createdAt,
              },
            ]
          : [],
      ),
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
  return slots;
}
