import { constants as fsC } from 'node:fs';
import * as fsP from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tr from '../../claude-worker-runner/transcript-root';

const HOST: 'darwin' | 'linux' =
  process.platform === 'darwin' ? 'darwin' : 'linux';
const [BT, UI] = [tr.LINUX_STATX_BTIME, 'unverifiable_identity'];
type Stat = tr.StatIdentitySnapshot;
type RootFs = tr.TranscriptRootFs;
type OpenD = NonNullable<RootFs['openDir']>;
const ok = <T>(v: T): Promise<T> => Promise.resolve(v);
const cl = (): Promise<void> => ok(undefined);
const tag = (s: Stat): Stat =>
  Object.assign(s, s.birthtimeNs > 0n ? { statxMask: BT } : {});
const openL: OpenD = async (p, f) => {
  const h = await fsP.open(p, f);
  return { fd: h.fd, stat: (q) => h.stat(q).then(tag), close: () => h.close() };
};
const lL: RootFs['lstat'] = (p) => fsP.lstat(p, { bigint: true }).then(tag);
const lH: RootFs = { realpath: fsP.realpath, lstat: lL, openDir: openL };
const hO = HOST === 'linux' ? { platform: HOST, fs: lH } : { platform: HOST };
const [T, F] = [(): boolean => true, (): boolean => false];
const F0 = { dev: 1n, isDirectory: T, isSymbolicLink: F };
const mkSt = (ino = 42n, b = 1000n, statxMask?: number): Stat =>
  Object.assign({ ...F0, ino, birthtimeNs: b }, { statxMask });
const dirH = (
  fd: number,
  s: Stat,
  onClose?: () => void,
  onStat?: () => void,
): Promise<tr.TranscriptDirHandle> =>
  ok({
    fd,
    stat: () => {
      onStat?.();
      return ok(s);
    },
    close: () => {
      onClose?.();
      return cl();
    },
  });
const mkFs = (rp: string, st: Stat, o?: OpenD): RootFs => {
  const openDir: OpenD = o ?? (() => dirH(12, st));
  return { realpath: () => ok(rp), lstat: () => ok(st), openDir };
};
const rej = (p: Promise<unknown>, code: string): Promise<void> =>
  expect(p).rejects.toMatchObject({ code });
