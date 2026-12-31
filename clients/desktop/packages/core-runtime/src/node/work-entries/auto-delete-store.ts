import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_WORK_ENTRY_AUTO_DELETE_EXPECTED_MARK_REVISION,
  CORE_WORK_ENTRY_AUTO_DELETE_GRANTS,
  CORE_WORK_ENTRY_AUTO_DELETE_INSTRUCTION_DEFINITIONS,
  CORE_WORK_ENTRY_AUTO_DELETE_QUERY_DEFINITIONS,
  type CanopyErrorKind,
  type CoreWorkEntryAutoDeleteArm,
  type CoreWorkEntryAutoDeleteExpectedMark,
  type CoreWorkEntryAutoDeleteRecordMergeAndArmParams,
  type CoreWorkEntryAutoDeleteRecordMergeAndArmResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { isErrnoException, isRecord } from '../type-guards';
import * as C from './auto-delete-codecs';
import * as F from './auto-delete-fs';
import type { ArchiveOnMergeArmer } from './auto-delete-on-merge';

const [VER, MAX] = [C.AUTO_DELETE_ARMS_FILE_VERSION, C.AUTO_DELETE_MAX_ARMS];
const [isId, isUtc] = [C.isAutoDeleteId, F.isAutoDeleteUtcIsoTimestamp];
const OU = CANOPY_OUTCOME_UNKNOWN_CODE;
const [MK, sum] = [C.AUTO_DELETE_MAX_MERGE_KEY_LENGTH, C.legacyOversizeSummary];
const [HR, noop] = [C.AUTO_DELETE_MERGED_HEAD_PATTERN, (): void => undefined];
const ANS = ['delete-branch', 'keep-branch', 'disarm'] as const;
const [act, plan] = [F.assertAutoDeleteCallActive, F.planHandledMergeUpdate];
export const AUTO_DELETE_STORE_ERROR_CODES = {
  ...F.AUTO_DELETE_FS_ERROR_CODES,
  botStorageUnavailable: 'core.workEntry.autoDelete.botStorageUnavailable',
} as const;
const E = AUTO_DELETE_STORE_ERROR_CODES;
type Code = (typeof E)[keyof typeof E] | typeof CANOPY_OUTCOME_UNKNOWN_CODE;
type Arm = C.AutoDeleteArm;
type Leg = C.LegacyV1DiskArm;
type Ent = Arm | Leg;
type Pres = ReadonlyMap<string, Leg>;
type End = F.AutoDeleteCallEnd;
type Req = { workspaceId: string; requestId?: string };
type Tgt = Req & { targetId: string };
type Expecting = Tgt & { expected?: CoreWorkEntryAutoDeleteExpectedMark };
type Differs = { readonly storedMarkDiffers?: true };
type Err = CanopyOperationError;
export type AutoDeleteStoreDeps = F.AutoDeleteFsDeps & {
  readonly guardBotStorage: (w: string, t: readonly string[]) => Promise<void>;
  readonly warn: (m: string) => void;
  readonly nowMs?: () => number;
  readonly nowIso?: () => string;
};
export type WorkEntryAutoDeleteStoreDeps = AutoDeleteStoreDeps & {
  readonly touchLease?: (leaseId: string) => void;
};
export type AutoDeleteSetParams =
  | (Req & { mode: 'replace-workspace'; arms: readonly Arm[] })
  | (Expecting & { mode: 'upsert'; arm: Arm });
export type AutoDeleteResolveBranchResult =
  | { readonly status: 'disarmed'; readonly previousArm: Arm | null }
  | { readonly status: 'resolved'; readonly arm: Arm }
  | { readonly status: 'confirmation-changed'; readonly legacyReset: boolean }
  | { readonly status: 'noop' };
