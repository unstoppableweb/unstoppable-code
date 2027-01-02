import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { writeFileAtomicallySync } from '@canopy/execution-engine/node/lib/atomic-file';
import { damagedCopyPath } from '@canopy/execution-engine/node/lib/damaged-copies';
import {
  assertAdmittedWriter,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import {
  WORKER_TERMINAL_RECORD_HISTORY_MAX_BYTES,
  WORKER_TERMINAL_RECORD_MAX_OPS,
  WORKER_TERMINAL_RECORD_TEXT_MAX_CHARS,
  WorkerTerminalRecordRetireParamsSchema,
  type WorkerTerminalRecordApplyResult,
  type WorkerTerminalRecordClient,
  type WorkerTerminalRecordOp,
  type WorkerTerminalRecordOpenResult,
  type WorkerTerminalRecordRetireParams,
  type WorkerTerminalRecordShutdownParams,
} from '@canopy/protocol/canopy-core';
import {
  TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type LoadWorktreeTerminalStateResponse,
  type PersistedTerminalEntry,
  type PersistedWorktreeTerminalStateFile,
  type SaveWorktreeTerminalStateRequest,
  type TerminalAttachResponse,
  type TerminalGroup,
  type TerminalRecordHistoryStatus,
  type TerminalSession,
} from '@canopy/desktop-shared/types';
import {
  appendScrollbackLines,
  composeRecords,
  createEmptyState,
  isDrawerOwnedTerminal,
  isFiniteNumber,
  isPresentationFile,
  normalizeCustomNameMap,
  normalizeSplitSizes,
  readLegacyTerminalState,
  recordsForState,
  retainScrollbackLines,
  type TerminalPresentationFile,
  type TerminalRecords,
  type TerminalWorkerFile,
} from '@canopy/core-runtime/node/terminal/record/codec';
import {
  applyTerminalRecordOp,
  composeTerminalRecordLayouts,
  crossesNetLayout,
  forgetAsLayout,
  isWireNetLayout,
  liveBinding,
  mergePendingRecord,
  NetLayoutRunIndex,
  netLayoutForgets,
  renameInNetLayout,
  type NetLayoutTerminalFacts,
  type TerminalRecordNetLayout,
  type TerminalRecordPayloadState,
} from '@canopy/core-runtime/node/terminal/record/ops';
import type { TerminalPersistencePort } from '@canopy/core-runtime/node/terminal';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  getTerminalOutboxDataRoot,
  getWorktreeTerminalLegacyLayout,
  getWorktreeTerminalPresentationFilePath,
  getWorktreeTerminalReplayWitnessFilePath,
  getWorktreeTerminalStateFilePath,
} from '../lib/paths';
import {
  captureDirectoryEffects,
  directoryDeletionSince,
  directoryEffectsAdmitted,
  mutateDirectory,
  drainDirectoryEffects,
  DIRECTORY_EFFECT_DRAIN_BOUND_MS,
  type DirectoryEffectAdmission,
} from '../lib/directory-effect-admission';
import { isRecord } from '../lib/type-guards';
import {
  daemonTerminalRecordClient,
  type TerminalRecordClientPort,
} from './record-client';
import { TerminalRecordAdmissionDeferred } from './record-admission';
import {
  appendScopeOutbox,
  dropRetiredOutboxEntries,
  emptyTerminalRecordOutbox,
  mergeTerminalRecordDiscoveryFences,
  reconcileTerminalRecordDiscoverySource,
  rememberReconciledRetirements,
  retainRetiredOutboxIdentities,
  terminalRecordDiscoveryFenceId,
  TerminalRecordOutbox,
  type TerminalRecordOutboxEntry,
  type TerminalRecordOutboxFile,
  type TerminalRecordScopeOutbox,
} from './record-outbox';

type PresentationRead =
  | { kind: 'absent' }
  | { kind: 'readable'; value: TerminalPresentationFile }
  | { kind: 'damaged' }
  | { kind: 'newer' }
  | { kind: 'unreadable'; code: string | undefined };

type ProducerWatermarks = WorkerTerminalRecordOpenResult['producerWatermarks'];

type ReadAdmission = 'allowed' | 'unavailable' | 'denied';

interface AuthorityAdmission {
  readonly scope: ScopeState;
  readonly epoch: number;
}

interface RecipientAdmissionState {
  readonly epoch: number;
  readonly target: Pick<ScopeState, 'projectId' | 'worktreeId' | 'key'>;
  discovery?: Promise<boolean>;
  discovered: boolean;
  settled: boolean;
  settling?: Promise<boolean>;
}

interface HistorySeedLease {
  readonly scope: ScopeState;
  readonly epoch: number;
  readonly revision: number;
  holders: number;
  revoked: boolean;
  preparation?: Promise<void>;
  entry?: PersistedTerminalEntry;
  history?: TerminalRecordHistoryStatus;
}

function recipientRetirements(
  value: unknown,
): WorkerTerminalRecordRetireParams[] | null {
  if (!isRecord(value) || !Array.isArray(value.recipientRetirements))
    return null;
  const intents: WorkerTerminalRecordRetireParams[] = [];
  for (const entry of value.recipientRetirements) {
    const parsed = WorkerTerminalRecordRetireParamsSchema.safeParse(entry);
    if (!parsed.success) return null;
    intents.push(parsed.data);
  }
  return intents;
}

function retirementsOverlap(
  a: WorkerTerminalRecordRetireParams,
  b: WorkerTerminalRecordRetireParams,
): boolean {
  if (a.projectId !== b.projectId) return false;
  if (a.worktreeId === undefined || b.worktreeId === undefined) return true;
  const named = new Set([a.worktreeId, ...(a.worktreeIds ?? [])]);
  return [b.worktreeId, ...(b.worktreeIds ?? [])].some((id) => named.has(id));
}

interface TerminalHistoryRead {
  scrollbackLines: string[];
  producerWatermarks: ProducerWatermarks;
}

interface IndexEntry {
  revision: number;
  session: TerminalSession;
  exitCode: number | null;
  signal: string | null;
}

function declaredNameClears(value: unknown): Set<string> | null {
  if (!Array.isArray(value)) return null;
  return new Set(
    value.filter(
      (terminalId): terminalId is string => typeof terminalId === 'string',
    ),
  );
}

interface SavedViewEvidence {
  readonly seen: Set<string>;
}

interface ServedView {
  readonly partial: boolean;
  readonly seen: Set<string>;
  readonly named: Set<string>;
  readonly saved: SavedViewEvidence;
  membership: readonly TerminalGroup[];
  drawerCollapsed: boolean;
}

interface ScopeState {
  readonly lifetimeId: string;
  metadataAdmission: DirectoryEffectAdmission;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly key: string;
  shadow: TerminalRecordPayloadState;
  shadowFromRecord: boolean;
  recordPresentationSeen: boolean;
  lineage: string | null;
  generation: number | null;
  incarnation: string | null | undefined;
  replayWitnessInstalled: boolean;
  replayWitnessWarning: boolean;
  replayWitnessDirectory: Promise<boolean> | undefined;
  presentation: TerminalPresentationFile | undefined;
  pendingCollapse: boolean | undefined;
  servedCollapse: boolean | undefined;
  presentationInstalled: string | undefined;
  presentationDirty: boolean;
  presentationWritable: boolean;
  presentationLoaded: boolean;
  presentationRead: Promise<void> | undefined;
  presentationEpoch: number;
  loadRevision: number;
  authorityRevision: number;
  mutationRevision: number;
  readonly servedIds: Set<string>;
  readonly views: Map<string, ServedView>;
  partialFloor: Set<string> | null;
  readonly suppressed: Set<string>;
  activation: string | null;
  pending: WorkerTerminalRecordOp[];
  inflight: TerminalRecordOutboxEntry | null;
  readonly loadReceipts: Set<TerminalRecordOutboxEntry[]>;
  flushing: boolean;
  flushRun: Promise<void> | undefined;
  readonly sends: Set<Promise<unknown>>;
  timer: ReturnType<typeof setTimeout> | undefined;
  draining: Promise<void> | undefined;
  fenced: boolean;
  importPending: boolean;
  legacyImportPending: boolean;
}

const WORKTREE_WRITE_DEBOUNCE_MS = 100;
const LOAD_DRAIN_BOUND_MS = DIRECTORY_EFFECT_DRAIN_BOUND_MS;
const INCARNATION_LOOKUP_BOUND_MS = 1_000;
const REPLAY_WITNESS_DIRECTORY_BOUND_MS = 50;
const DRAIN_INTERVAL_MS = 30_000;
const RETIREMENT_BARRIER_BOUND_MS = 10_000;
const SERVED_VIEW_LIMIT = 64;
const RECOVERED_HISTORY_MAX_CHARS = 1024 * 1024;
const HISTORY_AVAILABLE: TerminalRecordHistoryStatus = { status: 'available' };
const HISTORY_UNAVAILABLE: TerminalRecordHistoryStatus = {
  status: 'unavailable',
  reason: 'background_service',
};

interface RestoredWithoutHistory {
  readonly revision: number;
  history?: string;
}

function historyBeforeWindow(
  recordText: string,
  window: TerminalAttachResponse,
): string | null {
  if (window.replay.length !== window.seq) return '';
  const windowText = new StringDecoder('utf8').write(
    Buffer.from(
      window.replay.buffer,
      window.replay.byteOffset,
      window.replay.byteLength,
    ),
  );
  if (recordText.endsWith(windowText))
    return recordText.slice(0, recordText.length - windowText.length);
  return windowText.endsWith(recordText) ? '' : null;
}

function newestHistory(text: string): string {
  if (text.length <= RECOVERED_HISTORY_MAX_CHARS) return text;
  const start = text.indexOf('\n', text.length - RECOVERED_HISTORY_MAX_CHARS);
  return start < 0 ? '' : text.slice(start + 1);
}

function windowWithHistory(
  window: TerminalAttachResponse,
  history: string,
): TerminalAttachResponse {
  if (history.length === 0 || window.replay.length !== window.seq)
    return { ...window, history: HISTORY_AVAILABLE };
  return {
    ...window,
    replay: Buffer.concat([
      Buffer.from(`${history}\r\n`, 'utf8'),
      window.replay,
    ]),
    history: HISTORY_AVAILABLE,
  };
}
const PRODUCER_ID = 'electron_main';
const RECIPIENT_RETIREMENT_LIFETIME_PREFIX = 'recipient-retirement/';

function producerWatermarkKey(runId: string): string {
  return `${PRODUCER_ID}/${runId.replace(/%/g, '%25').replace(/\//g, '%2F')}`;
}

function worktreeKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

function errorKind(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const payload: unknown = Reflect.get(error, 'payload');
  if (payload === null || typeof payload !== 'object') return undefined;
  const kind: unknown = Reflect.get(payload, 'kind');
  return typeof kind === 'string' ? kind : undefined;
}

function derivedRunId(id: string): string {
  return id.length <= 256
    ? id
    : `split-${createHash('sha256').update(id).digest('hex')}`;
}

async function readFileIfPresent(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function readPresentationFile(
  filePath: string,
): Promise<PresentationRead> {
  let bytes: Buffer | null;
  try {
    bytes = await readFileIfPresent(filePath);
  } catch (error) {
    return { kind: 'unreadable', code: errorCode(error) };
  }
  if (bytes === null) return { kind: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { kind: 'damaged' };
  }
  if (!isRecord(parsed) || typeof parsed.version !== 'number')
    return { kind: 'damaged' };
  if (parsed.version > 1) return { kind: 'newer' };
  return isPresentationFile(parsed)
    ? { kind: 'readable', value: parsed }
    : { kind: 'damaged' };
}

function emptyPayload(): TerminalRecordPayloadState {
  return { bindings: [], terminals: [], terminalCustomNames: {} };
}

function groupMembership(groups: readonly TerminalGroup[]): string {
  return JSON.stringify(groups.map(({ id, terminalIds }) => [id, terminalIds]));
}

function forgottenTerminalIds(op: WorkerTerminalRecordOp): string[] {
  if (op.op === 'forget') return [op.terminalId];
  if (op.op !== 'layout.save') return [];
  const referenced = new Set(op.referencedIds);
  return op.servedIds.filter((id) => !referenced.has(id));
}

type PresentationOp = Extract<
  WorkerTerminalRecordOp,
  { op: 'presentation.replace' | 'presentation.collapse' }
>;

function isPresentationOp(op: WorkerTerminalRecordOp): op is PresentationOp {
  return op.op === 'presentation.replace' || op.op === 'presentation.collapse';
}

function touchedTerminalIds(op: WorkerTerminalRecordOp): string[] {
  if (isPresentationOp(op)) return [];
  if (op.op === 'session.upsert') return [op.session.id];
  if (op.op !== 'layout.save') return [op.terminalId];
  return [
    ...op.servedIds,
    ...op.referencedIds,
    ...op.bindings.flatMap((binding) =>
      binding.members.map((member) => member.terminalId),
    ),
    ...Object.keys(op.terminalCustomNames),
  ];
}

function withoutTerminals(
  op: WorkerTerminalRecordOp,
  ids: ReadonlySet<string>,
): WorkerTerminalRecordOp | null {
  if (!touchedTerminalIds(op).some((id) => ids.has(id))) return op;
  if (op.op !== 'layout.save') return null;
  const kept = (id: string): boolean => !ids.has(id);
  return {
    ...op,
    servedIds: op.servedIds.filter(kept),
    referencedIds: op.referencedIds.filter(kept),
    bindings: op.bindings.flatMap((binding) => {
      const members = binding.members.filter((member) =>
        kept(member.terminalId),
      );
      return members.length > 0 ? [{ ...binding, members }] : [];
    }),
    terminalCustomNames: Object.fromEntries(
      Object.entries(op.terminalCustomNames).filter(([id]) => kept(id)),
    ),
  };
}

function mergePartialViewMembership(
  groups: readonly TerminalGroup[],
  cached: readonly TerminalGroup[],
): TerminalGroup[] {
  const cachedGroups = new Map<string, string>();
  for (const group of cached)
    for (const id of group.terminalIds)
      if (!cachedGroups.has(id)) cachedGroups.set(id, group.id);
  const assigned = new Set<string>();
  const membership = structuredClone(groups).flatMap(
    (group): TerminalGroup[] => {
      const terminalIds = group.terminalIds.filter((id) => {
        const cachedGroup = cachedGroups.get(id);
        if (
          assigned.has(id) ||
          (cachedGroup !== undefined && cachedGroup !== group.id)
        )
          return false;
        assigned.add(id);
        return true;
      });
      return terminalIds.length > 0 ? [{ ...group, terminalIds }] : [];
    },
  );
  for (const group of cached) {
    const retained = group.terminalIds.filter((id) => !assigned.has(id));
    if (retained.length === 0) continue;
    const existing = membership.find((entry) => entry.id === group.id);
    if (existing) existing.terminalIds = [...existing.terminalIds, ...retained];
    else membership.push({ ...group, terminalIds: retained });
    for (const id of retained) assigned.add(id);
  }
  return membership;
}

type BindingIdentity = Readonly<{ key: string; groupId: string }>;

function retainUncoveredPresentation(
  previous: TerminalPresentationFile | undefined,
  next: TerminalPresentationFile,
  before: readonly BindingIdentity[],
  after: readonly BindingIdentity[],
  shadowFromRecord: boolean,
): TerminalPresentationFile {
  if (previous?.lineage !== next.lineage) return next;
  const coveredKeys = new Set(next.groups.map((group) => group.bindingKey));
  const coveredGroupIds = new Set(
    after
      .filter((binding) => coveredKeys.has(binding.key))
      .map((binding) => binding.groupId),
  );
  const keeps = (
    keyOf: (binding: BindingIdentity) => string,
    value: string,
  ): boolean =>
    after.some((binding) => keyOf(binding) === value) ||
    (!shadowFromRecord && !before.some((binding) => keyOf(binding) === value));
  const keepsGroup = (groupId: string): boolean =>
    !coveredGroupIds.has(groupId) && keeps(({ groupId: id }) => id, groupId);
  const groups = [...next.groups];
  let anchor = -1;
  for (const layout of previous.groups) {
    const covered = groups.findIndex(
      (group) => group.bindingKey === layout.bindingKey,
    );
    if (covered >= 0) {
      anchor = Math.max(anchor, covered);
      continue;
    }
    const groupId = after.find(({ key }) => key === layout.bindingKey)?.groupId;
    if (
      !keeps(({ key }) => key, layout.bindingKey) ||
      (groupId !== undefined && !keepsGroup(groupId))
    )
      continue;
    anchor += 1;
    groups.splice(anchor, 0, structuredClone(layout));
  }
  const has = (dictionary: object, key: string): boolean =>
    Object.prototype.hasOwnProperty.call(dictionary, key);
  const keptNames = Object.entries(previous.groupCustomNames).filter(
    ([groupId]) => !has(next.groupCustomNames, groupId) && keepsGroup(groupId),
  );
  const groupCustomNames = Object.fromEntries([
    ...Object.entries(next.groupCustomNames),
    ...keptNames,
  ]);
  const usedOrdinals = new Set(Object.values(next.groupOrdinals));
  let nextGroupOrdinal = next.nextGroupOrdinal;
  const keptOrdinals: [string, number][] = [];
  const renumbered: string[] = [];
  for (const [groupId, ordinal] of Object.entries(previous.groupOrdinals)) {
    if (has(next.groupOrdinals, groupId) || !keepsGroup(groupId)) continue;
    if (usedOrdinals.has(ordinal)) {
      renumbered.push(groupId);
      continue;
    }
    keptOrdinals.push([groupId, ordinal]);
    usedOrdinals.add(ordinal);
    if (ordinal >= nextGroupOrdinal) nextGroupOrdinal = ordinal + 1;
  }
  for (const groupId of renumbered)
    keptOrdinals.push([groupId, nextGroupOrdinal++]);
  const groupOrdinals = Object.fromEntries([
    ...Object.entries(next.groupOrdinals),
    ...keptOrdinals,
  ]);
  return {
    ...next,
    groups,
    groupOrdinals,
    groupCustomNames,
    nextGroupOrdinal,
  };
}

function hasGroupForTerminal(
  groups: TerminalGroup[],
  terminalId: string,
): boolean {
  return groups.some((group) => group.terminalIds.includes(terminalId));
}

function buildSyntheticGroup(
  state: PersistedWorktreeTerminalStateFile,
  terminalId: string,
): TerminalGroup {
  const groupId = liveBinding(
    {
      bindings: state.groups.map((group) => ({
        key: group.id,
        groupId: group.id,
        members: [],
      })),
    },
    terminalId,
  ).groupId;
  const ordinal = state.nextGroupOrdinal;
  state.nextGroupOrdinal = ordinal + 1;
  state.groupOrdinals[groupId] = ordinal;
  return {
    id: groupId,
    terminalIds: [terminalId],
    focusedTerminalId: terminalId,
    splitSizes: [1],
  };
}

function withLegacyUnderneath(
  legacy: TerminalWorkerFile,
  record: TerminalWorkerFile,
): TerminalWorkerFile {
  return { ...legacy, ...mergePendingRecord(legacy, record) };
}

function shouldActivateSyntheticGroup(session: TerminalSession): boolean {
  return session.kind !== 'script' || session.focusOnSpawn === true;
}

type LayoutSaveOp = Extract<WorkerTerminalRecordOp, { op: 'layout.save' }>;

function sameMembership(a: LayoutSaveOp, b: LayoutSaveOp): boolean {
  return (
    JSON.stringify(a.bindings) === JSON.stringify(b.bindings) &&
    JSON.stringify([...a.servedIds].sort()) ===
      JSON.stringify([...b.servedIds].sort()) &&
    JSON.stringify([...a.referencedIds].sort()) ===
      JSON.stringify([...b.referencedIds].sort())
  );
}

function dropIdenticalLayout(
  ops: WorkerTerminalRecordOp[],
  op: LayoutSaveOp,
): boolean {
  let dropped = false;
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    const previous = ops[index];
    if (previous.op === 'forget' || previous.op === 'session.upsert') break;
    if (previous.op !== 'layout.save') continue;
    if (!sameMembership(previous, op)) break;
    ops.splice(index, 1);
    dropped = true;
  }
  return dropped;
}

function opTerminalId(op: WorkerTerminalRecordOp): string | null {
  if (op.op === 'layout.save' || isPresentationOp(op)) return null;
  return op.op === 'session.upsert' ? op.session.id : op.terminalId;
}

function dropSupersededOps(
  ops: WorkerTerminalRecordOp[],
  terminalIds: Iterable<string>,
  before = ops.length,
): number {
  const ids = new Set(terminalIds);
  if (ids.size === 0) return 0;
  let kept = 0;
  for (let index = 0; index < before; index += 1) {
    const id = opTerminalId(ops[index]);
    if (id !== null && ids.has(id)) continue;
    ops[kept] = ops[index];
    kept += 1;
  }
  const dropped = before - kept;
  if (dropped > 0) ops.splice(kept, dropped);
  return dropped;
}

function dropRepeatedUpsert(
  ops: WorkerTerminalRecordOp[],
  terminalId: string,
  before = ops.length,
): number {
  const exits: number[] = [];
  for (let index = before - 1; index >= 0; index -= 1) {
    const earlier = ops[index];
    const id = opTerminalId(earlier);
    if (earlier.op === 'session.upsert' && id === terminalId) {
      for (const at of [...exits, index]) ops.splice(at, 1);
      return exits.length + 1;
    }
    if (
      earlier.op === 'layout.save' ||
      earlier.op === 'forget' ||
      earlier.op === 'session.upsert' ||
      ((earlier.op === 'output.append' || earlier.op === 'output.replace') &&
        id === terminalId)
    )
      return 0;
    if (earlier.op === 'exit' && id === terminalId) exits.push(index);
  }
  return 0;
}

function supersededBy(
  op: WorkerTerminalRecordOp,
  post: NetLayoutTerminalFacts,
): boolean {
  return post.forgets || (op.op === 'rename' && post.seen);
}

