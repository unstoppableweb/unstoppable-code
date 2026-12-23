import { addAbortListener } from 'node:events';
import { constants as fsC } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import type { ConfinedWindowResult } from '../../bounded-file-reader';
import * as tr from './transcript-root';

export const DEFAULT_TRANSCRIPT_MAX_BYTES = 16 * 1024 * 1024;
const CHUNK = 64 * 1024;
const { O_RDONLY, O_NOFOLLOW = 0, O_DIRECTORY = 0, O_NONBLOCK = 0 } = fsC;
export const POSIX_RELATIVE_DIR_OPEN_FLAGS =
  O_RDONLY | O_DIRECTORY | O_NONBLOCK | O_NOFOLLOW;
export const POSIX_LEAF_OPEN_FLAGS = O_RDONLY | O_NONBLOCK | O_NOFOLLOW;
export interface TranscriptFileStat extends tr.StatIdentitySnapshot {
  readonly nlink: bigint;
  readonly size: bigint;
  isFile(): boolean;
}
type RRes = Promise<{ bytesRead: number }>;
export interface TranscriptFileHandle {
  readonly fd: number;
  stat(o: { bigint: true }): Promise<TranscriptFileStat>;
  read(b: Buffer, o: number, l: number, p: number | null): RRes;
  close(): Promise<void>;
}
export interface Win32VerifiedTranscriptReadDirHandle
  extends tr.Win32VerifiedTranscriptDirHandle {
  readRelativeFile(s: Segs, m: number): Promise<ConfinedWindowResult>;
}
type WinH = Win32VerifiedTranscriptReadDirHandle;
type FH = TranscriptFileHandle;
type Plat = tr.TranscriptRootPlatform;
type PosixP = 'darwin' | 'linux';
type Pin = tr.PinnedTranscriptRoot;
type Cl = { close(): Promise<void> };
type Sig = AbortSignal | undefined;
type Segs = readonly string[];
type RP<T> = Promise<T | null>;
type P0 = Promise<void>;
type Late<T> = (v: T) => void;
type Track = <T>(f: () => Promise<T>) => RP<T>;
export interface TranscriptReadFs {
  readonly open?: (t: string, f: number) => Promise<FH>;
  readonly openAt?: (fd: number, n: string, f: number) => Promise<FH>;
  /**
   * fstatat(fd, name, AT_SYMLINK_NOFOLLOW): one name lookup in the directory
   * behind `fd` plus the stat of what that name denotes, without following a
   * final symlink. Required on Darwin; Linux defaults to an lstat through
   * `/proc/self/fd/<fd>/<name>`, which has the same semantics.
   */
  readonly statAt?: (fd: number, n: string) => Promise<TranscriptFileStat>;
  readonly openWin32Dir?: (t: string) => Promise<WinH>;
}
export interface ReadConfinedTranscriptOptions {
  readonly platform: Plat;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly fs?: TranscriptReadFs;
}
type Opts = ReadConfinedTranscriptOptions;
const DEF_FS: TranscriptReadFs = { open };
type StatAt = NonNullable<TranscriptReadFs['statAt']>;
const procStatAt: StatAt = (fd, n) =>
  lstat(`/proc/self/fd/${fd}/${n}`, { bigint: true });
const toNull = (): null => null;
const callP = <T>(f: () => Promise<T>): Promise<T> => Promise.resolve().then(f);
const closeQ = (h: Cl): P0 => callP(() => h.close()).catch(() => undefined);
const closeL = (h: Cl): void => void closeQ(h);
const isPlat = (p: unknown): p is Plat =>
  p === 'darwin' || p === 'linux' || p === 'win32';
/** Regular, non-link file with exactly one directory entry. */
const singleLinkFile = (s: TranscriptFileStat): boolean =>
  !s.isSymbolicLink() && s.isFile() && s.ino !== 0n && s.nlink === 1n;
const okLeaf = (s: TranscriptFileStat, m: number): boolean =>
  singleLinkFile(s) && s.size >= 0n && s.size <= BigInt(m);
