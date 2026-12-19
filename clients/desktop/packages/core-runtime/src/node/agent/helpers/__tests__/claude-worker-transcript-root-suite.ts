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
const dirH = (fd: number, s: Stat): Promise<tr.TranscriptDirHandle> =>
  ok({ fd, stat: () => ok(s), close: cl });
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
  });
}