type LF = 'checkBotStorage' | 'includeLegacyOversize';
type LP = { workspaceId: string } & Partial<Record<LF, boolean>>;
type LR = { arms: Arm[]; legacyOversize?: C.LegacyOversizeSummary };
type DR = { disarmed: boolean; previousArm: Arm | null } & Differs;
type RP = Tgt & { answer: (typeof ANS)[number]; confirmationId?: string };
export interface WorkEntryAutoDeleteStore {
  list(p: LP, e?: End): Promise<LR>;
  set(
    p: AutoDeleteSetParams,
    e?: End,
  ): Promise<{ readonly arms: Arm[] } & Differs>;
  disarm(p: Expecting, e?: End): Promise<DR>;
  resolveBranch(p: RP, e?: End): Promise<AutoDeleteResolveBranchResult>;
  cancel(p: { readonly requestId: string }): { readonly cancelled: boolean };
  getArchiveOnMerge(e?: End): Promise<F.HandledMergeRecords | null>;
  setArchiveOnMerge(
    since: string,
    handled: readonly string[],
    e?: End,
  ): Promise<F.HandledMergeRecords>;
  recordMergeAndArm(p: RMP, e?: End): Promise<RMR>;
  listMergeArms(e?: End): Promise<MergeArm[]>;
}
type MergeArm = { readonly workspaceId: string; readonly targetId: string };
type RMP = CoreWorkEntryAutoDeleteRecordMergeAndArmParams;
type RMR = CoreWorkEntryAutoDeleteRecordMergeAndArmResult;
const err = (k: CanopyErrorKind, m: string, c?: Code, x?: unknown): Err =>
  new CanopyOperationError(
    { kind: k, ...(c && { code: c }), message: m, retry: { kind: 'never' } },
    x,
  );
const req = (ok: boolean, m: string): void => {
  if (!ok) throw err('invalid_argument', m);
};
const okS = (v?: string, n = false): boolean =>
  v === undefined ? !n : Boolean(v.trim()) && v.length <= 128;
const idAt = (r: unknown): unknown => (isRecord(r) ? r.createdAt : undefined);
const utcA = (r: unknown): boolean =>
  isRecord(r) && isUtc(r.armedAt) && isUtc(idAt(r.identity));
const clean = (a: Arm): Arm => {
  const c = utcA(a) ? C.decodeDiskArm(a) : null;
  if (!c) throw err('invalid_argument', 'Invalid arm.');
  return c;
};
export function isStrictUtcAutoDeleteMergeKey(k: string, b = true): boolean {
  const [w, t, ts, h, x] = k.split('/');
  const ok = x === undefined && Boolean(h) && k.length <= MK && isId(w);
  return ok && isId(t, b) && isUtc(ts, b ? 64 : undefined) && HR.test(h);
}
export function deriveUtcMergedArmKey(ws: string, a: Ent): string | null {
  const [ts, h] = [idAt(a.identity), C.mergedHeadOf(a)];
  if (!isUtc(ts) || !h || !isId(ws) || !isId(a.targetId, false)) return null;
  const k = C.formatAutoDeleteMergeKey(ws, a.targetId, ts, h);
  return k.length <= MK ? k : null;
}
const disp = (w: string, a?: Ent, n?: Arm): Ent[] => {
  if (!a || !C.mergedHeadOf(a)) return [];
  const k = deriveUtcMergedArmKey(w, a);
  return !k || !n || deriveUtcMergedArmKey(w, n) !== k ? [a] : [];
};
const isMark = (a: Arm, e: CoreWorkEntryAutoDeleteExpectedMark): boolean =>
  a.armedAt === e.armedAt && C.mergedHeadOf(a) === e.mergedHead;
const nMin = (v: unknown): unknown =>
  isUtc(v) && v.length === 17 ? `${v.slice(0, 16)}:00Z` : v;