export function raceAbort<T>(p: Promise<T>, s?: Sig, f?: Late<T>): RP<T> {
  if (!s) return p.catch(toNull);
  const late = (v: T): void =>
    void (f && callP(() => Promise.resolve(f(v))).catch(toNull));
  if (s.aborted) return (void p.then(late, toNull), Promise.resolve(null));
  let sub: ReturnType<typeof addAbortListener> | undefined;
  let done = false;
  return new Promise<T | null>((res) => {
    const fin = (v: T | null): void =>
      void (!done && ((done = true), sub?.[Symbol.dispose](), res(v)));
    sub = addAbortListener(s, () => fin(null));
    const ok = (v: T): void =>
      done || s.aborted ? (late(v), fin(null)) : fin(v);
    void p.then(ok, () => fin(null));
  });
}
export function releaseHandle(h: Cl, p: Promise<unknown> | null, s?: Sig): P0 {
  const cl = (): P0 => closeQ(h);
  const done = p ? p.then(cl, cl) : cl();
  if (!s || s.aborted) return s ? (void done, Promise.resolve()) : done;
  return raceAbort(done, s).then(() => undefined);
}
/**
 * Runs `run` with `hs` open. `track` races each operation against the abort
 * signal and remembers the in-flight one, so cleanup closes every handle only
 * after that operation settles (no fd reuse under a pending syscall) without
 * making the caller wait for it.
 */
async function withH<R>(hs: Cl[], s: Sig, run: (t: Track) => RP<R>): RP<R> {
  let pend: Promise<unknown> | null = null;
  let out: R | null = null;
  try {
    out = await run(async (fn) => {
      const v = s?.aborted ? null : await raceAbort((pend = callP(fn)), s);
      return v === null ? null : ((pend = null), s?.aborted ? null : v);
    });
  } finally {
    const p = pend;
    await Promise.all(hs.map((h) => releaseHandle(h, p, s)));
  }
  // An abort that lands while close() is still pending must not release a
  // result that was selected before cleanup started.
  return s?.aborted ? null : out;
}
function validSegs(p: Plat, rp: string, segs: Segs): boolean {
  if (typeof rp !== 'string' || !Array.isArray(segs) || !segs.length)
    return false;
  const w = p === 'win32';
  const bR = w
    ? rp.includes('/') || (rp.endsWith('\\') && !/^[A-Za-z]:\\$/.test(rp))
    : rp.length > 1 && rp.endsWith('/');
  if (bR || segs.some((s) => typeof s !== 'string' || /[/\\]/.test(s)))
    return false;
  const sep = w ? '\\' : '/';
  const pre = rp.endsWith(sep) ? rp : `${rp}${sep}`;
  const c = tr.rawSegmentsUnder(p, rp, `${pre}${segs.join(sep)}`);
  return !!c && c.length === segs.length && c.every((s, i) => s === segs[i]);
}
/**
 * The opened leaf plus every directory handle from the pinned root down to
 * the leaf's parent (`dirs[i]` is the directory that contains `segs[i]`).
 * They stay open so the caller can re-check each entry fd-relative.
 */