interface NetLayoutPlan {
  readonly net: TerminalRecordNetLayout;
  readonly before: WorkerTerminalRecordOp[];
  readonly after: WorkerTerminalRecordOp[];
}

function isForgetElement(element: TerminalRecordNetLayout): boolean {
  const { layout } = element;
  return (
    element.rejoined.length === 0 &&
    layout.referencedIds.length === 0 &&
    layout.bindings.length === 0 &&
    Object.keys(layout.terminalCustomNames).length === 0
  );
}

function forgetInNetLayout(
  net: TerminalRecordNetLayout,
  terminalIds: readonly string[],
): TerminalRecordNetLayout | null {
  if (terminalIds.length === 0) return net;
  const first = composeTerminalRecordLayouts(
    net,
    forgetAsLayout(terminalIds[0]),
  );
  if (!first || terminalIds.length === 1) return first;
  const forgotten = new Set(terminalIds);
  const kept = (id: string): boolean => !forgotten.has(id);
  const { layout } = first;
  const served = new Set(layout.servedIds);
  for (const id of terminalIds) served.add(id);
  return {
    rejoined: first.rejoined.filter(kept),
    layout: {
      ...layout,
      servedIds: Array.from(served),
      referencedIds: layout.referencedIds.filter(kept),
      bindings: layout.bindings.flatMap((binding) => {
        const members = binding.members.filter((member) =>
          kept(member.terminalId),
        );
        return members.length > 0 ? [{ ...binding, members }] : [];
      }),
      terminalCustomNames: Object.fromEntries(
        Object.entries(layout.terminalCustomNames).filter(([id]) => kept(id)),
      ),
    },
  };
}

function planNetLayout(
  elements: readonly TerminalRecordNetLayout[],
  gaps: readonly (readonly WorkerTerminalRecordOp[])[],
): NetLayoutPlan | null {
  const last = elements.length - 1;
  const index = new NetLayoutRunIndex(elements);
  const kept: {
    op: WorkerTerminalRecordOp;
    gap: number;
    before: boolean;
    after: boolean;
    fold: boolean;
  }[] = [];
  for (const [gap, ops] of gaps.entries())
    for (const op of ops) {
      if (isPresentationOp(op)) {
        kept.push({ op, gap, before: false, after: true, fold: false });
        continue;
      }
      const terminalId = opTerminalId(op);
      if (terminalId === null) return null;
      const pre = index.facts(terminalId, 0, gap);
      const post = index.facts(terminalId, gap + 1, last);
      if (supersededBy(op, post)) continue;
      kept.push({
        op,
        gap,
        before: crossesNetLayout(op, pre, post, 'before'),
        after: crossesNetLayout(op, pre, post, 'after'),
        fold: op.op === 'rename' && pre.referenced && !post.seen,
      });
    }
  const follows = [...kept.map(() => false), true];
  for (let at = kept.length - 1; at >= 0; at -= 1)
    follows[at] = kept[at].after && follows[at + 1];
  let cut = 0;
  while (cut < kept.length && kept[cut].before) cut += 1;
  while (cut >= 0 && !follows[cut]) cut -= 1;
  if (cut < 0) return null;
  const folds = new Map<
    number,
    Extract<WorkerTerminalRecordOp, { op: 'rename' }>[]
  >();
  for (const entry of kept.slice(0, cut))
    if (entry.fold && entry.op.op === 'rename')
      folds.set(entry.gap, [...(folds.get(entry.gap) ?? []), entry.op]);
  let net: TerminalRecordNetLayout | null = elements[0];
  let forgets: string[] = [];
  for (let at = 1; at <= last && net; at += 1) {
    const renames = folds.get(at - 1);
    if (renames) {
      net = forgetInNetLayout(net, forgets);
      forgets = [];
      for (const rename of renames) net = net && renameInNetLayout(net, rename);
    }
    if (at < last && isForgetElement(elements[at]))
      forgets.push(...elements[at].layout.servedIds);
    else {
      net = net && forgetInNetLayout(net, forgets);
      forgets = [];
      net = net && composeTerminalRecordLayouts(net, elements[at].layout);
    }
  }
  if (!net || !isWireNetLayout(net)) return null;
  return {
    net,
    before: kept.slice(0, cut).map((entry) => entry.op),
    after: kept.slice(cut).map((entry) => entry.op),
  };
}

interface NetLayoutPlacement {
  readonly start: number;
  readonly peeled: ReadonlySet<string>;
  readonly plan: NetLayoutPlan;
}

function planPlacement(
  ops: readonly WorkerTerminalRecordOp[],
  first: number,
  op: LayoutSaveOp,
): NetLayoutPlacement | null {
  const head = ops[first];
  let start = first;
  let headNet: TerminalRecordNetLayout;
  const headReferenced = new Set(
    head.op === 'layout.save' ? head.referencedIds : [],
  );
  if (head.op === 'layout.save') {
    const rejoined: string[] = [];
    for (let index = first - 1; index >= 0; index -= 1) {
      const previous = ops[index];
      if (previous.op !== 'forget' || !headReferenced.has(previous.terminalId))
        break;
      rejoined.unshift(previous.terminalId);
      start = index;
    }
    headNet = { rejoined, layout: head };
  } else if (head.op === 'forget')
    headNet = { rejoined: [], layout: forgetAsLayout(head.terminalId) };
  else return null;
  const tail = ops.slice(first + 1);
  const plan = (peeled: ReadonlySet<string>): NetLayoutPlan | null => {
    const elements: TerminalRecordNetLayout[] = [];
    const gaps: WorkerTerminalRecordOp[][] = [[]];
    elements.push(
      head.op === 'forget'
        ? peeled.has(head.terminalId)
          ? { rejoined: [], layout: { ...headNet.layout, servedIds: [] } }
          : headNet
        : {
            rejoined: headNet.rejoined.filter((id) => !peeled.has(id)),
            layout: {
              ...head,
              servedIds: head.servedIds.filter(
                (id) => !peeled.has(id) || headReferenced.has(id),
              ),
            },
          },
    );
    for (const queued of tail) {
      if (queued.op === 'forget') {
        if (peeled.has(queued.terminalId)) continue;
        elements.push({
          rejoined: [],
          layout: forgetAsLayout(queued.terminalId),
        });
        gaps.push([]);
      } else gaps[gaps.length - 1].push(queued);
    }
    elements.push({ rejoined: [], layout: op });
    return planNetLayout(elements, gaps);
  };
  let peeled = new Set<string>();
  let planned = plan(peeled);
  if (!planned) {
    const wiped = new Set([
      ...headNet.rejoined,
      ...(head.op === 'forget'
        ? [head.terminalId]
        : head.servedIds.filter((id) => !headReferenced.has(id))),
      ...tail.flatMap((queued) =>
        queued.op === 'forget' ? [queued.terminalId] : [],
      ),
    ]);
    const upserted = new Set<string>();
    const forgottenAgain = new Set<string>();
    for (const queued of tail)
      if (queued.op === 'session.upsert') upserted.add(queued.session.id);
      else if (queued.op === 'forget' && upserted.has(queued.terminalId))
        forgottenAgain.add(queued.terminalId);
    const referenced = new Set(op.referencedIds);
    peeled = new Set(
      Array.from(upserted).filter(
        (terminalId) =>
          wiped.has(terminalId) &&
          !forgottenAgain.has(terminalId) &&
          referenced.has(terminalId),
      ),
    );
    if (peeled.size > 0) planned = plan(peeled);
  }
  return planned ? { start, peeled, plan: planned } : null;
}

function applyPlacement(
  ops: WorkerTerminalRecordOp[],
  { start, peeled, plan }: NetLayoutPlacement,
): void {
  const { net, before, after } = plan;
  const prefix: WorkerTerminalRecordOp[] = [
    ...Array.from(peeled, (terminalId): WorkerTerminalRecordOp => ({
      op: 'forget',
      terminalId,
    })),
    ...before,
  ];
  const composed: WorkerTerminalRecordOp[] = [
    ...net.rejoined.map((terminalId): WorkerTerminalRecordOp => ({
      op: 'forget',
      terminalId,
    })),
    net.layout,
  ];
  ops.splice(start, ops.length - start, ...prefix, ...composed, ...after);
  let position =
    start +
    prefix.length -
    dropSupersededOps(ops, netLayoutForgets(net), start + prefix.length);
  const movedBefore = new Set(before);
  for (let index = 0; index < position; index += 1) {
    const moved = ops[index];
    if (moved.op !== 'session.upsert' || !movedBefore.has(moved)) continue;
    const dropped = dropRepeatedUpsert(ops, moved.session.id, index);
    index -= dropped;
    position -= dropped;
  }
}

function composeQueuedLayout(
  ops: WorkerTerminalRecordOp[],
  op: LayoutSaveOp,
): boolean {
  let start = ops.length;
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    const candidate = ops[index];
    if (candidate.op === 'forget') start = index;
    else if (candidate.op === 'layout.save') {
      start = index;
      break;
    }
  }
  const firsts: number[] = [];
  for (let index = start; index < ops.length; index += 1)
    if (ops[index].op === 'forget' || ops[index].op === 'layout.save')
      firsts.push(index);
  if (firsts.length === 0) return false;
  let found = planPlacement(ops, firsts[0], op);
  let fits = 0;
  if (!found) {
    let fails = 0;
    fits = firsts.length;
    while (fits - fails > 1) {
      const middle = Math.floor((fails + fits) / 2);
      const placement = planPlacement(ops, firsts[middle], op);
      if (placement) {
        fits = middle;
        found = placement;
      } else fails = middle;
    }
  }
  if (!found || fits >= firsts.length) return false;
  applyPlacement(ops, found);
  healQueuedLayouts(ops);
  return true;
}

function healQueuedLayouts(ops: WorkerTerminalRecordOp[]): void {
  for (;;) {
    const net = ops[ops.length - 1];
    if (net?.op !== 'layout.save') return;
    let earlier = ops.length - 2;
    while (earlier >= 0 && ops[earlier].op !== 'layout.save') earlier -= 1;
    if (earlier < 0) return;
    ops.pop();
    const placement = planPlacement(ops, earlier, net);
    if (!placement) {
      ops.push(net);
      return;
    }
    applyPlacement(ops, placement);
  }
}

export function enqueueTerminalRecordOp(
  ops: WorkerTerminalRecordOp[],
  op: WorkerTerminalRecordOp,
): void {
  if (op.op === 'layout.save') {
    if (!dropIdenticalLayout(ops, op) && composeQueuedLayout(ops, op)) return;
  } else if (op.op === 'rename') {
    for (let index = ops.length - 1; index >= 0; index -= 1) {
      const previous = ops[index];
      if (
        previous.op === 'forget' ||
        previous.op === 'session.upsert' ||
        previous.op === 'layout.save'
      )
        break;
      if (previous.op === 'rename' && previous.terminalId === op.terminalId)
        ops.splice(index, 1);
    }
  } else if (op.op === 'forget') dropSupersededOps(ops, [op.terminalId]);
  else if (op.op === 'session.upsert') dropRepeatedUpsert(ops, op.session.id);
  else if (isPresentationOp(op))
    for (let index = ops.length - 1; index >= 0; index -= 1) {
      const previous = ops[index];
      if (
        previous.op === 'presentation.collapse' ||
        (previous.op === 'presentation.replace' &&
          op.op === 'presentation.replace')
      )
        ops.splice(index, 1);
    }
  if (op.op !== 'output.append') {
    const supersededOutput = isPresentationOp(op)
      ? new Set<string>()
      : op.op === 'forget' || op.op === 'output.replace'
        ? new Set([op.terminalId])
        : op.op === 'layout.save'
          ? new Set(op.servedIds.filter((id) => !op.referencedIds.includes(id)))
          : new Set<string>();
    if (supersededOutput.size > 0)
      for (let index = ops.length - 1; index >= 0; index -= 1) {
        const previous = ops[index];
        if (
          (previous.op === 'output.append' ||
            previous.op === 'output.replace') &&
          supersededOutput.has(previous.terminalId)
        )
          ops.splice(index, 1);
      }
    ops.push(op);
    return;
  }
  const indices: number[] = [];
  const kept: PendingOutputOp[] = [];
  let replacement = false;
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    const earlier = ops[index];
    if (
      earlier.op === 'layout.save' &&
      earlier.servedIds.includes(op.terminalId) &&
      !earlier.referencedIds.includes(op.terminalId)
    )
      break;
    if (!('terminalId' in earlier) || earlier.terminalId !== op.terminalId)
      continue;
    if (earlier.op === 'forget') break;
    if (earlier.op !== 'output.append' && earlier.op !== 'output.replace')
      continue;
    indices.push(index);
    if (!replacement) kept.push(earlier);
    if (earlier.op === 'output.replace') {
      replacement = true;
    }
  }
  if (extendCoalescedOutput(ops, op, indices)) return;
  let text = op.text;
  for (const earlier of kept)
    text = `${earlier.op === 'output.append' ? earlier.text : earlier.lines.join('\n')}${text}`;
  const lines = text
    .split('\n')
    .map((line) => retainScrollbackLines([line])[0]);
  const retained = retainScrollbackLines(lines);
  replacement ||=
    lines.length > TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES ||
    Buffer.byteLength(lines.join('\n')) >
      WORKER_TERMINAL_RECORD_HISTORY_MAX_BYTES;
  for (const index of indices) ops.splice(index, 1);
  if (replacement) {
    const pushed: WorkerTerminalRecordOp = {
      op: 'output.replace',
      terminalId: op.terminalId,
      lines: retained,
    };
    ops.push(pushed);
    coalescedOutput.set(pushed, { ops: [pushed], replaced: retained });
    return;
  }
  text = retained.join('\n');
  const pushed = pushOutputChunks(ops, op.terminalId, text);
  if (pushed.length > 0)
    coalescedOutput.set(pushed[pushed.length - 1], {
      ops: pushed,
      lines: retained.length,
      bytes: Buffer.byteLength(text),
      lastLineBytes: Buffer.byteLength(retained[retained.length - 1]),
    });
}

type PendingOutputOp = Extract<
  WorkerTerminalRecordOp,
  { op: 'output.append' | 'output.replace' }
>;

type CoalescedOutput =
  | {
      readonly ops: readonly WorkerTerminalRecordOp[];
      readonly replaced: string[];
    }
  | {
      readonly ops: readonly Extract<
        WorkerTerminalRecordOp,
        { op: 'output.append' }
      >[];
      readonly lines: number;
      readonly bytes: number;
      readonly lastLineBytes: number;
    };

const coalescedOutput = new WeakMap<WorkerTerminalRecordOp, CoalescedOutput>();

function pushOutputChunks(
  ops: WorkerTerminalRecordOp[],
  terminalId: string,
  text: string,
): Extract<WorkerTerminalRecordOp, { op: 'output.append' }>[] {
  const pushed: Extract<WorkerTerminalRecordOp, { op: 'output.append' }>[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(
      text.length,
      start + WORKER_TERMINAL_RECORD_TEXT_MAX_CHARS,
    );
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    const chunk: WorkerTerminalRecordOp = {
      op: 'output.append',
      terminalId,
      text: text.slice(start, end),
    };
    ops.push(chunk);
    pushed.push(chunk);
    start = end;
  }
  return pushed;
}

function extendCoalescedOutput(
  ops: WorkerTerminalRecordOp[],
  op: Extract<WorkerTerminalRecordOp, { op: 'output.append' }>,
  indices: readonly number[],
): boolean {
  if (indices.length === 0) return false;
  const previous = coalescedOutput.get(ops[indices[0]]);
  if (previous?.ops.length !== indices.length) return false;
  for (let index = 0; index < indices.length; index += 1)
    if (ops[indices[indices.length - 1 - index]] !== previous.ops[index])
      return false;
  if ('replaced' in previous) {
    const lines = appendScrollbackLines(previous.replaced, op.text);
    ops.splice(indices[0], 1);
    const pushed: WorkerTerminalRecordOp = {
      op: 'output.replace',
      terminalId: op.terminalId,
      lines,
    };
    ops.push(pushed);
    coalescedOutput.set(pushed, { ops: [pushed], replaced: lines });
    return true;
  }
  const maxLineBytes = WORKER_TERMINAL_RECORD_TEXT_MAX_CHARS;
  const tail = previous.ops[previous.ops.length - 1].text;
  const parts = op.text.split('\n');
  const first = parts[0];
  const low = first.charCodeAt(0);
  const high =
    low >= 0xdc00 && low <= 0xdfff ? tail.charCodeAt(tail.length - 1) : 0;
  const joined = high >= 0xd800 && high <= 0xdbff ? 2 : 0;
  const boundaryBytes =
    previous.lastLineBytes + Buffer.byteLength(first) - joined;
  let lastLineBytes = boundaryBytes;
  for (let index = 1; index < parts.length; index += 1) {
    lastLineBytes = Buffer.byteLength(parts[index]);
    if (lastLineBytes > maxLineBytes) return false;
  }
  const lines = previous.lines + parts.length - 1;
  const bytes = previous.bytes + Buffer.byteLength(op.text) - joined;
  if (
    boundaryBytes > maxLineBytes ||
    lines > TERMINAL_PERSISTED_SCROLLBACK_MAX_LINES ||
    bytes > WORKER_TERMINAL_RECORD_HISTORY_MAX_BYTES
  )
    return false;
  for (const index of indices) ops.splice(index, 1);
  const pushed = previous.ops.slice(0, -1).map((chunk) => {
    const copy: Extract<WorkerTerminalRecordOp, { op: 'output.append' }> = {
      op: 'output.append',
      terminalId: op.terminalId,
      text: chunk.text,
    };
    ops.push(copy);
    return copy;
  });
  pushed.push(...pushOutputChunks(ops, op.terminalId, `${tail}${op.text}`));
  coalescedOutput.set(pushed[pushed.length - 1], {
    ops: pushed,
    lines,
    bytes,
    lastLineBytes,
  });
  return true;
}

const APPLY_MAX_ESTIMATED_BYTES = 6 * 1024 * 1024;
const JSON_UNIT_MAX_BYTES = 6;

function estimatedOpBytes(op: WorkerTerminalRecordOp): number {
  if (op.op === 'output.append')
    return 64 + JSON_UNIT_MAX_BYTES * (op.terminalId.length + op.text.length);
  if (op.op === 'output.replace')
    return op.lines.reduce(
      (bytes, line) => bytes + 3 + JSON_UNIT_MAX_BYTES * line.length,
      64 + JSON_UNIT_MAX_BYTES * op.terminalId.length,
    );
  return Buffer.byteLength(JSON.stringify(op));
}

function applyBatchLength(
  ops: readonly WorkerTerminalRecordOp[],
  start: number,
  maxBytes: number,
): number {
  let count = 0;
  let bytes = 0;
  while (start + count < ops.length && count < WORKER_TERMINAL_RECORD_MAX_OPS) {
    bytes += estimatedOpBytes(ops[start + count]);
    if (count > 0 && bytes > maxBytes) break;
    count += 1;
  }
  return Math.max(count, 1);
}

