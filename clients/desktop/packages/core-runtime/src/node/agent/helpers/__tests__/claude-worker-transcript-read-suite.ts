import { constants as fsC } from 'node:fs';
import * as fsP from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfinedWindowResult } from '../../../bounded-file-reader';
import * as trR from '../../claude-worker-runner/transcript-read';
import * as tr from '../../claude-worker-runner/transcript-root';

const HOST = process.platform === 'darwin' ? 'darwin' : 'linux';
const [BT, WB] = [tr.LINUX_STATX_BTIME, Buffer.from('win-ok')];
type FS = trR.TranscriptFileStat;
type FH = trR.TranscriptFileHandle;
type RFs = trR.TranscriptReadFs;
type WinH = trR.Win32VerifiedTranscriptReadDirHandle;
type Opt = trR.ReadConfinedTranscriptOptions;
type Pin = tr.PinnedTranscriptRoot;
type Sig = AbortSignal | undefined;
type P0 = Promise<void>;
type WR = Promise<ConfinedWindowResult>;
type Ab = (s: AbortSignal, g: P0) => Promise<string | null>;
const ok = <T>(v: T): Promise<T> => Promise.resolve(v);
const [T, F] = [(): boolean => true, (): boolean => false];
const tag = <S extends tr.StatIdentitySnapshot>(s: S): S =>
  Object.assign(s, s.birthtimeNs > 0n ? { statxMask: BT } : {});
const openL = async (p: string, f: number): Promise<FH> => {
  const h = await fsP.open(p, f);
  const stat: FH['stat'] = (q) => h.stat(q).then(tag);
  return { fd: h.fd, stat, read: h.read.bind(h), close: () => h.close() };
};
const lsL: tr.TranscriptRootFs['lstat'] = (p) =>
  fsP.lstat(p, { bigint: true }).then(tag);
const lR = { realpath: fsP.realpath, lstat: lsL, openDir: openL };
const hO: tr.TranscriptRootOptions =
  HOST === 'linux' ? { platform: HOST, fs: lR } : { platform: HOST };
const ID = { dev: 1n, ino: 42n, birthtimeNs: 1000n };
const st = (d: boolean, o: Partial<FS> = {}): FS => {
  const a = { ...ID, nlink: 1n, size: 0n, isSymbolicLink: F };
  const b = { ino: d ? 42n : 99n, isDirectory: d ? T : F, isFile: d ? F : T };
  return { ...a, ...b, ...o };
};
const zR = (): Promise<{ bytesRead: number }> => ok({ bytesRead: 0 });
const mkH = (fd: number, s: FS, read: FH['read'] = zR, c?: () => void): FH => {
  const close = (): P0 => (c?.(), ok(undefined));
  return { fd, stat: (): Promise<FS> => ok(s), read, close };
};
const mkF = (t: string, sz?: bigint): FH => {
  const b = Buffer.from(t);
  let sent = false;
  const rd: FH['read'] = (u, i) =>
    sent ? zR() : ((sent = true), ok({ bytesRead: b.copy(u, i) }));
  return mkH(21, st(false, { size: sz ?? BigInt(b.length) }), rd);
};
const mkP = (p: Pin['platform'], r: string, x = {}): Pin =>
  Object.assign({ ...ID, platform: p, admittedPath: r, realPath: r }, x);
