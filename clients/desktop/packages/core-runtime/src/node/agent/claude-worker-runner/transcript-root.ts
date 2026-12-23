import { addAbortListener } from 'node:events';
import { constants as fsC } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isClaudeWorkerAbsolutePath } from '../claude-worker-launch/env';
import type { ClaudeLaunchPlatform } from '../claude-worker-launch/types';

export type TranscriptRootPlatform = ClaudeLaunchPlatform;
export const O_NOFOLLOW_ANY_DARWIN = 0x20000000;
export const LINUX_STATX_BTIME = 0x00000800;
interface StatId {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}
export interface StatIdentitySnapshot extends StatId {
  readonly statxMask?: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}
export interface TranscriptDirHandle {
  readonly fd: number;
  stat(opts: { bigint: true }): Promise<StatIdentitySnapshot>;
  close(): Promise<void>;
}
export interface Win32VerifiedTranscriptDirHandle extends StatId {
  readonly realPath: string;
  readonly fileId: string;
  close(): Promise<void>;
}
type Plat = TranscriptRootPlatform;
type Stat = StatIdentitySnapshot;
type DirH = TranscriptDirHandle;
type WinH = Win32VerifiedTranscriptDirHandle;
export interface TranscriptRootFs {
  readonly realpath: (t: string) => Promise<string>;
  readonly lstat: (t: string) => Promise<Stat>;
  readonly openDir?: (t: string, f: number) => Promise<DirH>;
  readonly openWin32Dir?: (t: string) => Promise<WinH>;
}
export interface PinnedTranscriptRoot extends StatId {
  readonly realPath: string;
  readonly admittedPath: string;
  readonly win32FileId?: string;
  readonly birthtimeVerified?: boolean;
  readonly platform: Plat;
}
type Pin = PinnedTranscriptRoot;
export type TranscriptRootRefusalCode =
  | 'invalid_path'
  | 'not_directory'
  | 'reparse_or_link'
  | 'unverifiable_identity'
  | 'root_changed';
export class TranscriptRootError extends Error {
  readonly code: TranscriptRootRefusalCode;
  constructor(code: TranscriptRootRefusalCode, msg: string) {
    super(msg);
    this.name = 'TranscriptRootError';
    this.code = code;
  }
}
export interface TranscriptRootOptions {
  readonly platform: Plat;
  readonly fs?: TranscriptRootFs;
  readonly signal?: AbortSignal;
}
export interface ConfinedTranscriptTarget {
  readonly root: Pin;
  readonly segments: readonly string[];
  readonly matchedViaAlias: boolean;
}
const { O_RDONLY, O_NOFOLLOW = 0, O_DIRECTORY = 0, O_NONBLOCK = 0 } = fsC;
const BASE_DIR = O_RDONLY | O_DIRECTORY | O_NONBLOCK;
const O_PATH_LINUX = 0x200000;
/**
 * Linux walk ancestors only anchor the next lookup, so O_PATH suffices: it
 * needs search permission on the directory, not read permission.
 */
export const LINUX_ANCESTOR_DIR_OPEN_FLAGS =
  O_PATH_LINUX | O_DIRECTORY | O_NOFOLLOW;
const WIN32_DEV_NS = /^[\\/]{2}[?.](?:[\\/]|$)/;
const WIN32_RES =
  /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$) *(?:\.|$)/i;
const DEFAULT_FS: TranscriptRootFs = {
  realpath,
  lstat: (p) => lstat(p, { bigint: true }),
  openDir: open,
};
function fail(c: TranscriptRootRefusalCode, m: string = c): never {
  throw new TranscriptRootError(c, m);
}
const isPlat = (p: unknown): p is Plat =>
  p === 'darwin' || p === 'linux' || p === 'win32';
const mapErr = (e: unknown): never => {
  if (e instanceof TranscriptRootError) throw e;
  const c: unknown = e && typeof e === 'object' ? Reflect.get(e, 'code') : 0;
  return fail(c === 'ELOOP' ? 'reparse_or_link' : 'not_directory');
};
type PFn<T> = () => Promise<T>;
const tryP = <T, R>(fn: PFn<T>, onE: (e: unknown) => R): Promise<T | R> =>
  Promise.resolve().then(fn).catch(onE);
