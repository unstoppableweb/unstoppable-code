import { join } from 'node:path';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  type CanopyErrorKind,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { CanopyOperationError } from '../../runtime/errors';
import { isRecord } from '../type-guards';
import * as C from './auto-delete-codecs';
import * as F from './auto-delete-fs';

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
type Err = CanopyOperationError;
export type AutoDeleteStoreDeps = F.AutoDeleteFsDeps & {
  readonly guardBotStorage: (w: string, t: readonly string[]) => Promise<void>;
  readonly warn: (m: string) => void;
  readonly nowMs?: () => number;
  readonly nowIso?: () => string;
};
export type AutoDeleteSetParams =
  | (Req & { mode: 'replace-workspace'; arms: readonly Arm[] })
  | (Tgt & { mode: 'upsert'; arm: Arm });
export type AutoDeleteResolveBranchResult =
  | { readonly status: 'disarmed'; readonly previousArm: Arm | null }
  | { readonly status: 'resolved'; readonly arm: Arm }
  | { readonly status: 'confirmation-changed'; readonly legacyReset: boolean }
  | { readonly status: 'noop' };
type LF = 'checkBotStorage' | 'includeLegacyOversize';
type LP = { workspaceId: string } & Partial<Record<LF, boolean>>;
type LR = { arms: Arm[]; legacyOversize?: C.LegacyOversizeSummary };
type DR = { disarmed: boolean; previousArm: Arm | null };
type RP = Tgt & { answer: (typeof ANS)[number]; confirmationId?: string };
export interface WorkEntryAutoDeleteStore {
  list(p: LP, e?: End): Promise<LR>;
  set(p: AutoDeleteSetParams, e?: End): Promise<{ readonly arms: Arm[] }>;
  disarm(p: Tgt, e?: End): Promise<DR>;
  resolveBranch(p: RP, e?: End): Promise<AutoDeleteResolveBranchResult>;
  cancel(p: { readonly requestId: string }): { readonly cancelled: boolean };
}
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
      throw err('failed_precondition', 'Bot down.', E.botStorageUnavailable, x);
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
  const rdArch = async (): Promise<F.HandledMergeRecords | null> => {
    const v = await rdJ(archP);
    if (v === null) return null;
    if (isRecord(v) && v.version === 1 && Array.isArray(v.handled)) {
      const { handled, since } = v;
      if (handled.length > F.AUTO_DELETE_MAX_HANDLED_MERGES)
        throw err('failed_precondition', 'Merge cap.', E.handledMergeLimit);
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
            // A missing or unreadable archive restarts its cutoff at now, as
            // the legacy reader does; an old arm's armedAt would backdate it.
            const pl = plan({ current, addKeys, nowIso });
            if (pl.kind === 'write') {
              await wj(archP, pl.records, eff);
              done = true;
              // After the archive commit the companion arms write ignores
              // caller cancel and deadline (they are not lease loss) and only
              // stops when the lease check fails, which reports outcomeUnknown.
              e2 = eff.checkLease ? { checkLease: eff.checkLease } : {};
            }
          }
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
  };
}
