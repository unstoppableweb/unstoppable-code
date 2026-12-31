import { randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync, type Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  type CanopyErrorKind,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import { renameReplacing } from '../rename-replacing';
import { isErrnoException } from '../type-guards';

export const AUTO_DELETE_MAX_HANDLED_MERGES = 50_000;
export const AUTO_DELETE_FS_ERROR_CODES = {
  callerRefused: 'core.workEntry.autoDelete.callerRefused',
  cancelledBeforeCommit: 'core.workEntry.autoDelete.cancelledBeforeCommit',
  handledMergeLimit: 'core.workEntry.autoDelete.handledMergeLimit',
} as const;
const CAP = AUTO_DELETE_MAX_HANDLED_MERGES;
const E = AUTO_DELETE_FS_ERROR_CODES;
type FsCode = (typeof E)[keyof typeof E] | typeof CANOPY_OUTCOME_UNKNOWN_CODE;
// Bounds a stored arms or archive file before it is read into memory.
export const AUTO_DELETE_MAX_READ_BYTES = 256 * 1024 * 1024;
const UTC_RE =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z$/;
const UNSUP = ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'] as const;
const NF = constants.O_NOFOLLOW ?? 0;
const RD = constants.O_RDONLY | NF | (constants.O_NONBLOCK ?? 0);
const STG = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NF;
export type DirectoryIdentity = { readonly dev: bigint; readonly ino: bigint };
type Id = DirectoryIdentity;
export type AutoDeleteDirectoryHandle = {
  stat(o: { readonly bigint: true }): Promise<Id & { isDirectory(): boolean }>;
  sync(): Promise<void>;
  close(): Promise<void>;
};
type DirH = AutoDeleteDirectoryHandle;
type FH = Awaited<ReturnType<typeof open>>;
export type AutoDeleteCallEnd = {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
  readonly checkLease?: () => void;
  readonly markDispatched?: () => void;
};
export type AutoDeleteFsDeps = {
  readonly dataRoot: string;
  readonly canonicalDataRoot?: string;
  readonly platform: string | null;
  readonly openDirectory?: (d: string, fl: 'r+' | number) => Promise<DirH>;
  /** Test seam: wraps `lstat` on each confinement path segment. */
  readonly confinementLstat?: (p: string) => Promise<Stats>;
  readonly renameFile?: (a: string, b: string) => Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxReadBytes?: number;
};
export type AutoDeleteFs = {
  assertConfined(p: string, exp?: Id | null): Promise<Id | null>;
  readConfinedUtf8(file: string): Promise<string | null>;
  writeAtomically(p: string, t: string, e?: AutoDeleteCallEnd): Promise<void>;
};
type Fs = AutoDeleteFs;
export type HandledMergeRecords = {
  readonly version: 1;
  readonly since: string;
  readonly handled: string[];
};
export type PlanHandledMergeUpdateInput = {
  readonly current: HandledMergeRecords | null;
  readonly addKeys: readonly string[];
  readonly dropHandled?: readonly string[];
  readonly fallbackSince?: string;
  readonly nowIso?: string;
  readonly maxHandled?: number;
};
export type HandledMergeUpdatePlan =
  | { readonly kind: 'noop'; readonly records: HandledMergeRecords | null }
  | { readonly kind: 'write'; readonly records: HandledMergeRecords };
const err = (k: CanopyErrorKind, m: string, c?: FsCode): CanopyOperationError =>
  new CanopyOperationError({
    kind: k,
    ...(c ? { code: c } : {}),
    message: m,
    retry: { kind: 'never' },
  });
export const autoDeleteConfinementError = (): CanopyOperationError =>
  err('permission_denied', 'Path outside data root.', E.callerRefused);
const deny = autoDeleteConfinementError;
export function isAutoDeleteUtcIsoTimestamp(
  v: unknown,
  n?: number,
): v is string {
  if (typeof v !== 'string' || (n !== undefined && v.length > n)) return false;
  const m = UTC_RE.exec(v);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const feb = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28;
  return d <= (mo === 2 ? feb : [4, 6, 9, 11].includes(mo) ? 30 : 31);
}
export function assertAutoDeleteCallActive(end: AutoDeleteCallEnd): void {
  end.checkLease?.();
  if (end.signal?.aborted)
    throw err('cancelled', 'Auto-delete cancelled.', E.cancelledBeforeCommit);
  const dl = end.deadlineAt ? Date.parse(end.deadlineAt) : Number.NaN;
  if (!Number.isNaN(dl) && Date.now() >= dl)
    throw err('deadline_exceeded', 'Auto-delete timed out.');
}
export const directorySyncOpenFlags = (os: string | null): 'r+' | number =>
  os === 'win32' ? 'r+' : RD | (constants.O_DIRECTORY ?? 0);
const hasC = (e: unknown, ...cs: string[]): boolean =>
  isErrnoException(e) && typeof e.code === 'string' && cs.includes(e.code);
const noEnt = (e: unknown): null => {
  if (hasC(e, 'ENOENT')) return null;
  throw e;
};
export const isUnsupportedDirectorySyncError = (e: unknown): boolean =>
  hasC(e, ...UNSUP);
const sameId = (a: Id | null, b: Id | null): boolean =>
  a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
const inside = (a: string, b: string): boolean => {
  const r = relative(a, b);
  return !r || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};
const dirId = async (p: string): Promise<Id> => {
  const s = await lstat(p, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink()) throw deny();
  return s;
};
export function createAutoDeleteFs(deps: AutoDeleteFsDeps): AutoDeleteFs {
  const root = resolve(deps.dataRoot);
  let pinRoot: string | null = deps.canonicalDataRoot ?? null;
  let pinId: Id | null = null;
  try {
    const r = realpathSync(pinRoot ?? root);
    const s = !pinRoot || r === pinRoot ? lstatSync(r, { bigint: true }) : null;
    if (s?.isDirectory() && !s.isSymbolicLink()) [pinRoot, pinId] = [r, s];
  } catch {
    /* root may be created on first write */
  }
  const assertConfined: Fs['assertConfined'] = async (p, exp) => {
    const target = resolve(p);
    const rel = relative(root, target);
    if (!rel || !inside(root, target)) throw deny();
    const pair = await Promise.all([dirId(root), realpath(root)]).catch(noEnt);
    if (!pair) {
      if (exp == null) return null;
      throw deny();
    }
    const [rootId, canon] = pair;
    if (pinRoot === null) [pinRoot, pinId] = [canon, rootId];
    pinId ??= rootId;
    if (pinRoot !== canon || !sameId(pinId, rootId)) throw deny();
    let cur = root;
    let pid: Id | null = dirname(target) === root ? rootId : null;
    const parts = rel.split(sep);
    for (const [i, seg] of parts.entries()) {
      cur = join(cur, seg);
      const s = await (deps.confinementLstat ?? lstat)(cur).catch(noEnt);
      if (!s) break;
      if (s.isSymbolicLink()) throw deny();
      if (i === parts.length - 1) continue;
      if (!s.isDirectory() || !inside(canon, await realpath(cur))) throw deny();
      if (i === parts.length - 2) pid = await dirId(cur);
    }
    if (exp != null && !sameId(pid, exp)) throw deny();
    return pid;
  };
  const readConfinedUtf8: Fs['readConfinedUtf8'] = async (p) => {
    const file = resolve(p);
    const parent = await assertConfined(file);
    const fh = await open(file, RD).catch((e: unknown) => {
      if (hasC(e, 'ELOOP', 'EMLINK')) throw deny();
      return noEnt(e);
    });
    if (!fh) return null;
    try {
      const s = await fh.stat({ bigint: true });
      if (!s.isFile()) throw deny();
      if (s.size > BigInt(deps.maxReadBytes ?? AUTO_DELETE_MAX_READ_BYTES))
        throw err('failed_precondition', 'Auto-delete file too large.');
      const text = await fh.readFile({ encoding: 'utf8' });
      await assertConfined(file, parent);
      const a = await lstat(file, { bigint: true });
      if (a.isSymbolicLink() || !a.isFile() || !sameId(a, s)) throw deny();
      return text;
    } finally {
      await fh.close().catch(() => undefined);
    }
  };
  const writeAtomically: Fs['writeAtomically'] = async (p, t, e = {}) => {
    const file = resolve(p);
    assertAutoDeleteCallActive(e);
    await assertConfined(file);
    const dir = dirname(file);
    await mkdir(dir, { recursive: true });
    const parent = await assertConfined(file);
    if (!parent) throw deny();
    assertAutoDeleteCallActive(e);
    const temp = `${file}.${randomUUID()}.tmp`;
    let dirH: DirH | null = null;
    let stage: 0 | 1 | 2 = 0;
    try {
      const fl = directorySyncOpenFlags(deps.platform);
      dirH = await (deps.openDirectory ?? open)(dir, fl).catch((x: unknown) => {
        if (isUnsupportedDirectorySyncError(x)) return null;
        throw hasC(x, 'ELOOP', 'ENOTDIR') ? deny() : x;
      });
      if (dirH) {
        const ds = await dirH.stat({ bigint: true });
        if (!ds.isDirectory() || !sameId(ds, parent)) throw deny();
      }
      let fh: FH | null = await open(temp, STG, 0o600);
      stage = 1;
      try {
        await fh.writeFile(t, 'utf8');
        await fh.sync();
        const done = fh;
        fh = null;
        await done.close();
      } finally {
        await fh?.close().catch(() => undefined);
      }
      await assertConfined(file, parent);
      await renameReplacing(temp, file, {
        platform: deps.platform,
        sleep: deps.sleep,
        rename: async (from, to) => {
          assertAutoDeleteCallActive(e);
          await assertConfined(to, parent);
          assertAutoDeleteCallActive(e);
          e.markDispatched?.();
          await (deps.renameFile ?? rename)(from, to);
        },
      });
      stage = 2;
      if (dirH) {
        await dirH.sync().catch((x: unknown) => {
          if (!isUnsupportedDirectorySyncError(x)) throw x;
        });
        const h = dirH;
        dirH = null;
        await h.close();
      }
    } catch (x) {
      // The file is already installed: a failed directory sync or close leaves
      // its durability unknown, so report outcomeUnknown, not a raw fs error.
      if (stage === 2)
        throw new CanopyOperationError(
          {
            kind: 'unavailable',
            code: CANOPY_OUTCOME_UNKNOWN_CODE,
            message: 'Auto-delete write outcome unknown.',
            retry: { kind: 'never' },
          },
          x,
        );
      if (stage === 1)
        await assertConfined(temp, parent)
          .then(() => rm(temp, { force: true }))
          .catch(() => undefined);
      throw x;
    } finally {
      await dirH?.close().catch(() => undefined);
    }
  };
  return { assertConfined, readConfinedUtf8, writeAtomically };
}
export function planHandledMergeUpdate(
  inp: PlanHandledMergeUpdateInput,
): HandledMergeUpdatePlan {
  const max = inp.maxHandled ?? CAP;
  if (!Number.isInteger(max) || max < 1 || max > CAP)
    throw err('invalid_argument', 'Bad limit.');
  if (inp.addKeys.some((k) => !k.trim() || k.length > 2_048))
    throw err('invalid_argument', 'Invalid handled key.');
  const drop = new Set(inp.dropHandled);
  const prev = inp.current?.handled ?? [];
  const seen = new Set(prev.filter((k) => !drop.has(k)));
  const add = [...new Set(inp.addKeys)].filter((k) => !seen.has(k));
  if (!prev.some((k) => drop.has(k)) && !add.length)
    return { kind: 'noop', records: inp.current };
  const handled = [...seen, ...add];
  if (handled.length > max)
    throw err('failed_precondition', `Cap ${max}.`, E.handledMergeLimit);
  const ok = isAutoDeleteUtcIsoTimestamp;
  const since =
    inp.current?.since ??
    (ok(inp.fallbackSince)
      ? inp.fallbackSince
      : (inp.nowIso ?? new Date().toISOString()));
  if (!ok(since)) throw err('invalid_argument', 'Cutoff must be UTC ISO.');
  return { kind: 'write', records: { version: 1, since, handled } };
}
