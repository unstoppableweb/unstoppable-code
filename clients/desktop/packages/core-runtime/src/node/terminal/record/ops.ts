import { createHash, randomUUID } from 'node:crypto';
import { setOwn } from './identity';
import {
  fitsWorkerTerminalId,
  WorkerTerminalRecordOpSchema,
  type WorkerTerminalRecordBinding,
  type WorkerTerminalRecordOp,
  type WorkerTerminalRecordPresentation,
} from '@canopy/protocol/canopy-core';
import {
  TERMINAL_CUSTOM_NAME_MAX_LENGTH,
  type PersistedTerminalEntry,
  type TerminalSession,
} from '@canopy/protocol/terminal';
import {
  appendScrollbackLines,
  isDrawerOwnedTerminal,
  isShutdownExitSignal,
  retainScrollbackLines,
  type TerminalBinding,
} from './codec';

/** The worker plane's record payload the ops change (CAN-7051). */
export interface TerminalRecordPayloadState {
  bindings: TerminalBinding[];
  terminals: PersistedTerminalEntry[];
  terminalCustomNames: Record<string, string>;
  /** Retained suffixes must not join an older record's unfinished line. */
  truncatedHistoryIds?: string[];
  /**
   * The drawer layout last saved, keyed to a lineage (CAN-9905). Absent
   * until a client saves one; a reader composes it only with its lineage.
   */
  presentation?: WorkerTerminalRecordPresentation;
}

export function markHistoryTruncated(
  record: TerminalRecordPayloadState,
  terminalId: string,
): void {
  record.truncatedHistoryIds ??= [];
  if (!record.truncatedHistoryIds.includes(terminalId))
    record.truncatedHistoryIds.push(terminalId);
}

export function discontinuousOutput(lines: string[], text: string): string {
  return lines.length > 0 && lines[lines.length - 1] !== ''
    ? `\n${text}`
    : text;
}

export interface TerminalRecordOpHooks {
  /** Overlays track dropped history by default; installed records never merge. */
  readonly trackHistoryTruncation?: boolean;
  /** A terminal's output changed. */
  readonly historyChanged?: (terminalId: string) => void;
  /** A terminal left the record. */
  readonly forgotten?: (terminalId: string) => void;
  /**
   * A live terminal the record may re-add when a layout references it after
   * a forget, as main re-added a referenced live session.
   */
  readonly liveSession?: (terminalId: string) => TerminalSession | null;
}

export function recordEntry(
  record: TerminalRecordPayloadState,
  terminalId: string,
): PersistedTerminalEntry | undefined {
  return record.terminals.find((entry) => entry.session.id === terminalId);
}