function serializeResponse(
  state: PersistedWorktreeTerminalStateFile,
  liveTerminalIds: string[],
  history: TerminalRecordHistoryStatus,
  historyHeld: boolean,
  viewToken: string,
): LoadWorktreeTerminalStateResponse {
  return {
    drawerCollapsed: state.drawerCollapsed,
    groups: state.groups.map((group) => ({
      id: group.id,
      terminalIds: [...group.terminalIds],
      focusedTerminalId: group.focusedTerminalId,
      splitSizes: [...group.splitSizes],
    })),
    activeGroupId: state.activeGroupId,
    nextGroupOrdinal: state.nextGroupOrdinal,
    groupOrdinals: { ...state.groupOrdinals },
    terminalCustomNames: { ...state.terminalCustomNames },
    groupCustomNames: { ...state.groupCustomNames },
    terminals: state.terminals.map((entry) => ({
      session: entry.session,
      scrollbackLines: [...entry.scrollbackLines],
      exitCode: entry.exitCode,
      signal: entry.signal,
    })),
    liveTerminalIds,
    history,
    ...(historyHeld && { historyHeld }),
    viewToken,
  };
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface TerminalPersistenceStoreOptions {
  readonly records?: TerminalRecordClientPort;
  readonly outboxRoot?: () => string;
  readonly outbox?: TerminalRecordOutbox;
  readonly incarnation?: (
    projectId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  readonly scopeExists?: (
    projectId: string,
    worktreeId: string,
  ) => Promise<boolean | null>;
}

export function worktreeIncarnation(
  projectId: string,
  worktreeId: string,
): Promise<string | null> {
  return withTimeout(
    readWorktreeIncarnation(projectId, worktreeId),
    INCARNATION_LOOKUP_BOUND_MS,
  );
}

export function terminalWorktreeExists(
  projectId: string,
  worktreeId: string,
): Promise<boolean | null> {
  return withTimeout(
    readTerminalWorktreeExists(projectId, worktreeId),
    INCARNATION_LOOKUP_BOUND_MS,
  );
}

async function readTerminalWorktreeExists(
  projectId: string,
  worktreeId: string,
): Promise<boolean | null> {
  const { readWorkspaceWorktreesDetailed } =
    await import('../lib/workspace-persistence');
  const list = await readWorkspaceWorktreesDetailed(projectId);
  if (list.worktrees.some((entry) => entry.uuid === worktreeId)) return true;
  if (list.authority !== 'ok' && list.authority !== 'absent') return null;
  const { readWorkEntriesFile } =
    await import('../lib/cowork-work-entries-file');
  try {
    return (
      await readWorkEntriesFile(projectId, { strict: true })
    ).entries.some((entry) => entry.id === worktreeId);
  } catch {
    return null;
  }
}

async function readWorktreeIncarnation(
  projectId: string,
  worktreeId: string,
): Promise<string | null> {
  const { getWorkspaceWorktreeCreatedAt } =
    await import('../lib/workspace-persistence');
  const { readWorkEntriesFile } =
    await import('../lib/cowork-work-entries-file');
  const createdAt =
    (await getWorkspaceWorktreeCreatedAt(projectId, worktreeId)) ??
    (await readWorkEntriesFile(projectId)).entries.find(
      (entry) => entry.id === worktreeId,
    )?.createdAt;
  return typeof createdAt === 'string' ? createdAt : null;
}

function decoderKey(scopeKey: string, terminalId: string): string {
  return `${scopeKey}\u0000${terminalId}`;
}

export class TerminalPersistenceStore implements TerminalPersistencePort {
  private readonly scopes = new Map<string, ScopeState>();

  private readonly liveSessions = new Map<string, TerminalSession>();

  private readonly decoders = new Map<string, StringDecoder>();

  private readonly seqs = new Map<string, number>();

  private readonly index = new Map<string, IndexEntry>();
  private nextIndexRevision = 0;

  private readonly seeded = new Map<string, HistorySeedLease>();

  private readonly restoredWithoutHistory = new Map<
    string,
    RestoredWithoutHistory
  >();

  private producerRunId: string | undefined;

  private get runId(): string {
    return (this.producerRunId ??= randomUUID());
  }

  private readonly recordedIds = new Set<string>();

  private readonly records: TerminalRecordClientPort;

  private readonly outbox: TerminalRecordOutbox | null;

  private outboxWarning = false;

  private outboxDirty = false;
  private outboxWriteRevision = 0;

  private readonly retiredScopes = new Set<string>();

  private readonly retiredProjects = new Set<string>();

  private readonly recipientFences = new Map<
    string,
    WorkerTerminalRecordRetireParams[] | null
  >();
  private readonly recipientAdmissions = new Map<
    string,
    RecipientAdmissionState
  >();
  private readonly recipientIntents = new Map<
    string,
    WorkerTerminalRecordRetireParams[]
  >();
  private readonly recipientPurges = new Map<string, Promise<boolean>>();
  private readonly installedBatches = new WeakMap<
    TerminalRecordOutboxEntry,
    TerminalRecordOutboxEntry & { client: WorkerTerminalRecordClient }
  >();
  private readonly readRevisions = new Map<string, number>();
  private readonly metadataWrites = new Map<string, Promise<void>>();

  private readonly revivedScopes = new Set<string>();

  private drainTimer: ReturnType<typeof setInterval> | undefined;

  private retirementsDraining: Promise<void> | undefined;

  private readonly retirementBarriers = new WeakMap<
    WorkerTerminalRecordRetireParams,
    Promise<true>
  >();

  private sealed: string | null = null;

  private readonly outboxState: TerminalRecordOutboxFile =
    emptyTerminalRecordOutbox(Date.now());

  private started: Promise<void> | undefined;

  private earlierMerged = false;

  private pendingRetirementReconciliation:
    | { retained: ReadonlySet<string>; candidates: Set<string> }
    | undefined;

  private outboxFile: string | null = null;

  private mergedRunFiles: string[] = [];

  private readonly missingWitnesses = new Set<string>();

  private outboxWrites: Promise<void> = Promise.resolve();

  private scopeExists: TerminalPersistenceStoreOptions['scopeExists'];

  public constructor(
    private readonly options: TerminalPersistenceStoreOptions = {},
  ) {
    this.scopeExists = options.scopeExists;
    this.records = options.records ?? daemonTerminalRecordClient;
    this.outbox =
      options.outbox ??
      (options.outboxRoot
        ? new TerminalRecordOutbox(options.outboxRoot)
        : null);
  }

  public async recordClientFor(
    projectId: string,
    worktreeId: string,
  ): Promise<WorkerTerminalRecordClient> {
    const scope = this.scope(projectId, worktreeId);
    const admission = await this.authorityAdmission(scope);
    if (!admission) throw new TerminalRecordAdmissionDeferred();
    await this.resolveIncarnation(scope);
    if (!this.admissionCurrent(admission))
      throw new TerminalRecordAdmissionDeferred();
    return this.clientFor(scope);
  }

  private async resolveIncarnation(scope: ScopeState): Promise<void> {
    if (scope.incarnation !== undefined) return;
    if (!this.options.incarnation) {
      scope.incarnation = null;
      return;
    }
    let incarnation: string | null = null;
    try {
      incarnation = await withTimeout(
        this.options.incarnation(scope.projectId, scope.worktreeId),
        INCARNATION_LOOKUP_BOUND_MS,
      );
    } catch {}
    if (scope.incarnation === undefined) scope.incarnation = incarnation;
  }

  private async lookUpIncarnationAgain(scope: ScopeState): Promise<void> {
    if (
      scope.incarnation !== null ||
      !this.options.incarnation ||
      !this.queuedOutboxes(scope).some(
        ({ client }) => client.incarnation !== null,
      )
    )
      return;
    try {
      const incarnation = await withTimeout(
        this.options.incarnation(scope.projectId, scope.worktreeId),
        INCARNATION_LOOKUP_BOUND_MS,
      );
      if (scope.incarnation === null) scope.incarnation = incarnation;
    } catch {}
  }

  private clientFor(
    scope: Pick<
      ScopeState,
      'projectId' | 'worktreeId' | 'incarnation' | 'generation' | 'lifetimeId'
    >,
    withGeneration = true,
  ): WorkerTerminalRecordClient {
    let legacyLayout: WorkerTerminalRecordClient['legacyLayout'] = 'workspaces';
    try {
      legacyLayout = getWorktreeTerminalLegacyLayout(scope.projectId);
    } catch {}
    return {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      legacyLayout,
      lifetimeId: scope.lifetimeId,
      incarnation: scope.incarnation ?? null,
      ...(withGeneration &&
        scope.generation !== null && { generation: scope.generation }),
    };
  }

  private owns(scope: ScopeState): boolean {
    return this.scopes.get(scope.key) === scope;
  }

  private scope(projectId: string, worktreeId: string): ScopeState {
    const key = worktreeKey(projectId, worktreeId);
    const existing = this.scopes.get(key);
    if (existing) return existing;
    const lifetimeId = randomUUID();
    const created: ScopeState = {
      lifetimeId,
      metadataAdmission: captureDirectoryEffects(
        dirname(getWorktreeTerminalPresentationFilePath(projectId, worktreeId)),
      ),
      projectId,
      worktreeId,
      key,
      shadow: emptyPayload(),
      shadowFromRecord: false,
      recordPresentationSeen: false,
      lineage: null,
      generation: null,
      incarnation: undefined,
      replayWitnessInstalled: false,
      replayWitnessWarning: false,
      replayWitnessDirectory: undefined,
      presentation: undefined,
      pendingCollapse: undefined,
      servedCollapse: undefined,
      presentationInstalled: undefined,
      presentationDirty: false,
      presentationWritable: true,
      presentationLoaded: false,
      presentationRead: undefined,
      presentationEpoch: 0,
      loadRevision: 0,
      authorityRevision: 0,
      mutationRevision: 0,
      servedIds: new Set(),
      views: new Map(),
      partialFloor: null,
      suppressed: new Set(),
      activation: null,
      pending: [],
      inflight: null,
      loadReceipts: new Set(),
      flushing: false,
      flushRun: undefined,
      sends: new Set(),
      timer: undefined,
      draining: undefined,
      fenced: false,
      importPending: false,
      legacyImportPending: false,
    };
    this.scopes.set(key, created);
    return created;
  }

  private readmitMetadataLater(scope: ScopeState): void {
    const revoked = scope.metadataAdmission;
    if (directoryEffectsAdmitted(revoked)) return;
    const candidate = captureDirectoryEffects(revoked.directory);
    if (!directoryEffectsAdmitted(candidate)) return;
    if (!this.scopeExists) {
      scope.metadataAdmission = candidate;
      return;
    }
    void this.scopeExists(scope.projectId, scope.worktreeId)
      .then((exists) => {
        if (
          exists !== true ||
          !this.owns(scope) ||
          scope.metadataAdmission !== revoked ||
          !directoryEffectsAdmitted(candidate)
        )
          return;
        scope.metadataAdmission = candidate;
        this.installPresentation(scope);
      })
      .catch(() => undefined);
  }

  private loadPresentation(scope: ScopeState): Promise<void> {
    if (scope.presentationLoaded) return Promise.resolve();
    if (scope.presentationRead) return scope.presentationRead;
    const epoch = scope.presentationEpoch;
    const run = this.classifyPresentation(scope, epoch);
    scope.presentationRead = run;
    void run
      .finally(() => {
        if (scope.presentationRead === run) scope.presentationRead = undefined;
      })
      .catch(() => undefined);
    return run;
  }

  private async classifyPresentation(
    scope: ScopeState,
    epoch: number,
  ): Promise<void> {
    const admission = scope.metadataAdmission;
    const read = await readPresentationFile(
      getWorktreeTerminalPresentationFilePath(
        scope.projectId,
        scope.worktreeId,
      ),
    );
    if (
      !this.owns(scope) ||
      scope.presentationEpoch !== epoch ||
      !directoryEffectsAdmitted(admission)
    )
      return;
    if (read.kind === 'readable') scope.presentation ??= read.value;
    else if (read.kind === 'newer' || read.kind === 'unreadable') {
      scope.presentationWritable = false;
      logMainProcessWarn(
        'Leaving terminal presentation unchanged this session',
        {
          reason: read.kind,
        },
      );
    }
    scope.presentationLoaded = true;
    this.mergePartialCollapse(scope);
    this.installPresentation(scope);
  }

  private ensureReplayWitness(scope: ScopeState): void {
    if (
      scope.replayWitnessInstalled ||
      !this.owns(scope) ||
      !directoryEffectsAdmitted(scope.metadataAdmission) ||
      this.sealed !== null
    )
      return;
    try {
      assertAdmittedWriter(
        'terminal_replay_witness',
        'electron_main',
        'main/terminal/persistence',
        STORAGE_OWNERSHIP,
      );
      const path = getWorktreeTerminalReplayWitnessFilePath(
        scope.projectId,
        scope.worktreeId,
        scope.lifetimeId,
      );
      writeFileAtomicallySync(
        path,
        JSON.stringify({ lifetimeId: scope.lifetimeId }),
        {
          encoding: 'utf8',
          mode: 0o600,
          durable: true,
          admittedWriter: {
            namespace: 'terminal_replay_witness',
            writer: 'electron_main',
            module: 'main/terminal/persistence',
          },
        },
      );
      scope.replayWitnessInstalled = true;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        if (scope.replayWitnessDirectory) return;
      }
      this.warnReplayWitness(scope, error);
    }
  }

  private warnReplayWitness(scope: ScopeState, error: unknown): void {
    if (scope.replayWitnessWarning) return;
    scope.replayWitnessWarning = true;
    logMainProcessWarn(
      'Could not prepare terminal replay evidence; queued history may remain held',
      {
        code: errorCode(error),
      },
    );
  }

  private hasUnwitnessedCustody(scope: ScopeState): boolean {
    return (
      !scope.replayWitnessInstalled &&
      this.queuedOutboxes(scope).some(({ client, entries }) =>
        entries.some((entry) => {
          const owner = entry.client ?? client;
          return (
            owner.incarnation === null && owner.lifetimeId === scope.lifetimeId
          );
        }),
      )
    );
  }

  private startReplayWitnessDirectory(scope: ScopeState): void {
    if (
      scope.replayWitnessInstalled ||
      scope.replayWitnessDirectory ||
      !this.owns(scope) ||
      !directoryEffectsAdmitted(scope.metadataAdmission) ||
      this.sealed !== null
    )
      return;
    const preparation = this.prepareReplayWitnessDirectory(scope);
    scope.replayWitnessDirectory = preparation;
    void preparation.then((ready) => {
      scope.replayWitnessDirectory = undefined;
      if (ready && this.hasUnwitnessedCustody(scope))
        this.ensureReplayWitness(scope);
    });
  }

  private retryQueuedReplayWitness(scope: ScopeState): void {
    if (
      !this.owns(scope) ||
      this.sealed !== null ||
      !this.hasUnwitnessedCustody(scope)
    )
      return;
    this.ensureReplayWitness(scope);
    if (!scope.replayWitnessInstalled) this.startReplayWitnessDirectory(scope);
  }

  private async prepareReplayWitnessDirectory(
    scope: ScopeState,
  ): Promise<boolean> {
    let ready = false;
    await this.writeMetadata(scope, async () => {
      ready = await this.prepareReplayWitnessDirectoryNow(scope);
    });
    return ready;
  }

  private async prepareReplayWitnessDirectoryNow(
    scope: ScopeState,
  ): Promise<boolean> {
    try {
      assertAdmittedWriter(
        'terminal_replay_witness',
        'electron_main',
        'main/terminal/persistence',
        STORAGE_OWNERSHIP,
      );
      return await mutateDirectory(
        scope.metadataAdmission,
        async (lease) => {
          await lease.mkdir(
            dirname(
              getWorktreeTerminalReplayWitnessFilePath(
                scope.projectId,
                scope.worktreeId,
                scope.lifetimeId,
              ),
            ),
          );
        },
        () => this.owns(scope),
      );
    } catch (error) {
      this.warnReplayWitness(scope, error);
      return false;
    }
  }

  private async hasReplayWitness(
    client: WorkerTerminalRecordClient,
  ): Promise<boolean> {
    if (!client.lifetimeId) return false;
    let witnessed = false;
    try {
      const value: unknown = JSON.parse(
        await readFile(
          getWorktreeTerminalReplayWitnessFilePath(
            client.projectId,
            client.worktreeId,
            client.lifetimeId,
          ),
          'utf8',
        ),
      );
      witnessed = isRecord(value) && value.lifetimeId === client.lifetimeId;
    } catch {}
    if (witnessed) this.missingWitnesses.delete(client.lifetimeId);
    else this.missingWitnesses.add(client.lifetimeId);
    return witnessed;
  }

  private openView(
    scope: ScopeState,
    partial: boolean,
    served: readonly string[],
    named: readonly string[],
    groups: readonly TerminalGroup[],
    drawerCollapsed: boolean,
    retainedViewToken?: string,
  ): string {
    const predecessor = this.viewFor(scope, retainedViewToken);
    const membership =
      partial && predecessor
        ? mergePartialViewMembership(groups, predecessor.membership)
        : structuredClone(groups);
    const token = randomUUID();
    scope.servedCollapse = drawerCollapsed;
    scope.views.set(token, {
      partial,
      seen: new Set([...(predecessor?.seen ?? []), ...served]),
      named: new Set([
        ...(partial ? (predecessor?.named ?? []) : []),
        ...named,
      ]),
      saved: predecessor?.saved ?? { seen: new Set() },
      membership,
      drawerCollapsed:
        partial && predecessor ? predecessor.drawerCollapsed : drawerCollapsed,
    });
    while (scope.views.size > SERVED_VIEW_LIMIT) {
      const views = Array.from(scope.views).filter(
        ([key]) => key !== retainedViewToken,
      );
      const [stale] =
        views.find(([key, view]) => view.partial && key !== token) ?? views[0];
      scope.views.delete(stale);
    }
    if (partial) {
      const floor = scope.partialFloor;
      scope.partialFloor =
        floor === null
          ? new Set(served)
          : new Set(served.filter((terminalId) => floor.has(terminalId)));
    }
    return token;
  }

  private viewFor(
    scope: ScopeState,
    token: unknown,
  ): ServedView | null | undefined {
    if (typeof token !== 'string') return null;
    const view = scope.views.get(token);
    if (!view) return undefined;
    scope.views.delete(token);
    scope.views.set(token, view);
    return view;
  }

  private enqueue(scope: ScopeState, op: WorkerTerminalRecordOp): void {
    if (this.sealed !== null || !this.owns(scope)) return;
    scope.mutationRevision += 1;
    applyTerminalRecordOp(scope.shadow, stripOutput(op));
    enqueueTerminalRecordOp(scope.pending, op);
    this.scheduleFlush(scope);
  }

  private isRetired(projectId: string, worktreeId: string): boolean {
    const key = worktreeKey(projectId, worktreeId);
    return (
      this.retiredScopes.has(key) ||
      (this.retiredProjects.has(projectId) && !this.revivedScopes.has(key))
    );
  }

  private revive(projectId: string, worktreeId: string): void {
    const key = worktreeKey(projectId, worktreeId);
    this.retiredScopes.delete(key);
    if (this.retiredProjects.has(projectId)) this.revivedScopes.add(key);
  }

  private scheduleFlush(scope: ScopeState): void {
    if (scope.timer !== undefined) return;
    scope.timer = setTimeout(() => {
      scope.timer = undefined;
      void this.flushScope(scope);
    }, WORKTREE_WRITE_DEBOUNCE_MS);
  }

  public registerLiveSession(session: TerminalSession): void {
    if (!isDrawerOwnedTerminal(session)) return;
    this.revive(session.projectId, session.worktreeId);
    const seed = this.seeded.get(session.id);
    const seededWithoutHistory =
      seed?.entry !== undefined &&
      this.seedCurrent(session.id, seed) &&
      seed.history?.status === 'unavailable';
    this.restoredWithoutHistory.delete(session.id);
    this.revokeSeed(session.id);
    this.liveSessions.set(session.id, session);
    const scope = this.scope(session.projectId, session.worktreeId);
    scope.metadataAdmission = captureDirectoryEffects(
      dirname(
        getWorktreeTerminalPresentationFilePath(
          session.projectId,
          session.worktreeId,
        ),
      ),
    );
    if (scope.suppressed.has(session.id)) return;
    this.index.set(session.id, {
      revision: ++this.nextIndexRevision,
      session,
      exitCode: null,
      signal: null,
    });
    if (seededWithoutHistory)
      this.restoredWithoutHistory.set(session.id, {
        revision: this.nextIndexRevision,
      });
    const grouped = scope.shadow.bindings.some((binding) =>
      binding.members.some((member) => member.terminalId === session.id),
    );
    this.enqueue(scope, { op: 'session.upsert', session });
    if (grouped || !shouldActivateSyntheticGroup(session)) return;
    const binding = scope.shadow.bindings.find((candidate) =>
      candidate.members.some((member) => member.terminalId === session.id),
    );
    if (!binding) return;
    scope.activation = binding.groupId;
    if (scope.presentation && scope.lineage === scope.presentation.lineage) {
      scope.presentation = {
        ...scope.presentation,
        activeGroupId: binding.groupId,
      };
      scope.presentationDirty = true;
    }
  }

  private recordsTerminal(terminalId: string): boolean {
    if (this.isRecordedDaemonTerminal(terminalId)) return false;
    const session =
      this.liveSessions.get(terminalId) ?? this.index.get(terminalId)?.session;
    return session !== undefined && isDrawerOwnedTerminal(session);
  }

  public appendTerminalOutput(
    projectId: string,
    worktreeId: string,
    terminalId: string,
    chunk: Buffer,
  ): void {
    if (!this.recordsTerminal(terminalId)) return;
    if (this.isRetired(projectId, worktreeId)) return;
    const scope = this.scope(projectId, worktreeId);
    if (scope.suppressed.has(terminalId)) return;
    const key = decoderKey(scope.key, terminalId);
    let decoder = this.decoders.get(key);
    if (!decoder) {
      decoder = new StringDecoder('utf8');
      this.decoders.set(key, decoder);
    }
    const text = decoder.write(chunk);
    if (text.length === 0) return;
    this.enqueue(scope, { op: 'output.append', terminalId, text });
  }

  public markTerminalExited(
    projectId: string,
    worktreeId: string,
    terminalId: string,
    exitCode: number | null,
    signal: string | null,
  ): void {
    const recorded = this.recordsTerminal(terminalId);
    this.liveSessions.delete(terminalId);
    const key = decoderKey(worktreeKey(projectId, worktreeId), terminalId);
    const trailing = this.decoders.get(key)?.end() ?? '';
    this.decoders.delete(key);
    if (!recorded || this.isRetired(projectId, worktreeId)) return;
    const scope = this.scope(projectId, worktreeId);
    const indexed = this.index.get(terminalId);
    if (indexed && !isShutdown(indexed.signal)) {
      indexed.exitCode = exitCode;
      indexed.signal = signal;
    }
    if (scope.suppressed.delete(terminalId)) return;
    if (trailing.length > 0)
      this.enqueue(scope, { op: 'output.append', terminalId, text: trailing });
    this.enqueue(scope, { op: 'exit', terminalId, exitCode, signal });
  }

  public getPersistedTerminalEntry(
    terminalId: string,
  ): PersistedTerminalEntry | null {
    const lease = this.seeded.get(terminalId);
    const seeded =
      lease && this.seedCurrent(terminalId, lease) ? lease.entry : undefined;
    return seeded
      ? {
          session: seeded.session,
          scrollbackLines: [...seeded.scrollbackLines],
          exitCode: seeded.exitCode,
          signal: seeded.signal,
        }
      : null;
  }

  public getPersistedTerminalHistory(
    terminalId: string,
  ): TerminalRecordHistoryStatus | null {
    const lease = this.seeded.get(terminalId);
    return lease?.entry && this.seedCurrent(terminalId, lease)
      ? (lease.history ?? null)
      : null;
  }

  public replayHeldTerminal(
    terminalId: string,
    window: () => TerminalAttachResponse,
  ): TerminalAttachResponse | Promise<TerminalAttachResponse> {
    const restored = this.restoredLifetime(terminalId);
    if (!restored) return window();
    if (restored.history !== undefined)
      return windowWithHistory(window(), restored.history);
    if (this.records.peekAvailable?.() === false)
      return { ...window(), history: HISTORY_UNAVAILABLE };
    return this.replayRecoveredHistory(terminalId, restored, window);
  }

  private async replayRecoveredHistory(
    terminalId: string,
    restored: RestoredWithoutHistory,
    window: () => TerminalAttachResponse,
  ): Promise<TerminalAttachResponse> {
    const release = await this.prefetchPersistedEntry(terminalId);
    try {
      const current = window();
      if (this.restoredLifetime(terminalId) !== restored) return current;
      const entry = this.getPersistedTerminalEntry(terminalId);
      if (
        !entry ||
        this.getPersistedTerminalHistory(terminalId)?.status !== 'available'
      )
        return { ...current, history: HISTORY_UNAVAILABLE };
      const history = historyBeforeWindow(
        entry.scrollbackLines.join('\n'),
        current,
      );
      if (history === null) {
        this.restoredWithoutHistory.delete(terminalId);
        logMainProcessWarn('A restored terminal keeps its replay', {
          reason: 'history_mismatch',
        });
        return current;
      }
      restored.history = newestHistory(history);
      return windowWithHistory(current, restored.history);
    } finally {
      release();
    }
  }

  private restoredLifetime(
    terminalId: string,
  ): RestoredWithoutHistory | undefined {
    const restored = this.restoredWithoutHistory.get(terminalId);
    if (restored && this.index.get(terminalId)?.revision === restored.revision)
      return restored;
    this.restoredWithoutHistory.delete(terminalId);
    return undefined;
  }

  private seedCurrent(terminalId: string, lease: HistorySeedLease): boolean {
    const indexed = this.index.get(terminalId);
    return (
      !lease.revoked &&
      this.owns(lease.scope) &&
      lease.epoch === (this.readRevisions.get(lease.scope.key) ?? 0) &&
      indexed?.revision === lease.revision &&
      indexed.session.projectId === lease.scope.projectId &&
      indexed.session.worktreeId === lease.scope.worktreeId &&
      this.canPublishRead(lease.scope, lease.epoch)
    );
  }

  private revokeSeed(terminalId: string): void {
    const lease = this.seeded.get(terminalId);
    if (lease) lease.revoked = true;
    this.seeded.delete(terminalId);
  }

  public readonly recordedTerminals: TerminalPersistencePort = {
    registerLiveSession: (session) => {
      this.revokeSeed(session.id);
      this.restoredWithoutHistory.delete(session.id);
      this.recordedIds.add(session.id);
      this.liveSessions.set(session.id, session);
      if (!isDrawerOwnedTerminal(session)) return;
      this.index.set(session.id, {
        revision: ++this.nextIndexRevision,
        session,
        exitCode: null,
        signal: null,
      });
      this.scope(session.projectId, session.worktreeId);
    },
    appendTerminalOutput: () => undefined,
    markTerminalExited: (
      _projectId,
      _worktreeId,
      terminalId,
      exitCode,
      signal,
    ) => {
      this.recordedIds.delete(terminalId);
      this.liveSessions.delete(terminalId);
      const indexed = this.index.get(terminalId);
      if (indexed && !isShutdown(indexed.signal)) {
        indexed.exitCode = exitCode;
        indexed.signal = signal;
      }
    },
    getPersistedTerminalEntry: (terminalId) =>
      this.getPersistedTerminalEntry(terminalId),
  };

  private track<T>(scope: ScopeState, send: Promise<T>): Promise<T> {
    scope.sends.add(send);
    const settled = (): void => {
      scope.sends.delete(send);
    };
    send.then(settled, settled);
    return send;
  }

  private nextSeq(scope: ScopeState): number {
    const seq = (this.seqs.get(scope.key) ?? 0) + 1;
    this.seqs.set(scope.key, seq);
    return seq;
  }

  private applyBatchLength(
    ops: readonly WorkerTerminalRecordOp[],
    start = 0,
  ): number {
    return applyBatchLength(ops, start, APPLY_MAX_ESTIMATED_BYTES);
  }

  private takeBatch(scope: ScopeState): TerminalRecordOutboxEntry | null {
    if (scope.pending.length === 0) return null;
    const ops = scope.pending.splice(0, this.applyBatchLength(scope.pending));
    if (scope.pending.length > 0) this.scheduleFlush(scope);
    return {
      seq: this.nextSeq(scope),
      runId: this.runId,
      client: this.clientFor(scope),
      ...(scope.generation !== null && { generation: scope.generation }),
      ops,
    };
  }

  private queuedOutboxes(
    scope: Pick<ScopeState, 'projectId' | 'worktreeId'>,
  ): TerminalRecordScopeOutbox[] {
    return this.outboxState.scopes.filter(
      ({ client }) =>
        client.projectId === scope.projectId &&
        client.worktreeId === scope.worktreeId,
    );
  }

  private queuedEntries(scope: ScopeState): TerminalRecordOutboxEntry[] {
    return this.queuedOutboxes(scope).flatMap(({ entries }) => entries);
  }

  private replayEntries(scope: ScopeState): TerminalRecordOutboxEntry[] {
    return this.queuedOutboxes(scope).flatMap(({ client, entries }) =>
      entries.filter(
        (entry) =>
          this.batchAdmitted(entry) &&
          this.canReplay(scope, entry.client ?? client),
      ),
    );
  }

  private batchAdmitted(entry: TerminalRecordOutboxEntry): boolean {
    return entry.quarantined !== true;
  }

  private replayQualification(
    scope: ScopeState,
    client: WorkerTerminalRecordClient,
  ): 'current' | 'matching' | 'witness' | 'held' {
    if (client.lifetimeId === scope.lifetimeId) return 'current';
    if (client.incarnation === null) return 'witness';
    return typeof scope.incarnation === 'string' &&
      client.incarnation === scope.incarnation
      ? 'matching'
      : 'held';
  }

  private canReplay(
    scope: ScopeState,
    client: WorkerTerminalRecordClient,
  ): boolean {
    const qualification = this.replayQualification(scope, client);
    return qualification === 'current' || qualification === 'matching';
  }

  private batchSendable(entry: TerminalRecordOutboxEntry): boolean {
    return this.batchAdmitted(entry) && !entry.discoveryFenceIds?.length;
  }

  private drainEligibility(
    scope: ScopeState,
    outbox: TerminalRecordScopeOutbox,
  ): 'send' | 'witness' | 'skip' {
    const head = outbox.entries[0];
    if (!head || !this.batchSendable(head)) return 'skip';
    const client = head.client ?? outbox.client;
    const qualification = this.replayQualification(scope, client);
    if (qualification === 'current' || qualification === 'matching')
      return 'send';
    return qualification === 'witness' && client.lifetimeId
      ? 'witness'
      : 'skip';
  }

  private async readAdmission(scope: ScopeState): Promise<ReadAdmission> {
    if (!this.owns(scope)) return 'denied';
    try {
      const exists = this.scopeExists
        ? await this.scopeExists(scope.projectId, scope.worktreeId)
        : true;
      if (exists === false || !this.owns(scope)) return 'denied';
      if (exists === null) return 'unavailable';
      await withTimeout(this.whenStarted(), LOAD_DRAIN_BOUND_MS);
      if (
        (await withTimeout(
          this.resumeRecipientRetirement(scope),
          LOAD_DRAIN_BOUND_MS,
        )) !== true
      )
        return 'unavailable';
      return this.owns(scope) && this.earlierMerged ? 'allowed' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  private emptyRead(
    scope: ScopeState,
    retainedViewToken?: string,
  ): LoadWorktreeTerminalStateResponse {
    const state = createEmptyState();
    const viewToken = this.openView(
      scope,
      true,
      [],
      [],
      state.groups,
      state.drawerCollapsed,
      retainedViewToken,
    );
    return serializeResponse(
      state,
      [],
      { status: 'unavailable', reason: 'background_service' },
      this.outboxWarning,
      viewToken,
    );
  }

  private canPublishRead(
    scope: ScopeState,
    revision = this.readRevisions.get(scope.key) ?? 0,
  ): boolean {
    if (
      !this.owns(scope) ||
      revision !== (this.readRevisions.get(scope.key) ?? 0)
    )
      return false;
    if (!this.recipientFences.has(scope.key)) return true;
    const intents = this.recipientFences.get(scope.key);
    return (
      intents !== null &&
      intents !== undefined &&
      !intents.some((intent) => intent.lifetimeIds?.includes(scope.lifetimeId))
    );
  }

  private recipientState(
    scope: Pick<ScopeState, 'projectId' | 'worktreeId' | 'key'>,
  ): RecipientAdmissionState {
    let state = this.recipientAdmissions.get(scope.key);
    if (!state || state.epoch !== (this.readRevisions.get(scope.key) ?? 0)) {
      state = {
        epoch: this.readRevisions.get(scope.key) ?? 0,
        target: {
          projectId: scope.projectId,
          worktreeId: scope.worktreeId,
          key: scope.key,
        },
        discovered: false,
        settled: false,
      };
      this.recipientAdmissions.set(scope.key, state);
    }
    return state;
  }

  private async discoverRecipientFence(
    scope: Pick<ScopeState, 'projectId' | 'worktreeId' | 'key'>,
    state: RecipientAdmissionState,
  ): Promise<boolean> {
    if (this.recipientPurges.has(scope.key)) return false;
    if (state.discovered) return true;
    if (state.discovery) return state.discovery;
    const run = (async (): Promise<boolean> => {
      try {
        const bytes = await readFileIfPresent(
          recipientTerminalRetirementPath(scope.projectId, scope.worktreeId),
        );
        if (
          this.recipientAdmissions.get(scope.key) !== state ||
          state.epoch !== (this.readRevisions.get(scope.key) ?? 0)
        )
          return false;
        if (bytes !== null) {
          this.recipientFences.set(scope.key, null);
          const intents = recipientRetirements(
            JSON.parse(bytes.toString('utf8')),
          );
          if (
            !intents ||
            intents.some(
              (intent) =>
                intent.projectId !== scope.projectId ||
                intent.worktreeId !== scope.worktreeId,
            )
          )
            return false;
          this.recipientFences.set(
            scope.key,
            this.retainRecipientIntents(scope.key, intents),
          );
        }
        state.discovered = true;
        state.settled = !this.recipientFences.has(scope.key);
        return true;
      } catch {
        return false;
      }
    })();
    state.discovery = run;
    try {
      return await run;
    } finally {
      if (state.discovery === run) state.discovery = undefined;
    }
  }

  private async resumeRecipientRetirement(
    scope: Pick<ScopeState, 'projectId' | 'worktreeId' | 'key'>,
  ): Promise<boolean> {
    if (scope.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID) return true;
    const state = this.recipientState(scope);
    if (!(await this.discoverRecipientFence(scope, state))) {
      this.reconcileRetries();
      return false;
    }
    if (this.recipientAdmissions.get(scope.key) !== state) return false;
    if (state.settled) return true;
    if (state.settling) return state.settling;
    const run = (async (): Promise<boolean> => {
      const intents = this.recipientFences.get(scope.key);
      if (!intents) return false;
      for (const intent of intents) {
        if (this.recipientAdmissions.get(scope.key) !== state) return false;
        await this.replayTerminalRecordRetirement(intent);
      }
      await withTimeout(this.drainRetirements(), LOAD_DRAIN_BOUND_MS);
      if (
        this.retirementPending(scope) ||
        this.recipientAdmissions.get(scope.key) !== state ||
        this.recipientFences.get(scope.key) !== intents
      )
        return false;
      state.settled = true;
      return true;
    })();
    state.settling = run;
    try {
      return await run;
    } finally {
      if (state.settling === run) state.settling = undefined;
      this.reconcileRetries();
    }
  }

  private retainRecipientIntents(
    key: string,
    incoming: WorkerTerminalRecordRetireParams[],
  ): WorkerTerminalRecordRetireParams[] {
    const intents = new Map<string, WorkerTerminalRecordRetireParams>();
    for (const intent of [
      ...(this.recipientIntents.get(key) ?? []),
      ...incoming,
    ])
      intents.set(JSON.stringify(intent), intent);
    const retained = Array.from(intents.values());
    this.recipientIntents.set(key, retained);
    return retained;
  }

  private async authorityAdmission(
    scope: ScopeState,
  ): Promise<AuthorityAdmission | null> {
    const epoch = this.readRevisions.get(scope.key) ?? 0;
    const token = { scope, epoch };
    try {
      await withTimeout(this.whenStarted(), LOAD_DRAIN_BOUND_MS);
      if (!this.earlierMerged || !this.owns(scope) || this.sealed !== null)
        return null;
      if (
        (await withTimeout(
          this.resumeRecipientRetirement(scope),
          LOAD_DRAIN_BOUND_MS,
        )) !== true
      )
        return null;
      if (this.retirementPending(scope))
        await withTimeout(this.drainRetirements(), LOAD_DRAIN_BOUND_MS);
      return this.admissionCurrent(token) ? token : null;
    } catch {
      return null;
    }
  }

  private admissionCurrent(
    token: AuthorityAdmission,
    batch?: TerminalRecordOutboxEntry,
  ): boolean {
    const { scope, epoch } = token;
    const recipient = this.recipientAdmissions.get(scope.key);
    return (
      this.sealed === null &&
      (!batch || this.batchSendable(batch)) &&
      this.owns(scope) &&
      this.earlierMerged &&
      epoch === (this.readRevisions.get(scope.key) ?? 0) &&
      !this.retirementPending(scope) &&
      (scope.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID ||
        (recipient?.epoch === epoch && recipient.settled))
    );
  }

  private hasOutbox(scope: ScopeState): boolean {
    return this.queuedOutboxes(scope).some(({ entries }) => entries.length > 0);
  }

  private hasReplayableOutbox(scope: ScopeState): boolean {
    return this.queuedOutboxes(scope).some((outbox) => {
      const eligibility = this.drainEligibility(scope, outbox);
      if (eligibility !== 'witness') return eligibility === 'send';
      const { lifetimeId } = outbox.entries[0].client ?? outbox.client;
      return !!lifetimeId && !this.missingWitnesses.has(lifetimeId);
    });
  }

  private supersedeForgottenTerminals(
    scope: ScopeState,
    ops: readonly WorkerTerminalRecordOp[],
    keep?: TerminalRecordScopeOutbox,
  ): boolean {
    const ids = new Set(ops.flatMap(forgottenTerminalIds));
    if (ids.size === 0) return false;
    let changed = false;
    for (const outbox of this.queuedOutboxes(scope)) {
      if (outbox === keep) continue;
      const entries = outbox.entries.flatMap((entry) => {
        const next = this.withoutForgotten(entry, ids);
        return next ? [next] : [];
      });
      if (
        entries.length === outbox.entries.length &&
        entries.every((entry, index) => entry === outbox.entries[index])
      )
        continue;
      outbox.entries = entries;
      changed = true;
    }
    if (changed) this.outboxDirty = true;
    return changed;
  }

  private supersedeQueuedForgets(): boolean {
    const forgotten = new Map<
      string,
      Map<string, Set<TerminalRecordScopeOutbox>>
    >();
    let changed = false;
    const { scopes } = this.outboxState;
    for (let index = scopes.length - 1; index >= 0; index -= 1) {
      const outbox = scopes[index];
      const key = worktreeKey(
        outbox.client.projectId,
        outbox.client.worktreeId,
      );
      const later =
        forgotten.get(key) ?? new Map<string, Set<TerminalRecordScopeOutbox>>();
      forgotten.set(key, later);
      const kept: TerminalRecordOutboxEntry[] = [];
      let superseded = false;
      for (let at = outbox.entries.length - 1; at >= 0; at -= 1) {
        const entry = outbox.entries[at];
        const ids = new Set(
          entry.ops.flatMap(touchedTerminalIds).filter((id) => {
            const by = later.get(id);
            return !!by && by.size > (by.has(outbox) ? 1 : 0);
          }),
        );
        const next = ids.size > 0 ? this.withoutForgotten(entry, ids) : entry;
        if (next !== entry) superseded = true;
        if (next) kept.push(next);
        if (entry.quarantined) continue;
        for (const id of entry.ops.flatMap(forgottenTerminalIds)) {
          const by = later.get(id) ?? new Set<TerminalRecordScopeOutbox>();
          by.add(outbox);
          later.set(id, by);
        }
      }
      if (!superseded) continue;
      outbox.entries = kept.reverse();
      changed = true;
    }
    if (changed) this.outboxDirty = true;
    return changed;
  }

  private withoutForgotten(
    entry: TerminalRecordOutboxEntry,
    ids: ReadonlySet<string>,
  ): TerminalRecordOutboxEntry | null {
    if (entry.quarantined) return entry;
    const ops = entry.ops.flatMap((op) => {
      const next = withoutTerminals(op, ids);
      return next ? [next] : [];
    });
    if (
      ops.length === entry.ops.length &&
      ops.every((op, index) => op === entry.ops[index])
    )
      return entry;
    if (ops.length === 0 && entry.sealed === undefined) return null;
    return { ...entry, ops };
  }

  private retirementPending(
    scope: Pick<ScopeState, 'projectId' | 'worktreeId'>,
  ): boolean {
    return this.outboxState.retirements.some(
      (retirement) =>
        retirement.projectId === scope.projectId &&
        (retirement.worktreeId === undefined ||
          retirement.worktreeId === scope.worktreeId),
    );
  }

  private canSendOnline(scope: ScopeState): boolean {
    return (
      this.owns(scope) &&
      this.earlierMerged &&
      !this.hasReplayableOutbox(scope) &&
      !this.retirementPending(scope) &&
      !scope.inflight &&
      scope.pending.length > 0
    );
  }

  private flushScope(scope: ScopeState): Promise<void> {
    if (scope.inflight || scope.flushing) {
      this.scheduleFlush(scope);
      return Promise.resolve();
    }
    scope.flushing = true;
    const run = (async (): Promise<void> => {
      try {
        await this.resolveIncarnation(scope);
        await this.lookUpIncarnationAgain(scope);
        if (
          (scope.pending.length > 0 && typeof scope.incarnation !== 'string') ||
          this.hasUnwitnessedCustody(scope)
        )
          this.startReplayWitnessDirectory(scope);
        await withTimeout(
          scope.replayWitnessDirectory ?? Promise.resolve(true),
          REPLAY_WITNESS_DIRECTORY_BOUND_MS,
        );
        this.retryQueuedReplayWitness(scope);
        if (await this.flushScopeOnce(scope)) {
          this.installPresentation(scope);
          await this.fenceAppliedRecord(scope);
        }
      } finally {
        scope.flushing = false;
      }
    })();
    scope.flushRun = run;
    return run;
  }

  private async flushScopeOnce(scope: ScopeState): Promise<boolean> {
    await this.whenStarted();
    const admission = await this.authorityAdmission(scope);
    if (
      admission &&
      this.canSendOnline(scope) &&
      (await this.records.available()) &&
      this.canSendOnline(scope) &&
      this.admissionCurrent(admission)
    ) {
      const batch = this.takeBatch(scope);
      if (!batch) return true;
      scope.inflight = batch;
      try {
        if (this.supersedeForgottenTerminals(scope, batch.ops)) {
          await this.persistOutbox();
          if (scope.inflight !== batch) return true;
          if (
            !this.admissionCurrent(admission) ||
            this.hasReplayableOutbox(scope)
          )
            return await this.toOutbox(scope, batch);
        }
        const result = await this.track(
          scope,
          this.records.apply({
            client: batch.client ?? this.clientFor(scope),
            producer: { id: PRODUCER_ID, runId: batch.runId },
            seq: batch.seq,
            ...(batch.generation !== undefined && {
              generation: batch.generation,
            }),
            ops: batch.ops,
          }),
        );
        this.acknowledgeBatch(scope, batch, result);
        return true;
      } catch (error) {
        logMainProcessWarn('Deferring terminal record writes', {
          reason: error instanceof Error ? error.name : 'error',
        });
        return await this.toOutbox(scope, { ...batch, attempted: true });
      } finally {
        if (scope.inflight === batch) scope.inflight = null;
      }
    }
    return this.queueBatch(scope, this.takeBatchAll(scope));
  }

  private async queueBatch(
    scope: ScopeState,
    batch: TerminalRecordOutboxEntry | null,
  ): Promise<boolean> {
    const durable = batch ? await this.toOutbox(scope, batch) : true;
    if (this.earlierMerged && this.hasOutbox(scope))
      void this.drainScope(scope);
    return durable;
  }

  private toOutbox(
    scope: ScopeState,
    batch: TerminalRecordOutboxEntry,
  ): Promise<boolean> {
    if (this.scopes.get(scope.key) !== scope) return Promise.resolve(true);
    if ((batch.client ?? this.clientFor(scope)).incarnation === null)
      this.ensureReplayWitness(scope);
    const destination = this.outboxOf(scope);
    this.supersedeForgottenTerminals(scope, batch.ops, destination);
    const { entries } = destination;
    let first = entries.length;
    if (!batch.attempted) {
      while (first > 0) {
        const previous = entries[first - 1];
        if (
          previous.attempted ||
          previous.sealed !== undefined ||
          previous.runId !== batch.runId ||
          previous.generation !== batch.generation ||
          previous.client?.incarnation !== batch.client?.incarnation ||
          previous.client?.generation !== batch.client?.generation ||
          previous.client?.legacyLayout !== batch.client?.legacyLayout
        )
          break;
        first -= 1;
      }
    }
    const suffix = entries.splice(first);
    if (suffix.length > 0) {
      const ops: WorkerTerminalRecordOp[] = [];
      for (const entry of [...suffix, batch])
        for (const op of entry.ops) enqueueTerminalRecordOp(ops, op);
      this.pushOutboxEntries(scope, entries, {
        ...suffix[0],
        ops,
        ...(batch.sealed && { sealed: batch.sealed }),
      });
    } else this.pushOutboxEntries(scope, entries, batch);
    this.outboxDirty = true;
    this.ensureDrainTimer();
    return this.persistOutbox();
  }

  private pushOutboxEntries(
    scope: ScopeState,
    entries: TerminalRecordOutboxEntry[],
    batch: TerminalRecordOutboxEntry,
  ): void {
    const { sealed, attempted, ...rest } = batch;
    let start = 0;
    do {
      const end = start + this.applyBatchLength(batch.ops, start);
      const ops = batch.ops.slice(start, end);
      const first = start === 0;
      start = end;
      entries.push({
        ...rest,
        ...(first
          ? attempted !== undefined && { attempted }
          : { seq: this.nextSeq(scope) }),
        ops,
        ...(start >= batch.ops.length && sealed && { sealed }),
      });
    } while (start < batch.ops.length);
  }

  private acknowledgeBatch(
    scope: ScopeState,
    batch: TerminalRecordOutboxEntry,
    result: WorkerTerminalRecordApplyResult,
  ): void {
    if (result.outcome === 'dropped') return;
    scope.authorityRevision += 1;
    scope.generation = Math.max(scope.generation ?? 1, result.generation);
    for (const acknowledged of scope.loadReceipts) acknowledged.push(batch);
  }

  private dropForeignOutbox(scope: ScopeState): boolean {
    const { incarnation } = scope;
    if (typeof incarnation !== 'string') return false;
    const foreign = this.queuedOutboxes(scope).filter(
      ({ client, entries }) =>
        !entries.some(
          (entry) => entry.quarantined || entry.discoveryFenceIds?.length,
        ) &&
        client.incarnation !== null &&
        client.incarnation !== incarnation,
    );
    if (foreign.length === 0) return false;
    logMainProcessWarn(
      'Dropped terminal record writes queued for an earlier worktree',
      {
        entries: foreign.reduce((sum, { entries }) => sum + entries.length, 0),
      },
    );
    this.outboxState.scopes = this.outboxState.scopes.filter(
      (candidate) => !foreign.includes(candidate),
    );
    this.outboxDirty = true;
    return true;
  }

  private outboxOf(scope: ScopeState): TerminalRecordScopeOutbox {
    this.dropForeignOutbox(scope);
    const client = this.clientFor(scope, false);
    return appendScopeOutbox(this.outboxState.scopes, { client, entries: [] });
  }

  private dropEmptyScopes(): void {
    this.outboxState.scopes = this.outboxState.scopes.filter(
      ({ entries }) => entries.length > 0,
    );
  }

  private persistOutbox(): Promise<boolean> {
    this.outboxDirty = true;
    const revision = ++this.outboxWriteRevision;
    const write = this.outboxWrites
      .then(() => this.whenStarted())
      .then(async (): Promise<boolean> => {
        if (this.sealed !== null) return false;
        this.dropEmptyScopes();
        try {
          if (!this.outbox) throw new Error('No terminal outbox root.');
          const empty =
            this.outboxState.scopes.length === 0 &&
            this.outboxState.retirements.length === 0 &&
            !this.outboxState.discoveryFences?.length;
          const merged =
            this.outboxFile === null && this.mergedRunFiles.length > 0;
          const reconciled = this.earlierMerged;
          let installedFences: string[] = [];
          let reconciledFences: string[] = [];
          if (empty && !merged) await this.outbox.remove(this.outboxFile);
          else {
            const publicationId = randomUUID();
            const entries = this.publicationEntries();
            await this.outbox.write(
              { ...this.outboxState, publicationId },
              this.outboxFile,
              (image) => {
                this.certifyPublication(entries, image);
                if (reconciled) {
                  installedFences = (image.discoveryFences ?? [])
                    .filter((fence) => fence.activated || fence.cancelled)
                    .map((fence) => fence.id);
                  reconciledFences = (image.discoveryFences ?? [])
                    .filter((fence) => fence.activated)
                    .map((fence) => fence.id);
                }
              },
            );
          }
          if (this.sealed !== null) return false;
          if (merged) {
            await this.outbox.discard(this.mergedRunFiles);
            if (empty) await this.outbox.remove(this.outboxFile);
            this.mergedRunFiles = [];
            delete this.outboxState.merged;
          }
          if (installedFences.length > 0) {
            rememberReconciledRetirements(this.outboxState, reconciledFences);
            this.outboxState.discoveryFences =
              this.outboxState.discoveryFences?.filter(
                (fence) => !installedFences.includes(fence.id),
              );
            for (const queued of this.outboxState.scopes)
              for (const entry of queued.entries)
                entry.discoveryFenceIds = entry.discoveryFenceIds?.filter(
                  (id) => !installedFences.includes(id),
                );
            void this.persistOutbox();
          }
          if (revision === this.outboxWriteRevision) this.outboxDirty = false;
          this.setOutboxWarning(false);
          for (const scope of this.scopes.values())
            this.installPresentation(scope);
          return true;
        } catch (error) {
          if (this.sealed !== null) return false;
          logMainProcessWarn('Could not write the terminal outbox; retrying', {
            code: errorCode(error),
          });
          this.outboxDirty = true;
          this.setOutboxWarning(true);
          this.ensureDrainTimer();
          return false;
        } finally {
          this.reconcileRetries();
        }
      });
    this.outboxWrites = write.then(() => undefined);
    return write;
  }

  private setOutboxWarning(warning: boolean): void {
    if (this.outboxWarning === warning) return;
    this.outboxWarning = warning;
  }

  private installedBatchKey(
    client: WorkerTerminalRecordClient,
    entry: TerminalRecordOutboxEntry,
  ): string {
    return JSON.stringify([
      client.projectId,
      client.worktreeId,
      entry.runId,
      entry.seq,
    ]);
  }

  private publicationEntries(): Map<string, TerminalRecordOutboxEntry> {
    const entries = new Map<string, TerminalRecordOutboxEntry>();
    for (const queued of this.outboxState.scopes)
      for (const entry of queued.entries)
        entries.set(this.installedBatchKey(queued.client, entry), entry);
    return entries;
  }

  private certifyPublication(
    entries: Map<string, TerminalRecordOutboxEntry>,
    image: TerminalRecordOutboxFile,
  ): void {
    for (const queued of image.scopes)
      for (const installed of queued.entries) {
        const entry = entries.get(
          this.installedBatchKey(queued.client, installed),
        );
        if (entry)
          this.installedBatches.set(entry, {
            ...installed,
            client: installed.client ?? queued.client,
          });
      }
  }

  private hasRetryResponsibility(): boolean {
    return (
      this.sealed === null &&
      ((this.outbox !== null && !this.earlierMerged) ||
        this.outboxState.scopes.some(({ entries }) => entries.length > 0) ||
        this.outboxState.retirements.length > 0 ||
        this.outboxDirty ||
        this.mergedRunFiles.length > 0 ||
        Array.from(this.recipientAdmissions.values()).some(
          (state) => !state.settled,
        ))
    );
  }

  private reconcileRetries(): void {
    if (this.hasRetryResponsibility()) this.ensureDrainTimer();
    else if (this.drainTimer !== undefined) {
      clearInterval(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  private ensureDrainTimer(): void {
    if (this.sealed !== null) return;
    if (this.drainTimer !== undefined) return;
    this.drainTimer = setInterval(() => {
      if (!this.hasRetryResponsibility()) {
        this.reconcileRetries();
        return;
      }
      void this.drainAll();
    }, DRAIN_INTERVAL_MS);
    this.drainTimer.unref?.();
  }

  private drainScope(scope: ScopeState): Promise<void> {
    const settled = (scope.draining ?? Promise.resolve())
      .then(() => this.drainOnce(scope))
      .catch(() => undefined);
    scope.draining = settled;
    void settled.then(() => {
      if (scope.draining === settled) scope.draining = undefined;
    });
    return settled;
  }

  private canContinueDrain(scope: ScopeState): boolean {
    return this.sealed === null && this.owns(scope);
  }

  private async drainOnce(scope: ScopeState): Promise<void> {
    await this.whenStarted();
    if (!this.earlierMerged || !this.canContinueDrain(scope)) return;
    await this.drainRetirements();
    const admission = await this.authorityAdmission(scope);
    if (!admission) return;
    if (!this.canContinueDrain(scope)) return;
    await this.resolveIncarnation(scope);
    if (!this.canContinueDrain(scope)) return;
    await this.lookUpIncarnationAgain(scope);
    if (!this.canContinueDrain(scope)) return;
    this.retryQueuedReplayWitness(scope);
    if (this.dropForeignOutbox(scope)) await this.persistOutbox();
    if (!this.canContinueDrain(scope)) return;
    if (
      this.retirementPending(scope) ||
      !this.hasOutbox(scope) ||
      !(await this.records.available())
    )
      return;
    for (;;) {
      if (!this.admissionCurrent(admission)) return;
      let outbox: TerminalRecordScopeOutbox | undefined;
      for (const candidate of this.queuedOutboxes(scope)) {
        const first = candidate.entries[0];
        if (!first) continue;
        if (!this.admissionCurrent(admission, first)) continue;
        const eligibility = this.drainEligibility(scope, candidate);
        if (eligibility === 'skip') continue;
        if (eligibility === 'witness') {
          const witnessed = await this.hasReplayWitness(
            first.client ?? candidate.client,
          );
          if (!this.canContinueDrain(scope) || this.retirementPending(scope))
            return;
          if (!witnessed) continue;
        }
        if (
          !this.outboxState.scopes.includes(candidate) ||
          candidate.entries[0] !== first
        )
          continue;
        outbox = candidate;
        break;
      }
      const entry = outbox?.entries[0];
      if (!outbox || !entry) break;
      const installed = this.installedBatches.get(entry);
      if (
        !installed ||
        !this.admissionCurrent(admission, entry) ||
        !this.outboxState.scopes.includes(outbox) ||
        outbox.entries[0] !== entry
      )
        return;
      entry.attempted = true;
      try {
        const result = await this.track(
          scope,
          this.records.apply({
            client: installed.client,
            producer: { id: PRODUCER_ID, runId: installed.runId },
            seq: installed.seq,
            ...(installed.generation !== undefined && {
              generation: installed.generation,
            }),
            ...(installed.sealed && { sealed: installed.sealed }),
            ops: installed.ops,
          }),
        );
        if (result.outcome !== 'applied')
          logMainProcessWarn('Terminal record batch not applied', {
            outcome: result.outcome,
          });
        this.acknowledgeBatch(scope, entry, result);
      } catch (error) {
        if (!this.canContinueDrain(scope)) return;
        if (errorKind(error) === 'invalid_argument') {
          this.splitRejectedEntry(outbox, entry);
          await this.persistOutbox();
          continue;
        }
        logMainProcessWarn('Terminal outbox drain paused', {
          reason: error instanceof Error ? error.name : 'error',
        });
        await this.persistOutbox();
        return;
      }
      if (!this.canContinueDrain(scope)) return;
      if (outbox.entries[0] === entry) outbox.entries.shift();
      await this.persistOutbox();
    }
    await this.fenceAppliedRecord(scope);
    if (this.canContinueDrain(scope) && scope.pending.length > 0)
      this.scheduleFlush(scope);
  }

  private splitRejectedEntry(
    outbox: TerminalRecordScopeOutbox,
    entry: TerminalRecordOutboxEntry,
  ): void {
    const { entries } = outbox;
    if (entries[0] !== entry || !this.outboxState.scopes.includes(outbox))
      return;
    if (entry.ops.length <= 1) {
      logMainProcessWarn('Dropped a terminal record batch it rejects', {
        op: entry.ops[0]?.op ?? 'none',
      });
      entries.shift();
      return;
    }
    const size =
      entry.ops.length > WORKER_TERMINAL_RECORD_MAX_OPS
        ? WORKER_TERMINAL_RECORD_MAX_OPS
        : Math.ceil(entry.ops.length / 2);
    const parts: TerminalRecordOutboxEntry[] = [];
    const { sealed, ...rest } = entry;
    for (let start = 0; start < entry.ops.length; start += size) {
      const ops = entry.ops.slice(start, start + size);
      parts.push(
        start + size >= entry.ops.length
          ? { ...rest, ops, attempted: true, ...(sealed && { sealed }) }
          : {
              ...rest,
              runId: derivedRunId(
                `${entry.runId}~${entry.seq}.${entry.ops.length}.${parts.length}`,
              ),
              ops,
              attempted: false,
            },
      );
    }
    logMainProcessWarn('Split a terminal record batch it rejects', {
      ops: entry.ops.length,
      parts: parts.length,
    });
    entries.splice(0, 1, ...parts);
  }

  private async flushPending(scope: ScopeState): Promise<void> {
    for (let passes = scope.pending.length; passes > 0; passes -= 1) {
      const queued = this.hasReplayableOutbox(scope);
      const taken = this.seqs.get(scope.key);
      if (scope.timer !== undefined) clearTimeout(scope.timer);
      scope.timer = undefined;
      await this.flushScope(scope);
      await scope.flushRun;
      if (
        queued ||
        scope.pending.length === 0 ||
        this.seqs.get(scope.key) === taken
      )
        return;
    }
  }

  public async drainAll(refreshSession = false): Promise<void> {
    await this.whenStarted();
    if (this.sealed !== null) return;
    if (refreshSession) await this.records.available();
    await this.drainRetirements();
    await Promise.all(
      Array.from(this.recipientAdmissions.values())
        .filter((state) => !state.settled)
        .map((state) => this.resumeRecipientRetirement(state.target)),
    );
    await Promise.all(
      Array.from(this.scopes.values())
        .filter((scope) => this.hasOutbox(scope))
        .map((scope) => this.drainScope(scope)),
    );
    for (const scope of Array.from(this.scopes.values())) {
      await scope.flushRun;
      if (scope.pending.length === 0) continue;
      await this.flushPending(scope);
      if (scope.draining)
        await withTimeout(scope.draining, LOAD_DRAIN_BOUND_MS);
    }
    if (this.outboxDirty || this.mergedRunFiles.length > 0)
      await this.persistOutbox();
    this.reconcileRetries();
  }

  private whenStarted(): Promise<void> {
    this.started ??= this.mergeEarlierOutbox().then(() => {
      if (!this.earlierMerged) this.started = undefined;
    });
    return this.started;
  }

  private async mergeEarlierOutbox(): Promise<void> {
    try {
      const earlier = await this.outbox?.read(
        this.runId,
        this.outboxState.discoveryFences,
      );
      if (earlier) {
        for (const fence of earlier.outbox.discoveryFences ?? []) {
          if (
            !this.outboxState.discoveryFences?.some(
              (own) => own.id === fence.id,
            )
          )
            this.pendingRetirementReconciliation?.candidates.add(fence.id);
        }
        this.outboxState.discoveryFences = mergeTerminalRecordDiscoveryFences(
          earlier.outbox.discoveryFences,
          this.outboxState.discoveryFences,
        );
        const own = this.outboxState.reconciledRetirements ?? [];
        this.outboxState.reconciledRetirements =
          earlier.outbox.reconciledRetirements;
        rememberReconciledRetirements(this.outboxState, own);
        for (const source of earlier.discoverySources ?? [])
          reconcileTerminalRecordDiscoverySource(
            source,
            this.outboxState.discoveryFences,
          );
        this.mergedRunFiles = earlier.runFiles;
        if (earlier.outbox.merged?.length)
          this.outboxState.merged = earlier.outbox.merged;
        const retired = (outbox: TerminalRecordScopeOutbox): boolean =>
          this.outboxState.retirements.some((retirement) =>
            dropRetiredOutboxEntries(retirement, outbox),
          );
        const mine = this.outboxState.scopes;
        const merged: TerminalRecordScopeOutbox[] = [];
        for (const loaded of earlier.outbox.scopes) {
          if (retired(loaded)) continue;
          this.scope(loaded.client.projectId, loaded.client.worktreeId);
          const { incarnation } = loaded.client;
          if (
            !loaded.entries.some(
              (entry) => entry.quarantined || entry.discoveryFenceIds?.length,
            ) &&
            incarnation !== null &&
            this.queuedOutboxes(loaded.client).some(
              ({ client }) =>
                client.incarnation !== null &&
                client.incarnation !== incarnation,
            )
          ) {
            logMainProcessWarn(
              'Dropped terminal record writes queued for an earlier worktree',
              { entries: loaded.entries.length },
            );
            continue;
          }
          appendScopeOutbox(merged, loaded);
          for (const entry of loaded.entries)
            this.installedBatches.set(entry, {
              ...structuredClone(entry),
              client: structuredClone(entry.client ?? loaded.client),
            });
        }
        for (const queued of mine) appendScopeOutbox(merged, queued);
        this.outboxState.scopes = merged;
        if (this.supersedeQueuedForgets()) void this.persistOutbox();
        const quarantined = merged.reduce(
          (count, outbox) =>
            count +
            outbox.entries.filter((entry) => !this.batchAdmitted(entry)).length,
          0,
        );
        if (quarantined > 0)
          logMainProcessWarn(
            'Retained terminal record batches quarantined after retirement',
            { entries: quarantined },
          );
        this.outboxState.retirements = [
          ...earlier.outbox.retirements,
          ...this.outboxState.retirements,
        ];
      }
      this.outboxFile = null;
      this.earlierMerged = true;
      this.applyPreparedRetirementReconciliation();
      this.reconcileRetries();
    } catch (error) {
      logMainProcessWarn('Could not read the terminal outbox; keeping it', {
        code: errorCode(error),
      });
      this.outboxFile = this.runId;
      this.ensureDrainTimer();
    }
  }

  public start(
    scopeExists?: TerminalPersistenceStoreOptions['scopeExists'],
  ): void {
    if (scopeExists) this.scopeExists = scopeExists;
    void this.whenStarted().then(() => {
      if (
        Array.from(this.scopes.values()).some((scope) =>
          this.hasOutbox(scope),
        ) ||
        this.outboxState.retirements.length > 0
      )
        this.ensureDrainTimer();
      return this.drainAll();
    });
  }

  private async readHistory(
    client: WorkerTerminalRecordClient,
    terminalId: string,
    occurrence = 0,
  ): Promise<TerminalHistoryRead> {
    let text = '';
    let cursor: string | null = null;
    let historyRevision: number | undefined;
    let producerWatermarks: ProducerWatermarks;
    for (let pages = 0; pages < 64; pages += 1) {
      const page = await this.records.historyRead({
        client,
        terminalId,
        ...(occurrence > 0 && { occurrence }),
        maxBytes: WORKER_TERMINAL_RECORD_HISTORY_MAX_BYTES,
        ...(cursor !== null && { cursor }),
        ...(historyRevision !== undefined && { historyRevision }),
      });
      if (page.restarted) text = '';
      text += page.text;
      historyRevision = page.historyRevision;
      producerWatermarks =
        page.snapshotProducerWatermarks ?? page.producerWatermarks;
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    return {
      scrollbackLines: text.length > 0 ? text.split('\n') : [],
      producerWatermarks,
    };
  }

  private async openRecord(
    scope: ScopeState,
    confirmationOnly = false,
  ): Promise<{
    worker: TerminalWorkerFile;
    opened: WorkerTerminalRecordOpenResult;
    historyWatermarks: Map<string, ProducerWatermarks>;
    authorityRevision: number;
  } | null> {
    const readRevision = this.readRevisions.get(scope.key) ?? 0;
    if (!confirmationOnly) await this.whenStarted();
    const admission = confirmationOnly
      ? { scope, epoch: readRevision }
      : await this.authorityAdmission(scope);
    if (!admission) return null;
    if (
      confirmationOnly &&
      !(await this.canConfirmHistory(scope, readRevision))
    )
      return null;
    await this.resolveIncarnation(scope);
    if (!(await this.records.available())) return null;
    if (!confirmationOnly && this.retirementPending(scope))
      await withTimeout(this.drainRetirements(), LOAD_DRAIN_BOUND_MS);
    if (!confirmationOnly && this.hasOutbox(scope))
      await withTimeout(this.drainScope(scope), LOAD_DRAIN_BOUND_MS);
    await this.resolveIncarnation(scope);
    if (
      confirmationOnly
        ? !(await this.canConfirmHistory(scope, readRevision)) ||
          !this.confirmationCurrent(scope, readRevision)
        : !this.admissionCurrent(admission)
    )
      return null;
    const authorityRevision = scope.authorityRevision;
    const opened = await this.track(
      scope,
      this.records.open(this.clientFor(scope)),
    );
    const client: WorkerTerminalRecordClient = {
      ...this.clientFor(scope, false),
      generation: opened.generation,
    };
    const terminals: PersistedTerminalEntry[] = [];
    const historyWatermarks = new Map<string, ProducerWatermarks>();
    for (const entry of opened.terminals) {
      const read =
        entry.historyBytes > 0
          ? await this.readHistory(
              client,
              entry.session.id,
              terminals.filter(
                (earlier) => earlier.session.id === entry.session.id,
              ).length,
            )
          : null;
      if (!historyWatermarks.has(entry.session.id))
        historyWatermarks.set(
          entry.session.id,
          read?.producerWatermarks ??
            opened.snapshotProducerWatermarks ??
            opened.producerWatermarks,
        );
      terminals.push({
        session: entry.session,
        scrollbackLines: read?.scrollbackLines ?? [],
        exitCode: entry.exitCode,
        signal: entry.signal,
      });
    }
    return {
      opened,
      historyWatermarks,
      authorityRevision,
      worker: {
        version: 2,
        lineage: opened.lineage,
        bindings: opened.bindings,
        terminals,
        terminalCustomNames: opened.terminalCustomNames,
      },
    };
  }

  private async fenceAppliedRecord(scope: ScopeState): Promise<void> {
    if (
      scope.fenced ||
      !this.owns(scope) ||
      (this.presentationPending(scope) && !scope.importPending) ||
      !scope.presentationWritable ||
      this.hasReplayableOutbox(scope)
    )
      return;
    try {
      const admission = await this.authorityAdmission(scope);
      if (!admission || !this.admissionCurrent(admission)) return;
      const opened = await withTimeout(
        this.track(scope, this.records.open(this.clientFor(scope))),
        LOAD_DRAIN_BOUND_MS,
      );
      if (!opened || opened.import.pending || !this.admissionCurrent(admission))
        return;
      if (scope.importPending) {
        if (
          scope.lineage !== opened.lineage ||
          (scope.presentation !== undefined &&
            scope.presentation.lineage !== opened.lineage)
        )
          return;
        scope.importPending = false;
        scope.legacyImportPending = false;
        await this.loadPresentation(scope);
        if (!this.admissionCurrent(admission)) return;
        this.installPresentation(scope);
        if (this.presentationPending(scope)) return;
      }
      await this.writeFence(scope, opened);
    } catch (error) {
      logMainProcessWarn(
        'Could not confirm the terminal record for its fence',
        {
          code: errorCode(error),
        },
      );
    }
  }

  private writeMetadata(
    scope: ScopeState,
    write: () => Promise<void>,
  ): Promise<void> {
    const admission = scope.metadataAdmission;
    const run = (this.metadataWrites.get(scope.key) ?? Promise.resolve()).then(
      async () => {
        if (this.owns(scope) && directoryEffectsAdmitted(admission))
          await write();
      },
    );
    const settled = run.catch(() => undefined);
    this.metadataWrites.set(scope.key, settled);
    void settled.then(() => {
      if (this.metadataWrites.get(scope.key) === settled)
        this.metadataWrites.delete(scope.key);
    });
    return run;
  }

  private writeFence(
    scope: ScopeState,
    opened: WorkerTerminalRecordOpenResult,
  ): Promise<void> {
    return this.writeMetadata(scope, () => this.writeFenceNow(scope, opened));
  }

  private async writeFenceNow(
    scope: ScopeState,
    opened: WorkerTerminalRecordOpenResult,
  ): Promise<void> {
    const admission = scope.metadataAdmission;
    if (scope.fenced || opened.import.from === 'newer') return;
    await this.loadPresentation(scope);
    this.seeRecordPresentation(scope, opened);
    const filePath = getWorktreeTerminalStateFilePath(
      scope.projectId,
      scope.worktreeId,
    );
    try {
      const legacy = readLegacyTerminalState(
        await readFileIfPresent(filePath),
        scope.projectId,
        scope.worktreeId,
      );
      if (!this.owns(scope) || !directoryEffectsAdmitted(admission)) return;
      if (
        opened.import.from === 'v1' &&
        legacy.kind === 'v1' &&
        legacy.records.worker.lineage === opened.lineage
      ) {
        if (scope.presentation?.lineage !== opened.lineage) {
          scope.presentation = legacy.records.presentation;
          scope.presentationDirty = true;
        }
        this.installPresentation(scope);
      }
      if (
        !this.owns(scope) ||
        this.presentationPending(scope) ||
        !scope.presentationWritable
      )
        return;
      if (legacy.kind === 'fenced') {
        scope.fenced = true;
        return;
      }
      if (
        legacy.kind === 'absent' &&
        opened.terminals.length === 0 &&
        opened.bindings.length === 0 &&
        Object.keys(opened.terminalCustomNames).length === 0
      )
        return;
      if (legacy.kind === 'newer' || !this.owns(scope)) return;
      const unimported =
        (legacy.kind === 'v1' || legacy.kind === 'v2') &&
        legacy.sha256 !== opened.import.sourceSha256;
      if (unimported)
        logMainProcessWarn('Legacy terminal state changed after import', {});
      assertAdmittedWriter(
        'terminal_state',
        'electron_main',
        'main/terminal/persistence',
        STORAGE_OWNERSHIP,
      );
      const installed = await mutateDirectory(
        admission,
        async (lease) => {
          if (legacy.kind === 'damaged' || unimported)
            await lease.rename(filePath, damagedCopyPath(filePath));
          if (!this.owns(scope) || !directoryEffectsAdmitted(admission)) return;
          await lease.mkdir(dirname(filePath));
          await lease.install(
            filePath,
            JSON.stringify(
              {
                version: 3,
                movedTo: 'terminal-record-authority',
                lineage: opened.lineage,
                sourceSha256: opened.import.sourceSha256,
              },
              null,
              2,
            ),
            {
              encoding: 'utf8',
              durable: true,
              admittedWriter: {
                namespace: 'terminal_state',
                writer: 'electron_main',
                module: 'main/terminal/persistence',
              },
            },
          );
        },
        () => this.owns(scope),
      );
      if (!installed) return;
      scope.fenced = true;
    } catch (error) {
      logMainProcessWarn('Could not fence legacy terminal state', {
        code: errorCode(error),
      });
    }
  }

  private async readLegacy(
    scope: ScopeState,
    updatePresentation = true,
  ): Promise<TerminalRecords | null> {
    const epoch = this.readRevisions.get(scope.key) ?? 0;
    if (
      !this.canPublishRead(scope) ||
      this.recipientFences.has(scope.key) ||
      !this.earlierMerged ||
      this.retirementPending(scope)
    )
      return null;
    try {
      const bytes = await readFileIfPresent(
        getWorktreeTerminalStateFilePath(scope.projectId, scope.worktreeId),
      );
      if (
        !this.canPublishRead(scope, epoch) ||
        this.recipientFences.has(scope.key)
      )
        return null;
      const legacy = readLegacyTerminalState(
        bytes,
        scope.projectId,
        scope.worktreeId,
      );
      if (updatePresentation && legacy.kind === 'newer')
        this.freezePresentation(scope);
      return legacy.kind === 'v1' || legacy.kind === 'v2'
        ? legacy.records
        : null;
    } catch {
      return null;
    }
  }

  private freezePresentation(scope: ScopeState): void {
    if (!scope.presentationWritable) return;
    scope.presentationWritable = false;
    logMainProcessWarn('Leaving terminal presentation unchanged this session', {
      reason: 'newer',
    });
  }

  public async loadWorktreeState(
    projectId: string,
    worktreeId: string,
    historyStatusOnly = false,
    historyConfirmationOnly = false,
    retainedViewToken?: string,
  ): Promise<LoadWorktreeTerminalStateResponse> {
    if (historyStatusOnly) {
      const available = this.records.peekAvailable?.() === true;
      return this.historyStatusResponse(available);
    }
    if (historyConfirmationOnly)
      return this.confirmHistory(projectId, worktreeId);
    const directoryAdmission = captureDirectoryEffects(
      dirname(getWorktreeTerminalPresentationFilePath(projectId, worktreeId)),
    );
    const allocated = this.scopes.get(worktreeKey(projectId, worktreeId));
    if (
      this.isRetired(projectId, worktreeId) ||
      !directoryEffectsAdmitted(directoryAdmission) ||
      (allocated && !directoryEffectsAdmitted(allocated.metadataAdmission))
    ) {
      const key = worktreeKey(projectId, worktreeId);
      const revision = this.readRevisions.get(key) ?? 0;
      let exists: boolean | null = null;
      try {
        exists = this.scopeExists
          ? await this.scopeExists(projectId, worktreeId)
          : true;
      } catch {}
      if (
        exists !== true ||
        revision !== (this.readRevisions.get(key) ?? 0) ||
        directoryDeletionSince(directoryAdmission)
      )
        return {
          ...createEmptyState(),
          liveTerminalIds: [],
          history: { status: 'unavailable', reason: 'background_service' },
          historyHeld: this.outboxWarning,
          historyRefreshSupported: true,
        };
    }
    this.revive(projectId, worktreeId);
    const scope = this.scope(projectId, worktreeId);
    scope.metadataAdmission = directoryAdmission;
    await this.loadPresentation(scope);
    const acknowledged: TerminalRecordOutboxEntry[] = [];
    scope.loadReceipts.add(acknowledged);
    try {
      return await this.loadScopeState(scope, acknowledged, retainedViewToken);
    } finally {
      scope.loadReceipts.delete(acknowledged);
      acknowledged.length = 0;
    }
  }

  private historyStatusResponse(
    available: boolean,
  ): LoadWorktreeTerminalStateResponse {
    return {
      ...createEmptyState(),
      liveTerminalIds: [],
      history: available
        ? { status: 'available' }
        : { status: 'unavailable', reason: 'background_service' },
      historyHeld: this.outboxWarning,
      historyRefreshSupported: true,
    };
  }

  private confirmationCurrent(scope: ScopeState, epoch: number): boolean {
    return (
      this.sealed === null &&
      this.earlierMerged &&
      this.canPublishRead(scope, epoch) &&
      !this.retirementPending(scope) &&
      !this.recipientPurges.has(scope.key) &&
      (scope.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID ||
        !this.recipientFences.has(scope.key) ||
        this.admissionCurrent({ scope, epoch }))
    );
  }

  private async canConfirmHistory(
    scope: ScopeState,
    epoch = this.readRevisions.get(scope.key) ?? 0,
  ): Promise<boolean> {
    if (!this.confirmationCurrent(scope, epoch)) return false;
    try {
      const exists = this.scopeExists
        ? await this.scopeExists(scope.projectId, scope.worktreeId)
        : true;
      if (exists !== true) return false;
      if (scope.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID) {
        if (this.recipientFences.has(scope.key))
          return this.confirmationCurrent(scope, epoch);
        if (
          (await readFileIfPresent(
            recipientTerminalRetirementPath(scope.projectId, scope.worktreeId),
          )) !== null
        )
          return false;
      }
      return this.confirmationCurrent(scope, epoch);
    } catch {
      return false;
    }
  }

  private async confirmHistory(
    projectId: string,
    worktreeId: string,
  ): Promise<LoadWorktreeTerminalStateResponse> {
    const scope = this.scopes.get(worktreeKey(projectId, worktreeId));
    if (!scope || !this.earlierMerged) return this.historyStatusResponse(false);
    const revision = this.readRevisions.get(scope.key) ?? 0;
    if (!(await this.canConfirmHistory(scope, revision)))
      return this.historyStatusResponse(false);
    let opened: WorkerTerminalRecordOpenResult | null = null;
    try {
      const result = await withTimeout(
        this.openRecord(scope, true),
        LOAD_DRAIN_BOUND_MS * 2,
      );
      opened = result?.opened ?? null;
    } catch (error) {
      logMainProcessWarn('Terminal record unavailable for confirmation', {
        reason: error instanceof Error ? error.name : 'error',
      });
    }
    if (!(await this.canConfirmHistory(scope, revision)))
      return this.historyStatusResponse(false);
    if (!opened) return this.historyStatusResponse(false);
    const needsLegacy =
      opened.import.pending === true && opened.import.from === 'none';
    const available = needsLegacy
      ? (await this.readLegacy(scope, false)) !== null
      : true;
    return this.historyStatusResponse(
      (await this.canConfirmHistory(scope, revision)) &&
        this.confirmationCurrent(scope, revision) &&
        available,
    );
  }

  private async loadScopeState(
    scope: ScopeState,
    acknowledged: TerminalRecordOutboxEntry[],
    retainedViewToken?: string,
  ): Promise<LoadWorktreeTerminalStateResponse> {
    const { projectId, worktreeId } = scope;
    const loadRevision = ++scope.loadRevision;
    let authorityRevision = scope.authorityRevision;
    const mutationRevision = scope.mutationRevision;
    const readRevision = this.readRevisions.get(scope.key) ?? 0;
    const indexedBeforeRead = new Map(
      Array.from(this.index, ([id, entry]) => [
        id,
        { entry, exitCode: entry.exitCode, signal: entry.signal },
      ]),
    );
    const canCommitMetadata = (): boolean =>
      this.canPublishRead(scope, readRevision) &&
      scope.loadRevision === loadRevision &&
      scope.authorityRevision === authorityRevision;
    const canCommit = (): boolean =>
      canCommitMetadata() && scope.mutationRevision === mutationRevision;

    const admission = await this.readAdmission(scope);
    if (admission === 'denied') return this.emptyRead(scope, retainedViewToken);
    const persistedAllowed = admission === 'allowed';
    let worker: TerminalWorkerFile | null = null;
    let history: TerminalRecordHistoryStatus = persistedAllowed
      ? { status: 'available' }
      : { status: 'unavailable', reason: 'background_service' };
    let opened: WorkerTerminalRecordOpenResult | null = null;
    let historyWatermarks = new Map<string, ProducerWatermarks>();
    try {
      const result = persistedAllowed
        ? await withTimeout(this.openRecord(scope), LOAD_DRAIN_BOUND_MS * 2)
        : null;
      if (result) {
        worker = result.worker;
        opened = result.opened;
        historyWatermarks = result.historyWatermarks;
        authorityRevision = result.authorityRevision;
      } else scope.loadReceipts.delete(acknowledged);
    } catch (error) {
      logMainProcessWarn('Terminal record unavailable for a load', {
        reason: error instanceof Error ? error.name : 'error',
      });
      scope.loadReceipts.delete(acknowledged);
    }
    if (!this.canPublishRead(scope, readRevision))
      return this.emptyRead(scope, retainedViewToken);
    let legacyPresentation: TerminalPresentationFile | undefined;
    if (!worker && persistedAllowed) {
      history = { status: 'unavailable', reason: 'background_service' };
      const legacy = await this.readLegacy(scope);
      if (legacy) {
        worker = legacy.worker;
        legacyPresentation = legacy.presentation;
      } else history = { status: 'unavailable', reason: 'background_service' };
    }
    if (!this.canPublishRead(scope, readRevision))
      return this.emptyRead(scope, retainedViewToken);
    let nextLineage = worker?.lineage ?? scope.lineage;
    const pending = opened?.import.pending === true;
    const legacyImportPending = pending && opened?.import.from === 'none';
    if (opened) {
      if (pending) {
        const legacy = await this.readLegacy(scope);
        if (legacy && worker) {
          if (legacyImportPending)
            worker = withLegacyUnderneath(legacy.worker, worker);
          legacyPresentation = legacy.presentation;
        } else if (legacyImportPending)
          history = { status: 'unavailable', reason: 'background_service' };
      } else if (
        canCommit() &&
        scope.importPending &&
        scope.presentation?.lineage !== opened.lineage
      ) {
        scope.presentation = undefined;
        scope.presentationInstalled = undefined;
        scope.presentationDirty = false;
        scope.presentationLoaded = false;
        scope.presentationEpoch += 1;
        scope.presentationRead = undefined;
        await this.loadPresentation(scope);
      }
      nextLineage =
        legacyImportPending && worker ? worker.lineage : opened.lineage;
      if (opened.import.from === 'v1') {
        const legacy = await this.readLegacy(scope);
        if (legacy?.worker.lineage === opened.lineage)
          legacyPresentation = legacy.presentation;
      }
    }
    if (!this.canPublishRead(scope, readRevision))
      return this.emptyRead(scope, retainedViewToken);
    const commit = canCommit();
    if (opened && canCommitMetadata()) {
      scope.importPending = pending;
      scope.legacyImportPending = legacyImportPending;
      scope.lineage = nextLineage;
      scope.generation = Math.max(scope.generation ?? 1, opened.generation);
      if (opened.import.from === 'newer') this.freezePresentation(scope);
    } else if (worker && commit) scope.lineage ??= worker.lineage;
    const lineage = nextLineage ?? randomUUID();
    const base: TerminalWorkerFile = worker ?? {
      version: 2,
      lineage,
      bindings: scope.shadow.bindings,
      terminals: scope.shadow.terminals.filter((entry) => {
        const live = this.liveSessions.get(entry.session.id);
        return (
          live?.projectId === projectId &&
          live.worktreeId === worktreeId &&
          !scope.suppressed.has(live.id)
        );
      }),
      terminalCustomNames: {},
    };
    const overlay: TerminalRecordPayloadState = {
      bindings: base.bindings.map((binding) => ({
        ...binding,
        members: [...binding.members],
      })),
      terminals: base.terminals.map((entry) => ({
        ...entry,
        scrollbackLines: [...entry.scrollbackLines],
      })),
      terminalCustomNames: { ...base.terminalCustomNames },
      ...(opened?.presentation && {
        presentation: structuredClone(opened.presentation),
      }),
    };
    scope.loadReceipts.delete(acknowledged);
    const watermarks =
      opened?.snapshotProducerWatermarks ?? opened?.producerWatermarks;
    const held = (
      entry: TerminalRecordOutboxEntry,
      snapshot: ProducerWatermarks,
    ): boolean => {
      if (!isRecord(snapshot)) return false;
      const watermark = snapshot[producerWatermarkKey(entry.runId)];
      return typeof watermark === 'number' && entry.seq <= watermark;
    };
    const queued = [
      ...acknowledged,
      ...this.replayEntries(scope),
      ...(scope.inflight ? [scope.inflight] : []),
    ].filter(
      (entry) =>
        (!entry.client || this.canReplay(scope, entry.client)) &&
        !held(entry, watermarks),
    );
    const replayed = new Set<string>();
    for (const entry of queued) {
      const key = `${entry.runId}/${entry.seq}`;
      if (replayed.has(key)) continue;
      replayed.add(key);
      for (const op of entry.ops) {
        if (
          (op.op === 'output.append' || op.op === 'output.replace') &&
          held(entry, historyWatermarks.get(op.terminalId) ?? watermarks)
        )
          continue;
        applyTerminalRecordOp(overlay, op);
        if (
          op.op === 'session.upsert' &&
          held(entry, historyWatermarks.get(op.session.id))
        ) {
          const paged = base.terminals.find(
            (terminal) => terminal.session.id === op.session.id,
          );
          const rebased = overlay.terminals.find(
            (terminal) => terminal.session.id === op.session.id,
          );
          if (paged && rebased)
            rebased.scrollbackLines = [...paged.scrollbackLines];
        }
      }
    }
    for (const op of scope.pending) applyTerminalRecordOp(overlay, op);
    const keepRecord = opened === null && scope.shadowFromRecord;
    const firstRecordRead = !scope.recordPresentationSeen;
    if (commit && opened !== null) scope.shadowFromRecord = true;
    const kept = new Set(
      keepRecord ? scope.shadow.terminals.map((entry) => entry.session.id) : [],
    );
    if (commit)
      scope.shadow = {
        bindings: keepRecord ? scope.shadow.bindings : overlay.bindings,
        terminals: [
          ...(keepRecord ? scope.shadow.terminals : []),
          ...overlay.terminals
            .filter((entry) => !kept.has(entry.session.id))
            .map((entry) => ({ ...entry, scrollbackLines: [] })),
        ],
        terminalCustomNames:
          history.status === 'unavailable'
            ? {
                ...scope.shadow.terminalCustomNames,
                ...overlay.terminalCustomNames,
              }
            : { ...overlay.terminalCustomNames },
      };
    if (commit && opened !== null) {
      const recorded =
        overlay.presentation?.lineage === lineage
          ? overlay.presentation
          : undefined;
      if (recorded && (firstRecordRead || !scope.presentationDirty)) {
        scope.presentation = recorded;
        scope.presentationDirty = false;
      }
      scope.recordPresentationSeen = true;
      scope.presentationInstalled = overlay.presentation
        ? JSON.stringify(wirePresentation(overlay.presentation), null, 2)
        : undefined;
      if (!recorded && scope.presentation?.lineage === lineage)
        scope.presentationDirty = true;
    }
    const presentation =
      scope.presentation?.lineage === lineage
        ? scope.presentation
        : legacyPresentation?.lineage === lineage
          ? legacyPresentation
          : undefined;
    if (
      commit &&
      presentation &&
      presentation !== scope.presentation &&
      (scope.lineage === null || presentation.lineage === scope.lineage)
    ) {
      scope.presentation = presentation;
      scope.presentationDirty = true;
    }
    const state = composeRecords(
      { version: 2, lineage, ...overlay },
      presentation,
      projectId,
      worktreeId,
    );
    if (history.status === 'unavailable' && scope.presentation)
      state.drawerCollapsed = scope.presentation.drawerCollapsed;
    const recorded = new Set(
      overlay.terminals.map((entry) => entry.session.id),
    );
    const liveTerminalIds = this.mergeLiveSessions(scope, state);
    for (const terminalId of liveTerminalIds) {
      const live = this.liveSessions.get(terminalId);
      if (
        commit &&
        live &&
        !recorded.has(terminalId) &&
        !this.isRecordedDaemonTerminal(terminalId)
      )
        this.enqueue(scope, { op: 'session.upsert', session: live });
    }
    state.activeGroupId = this.activeGroupFor(
      scope,
      state,
      presentation?.activeGroupId ?? null,
    );
    const viewToken = this.openView(
      scope,
      history.status === 'unavailable',
      state.terminals.map((entry) => entry.session.id),
      Object.keys(state.terminalCustomNames),
      state.groups,
      state.drawerCollapsed,
      retainedViewToken,
    );
    const owned = this.canPublishRead(scope, readRevision);
    for (const entry of state.terminals) {
      scope.servedIds.add(entry.session.id);
      const current = this.index.get(entry.session.id);
      const before = indexedBeforeRead.get(entry.session.id);
      if (
        owned &&
        !this.liveSessions.has(entry.session.id) &&
        current === before?.entry &&
        current?.exitCode === before?.exitCode &&
        current?.signal === before?.signal
      )
        this.index.set(entry.session.id, {
          revision:
            this.index.get(entry.session.id)?.revision ??
            ++this.nextIndexRevision,
          session: entry.session,
          exitCode: entry.exitCode,
          signal: entry.signal,
        });
    }
    if (owned && opened && !pending && history.status === 'available') {
      const shown = new Set(state.terminals.map((entry) => entry.session.id));
      for (const [terminalId, before] of indexedBeforeRead) {
        const current = this.index.get(terminalId);
        if (
          !shown.has(terminalId) &&
          !this.liveSessions.has(terminalId) &&
          current === before.entry &&
          current.exitCode === before.exitCode &&
          current.signal === before.signal &&
          current.session.projectId === projectId &&
          current.session.worktreeId === worktreeId
        )
          this.invalidateRestoreEntry(scope, terminalId);
      }
    }
    if (commit && scope.presentationDirty) this.installPresentation(scope);
    if (
      opened &&
      owned &&
      commit &&
      !scope.importPending &&
      !this.presentationPending(scope) &&
      scope.presentationWritable
    )
      await this.writeFence(scope, opened);
    if (!this.canPublishRead(scope, readRevision))
      return this.emptyRead(scope, retainedViewToken);
    return serializeResponse(
      state,
      liveTerminalIds,
      history,
      this.outboxWarning,
      viewToken,
    );
  }

  private activeGroupFor(
    scope: ScopeState,
    state: PersistedWorktreeTerminalStateFile,
    named: string | null,
  ): string | null {
    const has = (groupId: string | null): groupId is string =>
      groupId !== null && state.groups.some((group) => group.id === groupId);
    if (has(scope.activation)) return scope.activation;
    if (has(named)) return named;
    const background = (terminalId: string): boolean => {
      const live = this.liveSessions.get(terminalId);
      return live !== undefined && !shouldActivateSyntheticGroup(live);
    };
    return (
      state.groups.find(
        (group) => !group.terminalIds.every((id) => background(id)),
      )?.id ?? null
    );
  }

  private mergeLiveSessions(
    scope: ScopeState,
    state: PersistedWorktreeTerminalStateFile,
  ): string[] {
    const liveTerminalIds: string[] = [];
    for (const session of Array.from(this.liveSessions.values())) {
      if (
        session.projectId !== scope.projectId ||
        session.worktreeId !== scope.worktreeId ||
        !isDrawerOwnedTerminal(session) ||
        scope.suppressed.has(session.id)
      )
        continue;
      liveTerminalIds.push(session.id);
      const existing = state.terminals.find(
        (entry) => entry.session.id === session.id,
      );
      if (existing) existing.session = session;
      else
        state.terminals.push({
          session,
          scrollbackLines: [],
          exitCode: null,
          signal: null,
        });
      if (!hasGroupForTerminal(state.groups, session.id)) {
        const group = buildSyntheticGroup(state, session.id);
        state.groups.push(group);
        if (
          state.activeGroupId === null &&
          shouldActivateSyntheticGroup(session)
        )
          state.activeGroupId = group.id;
      }
    }
    return liveTerminalIds;
  }

  public getTerminalMetadata(terminalId: string): IndexEntry | null {
    const indexed = this.index.get(terminalId);
    return indexed ? { ...indexed } : null;
  }

  public async prepareDaemonRestore(terminalId: string): Promise<boolean> {
    const indexed = this.index.get(terminalId);
    if (!indexed) return false;
    const scope = this.scope(
      indexed.session.projectId,
      indexed.session.worktreeId,
    );
    const admission = await this.authorityAdmission(scope);
    if (!admission) return false;
    const drain = async (): Promise<true> => {
      await this.whenStarted();
      await this.drainRetirements();
      await scope.flushRun;
      if (scope.timer !== undefined) clearTimeout(scope.timer);
      scope.timer = undefined;
      await this.flushScope(scope);
      await scope.flushRun;
      await this.flushPending(scope);
      await this.drainScope(scope);
      return true;
    };
    const drained = await withTimeout(drain(), LOAD_DRAIN_BOUND_MS).catch(
      () => null,
    );
    return (
      drained === true &&
      this.admissionCurrent(admission) &&
      this.owns(scope) &&
      this.index.get(terminalId)?.revision === indexed.revision &&
      !this.retirementPending(scope) &&
      !scope.importPending &&
      !this.hasReplayableOutbox(scope) &&
      !this.queuedEntries(scope).some(
        (entry) =>
          this.batchAdmitted(entry) &&
          !!entry.discoveryFenceIds?.length &&
          entry.ops.some((op) => touchedTerminalIds(op).includes(terminalId)),
      ) &&
      !scope.inflight &&
      !scope.flushing &&
      scope.pending.length === 0
    );
  }

  private async readRestoreHistory(
    scope: ScopeState,
    client: WorkerTerminalRecordClient,
    terminalId: string,
  ): Promise<TerminalHistoryRead & { importPending: boolean }> {
    const read = await this.readHistory(client, terminalId);
    if (!scope.importPending || !this.owns(scope))
      return { ...read, importPending: false };
    try {
      const admission = await this.authorityAdmission(scope);
      if (!admission || !this.admissionCurrent(admission))
        throw new TerminalRecordAdmissionDeferred();
      const opened = await this.track(scope, this.records.open(client));
      if (opened.import.pending === true && opened.import.from === 'none')
        return { ...read, importPending: true };
      return {
        ...(await this.readHistory(client, terminalId)),
        importPending: false,
      };
    } catch {
      return { ...read, importPending: scope.legacyImportPending };
    }
  }

  public async prefetchPersistedEntry(terminalId: string): Promise<() => void> {
    const indexed = this.index.get(terminalId);
    if (!indexed) return () => undefined;
    let lease = this.seeded.get(terminalId);
    if (!lease || !this.seedCurrent(terminalId, lease)) {
      this.revokeSeed(terminalId);
      lease = {
        scope: this.scope(
          indexed.session.projectId,
          indexed.session.worktreeId,
        ),
        epoch:
          this.readRevisions.get(
            worktreeKey(indexed.session.projectId, indexed.session.worktreeId),
          ) ?? 0,
        revision: indexed.revision,
        holders: 1,
        revoked: false,
      };
      this.seeded.set(terminalId, lease);
      const preparing = lease;
      lease.preparation = Promise.resolve().then(() =>
        this.prepareHistorySeed(terminalId, indexed, preparing),
      );
    } else lease.holders += 1;
    const held = lease;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      held.holders -= 1;
      if (held.holders === 0 && this.seeded.get(terminalId) === held)
        this.revokeSeed(terminalId);
    };
    try {
      await held.preparation;
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }

  private recipientAuthorityReady(scope: ScopeState): boolean {
    return (
      scope.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID ||
      this.recipientAdmissions.get(scope.key)?.settled === true
    );
  }

  private async prepareHistorySeed(
    terminalId: string,
    indexed: IndexEntry,
    lease: HistorySeedLease,
  ): Promise<void> {
    const { session } = indexed;
    const scope = this.scope(session.projectId, session.worktreeId);
    const readRevision = this.readRevisions.get(scope.key) ?? 0;
    const admission = await this.readAdmission(scope);
    if (admission === 'denied') return;
    const persistedAllowed = admission === 'allowed';
    const receipts: TerminalRecordOutboxEntry[] = [];
    scope.loadReceipts.add(receipts);
    let scrollbackLines: string[] = [];
    let watermarks: ProducerWatermarks = undefined;
    let historyRead = false;
    try {
      if (persistedAllowed && this.retirementPending(scope))
        await withTimeout(this.drainRetirements(), LOAD_DRAIN_BOUND_MS);
      await this.resolveIncarnation(scope);
      const client = this.clientFor(scope);
      const read =
        persistedAllowed &&
        this.canPublishRead(scope, readRevision) &&
        !this.retirementPending(scope) &&
        this.recipientAuthorityReady(scope) &&
        (await this.records.available().catch(() => false))
          ? await withTimeout(
              this.readRestoreHistory(scope, client, terminalId),
              LOAD_DRAIN_BOUND_MS * 2,
            ).catch(() => null)
          : null;
      const legacy =
        persistedAllowed && (read?.importPending ?? scope.legacyImportPending)
          ? await this.readLegacy(scope)
          : null;
      const legacyEntry = legacy?.worker.terminals.find(
        (entry) => entry.session.id === terminalId,
      );
      historyRead = read !== null && (!read.importPending || legacy !== null);
      if (legacyEntry) {
        scrollbackLines =
          read && read.scrollbackLines.length > 0
            ? appendScrollbackLines(
                legacyEntry.scrollbackLines,
                read.scrollbackLines.join('\n'),
              )
            : legacyEntry.scrollbackLines;
        watermarks = read?.producerWatermarks;
      } else if (read) {
        scrollbackLines = read.scrollbackLines;
        watermarks = read.producerWatermarks;
      } else {
        const legacy = persistedAllowed ? await this.readLegacy(scope) : null;
        scrollbackLines =
          legacy?.worker.terminals.find(
            (entry) => entry.session.id === terminalId,
          )?.scrollbackLines ?? [];
      }
    } catch (error) {
      historyRead = false;
      logMainProcessWarn('Restoring a terminal without its history', {
        reason: error instanceof Error ? error.name : 'error',
      });
    } finally {
      scope.loadReceipts.delete(receipts);
    }
    if (
      !this.canPublishRead(scope, readRevision) ||
      this.index.get(terminalId)?.revision !== indexed.revision
    )
      return;
    const entry: PersistedTerminalEntry = {
      session,
      scrollbackLines,
      exitCode: indexed.exitCode,
      signal: indexed.signal,
    };
    const overlay: TerminalRecordPayloadState = {
      bindings: [],
      terminals:
        persistedAllowed || this.liveSessions.has(terminalId) ? [entry] : [],
      terminalCustomNames: {},
    };
    const replayed = new Set<string>();
    for (const batch of [
      ...receipts,
      ...this.replayEntries(scope),
      ...(scope.inflight ? [scope.inflight] : []),
    ]) {
      if (batch.client && !this.canReplay(scope, batch.client)) continue;
      const key = `${batch.runId}/${batch.seq}`;
      if (replayed.has(key)) continue;
      replayed.add(key);
      const watermark = watermarks?.[producerWatermarkKey(batch.runId)];
      if (typeof watermark === 'number' && batch.seq <= watermark) continue;
      for (const op of batch.ops) applyTerminalRecordOp(overlay, op);
    }
    for (const op of scope.pending) applyTerminalRecordOp(overlay, op);
    const restored = overlay.terminals.find(
      (candidate) => candidate.session.id === terminalId,
    );
    if (!restored) return;
    if (this.seedCurrent(terminalId, lease)) {
      lease.entry = restored;
      lease.history =
        persistedAllowed && historyRead
          ? HISTORY_AVAILABLE
          : HISTORY_UNAVAILABLE;
    }
  }

  public saveWorktreeState(request: SaveWorktreeTerminalStateRequest): void {
    if (this.isRetired(request.projectId, request.worktreeId)) return;
    const scope = this.scope(request.projectId, request.worktreeId);
    this.readmitMetadataLater(scope);
    scope.mutationRevision += 1;
    scope.activation = null;
    const referenced = new Set<string>();
    for (const group of request.groups)
      for (const terminalId of group.terminalIds) referenced.add(terminalId);
    for (const terminalId of request.forgetTerminalIds ?? [])
      if (!referenced.has(terminalId))
        this.forgetInScope(scope, terminalId, true);
    const view = this.viewFor(scope, request.viewToken);
    const shown =
      view === null
        ? (scope.partialFloor ?? scope.servedIds)
        : new Set([...(view?.seen ?? []), ...(view?.saved.seen ?? [])]);
    const ungrouped = Array.from(shown).filter(
      (terminalId) =>
        scope.servedIds.has(terminalId) && !referenced.has(terminalId),
    );
    const named =
      declaredNameClears(request.clearedTerminalNames) ??
      (view === null && scope.partialFloor === null
        ? scope.servedIds
        : (view?.named ?? new Set<string>()));
    const unknownNames: Record<string, string> = {};
    for (const terminalId of referenced) {
      const kept = scope.shadow.terminalCustomNames[terminalId];
      if (kept !== undefined && !named.has(terminalId))
        unknownNames[terminalId] = kept;
    }
    for (const terminalId of referenced) {
      scope.servedIds.add(terminalId);
      view?.saved.seen.add(terminalId);
      if (!scope.suppressed.delete(terminalId)) continue;
      const live = this.liveSessions.get(terminalId);
      if (live) {
        this.index.set(terminalId, {
          revision: ++this.nextIndexRevision,
          session: live,
          exitCode: null,
          signal: null,
        });
        if (!this.isRecordedDaemonTerminal(terminalId))
          this.enqueue(scope, { op: 'session.upsert', session: live });
      }
    }

    const requestedNames = normalizeCustomNameMap(
      request.terminalCustomNames,
      referenced,
    );
    const ungroupedNames: Record<string, string> = {};
    for (const terminalId of ungrouped) {
      const kept = scope.shadow.terminalCustomNames[terminalId];
      if (kept !== undefined) ungroupedNames[terminalId] = kept;
    }
    for (const terminalId of Object.keys(requestedNames))
      view?.named.add(terminalId);

    const nextGroups: TerminalGroup[] = [];
    for (const group of request.groups) {
      const terminalIds = group.terminalIds.filter((id) => referenced.has(id));
      if (terminalIds.length === 0) continue;
      nextGroups.push({
        id: group.id,
        terminalIds,
        focusedTerminalId: terminalIds.includes(group.focusedTerminalId)
          ? group.focusedTerminalId
          : terminalIds[0],
        splitSizes: normalizeSplitSizes(terminalIds.length, group.splitSizes),
      });
    }
    const groupIdSet = new Set(nextGroups.map((group) => group.id));
    const groupOrdinals: Record<string, number> = {};
    for (const group of nextGroups) {
      const rawOrdinal = request.groupOrdinals[group.id];
      if (isFiniteNumber(rawOrdinal) && rawOrdinal >= 1)
        groupOrdinals[group.id] = Math.round(rawOrdinal);
    }
    let nextGroupOrdinal =
      isFiniteNumber(request.nextGroupOrdinal) && request.nextGroupOrdinal >= 1
        ? Math.round(request.nextGroupOrdinal)
        : 1;
    for (const ordinal of Object.values(groupOrdinals))
      if (ordinal >= nextGroupOrdinal) nextGroupOrdinal = ordinal + 1;
    const state: PersistedWorktreeTerminalStateFile = {
      ...createEmptyState(),
      drawerCollapsed: request.drawerCollapsed,
      groups: nextGroups,
      groupOrdinals,
      nextGroupOrdinal,
      terminalCustomNames: {
        ...ungroupedNames,
        ...unknownNames,
        ...requestedNames,
      },
      groupCustomNames: normalizeCustomNameMap(
        request.groupCustomNames,
        groupIdSet,
      ),
      activeGroupId:
        request.activeGroupId !== null && groupIdSet.has(request.activeGroupId)
          ? request.activeGroupId
          : (nextGroups[0]?.id ?? null),
    };
    const lineage = scope.lineage ?? randomUUID();
    const records = recordsForState(state, lineage, {
      worker: {
        version: 2,
        lineage,
        bindings: scope.shadow.bindings,
        terminals: [],
        terminalCustomNames: scope.shadow.terminalCustomNames,
      },
      presentation:
        scope.presentation ??
        recordsForState(createEmptyState(), lineage).presentation,
    });
    const bindingsBefore = scope.shadow.bindings.map(({ key, groupId }) => ({
      key,
      groupId,
    }));
    const workerChanged =
      records.worker.bindings.length !== scope.shadow.bindings.length ||
      records.worker.bindings.some((binding, index) => {
        const previous = scope.shadow.bindings[index];
        return (
          !previous ||
          binding.key !== previous.key ||
          binding.groupId !== previous.groupId ||
          binding.members.length !== previous.members.length ||
          binding.members.some(
            (member, memberIndex) =>
              member.key !== previous.members[memberIndex]?.key ||
              member.terminalId !== previous.members[memberIndex]?.terminalId,
          )
        );
      }) ||
      Object.keys(records.worker.terminalCustomNames).length !==
        Object.keys(scope.shadow.terminalCustomNames).length ||
      Object.entries(records.worker.terminalCustomNames).some(
        ([id, name]) => name !== scope.shadow.terminalCustomNames[id],
      );
    const wholeView =
      view === null ? scope.partialFloor === null : view?.partial === false;
    if (!wholeView) {
      const partialViews = Array.from(scope.views.values()).filter(
        (candidate) => candidate.partial,
      );
      const baseline =
        view?.membership ??
        (view === null &&
        new Set(
          partialViews.map((candidate) =>
            groupMembership(candidate.membership),
          ),
        ).size === 1
          ? partialViews[0]?.membership
          : undefined);
      const changedGroups = nextGroups.filter((group) => {
        const previous = baseline?.find((entry) => entry.id === group.id);
        if (baseline)
          return (
            !previous ||
            groupMembership([previous]) !== groupMembership([group])
          );
        return !(
          group.terminalIds.length === 1 &&
          group.id ===
            liveBinding({ bindings: [] }, group.terminalIds[0]).groupId
        );
      });
      const changedIds = new Set(changedGroups.map((group) => group.id));
      const leaving = ungrouped.filter((terminalId) =>
        scope.shadow.bindings.some((binding) =>
          binding.members.some((member) => member.terminalId === terminalId),
        ),
      );
      const changedReferences = new Set([
        ...changedGroups.flatMap((group) => group.terminalIds),
        ...leaving,
      ]);
      if (changedReferences.size > 0)
        this.enqueue(scope, {
          op: 'layout.save',
          servedIds: [],
          referencedIds: Array.from(changedReferences),
          bindings: records.worker.bindings.filter((binding) =>
            changedIds.has(binding.groupId),
          ),
          terminalCustomNames: Object.fromEntries(
            Object.entries(records.worker.terminalCustomNames).filter(([id]) =>
              changedReferences.has(id),
            ),
          ),
        });
      for (const id of referenced) {
        const name = records.worker.terminalCustomNames[id] ?? null;
        if (name !== (scope.shadow.terminalCustomNames[id] ?? null))
          this.enqueue(scope, { op: 'rename', terminalId: id, name });
      }
    } else if (workerChanged)
      this.enqueue(scope, {
        op: 'layout.save',
        servedIds: [],
        referencedIds: [...referenced, ...ungrouped],
        bindings: records.worker.bindings,
        terminalCustomNames: records.worker.terminalCustomNames,
      });
    if (!wholeView || (scope.lineage === null && view)) {
      const served =
        view?.drawerCollapsed ??
        scope.servedCollapse ??
        scope.presentation?.drawerCollapsed ??
        false;
      if (request.drawerCollapsed !== served) {
        scope.pendingCollapse = request.drawerCollapsed;
        scope.servedCollapse = request.drawerCollapsed;
        if (!scope.recordPresentationSeen && scope.presentationWritable)
          this.enqueuePresentation(scope, {
            op: 'presentation.collapse',
            drawerCollapsed: request.drawerCollapsed,
          });
        this.mergePartialCollapse(scope);
        this.scheduleFlush(scope);
        void this.loadPresentation(scope);
      }
    }
    if (view) {
      for (const candidate of scope.views.values()) {
        if (candidate === view || candidate.saved !== view.saved) continue;
        const kept = candidate.membership.map((group) => ({
          ...group,
          terminalIds: group.terminalIds.filter(
            (id) => !shown.has(id) || referenced.has(id),
          ),
        }));
        candidate.membership = mergePartialViewMembership(kept, nextGroups);
        candidate.drawerCollapsed = request.drawerCollapsed;
      }
      view.membership = structuredClone(nextGroups);
      view.drawerCollapsed = request.drawerCollapsed;
    }
    if (scope.lineage !== null && wholeView) {
      scope.presentation = retainUncoveredPresentation(
        scope.presentation,
        records.presentation,
        bindingsBefore,
        scope.shadow.bindings,
        scope.shadowFromRecord,
      );
      scope.pendingCollapse = undefined;
      scope.presentationDirty = true;
      if (!workerChanged) this.scheduleFlush(scope);
    }
  }

  public forget(terminalId: string): void {
    for (const scope of Array.from(this.scopes.values()))
      this.forgetInScope(scope, terminalId);
  }

  private forgetInScope(
    scope: ScopeState,
    terminalId: string,
    explicit = false,
  ): void {
    this.invalidateRestoreEntry(scope, terminalId);
    const { shadow } = scope;
    const present =
      shadow.terminals.some((entry) => entry.session.id === terminalId) ||
      shadow.bindings.some((binding) =>
        binding.members.some((member) => member.terminalId === terminalId),
      ) ||
      Object.prototype.hasOwnProperty.call(
        shadow.terminalCustomNames,
        terminalId,
      );
    if (!present && !explicit) return;
    const lineage = scope.lineage;
    const state =
      lineage === null
        ? null
        : composeRecords(
            { version: 2, lineage, ...shadow },
            scope.presentation,
            scope.projectId,
            scope.worktreeId,
          );
    scope.servedIds.delete(terminalId);
    this.decoders.delete(decoderKey(scope.key, terminalId));
    const live = this.liveSessions.get(terminalId);
    if (
      live &&
      live.projectId === scope.projectId &&
      live.worktreeId === scope.worktreeId &&
      isDrawerOwnedTerminal(live)
    )
      scope.suppressed.add(terminalId);
    this.enqueue(scope, { op: 'forget', terminalId });
    if (!state || lineage === null) return;
    state.terminals = state.terminals.filter(
      (entry) => entry.session.id !== terminalId,
    );
    delete state.terminalCustomNames[terminalId];
    state.groups = state.groups.flatMap((group) => {
      const terminalIds = group.terminalIds.filter((id) => id !== terminalId);
      if (!terminalIds.length) return [];
      if (terminalIds.length === group.terminalIds.length) return [group];
      return [
        {
          ...group,
          terminalIds,
          focusedTerminalId: terminalIds.includes(group.focusedTerminalId)
            ? group.focusedTerminalId
            : terminalIds[0],
          splitSizes: normalizeSplitSizes(terminalIds.length),
        },
      ];
    });
    const groupIds = new Set(state.groups.map((group) => group.id));
    state.groupOrdinals = Object.fromEntries(
      Object.entries(state.groupOrdinals).filter(([id]) => groupIds.has(id)),
    );
    state.groupCustomNames = Object.fromEntries(
      Object.entries(state.groupCustomNames).filter(([id]) => groupIds.has(id)),
    );
    if (state.activeGroupId !== null && !groupIds.has(state.activeGroupId))
      state.activeGroupId = state.groups[0]?.id ?? null;
    const presentation = this.shadowPresentation(scope, lineage, state);
    if (JSON.stringify(presentation) === JSON.stringify(scope.presentation))
      return;
    scope.presentation = presentation;
    scope.presentationDirty = true;
  }

  private shadowPresentation(
    scope: ScopeState,
    lineage: string,
    state: PersistedWorktreeTerminalStateFile,
  ): TerminalPresentationFile {
    const { shadow } = scope;
    return recordsForState(state, lineage, {
      worker: {
        version: 2,
        lineage,
        bindings: shadow.bindings,
        terminals: [],
        terminalCustomNames: shadow.terminalCustomNames,
      },
      presentation:
        scope.presentation ??
        recordsForState(createEmptyState(), lineage).presentation,
    }).presentation;
  }

  private invalidateRestoreEntry(scope: ScopeState, terminalId: string): void {
    const indexed = this.index.get(terminalId);
    if (
      indexed?.session.projectId === scope.projectId &&
      indexed.session.worktreeId === scope.worktreeId
    ) {
      this.index.delete(terminalId);
      this.restoredWithoutHistory.delete(terminalId);
    }
    const seeded = this.seeded.get(terminalId);
    if (seeded?.scope === scope) this.revokeSeed(terminalId);
  }

  private isRecordedDaemonTerminal(terminalId: string): boolean {
    return this.recordedIds.has(terminalId);
  }

  private membershipPending(scope: ScopeState): boolean {
    return this.opsPending(
      scope,
      (op) =>
        op.op === 'session.upsert' ||
        op.op === 'layout.save' ||
        op.op === 'forget',
    );
  }

  private presentationPending(scope: ScopeState): boolean {
    return scope.presentationDirty || this.opsPending(scope, isPresentationOp);
  }

  private opsPending(
    scope: ScopeState,
    matches: (op: WorkerTerminalRecordOp) => boolean,
  ): boolean {
    const any = (ops: readonly WorkerTerminalRecordOp[]): boolean =>
      ops.some(matches);
    return (
      any(scope.pending) ||
      (scope.inflight !== null && any(scope.inflight.ops)) ||
      this.queuedEntries(scope).some(
        (entry) => !this.installedBatches.has(entry) && any(entry.ops),
      )
    );
  }

  private mergePartialCollapse(scope: ScopeState): void {
    const { lineage } = scope;
    if (
      scope.pendingCollapse === undefined ||
      !scope.presentationLoaded ||
      !scope.presentationWritable
    )
      return;
    const presentation =
      scope.presentation ??
      (lineage === null
        ? undefined
        : this.shadowPresentation(
            scope,
            lineage,
            composeRecords(
              { version: 2, lineage, ...scope.shadow },
              undefined,
              scope.projectId,
              scope.worktreeId,
            ),
          ));
    if (!presentation) return;
    scope.presentation = {
      ...presentation,
      drawerCollapsed: scope.pendingCollapse,
    };
    scope.pendingCollapse = undefined;
    scope.presentationDirty = true;
  }

  private installPresentation(scope: ScopeState): void {
    if (this.sealed !== null) return;
    if (!scope.presentationDirty || !scope.presentation) return;
    if (!scope.presentationLoaded) {
      if (this.sealed === null)
        void this.loadPresentation(scope).catch((error: unknown) => {
          logMainProcessWarn('Could not classify terminal presentation', {
            code: errorCode(error),
          });
        });
      return;
    }
    if (
      this.scopes.get(scope.key) !== scope ||
      !directoryEffectsAdmitted(scope.metadataAdmission) ||
      !scope.presentationLoaded ||
      !scope.presentationWritable ||
      !scope.recordPresentationSeen ||
      scope.importPending ||
      this.membershipPending(scope) ||
      !this.owns(scope)
    )
      return;
    const presentation = wirePresentation(scope.presentation);
    const bytes = JSON.stringify(presentation, null, 2);
    if (scope.presentationInstalled !== bytes) {
      this.enqueuePresentation(scope, {
        op: 'presentation.replace',
        presentation,
      });
      scope.presentationInstalled = bytes;
    }
    scope.presentationDirty = false;
  }

  private seeRecordPresentation(
    scope: ScopeState,
    opened: WorkerTerminalRecordOpenResult,
  ): void {
    if (scope.recordPresentationSeen || !this.owns(scope)) return;
    scope.recordPresentationSeen = true;
    const recorded = opened.presentation;
    scope.presentationInstalled = recorded
      ? JSON.stringify(wirePresentation(recorded), null, 2)
      : undefined;
    if (recorded?.lineage !== opened.lineage) return;
    let presentation: TerminalPresentationFile = structuredClone(recorded);
    for (const op of scope.pending)
      if (op.op === 'presentation.collapse')
        presentation = { ...presentation, drawerCollapsed: op.drawerCollapsed };
    scope.presentation = presentation;
    scope.presentationDirty = false;
  }

  private enqueuePresentation(scope: ScopeState, op: PresentationOp): void {
    if (this.sealed !== null || !this.owns(scope)) return;
    applyTerminalRecordOp(scope.shadow, op);
    enqueueTerminalRecordOp(scope.pending, op);
    this.scheduleFlush(scope);
  }

  public markAllLiveTerminalsExited(
    signal: WorkerTerminalRecordShutdownParams['signal'],
  ): void {
    if (this.sealed !== null) return;
    for (const session of Array.from(this.liveSessions.values())) {
      if (this.isRecordedDaemonTerminal(session.id)) continue;
      this.markTerminalExited(
        session.projectId,
        session.worktreeId,
        session.id,
        null,
        signal,
      );
    }
    this.flushAllSync();
    for (const scope of this.scopes.values()) {
      if (scope.timer !== undefined) clearTimeout(scope.timer);
      scope.timer = undefined;
      const inflight = scope.inflight;
      const batch = this.takeBatchAll(scope);
      if (inflight) void this.toOutbox(scope, { ...inflight, attempted: true });
      scope.inflight = null;
      if (batch)
        void this.toOutbox(scope, { ...batch, sealed: { reason: signal } });
      if (this.hasUnwitnessedCustody(scope)) this.ensureReplayWitness(scope);
    }
    this.sealed = signal;
    this.reconcileRetries();
    this.dropEmptyScopes();
    if (
      this.outboxState.scopes.length > 0 ||
      this.outboxState.retirements.length > 0 ||
      this.outboxState.discoveryFences?.length
    ) {
      const file = this.earlierMerged ? this.outboxFile : this.runId;
      if (this.sealOutbox(file)) this.outboxDirty = false;
    }
  }

  private sealOutbox(file: string | null): boolean {
    try {
      const entries = this.publicationEntries();
      this.outbox?.seal(this.outboxState, file, (image) =>
        this.certifyPublication(entries, image),
      );
      return this.outbox !== null;
    } catch (error) {
      logMainProcessWarn('Could not seal the terminal outbox at quit', {
        code: errorCode(error),
      });
      return false;
    }
  }

  private takeBatchAll(scope: ScopeState): TerminalRecordOutboxEntry | null {
    if (scope.pending.length === 0) return null;
    const ops = scope.pending.splice(0);
    return {
      seq: this.nextSeq(scope),
      runId: this.runId,
      client: this.clientFor(scope),
      ...(scope.generation !== null && { generation: scope.generation }),
      ops,
    };
  }

  public async prepareTerminalRecordRetirement(params: {
    projectId: string;
    worktreeId?: string;
    incarnation?: string | null;
  }): Promise<WorkerTerminalRecordRetireParams> {
    await this.whenStarted();
    const retirement = this.captureTerminalRecordRetirement(params);
    if (!this.earlierMerged) {
      this.fenceUndiscoveredSources(retirement, false);
      await withTimeout(this.persistOutbox(), LOAD_DRAIN_BOUND_MS);
    }
    return retirement;
  }

  private captureTerminalRecordRetirement(params: {
    projectId: string;
    worktreeId?: string;
    incarnation?: string | null;
  }): WorkerTerminalRecordRetireParams {
    const fence = this.retirementFence(params);
    const lifetimeIds = Array.from(this.scopes.values())
      .filter(
        (scope) =>
          scope.projectId === params.projectId &&
          (params.worktreeId === undefined ||
            scope.worktreeId === params.worktreeId),
      )
      .map((scope) => scope.lifetimeId);
    if (
      params.projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID &&
      params.worktreeId !== undefined
    )
      lifetimeIds.push(
        `${RECIPIENT_RETIREMENT_LIFETIME_PREFIX}${randomUUID()}`,
      );
    const worktreeIds = Array.from(this.scopes.values())
      .filter((scope) => scope.projectId === params.projectId)
      .map((scope) => scope.worktreeId);
    const retirement: WorkerTerminalRecordRetireParams = {
      projectId: params.projectId,
      ...(params.worktreeId !== undefined && { worktreeId: params.worktreeId }),
      ...fence,
      lifetimeIds,
      ...(params.worktreeId === undefined && {
        worktreeIds,
        projectWide: true,
      }),
      requestedAt: Date.now(),
    };
    for (const outbox of this.outboxState.scopes)
      retainRetiredOutboxIdentities(retirement, outbox);
    return retirement;
  }

  public retireTerminalRecord(params: {
    projectId: string;
    worktreeId?: string;
    incarnation?: string | null;
  }): Promise<boolean> {
    if (!this.earlierMerged)
      return this.prepareTerminalRecordRetirement(params).then((retirement) =>
        this.retirePreparedTerminalRecord(retirement),
      );
    return this.retirePreparedTerminalRecord(
      this.captureTerminalRecordRetirement(params),
    );
  }

  public async retirePreparedTerminalRecord(
    retirement: WorkerTerminalRecordRetireParams,
  ): Promise<boolean> {
    this.fenceUndiscoveredSources(retirement);
    const params = retirement;
    const inFlight: Promise<unknown>[] = [];
    const metadataDirectories = new Set<string>();
    const detached = new Set<string>();
    for (const scope of Array.from(this.scopes.values())) {
      if (
        scope.projectId !== params.projectId ||
        (params.worktreeId !== undefined &&
          scope.worktreeId !== params.worktreeId) ||
        !params.lifetimeIds?.includes(scope.lifetimeId)
      )
        continue;
      inFlight.push(...scope.sends);
      for (const receipts of scope.loadReceipts) receipts.length = 0;
      scope.loadReceipts.clear();
      if (scope.timer !== undefined) clearTimeout(scope.timer);
      this.scopes.delete(scope.key);
      this.readRevisions.set(
        scope.key,
        (this.readRevisions.get(scope.key) ?? 0) + 1,
      );
      metadataDirectories.add(scope.metadataAdmission.directory);
      detached.add(scope.key);
      const prefix = decoderKey(scope.key, '');
      for (const key of Array.from(this.decoders.keys()))
        if (key.startsWith(prefix)) this.decoders.delete(key);
    }
    for (const session of Array.from(this.liveSessions.values()))
      if (detached.has(worktreeKey(session.projectId, session.worktreeId)))
        this.liveSessions.delete(session.id);
    for (const [terminalId, entry] of Array.from(this.index))
      if (
        detached.has(
          worktreeKey(entry.session.projectId, entry.session.worktreeId),
        )
      ) {
        this.index.delete(terminalId);
        this.restoredWithoutHistory.delete(terminalId);
        this.revokeSeed(terminalId);
      }
    for (const [id, lease] of this.seeded)
      if (detached.has(lease.scope.key)) this.revokeSeed(id);
    this.outboxState.scopes = this.outboxState.scopes.filter(
      (outbox) => !dropRetiredOutboxEntries(retirement, outbox),
    );
    this.outboxState.retirements.push(retirement);
    if (inFlight.length > 0)
      this.retirementBarriers.set(
        retirement,
        Promise.allSettled(inFlight).then(() => true),
      );
    this.outboxDirty = true;
    if (params.worktreeId === undefined) {
      if (
        !Array.from(this.scopes.values()).some(
          (scope) => scope.projectId === params.projectId,
        )
      )
        this.retiredProjects.add(params.projectId);
      for (const key of Array.from(this.revivedScopes))
        if (key.startsWith(`${params.projectId}/`))
          this.revivedScopes.delete(key);
    } else if (
      !this.scopes.has(worktreeKey(params.projectId, params.worktreeId))
    )
      this.retiredScopes.add(worktreeKey(params.projectId, params.worktreeId));
    this.reconcileRetries();
    let durable = await this.persistOutbox();
    const draining = this.drainRetirements();
    if (!durable) {
      await withTimeout(draining, LOAD_DRAIN_BOUND_MS);
      durable =
        !this.outboxState.retirements.includes(retirement) ||
        (await this.persistOutbox());
    }
    await Promise.all(
      Array.from(metadataDirectories, (path) => drainDirectoryEffects(path)),
    );
    return durable;
  }

  public async replayTerminalRecordRetirement(
    retirement: WorkerTerminalRecordRetireParams,
  ): Promise<boolean> {
    this.fenceUndiscoveredSources(retirement);
    await this.whenStarted();
    this.fenceUndiscoveredSources(retirement);
    this.outboxState.scopes = this.outboxState.scopes.filter(
      (outbox) => !dropRetiredOutboxEntries(retirement, outbox),
    );
    if (
      !this.outboxState.retirements.some(
        (entry) => JSON.stringify(entry) === JSON.stringify(retirement),
      )
    )
      this.outboxState.retirements.push(retirement);
    this.outboxDirty = true;
    this.reconcileRetries();
    const durable = await this.persistOutbox();
    void this.drainRetirements();
    return durable;
  }

  private fenceUndiscoveredSources(
    retirement: WorkerTerminalRecordRetireParams,
    activated = true,
  ): void {
    const id = this.discoveryFenceId(retirement);
    const held = this.outboxState.discoveryFences?.find(
      (fence) => fence.id === id,
    );
    if (this.earlierMerged && !held) return;
    const fence = {
      id,
      projectId: retirement.projectId,
      ...(retirement.worktreeId !== undefined && {
        worktreeId: retirement.worktreeId,
      }),
      activated,
    };
    if (held) held.activated ||= activated;
    else (this.outboxState.discoveryFences ??= []).push(fence);
    if (activated) this.activateDiscoveryQuarantine(id);
    this.outboxDirty = true;
  }

  private discoveryFenceId(
    retirement: WorkerTerminalRecordRetireParams,
  ): string {
    return terminalRecordDiscoveryFenceId(retirement);
  }

  public cancelPreparedTerminalRecordRetirement(
    retirement: WorkerTerminalRecordRetireParams,
  ): void {
    this.cancelDiscoveryFences(new Set([this.discoveryFenceId(retirement)]));
  }

  public async reconcilePreparedTerminalRecordRetirements(
    unresolved: readonly WorkerTerminalRecordRetireParams[],
  ): Promise<void> {
    this.pendingRetirementReconciliation = {
      retained: new Set(
        unresolved.map((intent) => this.discoveryFenceId(intent)),
      ),
      candidates: new Set(
        (this.outboxState.discoveryFences ?? []).map((fence) => fence.id),
      ),
    };
    await this.whenStarted();
    this.applyPreparedRetirementReconciliation();
  }

  private applyPreparedRetirementReconciliation(): void {
    const decision = this.pendingRetirementReconciliation;
    if (!this.earlierMerged || !decision) return;
    this.pendingRetirementReconciliation = undefined;
    this.cancelDiscoveryFences(
      new Set(
        (this.outboxState.discoveryFences ?? [])
          .filter(
            (fence) =>
              !fence.activated &&
              decision.candidates.has(fence.id) &&
              !decision.retained.has(fence.id),
          )
          .map((fence) => fence.id),
      ),
    );
  }

  private cancelDiscoveryFences(ids: ReadonlySet<string>): void {
    let changed = false;
    for (const fence of this.outboxState.discoveryFences ?? []) {
      if (!ids.has(fence.id) || fence.activated || fence.cancelled) continue;
      fence.cancelled = true;
      changed = true;
      for (const queued of this.outboxState.scopes)
        for (const entry of queued.entries)
          entry.discoveryFenceIds = entry.discoveryFenceIds?.filter(
            (id) => id !== fence.id,
          );
    }
    if (changed) void this.persistOutbox();
  }

  private activateDiscoveryQuarantine(id: string): void {
    const invalidated = new Set<string>();
    for (const outbox of this.outboxState.scopes) {
      const scope = this.scopes.get(
        worktreeKey(outbox.client.projectId, outbox.client.worktreeId),
      );
      for (const entry of outbox.entries) {
        if (entry.quarantined || !entry.discoveryFenceIds?.includes(id))
          continue;
        entry.quarantined = true;
        if (!scope) continue;
        if (!invalidated.has(scope.key)) {
          invalidated.add(scope.key);
          this.readRevisions.set(
            scope.key,
            (this.readRevisions.get(scope.key) ?? 0) + 1,
          );
        }
        const ids = new Set<string>();
        for (const op of entry.ops) {
          if (op.op === 'session.upsert') ids.add(op.session.id);
          else if (op.op === 'layout.save') {
            for (const binding of op.bindings)
              for (const member of binding.members) ids.add(member.terminalId);
            for (const terminalId of forgottenTerminalIds(op))
              ids.add(terminalId);
          } else if (!isPresentationOp(op)) ids.add(op.terminalId);
        }
        for (const terminalId of ids) {
          if (
            this.liveSessions.has(terminalId) ||
            this.isRecordedDaemonTerminal(terminalId)
          )
            continue;
          this.invalidateRestoreEntry(scope, terminalId);
          scope.servedIds.delete(terminalId);
          applyTerminalRecordOp(scope.shadow, { op: 'forget', terminalId });
        }
      }
    }
  }

  private retirementFence(params: {
    projectId: string;
    worktreeId?: string;
    incarnation?: string | null;
  }): Pick<WorkerTerminalRecordRetireParams, 'incarnation' | 'generation'> {
    if (params.worktreeId === undefined)
      return params.incarnation !== undefined
        ? { incarnation: params.incarnation }
        : {};
    const scope = this.scopes.get(
      worktreeKey(params.projectId, params.worktreeId),
    );
    const incarnation = params.incarnation ?? scope?.incarnation;
    const generation = scope?.generation ?? null;
    return {
      ...(incarnation !== undefined && { incarnation }),
      ...(generation !== null && { generation }),
    };
  }

  public forgetWorktree(projectId: string, worktreeId: string): void {
    void this.retireTerminalRecord({ projectId, worktreeId });
  }

  private drainRetirements(): Promise<void> {
    const settled = (this.retirementsDraining ?? Promise.resolve())
      .then(() => this.drainRetirementsOnce())
      .catch(() => undefined);
    this.retirementsDraining = settled;
    void settled.then(() => {
      if (this.retirementsDraining === settled)
        this.retirementsDraining = undefined;
    });
    return settled;
  }

  private async drainRetirementsOnce(): Promise<void> {
    await this.whenStarted();
    if (!this.earlierMerged || this.sealed !== null) return;
    if (
      this.outboxState.retirements.length === 0 ||
      !(await this.records.available())
    )
      return;
    const held: WorkerTerminalRecordRetireParams[] = [];
    for (const retirement of this.outboxState.retirements.slice()) {
      if (held.some((earlier) => retirementsOverlap(earlier, retirement)))
        continue;
      await this.waitForRetirementBarrier(retirement);
      if (this.sealed !== null) return;
      try {
        if (!(await this.bindRecipientRetirement(retirement))) {
          if (!(await this.records.available())) return;
          held.push(retirement);
          continue;
        }
        if (this.sealed !== null) return;
        await this.records.retire(retirement);
      } catch (error) {
        if (errorKind(error) !== 'invalid_argument') return;
        logMainProcessWarn(
          'Dropped a terminal record retirement it rejects',
          {},
        );
      }
      const index = this.outboxState.retirements.indexOf(retirement);
      if (index >= 0) this.outboxState.retirements.splice(index, 1);
      rememberReconciledRetirements(this.outboxState, [
        this.discoveryFenceId(retirement),
      ]);
      await this.persistOutbox();
    }
  }

  private async bindRecipientRetirement(
    retirement: WorkerTerminalRecordRetireParams,
  ): Promise<boolean> {
    if (
      retirement.projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID ||
      retirement.worktreeId === undefined
    )
      return true;
    const lifetimeId = retirement.lifetimeIds?.find((id) =>
      id.startsWith(RECIPIENT_RETIREMENT_LIFETIME_PREFIX),
    );
    if (!lifetimeId) return true;
    try {
      await this.records.apply({
        client: {
          projectId: retirement.projectId,
          worktreeId: retirement.worktreeId,
          legacyLayout: getWorktreeTerminalLegacyLayout(retirement.projectId),
          incarnation: retirement.incarnation ?? null,
          ...(retirement.generation !== undefined && {
            generation: retirement.generation,
          }),
          lifetimeId,
        },
        producer: { id: PRODUCER_ID, runId: lifetimeId },
        seq: 1,
        ops: [],
      });
      return true;
    } catch (error) {
      if (errorKind(error) === 'invalid_argument') throw error;
      return false;
    }
  }

  private async waitForRetirementBarrier(
    retirement: WorkerTerminalRecordRetireParams,
  ): Promise<void> {
    const barrier = this.retirementBarriers.get(retirement);
    if (!barrier) return;
    const settled = await withTimeout(barrier, RETIREMENT_BARRIER_BOUND_MS);
    this.retirementBarriers.delete(retirement);
    if (settled === null)
      logMainProcessWarn(
        'Retiring a terminal record before an earlier write settled',
        {},
      );
  }

  public async shutdownDaemonTerminals(
    signal: WorkerTerminalRecordShutdownParams['signal'],
  ): Promise<void> {
    if (this.recordedIds.size === 0) return;
    await withTimeout(
      this.records.shutdown(signal).catch(() => undefined),
      1_000,
    );
  }

  public flushAllSync(): void {
    for (const scope of this.scopes.values()) this.installPresentation(scope);
  }
}

export function recipientTerminalRetirementPath(
  projectId: string,
  worktreeId: string,
): string {
  return getWorktreeTerminalReplayWitnessFilePath(
    projectId,
    worktreeId,
    'recipient-retirements',
  );
}

function stripOutput(op: WorkerTerminalRecordOp): WorkerTerminalRecordOp {
  if (op.op === 'output.append') return { ...op, text: '' };
  if (op.op === 'output.replace') return { ...op, lines: [] };
  return op;
}

function wirePresentation(
  presentation: TerminalPresentationFile,
): TerminalPresentationFile {
  return {
    version: 1,
    lineage: presentation.lineage,
    drawerCollapsed: presentation.drawerCollapsed,
    groups: presentation.groups.map((group) => ({
      bindingKey: group.bindingKey,
      paneOrder: [...group.paneOrder],
      focusedTerminalId: group.focusedTerminalId,
      splitSizes: [...group.splitSizes],
    })),
    activeGroupId: presentation.activeGroupId,
    groupOrdinals: { ...presentation.groupOrdinals },
    nextGroupOrdinal: presentation.nextGroupOrdinal,
    groupCustomNames: { ...presentation.groupCustomNames },
  };
}

function isShutdown(signal: string | null): boolean {
  return signal === 'app-quit' || signal === 'fatal-exit';
}

export const terminalPersistenceStore = new TerminalPersistenceStore({
  outboxRoot: getTerminalOutboxDataRoot,
  incarnation: worktreeIncarnation,
  scopeExists: (): Promise<boolean> => Promise.resolve(false),
});