const isLeg = (r: Record<string, unknown>): boolean => {
  if (!isRecord(r.identity)) return false;
  const identity = { ...r.identity, createdAt: nMin(r.identity.createdAt) };
  return C.isValidLegacyV1DiskArm({ ...r, armedAt: nMin(r.armedAt), identity });
};
export function createWorkEntryAutoDeleteStore(
  deps: AutoDeleteStoreDeps,
): WorkEntryAutoDeleteStore {
  const [fs, nowMs] = [F.createAutoDeleteFs(deps), deps.nowMs ?? Date.now];
  let writes: Promise<void> = Promise.resolve();
  const live = new Map<string, AbortController>();
  const tomb = new Map<string, number>();
  const archP = join(deps.dataRoot, 'archive-on-merge.json');
  const armP = (w: string): string => {
    const d = isBotProjectId(w) ? 'app-workspaces' : 'workspaces';
    return join(deps.dataRoot, d, w, 'work-entry-auto-delete.json');
  };
  const wj = (f: string, d: unknown, e: End, sp?: number): Promise<void> =>
    fs.writeAtomically(f, `${JSON.stringify(d, null, sp)}\n`, e);
  const prune = (): number => {
    const now = nowMs();
    for (const [k, exp] of tomb) if (exp <= now) tomb.delete(k);
    for (const k of tomb.keys()) if (tomb.size > 1_024) tomb.delete(k);
    return now;
  };
  const enq = <X>(end: End, fn: () => Promise<X>): Promise<X> => {
    act(end);
    const next = writes.then(() => {
      act(end);
      return fn();
    });
    writes = next.then(noop, noop);
    return next;
  };
  const guard = async (w: string): Promise<void> => {
    try {
      await deps.guardBotStorage(w, [armP(w)]);
    } catch (x) {
      if (x instanceof CanopyOperationError) throw x;
      throw err(
        'failed_precondition',
        'Bot storage is unavailable.',
        E.botStorageUnavailable,
        x,
      );
    }
  };
  const rdJ = async (f: string): Promise<unknown> => {
    const s = await fs.readConfinedUtf8(f);
    try {
      return s === null ? null : JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const rdArms = async (w: string): Promise<C.DecodedDiskArms> => {
    const v = await rdJ(armP(w));
    if (!isRecord(v) || v.version !== VER || !Array.isArray(v.arms))
      return { arms: [], preserved: new Map() };
    if (v.arms.length > MAX) throw err('failed_precondition', 'Arm cap.');
    const [arms, pr] = [new Map<string, Arm>(), new Map<string, Leg>()];
    for (const x of v.arms) {
      if (!isRecord(x) || !utcA(x) || typeof x.targetId !== 'string') continue;
      const [t, a] = [x.targetId, C.decodeDiskArm(x)];
      if (!a && !isLeg(x)) continue;
      if (a) arms.set(t, a);
      else pr.set(t, { ...x, targetId: t });
      (a ? pr : arms).delete(t);
    }
    return { arms: [...arms.values()], preserved: pr };
  };
  const rdArch = async (
    oversizeAsAbsent = false,
  ): Promise<F.HandledMergeRecords | null> => {
    const v = await rdJ(archP);
    if (v === null) return null;
    if (isRecord(v) && v.version === 1 && Array.isArray(v.handled)) {
      const { handled, since } = v;
      if (handled.length > F.AUTO_DELETE_MAX_HANDLED_MERGES) {
        if (!oversizeAsAbsent)
          throw err('failed_precondition', 'Merge cap.', E.handledMergeLimit);
        deps.warn(
          `Archive on merge records exceeded ${F.AUTO_DELETE_MAX_HANDLED_MERGES} entries; restarting with a fresh cutoff`,
        );
        return null;
      }
      const badK = handled.some(
        (k) => typeof k === 'string' && (!k.length || k.length > MK),
      );
      if (badK || (isUtc(since) && !isUtc(since, 64)))
        throw err('failed_precondition', 'Unrecordable archive record.');
      const o = { version: 1, since: '2000-01-01T00:00:00Z', handled };
      const d = isUtc(since, 64) ? C.decodeDiskArchiveOnMergeRecords(o) : 0;
      if (d && isUtc(since, 64)) return { ...d, since };
    }
    deps.warn('Archive on merge records unreadable; restarting');
    return null;
  };
  const merged = new Set<string>();
  let unread: Set<string> | null = null;
  const noteArms = (w: string, arms: readonly Ent[]): void => {
    if (arms.some((a) => C.mergedHeadOf(a) !== undefined)) merged.add(w);
  };
  const rdMergeArms = async (w: string, end: End): Promise<Arm[] | null> => {
    act(end);
    try {
      return (await rdArms(w)).arms;
    } catch {
      act(end);
      deps.warn(`Archive on merge arms unreadable in ${w}; will read again`);
      return null;
    }
  };
  const findMergeArms = async (end: End): Promise<void> => {
    if (unread === null) {
      const names = await readdir(join(deps.dataRoot, 'workspaces')).catch(
        (x: unknown): string[] => {
          if (isErrnoException(x) && x.code === 'ENOENT') return [];
          throw x;
        },
      );
      unread = new Set(names.filter((name) => isId(name)));
    }
    for (const w of [...unread]) {
      const arms = await rdMergeArms(w, end);
      if (!arms) continue;
      noteArms(w, arms);
      unread.delete(w);
    }
  };
  type Save = (n: Arm[], rm?: readonly Ent[], tid?: string) => Promise<void>;
  type MutFn<X> = (ex: Arm[], save: Save, pr: Pres) => Promise<X>;
  const mut = async <X>(p: Req, end: End, fn: MutFn<X>): Promise<X> => {
    const { workspaceId: w, requestId: rid } = p;
    req(isId(w) && okS(rid), 'Bad request.');
    let eff = end;
    if (rid !== undefined) {
      if ((tomb.get(rid) ?? 0) > prune())
        throw err('cancelled', 'Cancelled.', E.cancelledBeforeCommit);
      req(!live.has(rid), 'Duplicate requestId.');
      const [ac, s] = [new AbortController(), end.signal];
      live.set(rid, ac);
      eff = { ...end, signal: s ? AbortSignal.any([s, ac.signal]) : ac.signal };
    }
    try {
      return await enq(eff, async () => {
        await guard(w);
        act(eff);
        const { arms, preserved: pr } = await rdArms(w);
        const save: Save = async (nx, rm = [], tid) => {
          const m = C.mergeWithPreserved(nx, pr, tid);
          req(m.length <= MAX, 'Arm cap.');
          const addKeys: string[] = [];
          for (const a of rm) {
            if (!C.mergedHeadOf(a)) continue;
            const k = deriveUtcMergedArmKey(w, a);
            if (!k || !isStrictUtcAutoDeleteMergeKey(k, false))
              throw err('failed_precondition', 'Unrecordable merge key.');
            addKeys.push(k);
          }
          let [done, e2] = [false, eff];
          if (addKeys.length) {
            const nowIso = deps.nowIso?.();
            req(nowIso === undefined || isUtc(nowIso, 64), 'Bad nowIso.');
            const current = await rdArch();
            const pl = plan({ current, addKeys, nowIso });
            if (pl.kind === 'write') {
              await wj(archP, pl.records, eff);
              done = true;
              e2 = eff.checkLease ? { checkLease: eff.checkLease } : {};
            }
          }
          noteArms(w, m);
          try {
            await wj(armP(w), { version: VER, arms: m }, e2, 2);
          } catch (x) {
            if (!done) throw x;
            throw err('unavailable', 'Outcome unknown.', OU, x);
          }
        };
        return fn(arms, save, pr);
      });
    } finally {
      if (rid !== undefined) live.delete(rid);
    }
  };
  return {
    list: async (p, end = {}) => {
      req(isId(p.workspaceId), 'Bad workspaceId.');
      return enq(end, async () => {
        if (p.checkBotStorage) await guard(p.workspaceId);
        act(end);
        const { arms, preserved } = await rdArms(p.workspaceId);
        const l = p.includeLegacyOversize ? sum(preserved) : undefined;
        return l ? { arms, legacyOversize: l } : { arms };
      });
    },
    set: async (p, end = {}) => {
      const w = p.workspaceId;
      if (p.mode === 'replace-workspace') {
        req(p.arms.length <= MAX, 'Arm cap.');
        const by = new Map(p.arms.map(clean).map((a) => [a.targetId, a]));
        const arms = [...by.values()];
        return mut(p, end, async (ex, save, pr) => {
          const leg = [...pr.values()].filter((a) => by.has(a.targetId));
          const d = (a: Ent): Ent[] => disp(w, a, by.get(a.targetId));
          await save(arms, [...ex, ...leg].flatMap(d));
          return { arms };
        });
      }
      const [t, arm] = [p.targetId, clean(p.arm)];
      req(isId(t) && arm.targetId === t, 'Bad targetId.');
      return mut(p, end, async (ex, save, pr) => {
        const old = ex.find((a) => a.targetId === t);
        if (p.expected && !(old && isMark(old, p.expected)))
          return { arms: ex, storedMarkDiffers: true };
        const arms = [...ex.filter((a) => a.targetId !== t), arm];
        const rm = [...disp(w, old, arm), ...disp(w, pr.get(t), arm)];
        await save(arms, rm, t);
        return { arms };
      });
    },
    disarm: async (p, end = {}) => {
      const t = p.targetId;
      req(isId(t), 'Bad targetId.');
      return mut(p, end, async (ex, save, pr) => {
        const prev = ex.find((a) => a.targetId === t) ?? null;
        if (p.expected && prev && !isMark(prev, p.expected))
          return {
            disarmed: false,
            previousArm: prev,
            storedMarkDiffers: true,
          };
        const rm = [prev, pr.get(t)].filter((x): x is Ent => Boolean(x));
        if (!rm.length) return { disarmed: false, previousArm: null };
        const rem = ex.filter((a) => a.targetId !== t);
        await save(rem, rm, t);
        return { disarmed: true, previousArm: prev };
      });
    },
    resolveBranch: async (p, end = {}) => {
      const { targetId: t, answer: a, confirmationId: c } = p;
      req(isId(t) && okS(c) && ANS.includes(a), 'Bad params.');
      return mut(p, end, async (ex, save, pr) => {
        const arm = ex.find((x) => x.targetId === t) ?? null;
        const rem = ex.filter((x) => x.targetId !== t);
        if (a === 'disarm') {
          const rm = [arm, pr.get(t)].filter((x): x is Ent => Boolean(x));
          if (!rm.length) return { status: 'noop' };
          await save(rem, rm, t);
          return { status: 'disarmed', previousArm: arm };
        }
        if (arm?.state !== 'awaiting-branch-confirmation')
          return { status: 'noop' };
        const clr = { state: 'armed' as const, unmergedBranches: undefined };
        const rst = (ans?: 'delete-branch' | 'keep-branch'): Arm =>
          clean({ ...arm, ...clr, branchAnswer: ans });
        if (!arm.confirmationId || arm.confirmationId !== c) {
          const legacyReset = !arm.confirmationId;
          if (legacyReset) await save([...rem, rst()], [], t);
          return { status: 'confirmation-changed', legacyReset };
        }
        const r = rst(a);
        await save([...rem, r], [], t);
        return { status: 'resolved', arm: r };
      });
    },
    cancel: ({ requestId: rid }) => {
      req(okS(rid, true), 'Bad requestId.');
      const [now, had] = [prune(), tomb.delete(rid) || live.has(rid)];
      tomb.set(rid, now + 60_000);
      prune();
      live.get(rid)?.abort();
      return { cancelled: had };
    },
    getArchiveOnMerge: (end = {}) => enq(end, () => rdArch(true)),
    setArchiveOnMerge: (since, handled, end = {}) => {
      req(isUtc(since, 64), 'Cutoff must be UTC ISO.');
      req(!handled.some((k) => !k.trim() || k.length > MK), 'Bad key.');
      if (handled.length > F.AUTO_DELETE_MAX_HANDLED_MERGES)
        throw err('failed_precondition', 'Merge cap.', E.handledMergeLimit);
      const records = { version: 1 as const, since, handled: [...handled] };
      return enq(end, async () => {
        await wj(archP, records, end);
        return records;
      });
    },
    recordMergeAndArm: async (p, end = {}) => {
      const { workspaceId: w, targetId: t, mergeKey: k } = p;
      const a = p.arm === undefined ? undefined : clean(p.arm);
      if (
        !isId(w) ||
        !C.isValidAutoDeleteMergeKeyForTarget(w, t, k, a) ||
        (a !== undefined && deriveUtcMergedArmKey(w, a) !== k)
      )
        throw err(
          'invalid_argument',
          "The merge key must name the workspace, target, createdAt, and the arm's merged head.",
        );
      return enq(end, async () => {
        if (a) await guard(w);
        act(end);
        const current = await rdArch();
        const head = a && C.mergedHeadOf(a);
        const holds = (arms: readonly Arm[]): boolean =>
          arms.some((r) => r.targetId === t && C.mergedHeadOf(r) === head);
        if (current?.handled.includes(k))
          return {
            status: 'already-handled',
            armed: a !== undefined && holds((await rdArms(w)).arms),
          };
        const nowIso = deps.nowIso?.();
        req(nowIso === undefined || isUtc(nowIso, 64), 'Bad nowIso.');
        const pl = plan({
          current,
          addKeys: [k],
          dropHandled: p.dropHandled,
          fallbackSince: p.since,
          nowIso,
        });
        let armed = false;
        let armWritten = false;
        if (a) {
          const { arms: ex, preserved: pr } = await rdArms(w);
          const prior = ex.find((r) => r.targetId === t);
          const leg = pr.get(t);
          if (holds(ex)) armed = true;
          else if (
            (!prior || C.mergedHeadOf(prior)) &&
            leg?.armedBy === undefined
          ) {
            const m = C.mergeWithPreserved(
              [...ex.filter((r) => r.targetId !== t), a],
              pr,
              t,
            );
            req(m.length <= MAX, 'Arm cap.');
            noteArms(w, m);
            await wj(armP(w), { version: VER, arms: m }, end, 2);
            armed = true;
            armWritten = true;
          }
        }
        if (pl.kind === 'write') {
          try {
            await wj(archP, pl.records, end);
          } catch (x) {
            const interrupted =
              x instanceof CanopyOperationError &&
              (x.payload.kind === 'cancelled' ||
                x.payload.kind === 'deadline_exceeded');
            if (!armWritten || interrupted) throw x;
            throw err('unavailable', 'Outcome unknown.', OU, x);
          }
        }
        return { status: 'recorded', armed };
      });
    },
    listMergeArms: (end = {}) =>
      enq(end, async () => {
        await findMergeArms(end);
        const found: MergeArm[] = [];
        for (const w of [...merged]) {
          const read = await rdMergeArms(w, end);
          if (!read) continue;
          const arms = read.filter((a) => C.mergedHeadOf(a) !== undefined);
          if (!arms.length) merged.delete(w);
          for (const { targetId } of arms)
            found.push({ workspaceId: w, targetId });
        }
        act(end);
        return found.slice(0, MAX);
      }),
  };
}
function admitPeer(
  context: CanopyHandlerContext,
  grant: (typeof CORE_WORK_ENTRY_AUTO_DELETE_GRANTS)[keyof typeof CORE_WORK_ENTRY_AUTO_DELETE_GRANTS],
): void {
  if (
    !isDesktopPeerCaller(context.caller) ||
    !context.caller.grants.includes(grant)
  )
    throw err(
      'permission_denied',
      'Only the launching desktop reads or updates work entry auto-delete state.',
      E.callerRefused,
    );
}
function endOf(
  context: CanopyHandlerContext,
  touchLease: WorkEntryAutoDeleteStoreDeps['touchLease'],
): End {
  const { lease } = context;
  return {
    signal: context.signal,
    ...(context.metadata.deadlineAt !== undefined && {
      deadlineAt: context.metadata.deadlineAt,
    }),
    ...(lease !== undefined &&
      touchLease !== undefined && {
        checkLease: (): void => touchLease(lease.leaseId),
      }),
    ...(context.markDispatched !== undefined && {
      markDispatched: context.markDispatched,
    }),
  };
}
function wireArm(arm: Arm): CoreWorkEntryAutoDeleteArm {
  const {
    forceBranchPins: pins,
    branchConfirmation: confirm,
    unmergedBranches: unmerged,
    ...rest
  } = arm;
  return {
    ...rest,
    ...(pins && { forceBranchPins: pins.map((pin) => ({ ...pin })) }),
    ...(confirm && {
      branchConfirmation: confirm.map((pin) => ({ ...pin })),
    }),
    ...(unmerged && { unmergedBranches: [...unmerged] }),
  };
}
function wireResolveBranch(
  result: AutoDeleteResolveBranchResult,
):
  | { status: 'disarmed'; previousArm: CoreWorkEntryAutoDeleteArm | null }
  | { status: 'resolved'; arm: CoreWorkEntryAutoDeleteArm }
  | { status: 'confirmation-changed'; legacyReset: boolean }
  | { status: 'noop' } {
  switch (result.status) {
    case 'disarmed':
      return {
        status: 'disarmed',
        previousArm: result.previousArm && wireArm(result.previousArm),
      };
    case 'resolved':
      return { status: 'resolved', arm: wireArm(result.arm) };
    case 'confirmation-changed':
      return {
        status: 'confirmation-changed',
        legacyReset: result.legacyReset,
      };
    case 'noop':
      return { status: 'noop' };
  }
}
export function createCoreWorkEntryAutoDeleteModule(
  deps: Pick<WorkEntryAutoDeleteStoreDeps, 'touchLease'> & {
    readonly store: WorkEntryAutoDeleteStore;
    readonly armer: ArchiveOnMergeArmer;
  },
): RuntimeModule {
  const { store, armer } = deps;
  const G = CORE_WORK_ENTRY_AUTO_DELETE_GRANTS;
  const at = (c: CanopyHandlerContext, g: (typeof G)[keyof typeof G]): End => {
    admitPeer(c, g);
    return endOf(c, deps.touchLease);
  };
  return defineRuntimeModule({
    name: 'core.workEntry.autoDelete',
    plane: 'core',
    definitions: {
      queries: CORE_WORK_ENTRY_AUTO_DELETE_QUERY_DEFINITIONS,
      instructions: CORE_WORK_ENTRY_AUTO_DELETE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.workEntry.autoDelete.list': async (
          p,
          c: CanopyHandlerContext,
        ) => {
          const listed = await store.list(p, at(c, G.read));
          return { ...listed, arms: listed.arms.map(wireArm) };
        },
        'core.workEntry.autoDelete.archiveOnMerge.get': async (
          _p,
          c: CanopyHandlerContext,
        ) => ({ records: await store.getArchiveOnMerge(at(c, G.read)) }),
        'core.workEntry.autoDelete.archiveOnMerge.listArmed': async (
          _p,
          c: CanopyHandlerContext,
        ) => ({ armed: await store.listMergeArms(at(c, G.read)) }),
      },
      instructions: {
        'core.workEntry.autoDelete.set': async (p, c: CanopyHandlerContext) => {
          const done = await store.set(p, at(c, G.write));
          return { ...done, arms: done.arms.map(wireArm) };
        },
        'core.workEntry.autoDelete.disarm': async (
          p,
          c: CanopyHandlerContext,
        ) => {
          const done = await store.disarm(p, at(c, G.write));
          return {
            ...done,
            previousArm: done.previousArm && wireArm(done.previousArm),
          };
        },
        'core.workEntry.autoDelete.resolveBranch': async (
          p,
          c: CanopyHandlerContext,
        ) => wireResolveBranch(await store.resolveBranch(p, at(c, G.write))),
        'core.workEntry.autoDelete.archiveOnMerge.set': async (
          p,
          c: CanopyHandlerContext,
        ) => ({
          records: await store.setArchiveOnMerge(
            p.since,
            p.handled,
            at(c, G.write),
          ),
        }),
        'core.workEntry.autoDelete.archiveOnMerge.arm': (
          p,
          c: CanopyHandlerContext,
        ) => {
          admitPeer(c, G.write);
          c.markDispatched?.();
          return armer.arm(p);
        },
        'core.workEntry.autoDelete.recordMergeAndArm': (
          p,
          c: CanopyHandlerContext,
        ) => store.recordMergeAndArm(p, at(c, G.write)),
        'core.workEntry.autoDelete.cancel': (p, c: CanopyHandlerContext) => {
          admitPeer(c, G.write);
          return store.cancel(p);
        },
      },
      streams: {},
    },
    schemaRevisions: {
      'core.workEntry.autoDelete.set':
        CORE_WORK_ENTRY_AUTO_DELETE_EXPECTED_MARK_REVISION,
      'core.workEntry.autoDelete.disarm':
        CORE_WORK_ENTRY_AUTO_DELETE_EXPECTED_MARK_REVISION,
    },
  });
}