function sanitizeName(name: string): string | null {
  const trimmed = name.trim().slice(0, TERMINAL_CUSTOM_NAME_MAX_LENGTH);
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Registers a live session as main did: its last exit no longer applies,
 * and it joins a group of its own until a layout places it.
 */
export function upsertRecordSession(
  record: TerminalRecordPayloadState,
  session: TerminalSession,
): PersistedTerminalEntry {
  let entry = recordEntry(record, session.id);
  if (entry) entry.session = structuredClone(session);
  else {
    entry = {
      session: structuredClone(session),
      scrollbackLines: [],
      exitCode: null,
      signal: null,
    };
    record.terminals.push(entry);
  }
  entry.exitCode = null;
  entry.signal = null;
  if (
    !record.bindings.some((binding) =>
      binding.members.some((member) => member.terminalId === session.id),
    )
  )
    record.bindings.push(liveBinding(record, session.id));
  return entry;
}

/**
 * A live terminal's own group. Its keys derive from the terminal id, so the
 * authority, main's overlay and a load's synthetic group agree on them; a
 * key already taken falls back to random ones.
 */
export function liveBinding(
  record: Pick<TerminalRecordPayloadState, 'bindings'>,
  terminalId: string,
): TerminalBinding {
  // Hash only oversized IDs so every generated key fits layout.save's limit.
  const id =
    terminalId.length + 'live-pane/'.length <= 512
      ? terminalId
      : `sha256/${createHash('sha256').update(terminalId).digest('hex')}`;
  const key = `live/${id}`;
  if (
    record.bindings.some(
      (binding) => binding.key === key || binding.groupId === key,
    )
  )
    return {
      key: randomUUID(),
      groupId: randomUUID(),
      members: [{ key: randomUUID(), terminalId }],
    };
  return {
    key,
    groupId: key,
    members: [{ key: `live-pane/${id}`, terminalId }],
  };
}

export function forgetRecordTerminal(
  record: TerminalRecordPayloadState,
  terminalId: string,
): void {
  record.terminals = record.terminals.filter(
    (entry) => entry.session.id !== terminalId,
  );
  record.bindings = record.bindings.flatMap((binding) => {
    const members = binding.members.filter(
      (member) => member.terminalId !== terminalId,
    );
    return members.length ? [{ ...binding, members }] : [];
  });
  delete record.terminalCustomNames[terminalId];
  if (record.truncatedHistoryIds)
    record.truncatedHistoryIds = record.truncatedHistoryIds.filter(
      (id) => id !== terminalId,
    );
}

export function sessionMatchesScope(
  session: TerminalSession,
  scope: { projectId: string; worktreeId: string },
): boolean {
  return (
    session.projectId === scope.projectId &&
    session.worktreeId === scope.worktreeId
  );
}

/** Validates operations before admission can mutate the supplied batch scope. */
export function validateTerminalRecordOp(
  op: WorkerTerminalRecordOp,
  scope: { projectId: string; worktreeId: string },
): void {
  if (op.op === 'session.upsert' && !sessionMatchesScope(op.session, scope))
    throw new Error('The terminal session belongs to another record scope.');
  if (op.op === 'layout.save') validateTerminalRecordLayout(op);
}

function validateTerminalRecordLayout(
  op: Extract<WorkerTerminalRecordOp, { op: 'layout.save' }>,
): void {
  if (
    new Set(op.bindings.map((binding) => binding.key)).size !==
      op.bindings.length ||
    op.bindings.some(
      (binding) =>
        new Set(binding.members.map((member) => member.key)).size !==
        binding.members.length,
    )
  )
    throw new Error(
      'The terminal layout contains duplicate binding or member keys.',
    );
}

/**
 * A drawer save, rebased onto the record: only terminals the client was
 * served and no longer references are forgotten; terminals it never saw
 * keep their membership and names.
 */
function saveLayout(
  record: TerminalRecordPayloadState,
  op: Extract<WorkerTerminalRecordOp, { op: 'layout.save' }>,
  hooks: TerminalRecordOpHooks,
): void {
  validateTerminalRecordLayout(op);
  const referenced = new Set(op.referencedIds);
  const served = new Set(op.servedIds);
  for (const terminalId of served)
    if (!referenced.has(terminalId)) {
      forgetRecordTerminal(record, terminalId);
      hooks.forgotten?.(terminalId);
    }
  for (const terminalId of referenced) {
    if (recordEntry(record, terminalId)) continue;
    const live = hooks.liveSession?.(terminalId) ?? null;
    if (live && isDrawerOwnedTerminal(live))
      record.terminals.push({
        session: structuredClone(live),
        scrollbackLines: [],
        exitCode: null,
        signal: null,
      });
  }
  const unseen = (terminalId: string): boolean =>
    !served.has(terminalId) && !referenced.has(terminalId);
  record.bindings = rebaseLayoutBindings(record.bindings, op.bindings, unseen);
  const names: Record<string, string> = {};
  for (const [terminalId, name] of Object.entries(record.terminalCustomNames))
    if (unseen(terminalId)) setOwn(names, terminalId, name);
  for (const [terminalId, name] of Object.entries(op.terminalCustomNames)) {
    const sanitized = referenced.has(terminalId) ? sanitizeName(name) : null;
    if (sanitized !== null) setOwn(names, terminalId, sanitized);
  }
  record.terminalCustomNames = names;
}

/**
 * A save's bindings, then the members of `previous` whose terminals it did
 * not see: in a binding of the same key, else in their own, in order.
 */
function rebaseLayoutBindings(
  previousBindings: readonly TerminalBinding[],
  saved: readonly WorkerTerminalRecordBinding[],
  unseen: (terminalId: string) => boolean,
): WorkerTerminalRecordBinding[] {
  const bindings: WorkerTerminalRecordBinding[] = saved.map((binding) =>
    structuredClone(binding),
  );
  for (const previous of previousBindings) {
    const kept = previous.members.filter((member) => unseen(member.terminalId));
    if (!kept.length) continue;
    const same = bindings.find((binding) => binding.key === previous.key);
    if (same) {
      const occupied = new Set(
        [...same.members, ...kept].map((member): string => member.key),
      );
      for (const member of kept) {
        const incoming = same.members.find(
          (existing): boolean => existing.key === member.key,
        );
        if (incoming?.terminalId === member.terminalId) continue;
        if (incoming) {
          // The unseen occurrence owns its key. Derive the incoming key from
          // its full identity so a stale retry does not accumulate new panes.
          const base = `merge/${createHash('sha256')
            .update(
              JSON.stringify([same.key, incoming.key, incoming.terminalId]),
            )
            .digest('hex')}`;
          let key = base;
          let suffix = 1;
          while (occupied.has(key)) key = `${base}/${suffix++}`;
          occupied.add(key);
          incoming.key = key;
        }
        same.members.push(structuredClone(member));
      }
    } else bindings.push({ ...previous, members: kept });
  }
  return bindings;
}

type TerminalRecordLayoutSave = Extract<
  WorkerTerminalRecordOp,
  { op: 'layout.save' }
>;

/**
 * A run of layout changes as one (CAN-7664): a `forget` of each `rejoined`
 * terminal (forgotten, then referenced again), then `layout`.
 */
export interface TerminalRecordNetLayout {
  readonly rejoined: readonly string[];
  readonly layout: TerminalRecordLayoutSave;
}

/** `forget` is the save that was served the terminal and references nothing. */
export function forgetAsLayout(terminalId: string): TerminalRecordLayoutSave {
  return {
    op: 'layout.save',
    servedIds: [terminalId],
    referencedIds: [],
    bindings: [],
    terminalCustomNames: {},
  };
}

function seenBy(layout: TerminalRecordLayoutSave): Set<string> {
  return new Set([...layout.servedIds, ...layout.referencedIds]);
}

function forgottenBy(layout: TerminalRecordLayoutSave): Set<string> {
  const referenced = new Set(layout.referencedIds);
  return new Set(layout.servedIds.filter((id) => !referenced.has(id)));
}

function boundBy(layout: TerminalRecordLayoutSave): Set<string> {
  return new Set(
    layout.bindings.flatMap((binding) =>
      binding.members.map((member) => member.terminalId),
    ),
  );
}

function uniqueLayoutKeys(layout: TerminalRecordLayoutSave): boolean {
  try {
    validateTerminalRecordLayout(layout);
    return true;
  } catch {
    return false;
  }
}

/** Whether `apply` takes the composition: within the wire limits. */
export function isWireNetLayout(net: TerminalRecordNetLayout): boolean {
  return WorkerTerminalRecordOpSchema.safeParse(net.layout).success;
}

/** The terminals the net layout's application forgets, rejoined or not. */
export function netLayoutForgets(net: TerminalRecordNetLayout): Set<string> {
  return new Set([...net.rejoined, ...forgottenBy(net.layout)]);
}

/**
 * `previous`, then `next`, as one net layout, or null when either repeats a
 * binding or member key. {@link isWireNetLayout} checks the wire limits.
 *
 * Applied to any record, the result equals applying `previous` and then
 * `next`, with one exception (class 1 below), wherever the record and saves
 * keep what every writer keeps: a (binding key, member key) pair names one
 * terminal, and a binding key one groupId (keys are minted per group and
 * terminal; live keys derive from the terminal). Write S/R for a save's
 * served and referenced IDs, F = S − R for what it forgets, "seen" for S ∪ R.
 * - Entries: the result forgets F₁ ∪ F₂ less what it references, and
 *   R = (R₁ − F₂) ∪ R₂, ordered as the live re-adds of the pair happen. A
 *   terminal in F₁ ∩ R₂ is wiped and then referenced again: it becomes
 *   `rejoined`, and its `forget` goes first.
 * - Seen set: S ∪ R equals seen₁ ∪ seen₂, so the record keeps exactly the
 *   members whose terminals neither save saw (rebase keeps every member of
 *   an unseen terminal), and drops the same members of seen ones.
 * - Bindings: `next` is rebased onto `previous`'s bindings, as the record
 *   would rebase it after `previous`. Applied to a record afterwards, a
 *   member that `previous` merged into a key the record already held, and
 *   that `next` did not see, still sits in that key's binding. A
 *   merge-renamed key derives from (binding key, incoming key, terminal), so
 *   it is the same whichever save meets the colliding member first.
 * - Names: `next`'s for R₂, `previous`'s raw names for R₁ − seen₂,
 *   sanitized once at application, as each save sanitizes them.
 *
 * Class 1, the one membership deviation (q-51 follow-up, CAN-7664). When
 * `previous` holds a binding key that `next` drops, and `next` saw every
 * member `previous` put in it, the result no longer carries that key. The
 * record's own members of that key that neither save saw keep the record's
 * binding: its groupId and its order. Applying the saves in turn would have
 * put them under `previous`'s groupId, at `previous`'s position. Nothing is
 * removed either way, and seen terminals match exactly. No bounded op can
 * match here: a sequential result depends on every dropped intermediate key.
 */
export function composeTerminalRecordLayouts(
  previous: TerminalRecordNetLayout,
  next: TerminalRecordLayoutSave,
): TerminalRecordNetLayout | null {
  const before = previous.layout;
  if (!uniqueLayoutKeys(before) || !uniqueLayoutKeys(next)) return null;
  const forgottenBefore = forgottenBy(before);
  const forgottenNext = forgottenBy(next);
  const referencedBefore = new Set(before.referencedIds);
  const referencedNext = new Set(next.referencedIds);
  const seenNext = seenBy(next);
  const referencedIds = Array.from(
    new Set([
      ...before.referencedIds.filter((id) => !forgottenNext.has(id)),
      ...next.referencedIds,
    ]),
  );
  const referenced = new Set(referencedIds);
  const servedIds = Array.from(
    new Set([...before.servedIds, ...next.servedIds]),
  ).filter((id) => !referenced.has(id));
  const terminalCustomNames: Record<string, string> = {};
  for (const [terminalId, name] of Object.entries(before.terminalCustomNames))
    if (referencedBefore.has(terminalId) && !seenNext.has(terminalId))
      setOwn(terminalCustomNames, terminalId, name);
  for (const [terminalId, name] of Object.entries(next.terminalCustomNames))
    if (referencedNext.has(terminalId))
      setOwn(terminalCustomNames, terminalId, name);
  const layout: TerminalRecordLayoutSave = {
    op: 'layout.save',
    servedIds,
    referencedIds,
    bindings: rebaseLayoutBindings(
      before.bindings,
      next.bindings,
      (terminalId) => !seenNext.has(terminalId),
    ),
    terminalCustomNames,
  };
  if (!uniqueLayoutKeys(layout)) return null;
  return {
    rejoined: Array.from(
      new Set([
        ...previous.rejoined.filter((id) => referenced.has(id)),
        ...next.referencedIds.filter((id) => forgottenBefore.has(id)),
      ]),
    ),
    layout,
  };
}

/** A rename `before` the net layout replaces: the layout's name becomes it. */
export function renameInNetLayout(
  net: TerminalRecordNetLayout,
  rename: Extract<WorkerTerminalRecordOp, { op: 'rename' }>,
): TerminalRecordNetLayout {
  const terminalCustomNames = { ...net.layout.terminalCustomNames };
  delete terminalCustomNames[rename.terminalId];
  if (rename.name !== null)
    setOwn(terminalCustomNames, rename.terminalId, rename.name);
  return { ...net, layout: { ...net.layout, terminalCustomNames } };
}

/** What a run of net layouts, composed, does to one terminal (CAN-7664). */
export interface NetLayoutTerminalFacts {
  /** A save of the run serves or references it. */
  readonly seen: boolean;
  /** The last save of the run that sees it references it. */
  readonly referenced: boolean;
  /** A save binds it and no later one sees it without binding it. */
  readonly bound: boolean;
  /** A save of the run forgets it, rejoined or not. */
  readonly forgets: boolean;
}

const UNSEEN: NetLayoutTerminalFacts = {
  seen: false,
  referenced: false,
  bound: false,
  forgets: false,
};

interface NetLayoutTerminalEvent {
  readonly at: number;
  readonly seen: boolean;
  readonly referenced: boolean;
  readonly bound: boolean;
  readonly forgets: boolean;
}

/**
 * The facts {@link composeTerminalRecordLayouts} would give each terminal for
 * any prefix or suffix of a run, without composing it: composition keeps
 * the last seeing save's reference, the bindings of saves no later one saw,
 * and every forget. One pass over the run; each query reads one terminal.
 */
export class NetLayoutRunIndex {
  private readonly events = new Map<string, NetLayoutTerminalEvent[]>();

  constructor(elements: readonly TerminalRecordNetLayout[]) {
    for (const [at, element] of elements.entries()) {
      const { layout } = element;
      const referenced = new Set(layout.referencedIds);
      const served = new Set(layout.servedIds);
      const bound = boundBy(layout);
      const forgets = new Set([
        ...element.rejoined,
        ...layout.servedIds.filter((id) => !referenced.has(id)),
      ]);
      for (const id of new Set([...served, ...referenced, ...bound])) {
        const list = this.events.get(id) ?? [];
        if (list.length === 0) this.events.set(id, list);
        list.push({
          at,
          seen: served.has(id) || referenced.has(id),
          referenced: referenced.has(id),
          bound: bound.has(id),
          forgets: forgets.has(id),
        });
      }
    }
  }

  /** The composition of elements `from` through `to`, inclusive. */
  facts(terminalId: string, from: number, to: number): NetLayoutTerminalFacts {
    const list = this.events.get(terminalId);
    if (!list) return UNSEEN;
    let lastSeen: NetLayoutTerminalEvent | undefined;
    let lastBound = -1;
    let forgets = false;
    for (const event of list) {
      if (event.at < from) continue;
      if (event.at > to) break;
      if (event.seen) lastSeen = event;
      if (event.bound) lastBound = event.at;
      forgets ||= event.forgets;
    }
    return {
      seen: lastSeen !== undefined,
      referenced: lastSeen?.referenced === true,
      bound: lastBound >= 0 && lastBound >= (lastSeen?.at ?? -1),
      forgets,
    };
  }
}

/**
 * Whether an op of a terminal, found between the run composing to `pre` and
 * the run composing to `post`, may move to `placement` of their composition
 * without changing the record any base reaches (CAN-7664). Output and exits
 * always may: they name in-process terminals, which the authority never
 * re-adds as live. A rename `before` of a terminal only `pre` placed needs
 * {@link renameInNetLayout}.
 *
 * Class 2, entry order only: a save re-adds a live daemon terminal it
 * references when the record lacks it. Such an entry may then sit on the
 * other side of an entry a moved upsert created, in the record's entry
 * list. Groups, membership, output, exits and names match. No reader orders
 * by entries today (groups follow bindings, live groups the live sessions,
 * terminal lists sort by label); revisit if one starts to.
 */
export function crossesNetLayout(
  op: WorkerTerminalRecordOp,
  pre: NetLayoutTerminalFacts,
  post: NetLayoutTerminalFacts,
  placement: 'before' | 'after',
): boolean {
  if (op.op === 'rename')
    // After `post`, a rename of a terminal `post` saw would override it.
    // Before, `pre` would drop a name set after it forgot the terminal.
    return placement === 'after'
      ? !post.seen
      : post.seen || !(pre.seen && !pre.referenced);
  if (op.op !== 'session.upsert') return true;
  // An upsert binds an unbound terminal to a live group whose key depends on
  // the bindings at that moment, which a save can take or free. It moves
  // only where the terminal is in a group anyway, or a save of the run
  // decides its membership.
  const placedPre = pre.referenced && pre.bound;
  if (placement === 'after')
    // After `post`, it would recreate what `post` forgot. It adds no group
    // where the terminal is bound: by `post`, or by `pre` when `post`, not
    // seeing it, keeps that membership.
    return (
      !post.forgets &&
      ((post.referenced && post.bound) || (placedPre && !post.seen))
    );
  // Before, `pre` would wipe what the upsert recreated, unless `post` does.
  if (pre.forgets) return post.forgets;
  // `post` replaces the membership of a terminal it saw; `pre` replaces the
  // membership of one it binds, which the upsert then left alone.
  return post.seen || placedPre;
}

/**
 * A record held while its legacy state could not be imported, laid over
 * that state once it is (CAN-7051): the authority's import and main's view
 * of a pending record compose the same way. A terminal in both keeps its
 * legacy output with what it reported meanwhile appended, as a restored
 * terminal's output would have been; its session and exit are the newer.
 */
export function mergePendingRecord(
  legacy: TerminalRecordPayloadState,
  pending: TerminalRecordPayloadState,
): TerminalRecordPayloadState {
  const merged: TerminalRecordPayloadState = {
    bindings: structuredClone(legacy.bindings),
    terminals: structuredClone(legacy.terminals),
    terminalCustomNames: {
      ...legacy.terminalCustomNames,
      ...pending.terminalCustomNames,
    },
  };
  // A layout saved meanwhile is newer than any the import could bring.
  const presentation = pending.presentation ?? legacy.presentation;
  if (presentation) merged.presentation = structuredClone(presentation);
  for (const entry of pending.terminals) {
    const existing = recordEntry(merged, entry.session.id);
    if (!existing) {
      merged.terminals.push(structuredClone(entry));
      continue;
    }
    existing.session = structuredClone(entry.session);
    if (entry.scrollbackLines.length > 0)
      existing.scrollbackLines = appendScrollbackLines(
        existing.scrollbackLines,
        pending.truncatedHistoryIds?.includes(entry.session.id)
          ? discontinuousOutput(
              existing.scrollbackLines,
              entry.scrollbackLines.join('\n'),
            )
          : entry.scrollbackLines.join('\n'),
      );
    existing.exitCode = entry.exitCode;
    existing.signal = entry.signal;
  }
  const bound = (terminalId: string): boolean =>
    merged.bindings.some((binding) =>
      binding.members.some((member) => member.terminalId === terminalId),
    );
  for (const binding of pending.bindings) {
    const members = binding.members.filter(
      (member) => !bound(member.terminalId),
    );
    if (members.length === 0) continue;
    const taken = merged.bindings.some(
      (candidate) =>
        candidate.key === binding.key || candidate.groupId === binding.groupId,
    );
    if (!taken) merged.bindings.push(structuredClone({ ...binding, members }));
    else
      for (const member of members)
        merged.bindings.push(liveBinding(merged, member.terminalId));
  }
  return merged;
}

/** Applies one op; the same code serves the authority and main's overlay. */
export function applyTerminalRecordOp(
  record: TerminalRecordPayloadState,
  op: WorkerTerminalRecordOp,
  hooks: TerminalRecordOpHooks = {},
): void {
  switch (op.op) {
    case 'session.upsert':
      // Past the new-ID bound only an imported terminal is named (CAN-8025):
      // it is updated, never created.
      if (
        isDrawerOwnedTerminal(op.session) &&
        (fitsWorkerTerminalId(op.session.id) ||
          recordEntry(record, op.session.id) !== undefined)
      )
        upsertRecordSession(record, op.session);
      return;
    case 'output.append': {
      const entry = recordEntry(record, op.terminalId);
      if (!entry || op.text.length === 0) return;
      entry.scrollbackLines = appendScrollbackLines(
        entry.scrollbackLines,
        op.text,
        hooks.trackHistoryTruncation === false
          ? undefined
          : (): void => markHistoryTruncated(record, op.terminalId),
      );
      hooks.historyChanged?.(op.terminalId);
      return;
    }
    case 'output.replace': {
      const entry = recordEntry(record, op.terminalId);
      if (!entry) return;
      entry.scrollbackLines = retainScrollbackLines(
        op.lines,
        hooks.trackHistoryTruncation === false
          ? undefined
          : (): void => markHistoryTruncated(record, op.terminalId),
      );
      hooks.historyChanged?.(op.terminalId);
      return;
    }
    case 'exit': {
      const entry = recordEntry(record, op.terminalId);
      if (!entry || isShutdownExitSignal(entry.signal)) return;
      entry.exitCode = op.exitCode;
      entry.signal = op.signal;
      return;
    }
    case 'forget':
      forgetRecordTerminal(record, op.terminalId);
      hooks.forgotten?.(op.terminalId);
      return;
    case 'rename': {
      const name = op.name === null ? null : sanitizeName(op.name);
      if (name === null) delete record.terminalCustomNames[op.terminalId];
      else setOwn(record.terminalCustomNames, op.terminalId, name);
      return;
    }
    case 'layout.save':
      saveLayout(record, op, hooks);
      return;
    case 'presentation.replace':
      record.presentation = structuredClone(op.presentation);
      return;
    case 'presentation.collapse':
      // Only a held layout collapses: one needs a lineage and groups.
      if (record.presentation)
        record.presentation = {
          ...record.presentation,
          drawerCollapsed: op.drawerCollapsed,
        };
      return;
  }
}