interface PosixChain {
  readonly dirs: readonly FH[];
  readonly leaf: FH;
}
async function openPosix(
  p: PosixP,
  r: Pin,
  segs: Segs,
  o: Opts,
): RP<PosixChain> {
  const { signal: sig, fs = DEF_FS } = o;
  const { open: op, openAt: oa } = fs;
  if (!op || (p === 'darwin' && !oa) || sig?.aborted) return null;
  // Linux ancestors above the root only anchor the next lookup.
  const parts = p === 'linux' ? r.realPath.split('/').filter(Boolean) : [];
  const f0 = p === 'darwin' ? r.realPath : '/';
  const fl0 = parts.length
    ? tr.LINUX_ANCESTOR_DIR_OPEN_FLAGS
    : tr.posixDirOpenFlags(p);
  const o0 = callP(() => op(f0, fl0));
  const d0 = await raceAbort(o0, sig, closeL);
  if (!d0) return null;
  let dir: FH = d0;
  const kept: FH[] = [];
  let pend: Promise<unknown> | null = null;
  const step = async (seg: string, fl: number): RP<FH> => {
    const fd = dir.fd;
    if (sig?.aborted || !Number.isInteger(fd) || fd < 0) return null;
    const fn = (): Promise<FH> =>
      oa ? oa(fd, seg, fl) : op(`/proc/self/fd/${fd}/${seg}`, fl);
    const nx = await raceAbort((pend = callP(fn)), sig, closeL);
    if (!nx) return null;
    pend = null;
    return sig?.aborted ? (closeL(nx), null) : nx;
  };
  let handedOff = false;
  try {
    // Drop each ancestor as we go; the root itself opens readable.
    for (const [i, s] of parts.entries()) {
      const isRoot = i + 1 === parts.length;
      const nx = await step(
        s,
        isRoot
          ? POSIX_RELATIVE_DIR_OPEN_FLAGS
          : tr.LINUX_ANCESTOR_DIR_OPEN_FLAGS,
      );
      if (!nx) return null;
      const prev = dir;
      dir = nx;
      await releaseHandle(prev, null, sig);
    }
    if (sig?.aborted) return null;
    const sp = callP(() => dir.stat({ bigint: true }));
    const rSt = await raceAbort((pend = sp), sig);
    if (!rSt) return null;
    pend = null;
    if (sig?.aborted || !tr.sameRootStat(r, rSt)) return null;
    // From the pinned root down, every directory handle is kept.
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      const leaf = i === segs.length - 1;
      const fl = leaf ? POSIX_LEAF_OPEN_FLAGS : POSIX_RELATIVE_DIR_OPEN_FLAGS;
      const nx = seg ? await step(seg, fl) : null;
      if (!nx) return null;
      kept.push(dir);
      if (leaf) {
        handedOff = true;
        return { dirs: kept, leaf: nx };
      }
      dir = nx;
    }
    return null;
  } finally {
    if (!handedOff) {
      const toClose = kept.includes(dir) ? kept : [...kept, dir];
      await Promise.all(toClose.map((h) => releaseHandle(h, pend, sig)));
    }
  }
}
/**
 * After the read, re-prove by name that the opened leaf is still confined.
 * `dirs[i]` must list `segs[i]` as the expected object: each kept directory
 * must still be the same non-link directory under its kept parent, and the
 * leaf entry must still be the same single-link regular file. Each check is
 * one fstatat-style lookup, so an unlinked in-root hard link or a directory
 * renamed out of the root fails here instead of returning bytes.
 *
 * The lookups are separate instants, not one snapshot. The leaf lookup is
 * bracketed by two complete top-down passes over the directory chain, so a
 * rename visible at any of those instants fails the read; only a rename
 * that is made and fully undone between two adjacent lookups stays
 * invisible (POSIX has no atomic multi-level lookup; openat2
 * RESOLVE_BENEATH would be the Linux upgrade path).
 */
