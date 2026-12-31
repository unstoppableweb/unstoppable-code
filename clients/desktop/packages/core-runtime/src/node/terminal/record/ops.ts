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

export interface TerminalRecordPayloadState {
  bindings: TerminalBinding[];
  terminals: PersistedTerminalEntry[];
  terminalCustomNames: Record<string, string>;
  truncatedHistoryIds?: string[];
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
  readonly trackHistoryTruncation?: boolean;
  readonly historyChanged?: (terminalId: string) => void;
  readonly forgotten?: (terminalId: string) => void;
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

export function liveBinding(
  record: Pick<TerminalRecordPayloadState, 'bindings'>,
  terminalId: string,
): TerminalBinding {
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

export interface TerminalRecordNetLayout {
  readonly rejoined: readonly string[];
  readonly layout: TerminalRecordLayoutSave;
}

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

export function isWireNetLayout(net: TerminalRecordNetLayout): boolean {
  return WorkerTerminalRecordOpSchema.safeParse(net.layout).success;
}

export function netLayoutForgets(net: TerminalRecordNetLayout): Set<string> {
  return new Set([...net.rejoined, ...forgottenBy(net.layout)]);
}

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

export interface NetLayoutTerminalFacts {
  readonly seen: boolean;
  readonly referenced: boolean;
  readonly bound: boolean;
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

export function crossesNetLayout(
  op: WorkerTerminalRecordOp,
  pre: NetLayoutTerminalFacts,
  post: NetLayoutTerminalFacts,
  placement: 'before' | 'after',
): boolean {
  if (op.op === 'rename')
    return placement === 'after'
      ? !post.seen
      : post.seen || !(pre.seen && !pre.referenced);
  if (op.op !== 'session.upsert') return true;
  const placedPre = pre.referenced && pre.bound;
  if (placement === 'after')
    return (
      !post.forgets &&
      ((post.referenced && post.bound) || (placedPre && !post.seen))
    );
  if (pre.forgets) return post.forgets;
  return post.seen || placedPre;
}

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

export function applyTerminalRecordOp(
  record: TerminalRecordPayloadState,
  op: WorkerTerminalRecordOp,
  hooks: TerminalRecordOpHooks = {},
): void {
  switch (op.op) {
    case 'session.upsert':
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
      if (record.presentation)
        record.presentation = {
          ...record.presentation,
          drawerCollapsed: op.drawerCollapsed,
        };
      return;
  }
}