const eq = (a: unknown, b: unknown): void => expect(a).toEqual(b);
export function registerClaudeWorkerTranscriptRootSuite(): void {
  const { pinTranscriptRoot: pin, verifyPinnedTranscriptRoot: ver } = tr;
  const { rawSegmentsUnder: segs, resolveConfinedTranscriptTarget: res } = tr;
  describe('Claude worker transcript root', () => {
    it('enforces pin, alias, flags, STATX_BTIME, Win32, abort', async () => {
      const df = tr.posixDirOpenFlags('darwin');
      const lf = tr.posixDirOpenFlags('linux');
      const [anyD, nf] = [tr.O_NOFOLLOW_ANY_DARWIN, fsC.O_NOFOLLOW || 0];
      eq([df & anyD, df & (0x0100 | nf), lf & anyD, lf & nf], [anyD, 0, 0, nf]);
      const dir = await fsP.mkdtemp(join(tmpdir(), 't-'));
      try {
        const [r0, o0, al] = [join(dir, 'r'), join(dir, 'o'), join(dir, 'a')];
        await Promise.all([fsP.mkdir(r0), fsP.mkdir(o0)]);
        await fsP.symlink(r0, al);
        if (HOST === 'linux') await rej(pin(r0, { platform: 'linux' }), UI);
        const r = await pin(al, hO);
        const aC = join(al, 'p', 'a.jsonl');
        const m = (await res(aC, [r], hO))?.matchedViaAlias;
        eq([r.admittedPath, m], [al, true]);
        await fsP.rm(al).then(() => fsP.symlink(o0, al));
        eq([await ver(r, al, hO), await res(aC, [r], hO)], [false, null]);
        await fsP.rm(r0, { recursive: true }).then(() => fsP.mkdir(r0));
        eq(await ver(r, r.realPath, hO), false);
        if (HOST === 'darwin') await rej(fsP.open(al, df), 'ELOOP');
      } finally {
        await fsP.rm(dir, { recursive: true, force: true });
      }
      let last = '';
      const st = mkSt(55n, 1000n, BT);
      const oD: OpenD = (t, f) => ((last = `${t}:${f}`), dirH(10, st));
      const lf0 = mkFs('/a/b', st, oD);
      const lp = await pin('/a/b', { platform: 'linux', fs: lf0 });
      eq([last, lp.birthtimeVerified], [`/proc/self/fd/10/b:${lf}`, true]);
      for (const m of [undefined, 0, 0x07ff, -1, 0x100000800]) {
        const uFs = mkFs('/a/b', mkSt(55n, 1000n, m));
        await rej(pin('/a/b', { platform: 'linux', fs: uFs }), UI);
        eq(await ver(lp, '/a/b', { fs: uFs }), false);
      }
      const z = mkFs('/a', mkSt(55n, 0n));
      await rej(pin('/a', { platform: 'darwin', fs: z }), UI);
      const bad = { ...lp, birthtimeVerified: false };
      eq(await ver(bad, '/a/b', { fs: lf0 }), false);
      await rej(pin('C:\\c', { platform: 'win32', fs: mkFs('C:\\c', st) }), UI);
      let fileId = 'v1:a';
      const eL = Object.assign(new Error('l'), { code: 'ELOOP' });
      const oW: NonNullable<RootFs['openWin32Dir']> = (t) => {
        if (t === 'C:\\x') return Promise.reject(eL);
        const id = t === 'C:\\i\u0307' ? 'v1:x' : fileId;
        return ok({ ...st, realPath: t, ino: 0n, fileId: id, close: cl });
      };
      const wFs: RootFs = { ...mkFs('C:\\r', st), openWin32Dir: oW };
      const wO = { platform: 'win32' as const, fs: wFs };
      const wR = await pin('C:\\\u0130', wO);
      eq(await res('C:\\i\u0307\\p\\a.jsonl', [wR], wO), null);
      fileId = 'v1:b';
      eq(await ver(wR, 'C:\\\u0130', wO), false);
      await rej(pin('C:\\x', wO), 'reparse_or_link');
      eq(segs('linux', '/r', '/r/p/a.jsonl'), ['p', 'a.jsonl']);
      for (const b of '/r/p/../a|/r/p\\a|/r/a\0b'.split('|'))
        eq(segs('linux', '/r', b), null);
      const bw = '\\\\?\\C:\\r\\a|C:\\r\\a:ads|C:\\r\\NUL.jsonl';
      for (const b of bw.split('|')) eq(segs('win32', 'C:\\r', b), null);
      const ac = new AbortController();
      ac.signal.addEventListener('abort', (e) => e.stopImmediatePropagation());
      const pFs = mkFs('/a', st, () => new Promise(() => undefined));
      const p = ver(lp, '/a', { fs: pFs, signal: ac.signal });
      ac.abort();
      eq(await Promise.race([p, new Promise((r) => setTimeout(r, 15))]), false);
    });
    it('closes opened handles and halts on mid-walk abort', async () => {
      const st = mkSt(77n, 1000n, BT);
      const ms = (): Promise<unknown> => new Promise((r) => setTimeout(r, 15));
      const root = await pin('/a/b', {
        platform: 'linux',
        fs: mkFs('/a/b', st),
      });
      const ac = new AbortController();
      ac.signal.addEventListener('abort', (e) => e.stopImmediatePropagation());
      let [c1, c2, s2] = [0, 0, 0];
      const ws: string[] = [];
      let rel: ((h: tr.TranscriptDirHandle) => void) | undefined;
      const sFs = mkFs('/a/b', st, (t) => {
        ws.push(t);
        if (t === '/') return dirH(8, st, () => void (c1 += 1));
        return new Promise((r) => {
          queueMicrotask(() => ac.abort());
          rel = r;
        });
      });
      const sO = { platform: 'linux' as const, signal: ac.signal, fs: sFs };
      const pending = res('/a/b/p/a.jsonl', [root], sO);
      eq(await Promise.race([pending.then((v) => v ?? 'ok'), ms()]), 'ok');
      eq(await res('/a/b/p/a.jsonl', [root], sO), null);
      rel?.({
        fd: 9,
        stat: () => ((s2 += 1), ok(st)),
        close: () => ((c2 += 1), cl()),
      });
      await ms();
      eq([ws, c1, c2, s2], [['/', '/proc/self/fd/8/a'], 1, 1, 0]);
      const ac2 = new AbortController();
      let [dc1, dc2, ds2] = [0, 0, 0];
      const dws: string[] = [];
      const dFs = mkFs('/a/b', st, (t) => {
        dws.push(t);
        if (t === '/') return dirH(18, st, () => void (dc1 += 1));
        ac2.abort();
        return dirH(
          19,
          st,
          () => void (dc2 += 1),
          () => void (ds2 += 1),
        );
      });
      await rej(
        pin('/a/b', { platform: 'linux', signal: ac2.signal, fs: dFs }),
        'not_directory',
      );
      eq([dws, dc1, dc2, ds2], [['/', '/proc/self/fd/18/a'], 1, 1, 0]);
      const ac3 = new AbortController();
      let openAfterRealpath = 0;
      const rpFs: RootFs = {
        realpath: () => {
          ac3.abort();
          return ok('/a/b');
        },
        lstat: () => ok(st),
        openDir: () => {
          openAfterRealpath += 1;
          return dirH(20, st);
        },
      };
      await rej(
        pin('/a/b', { platform: 'linux', signal: ac3.signal, fs: rpFs }),
        'not_directory',
      );
      eq(openAfterRealpath, 0);
      const ac4 = new AbortController();
      let [aliasClosed, aliasStat] = [0, 0];
      const alFs: RootFs = {
        realpath: () => ok('/real/b'),
        lstat: () => ok(st),
        openDir: (t) => {
          if (t === '/alias/b') {
            ac4.abort();
            return dirH(
              21,
              st,
              () => void (aliasClosed += 1),
              () => void (aliasStat += 1),
            );
          }
          return dirH(22, st);
        },
      };
      await rej(
        pin('/alias/b', { platform: 'darwin', signal: ac4.signal, fs: alFs }),
        'not_directory',
      );
      eq([aliasClosed, aliasStat], [1, 0]);
    });
    it('refuses, closes and starts nothing new for an abort at any step', async () => {
      const st = mkSt(91n, 1000n, BT);
      // Aborts as step `k` starts or settles, and records what ran afterwards.
      const run = async (
        platform: tr.TranscriptRootPlatform,
        k: number,
        at: 'start' | 'end',
        go: (o: tr.TranscriptRootOptions) => Promise<unknown>,
      ): Promise<{ hit: boolean; out: unknown; bad: string[] }> => {
        const ac = new AbortController();
        const bad: string[] = [];
        let [n, open] = [0, 0];
        const step = async <T>(name: string, v: T): Promise<T> => {
          const mine = (n += 1) === k;
          if (ac.signal.aborted && name !== 'close') bad.push(name);
          if (mine && at === 'start') ac.abort();
          await new Promise((r) => setImmediate(r));
          if (mine && at === 'end') ac.abort();
          return v;
        };
        const close = (): Promise<void> => (
          (open -= 1),
          step('close', undefined)
        );
        const stat = (): Promise<Stat> => step('stat', st);
        const fs: RootFs = {
          realpath: () => step('realpath', '/a/b'),
          lstat: () => step('lstat', st),
          openDir: () => ((open += 1), step('open', { fd: 30, stat, close })),
          openWin32Dir: (t) => (
            (open += 1),
            step('open', { ...st, realPath: t, fileId: 'v1:s', close })
          ),
        };
        const out = await go({ platform, fs, signal: ac.signal }).catch(
          (e: unknown) => (e instanceof tr.TranscriptRootError ? null : e),
        );
        // verify answers an abort at once; its walk cleans up behind it.
        for (let i = 0; i < 20; i += 1)
          await new Promise((r) => setImmediate(r));
        if (open !== 0) bad.push(`left ${open} open`);
        return { hit: ac.signal.aborted, out, bad };
      };
      for (const p of ['linux', 'darwin', 'win32'] as const) {
        const admitted = p === 'win32' ? 'C:\\r' : '/al/b';
        const sep = p === 'win32' ? '\\' : '/';
        const target = [admitted, 'p', 'a.jsonl'].join(sep);
        const root = (await run(p, 0, 'start', (o) => pin(admitted, o))).out;
        const pinned = root as tr.PinnedTranscriptRoot;
        eq(pinned.admittedPath, admitted);
        const calls: Array<(o: tr.TranscriptRootOptions) => Promise<unknown>> =
          [(o) => pin(admitted, o), (o) => res(target, [pinned, pinned], o)];
        for (const [c, go] of calls.entries())
          for (const at of ['start', 'end'] as const) {
            let k = 1;
            for (; k < 60; k += 1) {
              const { hit, out, bad } = await run(p, k, at, go);
              if (!hit) break;
              eq([p, c, at, k, out, bad], [p, c, at, k, null, []]);
            }
            // The sweep covered every step, including the last close.
            expect(k).toBeGreaterThan(p === 'win32' ? 2 : 9);
            expect(k).toBeLessThan(60);
          }
      }
    });
    it('uses O_PATH for Linux search-only ancestors and keeps leaf flags', async () => {
      const st = mkSt(88n, 1000n, BT);
      const oPath = 0x200000;
      const ancFlags = oPath | (fsC.O_DIRECTORY || 0) | (fsC.O_NOFOLLOW || 0);
      const leafFlags = tr.posixDirOpenFlags('linux');
      const seen: Array<[string, number]> = [];
      const wFs = mkFs('/a/b/c', st, (t, f) => {
        seen.push([t, f]);
        return dirH(10, st);
      });
      await pin('/a/b/c', { platform: 'linux', fs: wFs });
      eq(seen, [
        ['/', ancFlags],
        ['/proc/self/fd/10/a', ancFlags],
        ['/proc/self/fd/10/b', ancFlags],
        ['/proc/self/fd/10/c', leafFlags],
      ]);
      const rootSeen: Array<[string, number]> = [];
      const rFs = mkFs('/', st, (t, f) => {
        rootSeen.push([t, f]);
        return dirH(11, st);
      });
      await pin('/', { platform: 'linux', fs: rFs });
      eq(rootSeen, [['/', leafFlags]]);
      if (HOST === 'linux') {
        const base = await fsP.mkdtemp(join(tmpdir(), 't-opath-'));
        const anc = join(base, 'anc');
        const leaf = join(anc, 'leaf');
        const symAnc = join(base, 'sym-anc');
        await fsP.mkdir(leaf, { recursive: true });
        await fsP.symlink(anc, symAnc);
        await fsP.chmod(anc, 0o111);
        try {
          if (process.getuid?.() !== 0)
            await rej(fsP.open(anc, leafFlags), 'EACCES');
          const pinned = await pin(leaf, hO);
          eq(pinned.realPath, await fsP.realpath(leaf));
          const symLeaf = join(await fsP.realpath(base), 'sym-anc', 'leaf');
          const symFs: RootFs = { ...lH, realpath: () => ok(symLeaf) };
          await rej(
            pin(symLeaf, { platform: 'linux', fs: symFs }),
            'not_directory',
          );
        } finally {
          await fsP.chmod(anc, 0o700);
          await fsP.rm(base, { recursive: true, force: true });
        }
      }
    });
  });
}