const toNull = (): null => null;
const closeQ = (h: { close(): Promise<void> }): Promise<void | null> =>
  tryP(() => h.close(), toNull);
/**
 * tryP runs its operation one microtask after the caller's own abort check,
 * so the check is repeated in the same turn as the file-system call.
 */
const live =
  <T>(sig: AbortSignal | undefined, fn: PFn<T>): PFn<T> =>
  () =>
    sig?.aborted ? fail('not_directory') : fn();
/** Runs `run` with `h` open; an abort up to the end of close() refuses. */
async function withOpen<T>(
  h: { close(): Promise<void> },
  sig: AbortSignal | undefined,
  run: () => T | Promise<T>,
): Promise<T> {
  let out: T;
  try {
    if (sig?.aborted) fail('not_directory');
    out = await run();
  } finally {
    await closeQ(h);
  }
  if (sig?.aborted) fail('not_directory');
  return out;
}
const sameP = (p: Plat, a: string, b: string): boolean =>
  p === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const okPosix = (s: string): boolean =>
  s.length > 0 && !/^\.\.?$|\\/.test(s) && !s.includes('\0');
const okWin = (s: string): boolean => {
  if (!okPosix(s) || s.length > 255 || /[<>:"|?*]|[. ]$/.test(s)) return false;
  return !WIN32_RES.test(s) && ![...s].some((c) => c.charCodeAt(0) < 32);
};
const okB = (m: unknown): boolean =>
  typeof m === 'number' && m >>> 0 === m && (m & LINUX_STATX_BTIME) !== 0;
const okPosixId = (p: 'darwin' | 'linux', s: Stat): boolean =>
  s.ino !== 0n && s.birthtimeNs > 0n && (p !== 'linux' || okB(s.statxMask));
const okPin = (p: Pin): boolean => {
  const b = p.birthtimeVerified;
  const ok = p.win32FileId === undefined && p.ino !== 0n && p.birthtimeNs > 0n;
  return ok && (p.platform === 'linux' ? b === true : b !== false);
};
const sameId = (a: StatId, b: StatId): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const trimSep = (s: string, sep: string): string =>
  s.endsWith(sep) ? s.slice(0, -1) : s;
/** XNU returns EINVAL if O_NOFOLLOW is combined with O_NOFOLLOW_ANY. */
export const posixDirOpenFlags = (p: 'darwin' | 'linux'): number =>
  BASE_DIR | (p === 'darwin' ? O_NOFOLLOW_ANY_DARWIN : O_NOFOLLOW);
function normRoot(p: Plat, raw: string): string | null {
  if (!isPlat(p) || typeof raw !== 'string') return null;
  if (!isClaudeWorkerAbsolutePath(p, raw)) return null;
  if (p !== 'win32') {
    const t = raw === '/' ? '/' : trimSep(raw, '/');
    return t === '/' || t.slice(1).split('/').every(okPosix) ? t : null;
  }
  if (WIN32_DEV_NS.test(raw)) return null;
  const s = raw.replace(/\//g, '\\');
  if (/^[A-Za-z]:\\/.test(s)) {
    const t = s.length === 3 ? s : trimSep(s, '\\');
    return s.length === 3 || t.slice(3).split('\\').every(okWin) ? t : null;
  }
  const u = /^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/.exec(s);
  if (!u?.[1] || !u[2] || !okWin(u[1]) || !okWin(u[2])) return null;
  const r = u[3] ? trimSep(u[3], '\\') : '';
  if (r && !r.split('\\').every(okWin)) return null;
  return `\\\\${u[1]}\\${u[2]}${r ? `\\${r}` : ''}`;
}
/** The root-path normalization pinTranscriptRoot applies (null = refused). */
export const normalizeTranscriptRootPath = normRoot;
export const sameRootStat = (p: Pin, st: Stat): boolean =>
  st.isDirectory() && !st.isSymbolicLink() && sameId(p, st)
    ? p.platform === 'win32' || (okPin(p) && okPosixId(p.platform, st))
    : false;
export function samePinnedTranscriptRoot(a: Pin, b: Pin): boolean {
  if (a.platform !== b.platform || !sameP(a.platform, a.realPath, b.realPath))
    return false;
  if (a.platform === 'win32')
    return !!a.win32FileId && a.win32FileId === b.win32FileId && sameId(a, b);
  return okPin(a) && okPin(b) && sameId(a, b);
}
async function openPosixDir(
  rp: string,
  p: 'darwin' | 'linux',
  od: (t: string, f: number) => Promise<DirH>,
  sig?: AbortSignal,
): Promise<DirH> {
  const leaf = posixDirOpenFlags(p);
  const openAt = (t: string, isLeaf: boolean): Promise<DirH> => {
    const f = isLeaf ? leaf : LINUX_ANCESTOR_DIR_OPEN_FLAGS;
    return tryP(
      live(sig, () => od(t, f)),
      mapErr,
    );
  };
  const parts = p === 'linux' ? rp.split('/').filter(Boolean) : [];
  let cur = await openAt(p === 'linux' ? '/' : rp, !parts.length);
  try {
    for (const [i, part] of parts.entries()) {
      if (!okPosix(part) || !Number.isInteger(cur.fd) || cur.fd < 0)
        fail('unverifiable_identity');
      const t = `/proc/self/fd/${cur.fd}/${part}`;
      const prev = cur;
      cur = await openAt(t, i + 1 === parts.length);
      await closeQ(prev);
    }
    if (sig?.aborted) fail('not_directory');
    return cur;
  } catch (e) {
    await closeQ(cur);
    throw e;
  }
}
export async function pinTranscriptRoot(
  rootPath: string,
  options: TranscriptRootOptions,
): Promise<Pin> {
  const { platform, fs: fsOps = DEFAULT_FS, signal: sig } = options;
  const admittedPath = normRoot(platform, rootPath);
  if (!admittedPath) fail('invalid_path');
  if (sig?.aborted) fail('not_directory');
  if (platform === 'win32') {
    const ow = fsOps.openWin32Dir;
    if (!ow) fail('unverifiable_identity');
    const wh = await tryP(
      live(sig, () => ow(admittedPath)),
      mapErr,
    );
    return withOpen(wh, sig, () => {
      const realPath = normRoot('win32', wh.realPath);
      if (!realPath || typeof wh.fileId !== 'string' || !wh.fileId)
        fail('unverifiable_identity');
      const id = { dev: wh.dev, ino: wh.ino, birthtimeNs: wh.birthtimeNs };
      const win32FileId = wh.fileId;
      return { admittedPath, realPath, ...id, win32FileId, platform };
    });
  }
  const od = fsOps.openDir;
  if (!od) fail('unverifiable_identity');
  const tryLive = <T>(fn: PFn<T>): Promise<T | null> =>
    tryP(live(sig, fn), toNull);
  const raw = await tryLive(() => fsOps.realpath(admittedPath));
  const realPath = raw ? normRoot(platform, raw) : null;
  if (!realPath) fail('not_directory');
  const h = await openPosixDir(realPath, platform, od, sig);
  return withOpen(h, sig, async () => {
    const st = await tryP(
      live(sig, () => h.stat({ bigint: true })),
      mapErr,
    );
    if (!st.isDirectory()) fail('not_directory');
    if (!okPosixId(platform, st)) fail('unverifiable_identity');
    const isAlias = admittedPath !== realPath;
    const statAlias = async (): Promise<Stat | null> => {
      const ah = await tryLive(() => od(admittedPath, BASE_DIR));
      if (!ah) return null;
      return withOpen(ah, sig, () =>
        tryLive(() => ah.stat({ bigint: true })),
      ).catch(toNull);
    };
    const [chk, r1, r2, aSt] = await Promise.all([
      tryLive(() => fsOps.lstat(realPath)),
      tryLive(() => fsOps.realpath(realPath)),
      isAlias ? tryLive(() => fsOps.realpath(admittedPath)) : realPath,
      isAlias ? statAlias() : st,
    ]);
    if (sig?.aborted) fail('not_directory');
    const id = { dev: st.dev, ino: st.ino, birthtimeNs: st.birthtimeNs };
    const bv = platform === 'linux' ? { birthtimeVerified: true } : {};
    const pinned = { admittedPath, realPath, ...id, ...bv, platform };
    if ([r1, r2].some((v) => !v || normRoot(platform, v) !== realPath))
      fail('root_changed');
    for (const v of [chk, aSt]) {
      if (!v) fail('root_changed');
      if (sameRootStat(pinned, v)) continue;
      const sd = v.isDirectory() && !v.isSymbolicLink() && v.dev === st.dev;
      const u = sd && v.ino === st.ino && !okPosixId(platform, v);
      fail(u ? 'unverifiable_identity' : 'root_changed');
    }
    return pinned;
  });
}
export async function verifyPinnedTranscriptRoot(
  pinned: Pin,
  candidatePath: string,
  options: Omit<TranscriptRootOptions, 'platform'> = {},
): Promise<boolean> {
  const { signal: sig } = options;
  if (sig?.aborted || !isPlat(pinned.platform)) return false;
  if (pinned.platform !== 'win32' && !okPin(pinned)) return false;
  const o = { ...options, platform: pinned.platform };
  const p = pinTranscriptRoot(candidatePath, o).catch(toNull);
  let sub: ReturnType<typeof addAbortListener> | undefined;
  const ab = sig
    ? new Promise<null>(
        (r) => void (sub = addAbortListener(sig, () => r(null))),
      )
    : null;
  const race = ab ? Promise.race([p, ab]) : p;
  const cur = await race.finally(() => sub?.[Symbol.dispose]());
  return !sig?.aborted && !!cur && samePinnedTranscriptRoot(pinned, cur);
}
type Pair = readonly [string, readonly string[]];
function matchUnder(p: Plat, r: string, c: string): Pair | null {
  const root = normRoot(p, r);
  const win = p === 'win32';
  if (!root || typeof c !== 'string' || !isClaudeWorkerAbsolutePath(p, c))
    return null;
  if (win && WIN32_DEV_NS.test(c)) return null;
  const sep = win ? '\\' : '/';
  const rP = trimSep(root, sep).split(sep);
  const cP = (win ? c.replace(/\//g, '\\') : c).split(sep);
  if (cP.length <= rP.length || !rP.every((s, i) => sameP(p, cP[i] ?? '', s)))
    return null;
  const tail = cP.slice(rP.length);
  if (!tail.every(win ? okWin : okPosix)) return null;
  const pfx =
    rP.length === 1 ? `${cP[0] ?? ''}${sep}` : cP.slice(0, rP.length).join(sep);
  return [pfx, tail] as const;
}
type Segs = readonly string[] | null;
export const rawSegmentsUnder = (p: Plat, r: string, c: string): Segs =>
  matchUnder(p, r, c)?.[1] ?? null;
export async function resolveConfinedTranscriptTarget(
  candidatePath: string,
  allowedRoots: readonly Pin[],
  options: TranscriptRootOptions,
): Promise<ConfinedTranscriptTarget | null> {
  const { platform: p, signal } = options;
  if (signal?.aborted || !isPlat(p)) return null;
  for (const root of allowedRoots) {
    if (signal?.aborted) return null;
    if (root.platform !== p) continue;
    const { admittedPath: ap, realPath: rp } = root;
    const aM = ap !== rp ? matchUnder(p, ap, candidatePath) : null;
    const m = aM ?? matchUnder(p, rp, candidatePath);
    if (m && (await verifyPinnedTranscriptRoot(root, m[0], options)))
      return signal?.aborted
        ? null
        : { root, segments: m[1], matchedViaAlias: Boolean(aM) };
  }
  return null;
}