async function chainStillNamed(
  track: Track,
  statAt: StatAt,
  dirs: readonly FH[],
  segs: Segs,
  leafSt: TranscriptFileStat,
): Promise<boolean> {
  const last = dirs.length - 1;
  const lookup = (i: number): RP<TranscriptFileStat> => {
    const d = dirs[i];
    const n = segs[i];
    return d && n ? track(() => statAt(d.fd, n)) : Promise.resolve(null);
  };
  // Identity of every kept directory below the root, read from its handle.
  const own: TranscriptFileStat[] = [];
  for (let i = 1; i <= last; i += 1) {
    const d = dirs[i];
    const st = d ? await track(() => d.stat({ bigint: true })) : null;
    if (!st) return false;
    own[i] = st;
  }
  const chainNamed = async (): Promise<boolean> => {
    for (let i = 1; i <= last; i += 1) {
      const entry = await lookup(i - 1);
      const id = own[i];
      if (!entry || !id || !entry.isDirectory() || entry.isSymbolicLink())
        return false;
      if (entry.dev !== id.dev || entry.ino !== id.ino) return false;
    }
    return true;
  };
  if (!(await chainNamed())) return false;
  const named = await lookup(last);
  if (!named || !singleLinkFile(named)) return false;
  if (named.dev !== leafSt.dev || named.ino !== leafSt.ino) return false;
  // A shrink seen by name is a truncation as well.
  if (named.size < leafSt.size) return false;
  return chainNamed();
}
async function readWin32(r: Pin, segs: Segs, m: number, o: Opts): RP<string> {
  const { signal: sig, fs = DEF_FS } = o;
  const ow = fs.openWin32Dir;
  if (!ow || !r.win32FileId || sig?.aborted) return null;
  const wh = await raceAbort(
    callP(() => ow(r.realPath)),
    sig,
    closeL,
  );
  if (!wh) return null;
  return withH([wh], sig, async (track) => {
    const { dev, ino, birthtimeNs, fileId: fid } = wh;
    // Normalize exactly as pinTranscriptRoot did (separators, trailing '\\').
    const rp = tr.normalizeTranscriptRootPath('win32', wh.realPath);
    const okW = typeof Reflect.get(wh, 'readRelativeFile') === 'function';
    if (!okW || typeof rp !== 'string' || typeof fid !== 'string' || !fid)
      return null;
    const b0 = { dev, ino, birthtimeNs, admittedPath: r.admittedPath };
    const pW = 'win32' as const;
    const cur: Pin = { ...b0, platform: pW, realPath: rp, win32FileId: fid };
    if (!tr.samePinnedTranscriptRoot(r, cur)) return null;
    const res = await track(() => wh.readRelativeFile(segs, m));
    if (!res || res.state !== 'present' || res.truncated) return null;
    const { bytes: b, fileSize: sz } = res;
    const okSz = Number.isSafeInteger(sz) && sz >= 0 && sz <= m;
    if (!(b instanceof Uint8Array) || !okSz || b.byteLength !== sz) return null;
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('utf8');
  });
}
export async function readConfinedTranscriptUtf8(
  root: Pin,
  segments: Segs,
  options: Opts,
): RP<string> {
  const { platform: p, signal: sig } = options;
  const max = options.maxBytes ?? DEFAULT_TRANSCRIPT_MAX_BYTES;
  const okM = Number.isSafeInteger(max) && max >= 0;
  if (sig?.aborted || !isPlat(p) || !root || root.platform !== p || !okM)
    return null;
  // Snapshot once: a caller-mutable array must not change between
  // validation and the asynchronous handle-relative opens.
  const segs: Segs | null = Array.isArray(segments)
    ? Object.freeze(Array.from(segments))
    : null;
  if (!segs || !validSegs(p, root.realPath, segs)) return null;
  if (p === 'win32') {
    const text = await readWin32(root, segs, max, options);
    return sig?.aborted ? null : text;
  }
  const statAt = options.fs?.statAt ?? (p === 'linux' ? procStatAt : null);
  if (!statAt) return null;
  const chain = await openPosix(p, root, segs, options);
  if (!chain) return null;
  const { dirs, leaf: h } = chain;
  const out = await withH([...dirs, h], sig, async (track) => {
    const st0 = await track(() => h.stat({ bigint: true }));
    if (!st0 || !okLeaf(st0, max)) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, max + 1));
    while (true) {
      const rem = max - total;
      const len = rem >= buf.length ? buf.length : rem + 1;
      const ch = await track(() => h.read(buf, 0, len, null));
      if (!ch) return null;
      const n = ch.bytesRead;
      if (!Number.isInteger(n) || n < 0 || n > len) return null;
      if (n === 0) break;
      if ((total += n) > max) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const st1 = await track(() => h.stat({ bigint: true }));
    const ok1 = !!st1 && okLeaf(st1, max) && st1.dev === st0.dev;
    if (!ok1 || st1.ino !== st0.ino || st1.size !== BigInt(total)) return null;
    // Append-only transcripts may grow mid-read; a shrink means truncation.
    if (st1.size < st0.size) return null;
    // nlink === 1 on the handle alone races an unlink-after-open of an
    // in-root hard link, and kept handles alone race a rename of a directory
    // out of the root. Re-prove membership by name before returning bytes.
    if (!(await chainStillNamed(track, statAt, dirs, segs, st1))) return null;
    return Buffer.concat(chunks, total).toString('utf8');
  });
  return sig?.aborted ? null : out;
}