const dO = (fs: RFs, s?: Sig): Opt => ({ platform: 'darwin', fs, signal: s });
const eq = (a: unknown, b: unknown): void => expect(a).toEqual(b);
const ab = async (fn: Ab, c: () => number, e: [number, number]): P0 => {
  let rel = (): void => undefined;
  const g = new Promise<void>((r) => void (rel = r));
  const ac = new AbortController();
  ac.signal.addEventListener('abort', (ev) => ev.stopImmediatePropagation());
  const t = new Promise((r) => setTimeout(() => r('stalled'), 40));
  const p = fn(ac.signal, g);
  setTimeout(() => ac.abort(), 5);
  eq([await Promise.race([p, t]), c()], [null, e[0]]);
  rel();
  await g.then(() => new Promise((r) => setTimeout(r, 5)));
  eq(c(), e[1]);
};
export function registerClaudeWorkerTranscriptReadSuite(): void {
  const { readConfinedTranscriptUtf8: rd } = trR;
  const [S, S1] = [['p', 's.jsonl'], ['s.jsonl']];
  describe('Claude worker confined transcript reader', () => {
    it('walks Linux search-only ancestors and opens the root readable', async () => {
      const seen: Array<[string, number]> = [];
      const wFs: RFs = {
        open: (t, f) => (seen.push([t, f]), ok(mkH(10, st(true)))),
      };
      const pin = mkP('linux', '/a/b', { birthtimeVerified: true });
      await rd(pin, ['s.jsonl'], { platform: 'linux', fs: wFs });
      const [anc, dirF] = [
        tr.LINUX_ANCESTOR_DIR_OPEN_FLAGS,
        trR.POSIX_RELATIVE_DIR_OPEN_FLAGS,
      ];
      eq(seen.slice(0, 3), [
        ['/', anc],
        ['/proc/self/fd/10/a', anc],
        ['/proc/self/fd/10/b', dirF],
      ]);
      seen.length = 0;
      const slash = mkP('linux', '/', { birthtimeVerified: true });
      await rd(slash, ['s.jsonl'], { platform: 'linux', fs: wFs });
      eq(seen[0], ['/', tr.posixDirOpenFlags('linux')]);
      if (HOST !== 'linux') return;
      const base = await fsP.mkdtemp(join(tmpdir(), 'tr-opath-'));
      const anc0 = join(base, 'anc');
      const root = join(anc0, 'root');
      const file = join(root, 'p', 's.jsonl');
      await fsP.mkdir(join(root, 'p'), { recursive: true });
      await fsP.writeFile(file, 'ok');
      await fsP.chmod(anc0, 0o111);
      try {
        const pR = await tr.pinTranscriptRoot(root, hO);
        const tgt = await tr.resolveConfinedTranscriptTarget(file, [pR], hO);
        if (!tgt) throw new Error('missing');
        const o: Opt = { platform: 'linux', fs: { open: openL } };
        eq(await rd(tgt.root, tgt.segments, o), 'ok');
      } finally {
        await fsP.chmod(anc0, 0o700);
        await fsP.rm(base, { recursive: true, force: true });
      }
    });
    it('enforces handle-anchored reads on Linux/Darwin/Win32/abort', async () => {
      const [aD, nf] = [tr.O_NOFOLLOW_ANY_DARWIN, fsC.O_NOFOLLOW || 0];
      const [dF, lF] = [fsC.O_DIRECTORY || 0, trR.POSIX_LEAF_OPEN_FLAGS];
      const rF = trR.POSIX_RELATIVE_DIR_OPEN_FLAGS;
      eq([rF & (aD | nf | dF), lF & (aD | nf | dF)], [nf | dF, nf]);
      const dir = await fsP.mkdtemp(join(tmpdir(), 'tr-'));
      try {
        const [r0, o0, al] = [join(dir, 'r'), join(dir, 'o'), join(dir, 'a')];
        const [p0, sec] = [join(r0, 'p'), join(o0, 's.jsonl')];
        await fsP.mkdir(p0, { recursive: true }).then(() => fsP.mkdir(o0));
        await fsP.symlink(r0, al).then(() => fsP.writeFile(sec, 's'));
        await fsP.writeFile(join(p0, 'a.jsonl'), 'ok');
        await fsP.symlink(sec, join(p0, 'lnk.jsonl'));
        await fsP.symlink(o0, join(p0, 'sub'));
        await fsP.link(sec, join(p0, 'hl.jsonl'));
        const pR = await tr.pinTranscriptRoot(al, hO);
        const aP = join(al, 'p', 'a.jsonl');
        const tgt = await tr.resolveConfinedTranscriptTarget(aP, [pR], hO);
        if (!tgt) throw new Error('missing');
        const { root: r, segments: sg } = tgt;
        if (HOST === 'linux') {
          const o: Opt = { platform: 'linux', fs: { open: openL } };
          eq(await rd(r, sg, { platform: 'linux' }), null);
          eq(await rd(r, sg, o), 'ok');
          for (const k of ['p/lnk.jsonl', 'p/sub/s.jsonl', 'p/hl.jsonl'])
            eq(await rd(r, k.split('/'), o), null);
          eq(await rd(r, sg, { ...o, maxBytes: 1 }), null);
          // Races injected once, right after the first leaf open, against
          // the real kernel; statAt is the /proc/self/fd lookup the default
          // uses, recorded so a case can prove the by-name check ran.
          const looked: string[] = [];
          const procStatAt: RFs['statAt'] = (fd, n) => (
            looked.push(n),
            fsP.lstat(`/proc/self/fd/${fd}/${n}`, { bigint: true })
          );
          const racing = (after: () => Promise<void>): Opt => {
            let fired = false;
            const open: RFs['open'] = async (t, f) => {
              const h = await openL(t, f);
              if (t.endsWith('.jsonl') && !fired) {
                fired = true;
                await after();
              }
              return h;
            };
            return { platform: 'linux', fs: { open, statAt: procStatAt } };
          };
          // In-root hard link unlinked after open: a fresh inode whose
          // other name is outside the root, so after the unlink the handle
          // reports nlink === 1 and only the by-name lookup can catch it.
          const sec2 = join(o0, 'sec2.jsonl');
          const hl2 = join(p0, 'hl2.jsonl');
          await fsP.writeFile(sec2, 'secret');
          await fsP.link(sec2, hl2);
          looked.length = 0;
          eq(
            await rd(
              r,
              ['p', 'hl2.jsonl'],
              racing(() => fsP.unlink(hl2)),
            ),
            null,
          );
          expect(looked).toContain('hl2.jsonl');
          // Intermediate directory renamed out of the root after the walk.
          const moved = join(o0, 'moved');
          eq(
            await rd(
              r,
              sg,
              racing(() => fsP.rename(p0, moved)),
            ),
            null,
          );
          await fsP.rename(moved, p0);
          eq(
            await rd(
              r,
              sg,
              racing(() => Promise.resolve()),
            ),
            'ok',
          );
          await fsP.rm(r0, { recursive: true });
          await fsP.mkdir(p0, { recursive: true });
          await fsP.writeFile(join(p0, 'a.jsonl'), 'swapped');
          eq(await rd(r, sg, o), null);
        } else {
          // Emulates openat/fstatat by resolving each fd to the path it was
          // opened at; the darwin-native binding is wired by the caller.
          const at = new Map<number, string>();
          const under = (fd: number, n: string): string =>
            join(at.get(fd) ?? '/nonexistent', n);
          const opn = async (p: string, f: number): Promise<FH> => {
            const h = await fsP.open(p, f);
            at.set(h.fd, p);
            return h;
          };
          const calls: string[] = [];
          const dFs: RFs = {
            open: opn,
            openAt: (fd, n, f) => (
              calls.push(`open:${n}`),
              opn(under(fd, n), f)
            ),
            statAt: (fd, n) => (
              calls.push(`stat:${n}`),
              fsP.lstat(under(fd, n), { bigint: true })
            ),
          };
          const d0 = await rd(r, sg, { platform: 'darwin' });
          const d1 = await rd(r, sg, { platform: 'darwin', fs: dFs });
          eq([d0, d1], [null, 'ok']);
          eq(calls, [
            'open:p',
            'open:a.jsonl',
            'stat:p',
            'stat:a.jsonl',
            'stat:p',
          ]);
          for (const k of ['p/lnk.jsonl', 'p/sub/s.jsonl', 'p/hl.jsonl'])
            eq(
              await rd(r, k.split('/'), { platform: 'darwin', fs: dFs }),
              null,
            );
        }
      } finally {
        await fsP.rm(dir, { recursive: true, force: true });
      }
      let [dOp, rC, cC, wR, wC, abC, dCl, lCl] = [0, 0, 0, 0, 0, 0, 0, 0];
      const dP = mkP('darwin', '/r', { admittedPath: '/a' });
      const lP = mkP('linux', '/r', { birthtimeVerified: true });
      const wP = mkP('win32', 'C:\\r', { ino: 0n, win32FileId: 'a' });
      const oa: string[] = [];
      const opD: RFs['open'] = (t) =>
        ok(((dOp += 1), t === '/r' ? mkH(7, st(true)) : mkF('bad')));
      const opA: RFs['openAt'] = (fd, s, f) => {
        oa.push(`${fd}:${s}:${f}`);
        return ok(s === 'p' ? mkH(8, st(true)) : mkF('ok'));
      };
      const stA: RFs['statAt'] = (_fd, s) =>
        ok(s === 'p' ? st(true) : st(false, { size: 2n }));
      const dAt: RFs = { open: opD, openAt: opA, statAt: stA };
      eq([await rd(dP, S, dO({ open: opD })), dOp], [null, 0]);
      eq([await rd(dP, S, dO(dAt)), dOp], ['ok', 1]);
      eq(oa, [`7:p:${rF}`, `8:s.jsonl:${lF}`]);
      // Darwin has no default statAt: fail closed before opening anything.
      const noStat: RFs = { open: opD, openAt: opA };
      eq([await rd(dP, S, dO(noStat)), dOp], [null, 1]);
      eq(await rd(dP, ['..', 's.jsonl'], dO(dAt)), null);
      const bR: FH['read'] = () => ((rC += 1), zR());
      const bH = (s: FS): FH => mkH(30, s, bR, () => (cC += 1));
      const lSt = st(true, { statxMask: BT });
      const lo = (lf: FH, maxBytes?: number, signal?: Sig): Opt => {
        const open: RFs['open'] = (t) =>
          ok(t.endsWith('.jsonl') ? lf : mkH(9, lSt));
        return { platform: 'linux', maxBytes, signal, fs: { open } };
      };
      eq(await rd(lP, S1, lo(bH(st(false, { isFile: F })))), null);
      eq(await rd(lP, S1, lo(bH(st(false, { nlink: 2n })))), null);
      eq([rC, cC], [0, 2]);
      eq(await rd({ ...lP, birthtimeVerified: false }, S1, lo(mkF('x'))), null);
      eq(await rd(lP, S1, lo(mkF('abc', 2n), 2)), null);
      eq(await rd(wP, S, { platform: 'win32', fs: {} }), null);
      let wId = 'b';
      const W0 = { ...ID, ino: 0n, realPath: 'C:\\r' };
      const wm = { state: 'present' as const, revision: '1', fileSize: 6 };
      const wo = (trc = false, h?: P0, s?: Sig): Opt => {
        const res: ConfinedWindowResult = { ...wm, bytes: WB, truncated: trc };
        const rr = (): WR => ((wR += 1), h ? h.then(() => res) : ok(res));
        const cl = (): P0 => ((wC += 1), ok(undefined));
        const wh = { ...W0, fileId: wId, readRelativeFile: rr, close: cl };
        const openWin32Dir: RFs['openWin32Dir'] = () => ok(wh);
        return { platform: 'win32', signal: s, fs: { openWin32Dir } };
      };
      eq([await rd(wP, S, wo()), wR, wC], [null, 0, 1]);
      wId = 'a';
      eq([await rd(wP, S, wo()), await rd(wP, S, wo(true))], ['win-ok', null]);
      eq(await rd(wP, ['p', 'NUL.jsonl'], wo()), null);
      const a1: Ab = (s, g) => {
        const rd1: FH['read'] = () => g.then(zR);
        const h = mkH(31, st(false), rd1, () => (abC += 1));
        return rd(lP, S1, lo(h, undefined, s));
      };
      const a2: Ab = (s, g) => {
        const dH = mkH(15, st(true), zR, () => (dCl += 1));
        const lH = mkH(16, st(true), zR, () => (lCl += 1));
        const fs: RFs = {
          open: () => ok(dH),
          openAt: () => g.then(() => lH),
          statAt: stA,
        };
        return rd(dP, S, dO(fs, s));
      };
      await ab(a1, () => abC, [0, 1]);
      await ab(a2, () => dCl * 10 + lCl, [0, 11]);
      const w0 = wC;
      const a3: Ab = (s, g) => rd(wP, S, wo(false, g, s));
      await ab(a3, () => wC - w0, [0, 1]);
    });

    // FU-SC1P2V2-1..5 (Codex Run 1 6/6 at 4ddfb0780ac1) and the Run 2
    // follow-ups (by-name re-check, kept directory chain).
    describe('closer fixes', () => {
      const linuxPin = mkP('linux', '/r', { birthtimeVerified: true });
      const darwinPin = mkP('darwin', '/r', { admittedPath: '/a' });
      const winPin = mkP('win32', 'C:\\r', { ino: 0n, win32FileId: 'a' });
      const rootDirStat = st(true, { statxMask: BT });
      const leafStat = (o: Partial<FS> = {}): FS => st(false, o);
      const named2 = (): Promise<FS> => ok(leafStat({ size: 2n }));
      const enoent = <T>(): Promise<T> =>
        Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));

      /** Leaf handle that serves `text` once and reports `stats` in order. */
      const leafHandle = (text: string, stats: FS[], close?: () => P0): FH => {
        const bytes = Buffer.from(text);
        let sent = false;
        let statCalls = 0;
        return {
          fd: 21,
          stat: () => ok(stats[Math.min(statCalls++, stats.length - 1)]),
          read: (b, o) =>
            sent ? zR() : ((sent = true), ok({ bytesRead: bytes.copy(b, o) })),
          close: close ?? (() => ok(undefined)),
        };
      };

      /**
       * Linux fs mock: `/` and `/proc/self/fd/<n>/r` open the pinned root
       * (fd 9); a `.jsonl` open returns `leaf`; `statAt` answers by name.
       */
      const linuxFs = (
        leaf: () => Promise<FH>,
        statAt: RFs['statAt'] = named2,
        log: string[] = [],
      ): RFs => ({
        open: (t) => (
          log.push(t),
          t.endsWith('.jsonl') ? leaf() : ok(mkH(9, rootDirStat))
        ),
        statAt: (fd, n) => (log.push(`statAt:${fd}:${n}`), statAt(fd, n)),
      });
      const okLeaf = (): Promise<FH> =>
        ok(leafHandle('ok', [leafStat({ size: 2n })]));
      const winHandle = (
        realPath: string,
        o: { close?: () => P0; reads?: () => void } = {},
      ): WinH => ({
        ...ID,
        ino: 0n,
        realPath,
        fileId: 'a',
        readRelativeFile: (): WR => {
          o.reads?.();
          return ok({
            state: 'present',
            revision: '1',
            fileSize: 6,
            bytes: WB,
            truncated: false,
          });
        },
        close: o.close ?? ((): P0 => ok(undefined)),
      });

      it('-1 returns null when aborted while the final close() is pending', async () => {
        const ac = new AbortController();
        let release = (): void => undefined;
        const gate = new Promise<void>((r) => void (release = r));
        const abortingClose = (): P0 => (ac.abort(), gate);
        const lf = leafHandle('ok', [leafStat({ size: 2n })], abortingClose);
        const lin: Opt = {
          platform: 'linux',
          signal: ac.signal,
          fs: linuxFs(() => ok(lf)),
        };
        expect(await rd(linuxPin, S1, lin)).toBeNull();
        release();

        const ac2 = new AbortController();
        const never = (): P0 => (
          ac2.abort(),
          new Promise<void>(() => undefined)
        );
        const win: Opt = {
          platform: 'win32',
          signal: ac2.signal,
          fs: { openWin32Dir: () => ok(winHandle('C:\\r', { close: never })) },
        };
        expect(await rd(winPin, S, win)).toBeNull();
      });

      it('-2 re-proves the leaf entry by one fd-relative name lookup on the kept parent', async () => {
        const log: string[] = [];
        const fs = linuxFs(okLeaf, named2, log);
        expect(await rd(linuxPin, S1, { platform: 'linux', fs })).toBe('ok');
        // Opened once; the re-check is a by-name stat on the parent fd, so
        // there is no open-then-stat gap for an unlink to slip into.
        expect(log.filter((t) => t.includes('.jsonl'))).toEqual([
          '/proc/self/fd/9/s.jsonl',
          'statAt:9:s.jsonl',
        ]);
        const rejects: Array<RFs['statAt']> = [
          enoent, // in-root link unlinked: only an outside name remains
          () => ok(leafStat({ size: 2n, ino: 77n })), // entry now names another inode
          () => ok(leafStat({ size: 2n, nlink: 2n })), // re-linked
          () => ok(leafStat({ size: 2n, isFile: F })),
          () => ok(leafStat({ size: 2n, isSymbolicLink: T })),
          () => ok(leafStat({ size: 1n })), // truncated after the handle stat
        ];
        for (const statAt of rejects) {
          const bad = linuxFs(okLeaf, statAt);
          expect(
            await rd(linuxPin, S1, { platform: 'linux', fs: bad }),
          ).toBeNull();
        }
        // Growth seen by name after the read is fine (append-only).
        const grown = linuxFs(okLeaf, () => ok(leafStat({ size: 9n })));
        expect(await rd(linuxPin, S1, { platform: 'linux', fs: grown })).toBe(
          'ok',
        );
      });

      it('-2b keeps the directory chain and brackets the leaf lookup with two chain passes', async () => {
        const calls: string[] = [];
        const pDir = st(true, { ino: 50n });
        const dFs = (pEntry: () => Promise<FS>): RFs => ({
          open: () => ok(mkH(7, st(true))),
          openAt: (fd, n) => (
            calls.push(`open:${fd}:${n}`),
            ok(
              n === 'p'
                ? mkH(8, pDir)
                : leafHandle('ok', [leafStat({ size: 2n })]),
            )
          ),
          statAt: (fd, n) => (
            calls.push(`stat:${fd}:${n}`),
            n === 'p' ? pEntry() : named2()
          ),
        });
        expect(await rd(darwinPin, S, dO(dFs(() => ok(pDir))))).toBe('ok');
        expect(calls).toEqual([
          'open:7:p',
          'open:8:s.jsonl',
          'stat:7:p',
          'stat:8:s.jsonl',
          'stat:7:p',
        ]);
        // `p` moved away only around the leaf lookup: the second pass sees it.
        let pLooks = 0;
        const movedLate = (): Promise<FS> =>
          (pLooks += 1) === 1 ? ok(pDir) : ok(st(true, { ino: 51n }));
        expect(await rd(darwinPin, S, dO(dFs(movedLate)))).toBeNull();
        expect(pLooks).toBe(2);
        // `p` renamed out of the root (gone, or replaced by another dir).
        const gone: Array<() => Promise<FS>> = [
          enoent,
          (): Promise<FS> => ok(st(true, { ino: 51n })),
        ];
        for (const pEntry of gone)
          expect(await rd(darwinPin, S, dO(dFs(pEntry)))).toBeNull();
        // `p` replaced by a symlink to the same directory.
        const link = (): Promise<FS> =>
          ok(st(true, { ino: 50n, isSymbolicLink: T }));
        expect(await rd(darwinPin, S, dO(dFs(link)))).toBeNull();
      });

      it('-2c abort during the by-name re-check returns null and closes the chain after it settles', async () => {
        let closes = 0;
        const counted = (fd: number, s: FS): FH =>
          mkH(fd, s, zR, () => (closes += 1));
        const a: Ab = (sig, g) => {
          const fs: RFs = {
            open: () => ok(counted(7, st(true))),
            openAt: (_fd, n) =>
              ok(
                n === 'p'
                  ? counted(8, st(true))
                  : leafHandle('ok', [leafStat({ size: 2n })], () => {
                      closes += 1;
                      return ok(undefined);
                    }),
              ),
            statAt: () => g.then(named2),
          };
          return rd(darwinPin, S, dO(fs, sig));
        };
        await ab(a, () => closes, [0, 3]);
      });

      it('-3 snapshots caller-mutable segments before validation', async () => {
        const segs = ['p', 's.jsonl'];
        const names: string[] = [];
        const dFs: RFs = {
          open: () => ((segs[0] = '..'), (segs[1] = 'x'), ok(mkH(7, st(true)))),
          openAt: (_fd, n) => {
            names.push(n);
            if (n === 'p') return ok(mkH(8, st(true)));
            return okLeaf();
          },
          statAt: (_fd, n) => (
            names.push(`stat:${n}`),
            n === 'p' ? ok(st(true)) : named2()
          ),
        };
        expect(await rd(darwinPin, segs, dO(dFs))).toBe('ok');
        expect(names).toEqual([
          'p',
          's.jsonl',
          'stat:p',
          'stat:s.jsonl',
          'stat:p',
        ]);
      });

      it('-4 normalizes the reopened Win32 handle path like pinTranscriptRoot', async () => {
        for (const realPath of ['C:\\r\\', 'c:/r/', 'C:\\r']) {
          const o: Opt = {
            platform: 'win32',
            fs: { openWin32Dir: () => ok(winHandle(realPath)) },
          };
          expect(await rd(winPin, S, o)).toBe('win-ok');
        }
        let reads = 0;
        const moved = winHandle('C:\\other\\', { reads: () => (reads += 1) });
        const o: Opt = {
          platform: 'win32',
          fs: { openWin32Dir: () => ok(moved) },
        };
        expect([await rd(winPin, S, o), reads]).toEqual([null, 0]);
      });

      it('-5 rejects a leaf that shrank during the read', async () => {
        const shrunk = (): Promise<FH> =>
          ok(
            leafHandle('abc', [leafStat({ size: 5n }), leafStat({ size: 3n })]),
          );
        const n3 = (): Promise<FS> => ok(leafStat({ size: 3n }));
        const fs = linuxFs(shrunk, n3);
        expect(await rd(linuxPin, S1, { platform: 'linux', fs })).toBeNull();
        // Append-only growth during the read is still accepted.
        const grew = (): Promise<FH> =>
          ok(
            leafHandle('abc', [leafStat({ size: 1n }), leafStat({ size: 3n })]),
          );
        const fs2 = linuxFs(grew, n3);
        expect(await rd(linuxPin, S1, { platform: 'linux', fs: fs2 })).toBe(
          'abc',
        );
      });
    });
  });
}
