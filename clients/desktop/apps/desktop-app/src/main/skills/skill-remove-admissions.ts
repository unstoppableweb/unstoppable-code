import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

/* CAN-9911 (S2a): per-localId FIFO skill remove admissions with parentId binding. */
export interface SkillRemoveAdmission {
  readonly context?: WorkspaceContext;
  readonly validateCurrent?: () => Promise<void>;
  readonly parentId?: number;
  /**
   * The remove request's own key (CAN-9911): a callback carrying another
   * request's key never binds this admission.
   */
  readonly requestKey?: string;
}
export class SkillRemoveAdmissionChangedError extends Error {
  constructor() {
    super('Skill unavailable (context-mismatch)');
    this.name = 'SkillRemoveAdmissionChangedError';
  }
}
export interface SkillRemoveAdmissionSnapshot {
  readonly context?: WorkspaceContext;
  assertActive(): void;
  revalidate(): Promise<WorkspaceContext | undefined>;
}
interface Entry {
  readonly context: WorkspaceContext | undefined;
  readonly validateCurrent: (() => Promise<void>) | undefined;
  readonly requestKey: string | undefined;
  parentId: number | undefined;
  released: boolean;
}

const queues = new Map<string, Promise<void>>();
const active = new Map<string, Entry>();
const heldKeys = new AsyncLocalStorage<ReadonlyMap<string, Entry>>();
const isParentId = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
const cloneContext = (
  ctx: WorkspaceContext | undefined,
): WorkspaceContext | undefined =>
  !ctx
    ? undefined
    : ctx.kind === 'organization'
      ? Object.freeze({
          kind: 'organization',
          organizationId: ctx.organizationId,
        })
      : Object.freeze({ kind: 'personal' });

function makeSnapshot(
  localId: string,
  entry: Entry,
  parentId: number | undefined,
): SkillRemoveAdmissionSnapshot {
  const assertActive = (): void => {
    const ok =
      !entry.released &&
      active.get(localId) === entry &&
      entry.parentId === parentId;
    if (!ok) throw new SkillRemoveAdmissionChangedError();
  };
  return {
    ...(entry.context ? { context: entry.context } : {}),
    assertActive,
    async revalidate(): Promise<WorkspaceContext | undefined> {
      assertActive();
      await entry.validateCurrent?.();
      assertActive();
      return entry.context;
    },
  };
}

/** FIFO per case-folded localId; blocks re-entry and occupied nested waits. */
export async function runWithSkillRemoveAdmission<T>(
  localId: string,
  admission: SkillRemoveAdmission,
  work: () => Promise<T>,
): Promise<T> {
  if (localId.trim().length === 0)
    throw new RangeError('Skill remove admission localId must be non-empty.');
  const initialParentId = admission.parentId;
  if (initialParentId !== undefined && !isParentId(initialParentId))
    throw new RangeError('Skill remove admission parentId must be an integer.');
  const context = cloneContext(admission.context);
  const { validateCurrent } = admission;
  const key = localId.toLowerCase();
  const outer = heldKeys.getStore();
  let hasLiveOuter = false;
  if (outer) {
    for (const [k, e] of outer) {
      if (e.released) continue;
      if (k === key)
        throw new Error('Skill remove admission is not re-entrant.');
      hasLiveOuter = true;
    }
  }
  if (hasLiveOuter && queues.has(key))
    throw new Error(
      'Nested skill remove admission cannot wait on an occupied key.',
    );
  const prev = queues.get(key) ?? Promise.resolve();
  let release: () => void = (): void => {};
  const done = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => done);
  queues.set(key, tail);
  let entry: Entry | undefined;
  try {
    await prev;
    entry = {
      context,
      validateCurrent,
      requestKey: admission.requestKey,
      parentId: initialParentId,
      released: false,
    };
    active.set(localId, entry);
    const nextHeld = new Map<string, Entry>();
    if (outer) for (const [k, e] of outer) if (!e.released) nextHeld.set(k, e);
    nextHeld.set(key, entry);
    return await heldKeys.run(nextHeld, () => work());
  } finally {
    if (entry) {
      entry.released = true;
      if (active.get(localId) === entry) active.delete(localId);
    }
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

/** Binds active admission to parentId (owning ALS or daemon reverse stream). */
export function bindSkillRemoveAdmissionParent(
  localId: string,
  parentId: number,
  requestKey?: string,
): SkillRemoveAdmissionSnapshot {
  const entry = active.get(localId);
  // A keyed admission binds only its own request's callback: a late one from
  // a timed-out earlier remove of the same skill is refused.
  if (entry?.requestKey !== undefined && entry.requestKey !== requestKey)
    throw new SkillRemoveAdmissionChangedError();
  const outer = heldKeys.getStore();
  const badAls =
    outer !== undefined && outer.get(localId.toLowerCase()) !== entry;
  const mismatch = entry?.parentId !== undefined && entry.parentId !== parentId;
  if (!isParentId(parentId) || !entry || entry.released || badAls || mismatch)
    throw new SkillRemoveAdmissionChangedError();
  entry.parentId = parentId;
  return makeSnapshot(localId, entry, parentId);
}

/** Snapshots active admission; omitted parentId requires exact live ALS entry. */
export function snapshotSkillRemoveAdmission(
  localId: string,
  parentId?: number,
): SkillRemoveAdmissionSnapshot | undefined {
  if (parentId !== undefined && !isParentId(parentId)) return undefined;
  const entry = active.get(localId);
  if (!entry || entry.released || entry.parentId !== parentId) return undefined;
  const outer = heldKeys.getStore();
  const sameAls = outer?.get(localId.toLowerCase()) === entry;
  if (parentId === undefined ? !sameAls : outer !== undefined && !sameAls)
    return undefined;
  return makeSnapshot(localId, entry, parentId);
}

/** Runs `run` with no remove admission in its async context (long-lived listeners). */
export function outsideSkillRemoveAdmission<T>(run: () => T): T {
  return heldKeys.exit(run);
}
