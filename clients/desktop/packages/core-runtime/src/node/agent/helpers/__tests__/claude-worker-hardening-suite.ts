import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import * as fsP from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT } from '@canopy/protocol/canopy-core';
import type { ConfinedWindowResult } from '../../../bounded-file-reader';
import { buildClaudeWorkerArgs } from '../../claude-worker-launch/argv';
import { ClaudeWorkerLaunchRefusedError } from '../../claude-worker-launch/types';
import {
  PinnedCwdError,
  resolvePinnedCwdIdentity,
  verifyPinnedCwdIdentity,
  holdPinnedCwd,
  withVerifiedPinnedCwd,
  type CwdIdentityFs,
  type DirHandleLike,
  type StatIdentitySnapshot,
} from '../../claude-worker-runner/cwd-identity';
import {
  resolveClaudeWorkerPermission,
  type ResolveClaudeWorkerPermissionInput,
} from '../../claude-worker-runner/permission-mode';
import {
  readClaudeTranscriptSummary,
  summarizeClaudeTranscript,
  type ClaudeTranscriptSummary,
  type ReadClaudeTranscriptOptions,
} from '../../claude-worker-runner/transcript';
import type {
  TranscriptFileHandle,
  TranscriptFileStat,
  TranscriptReadFs,
} from '../../claude-worker-runner/transcript-read';
import {
  LINUX_STATX_BTIME,
  O_NOFOLLOW_ANY_DARWIN,
  pinTranscriptRoot,
  type PinnedTranscriptRoot,
  type TranscriptRootFs,
} from '../../claude-worker-runner/transcript-root';

const execFileAsync = promisify(execFile);
const HOST: 'darwin' | 'linux' | 'win32' =
  process.platform === 'win32'
    ? 'win32'
    : process.platform === 'darwin'
      ? 'darwin'
      : 'linux';
const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const EMPTY: ClaudeTranscriptSummary = { finalText: '', usage: {} };
const ok = <T>(v: T): Promise<T> => Promise.resolve(v);
const done = (): Promise<void> => ok(undefined);
const line = (text: string, extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ type: 'assistant', sessionId: SID, message: { content: text }, ...extra })}\n`;

function fakeStat(
  o: {
    ino?: bigint;
    birthtimeNs?: bigint;
    nlink?: bigint;
    size?: bigint;
    dir?: boolean;
    file?: boolean;
  } = {},
): StatIdentitySnapshot & TranscriptFileStat {
  return {
    dev: 1n,
    ino: o.ino ?? 42n,
    nlink: o.nlink ?? 1n,
    birthtimeNs: o.birthtimeNs ?? 1000n,
    size: o.size ?? 0n,
    statxMask: LINUX_STATX_BTIME,
    isDirectory: () => o.dir ?? false,
    isFile: () => o.file ?? false,
    isSymbolicLink: () => false,
  };
}

/** Real-fs adapters; Linux stats are tagged as statx-verified when btime > 0. */
const tag = <S extends { birthtimeNs: bigint }>(s: S): S =>
  Object.assign(s, s.birthtimeNs > 0n ? { statxMask: LINUX_STATX_BTIME } : {});
const fdPaths = new Map<number, string>();
async function openReal(
  p: string,
  flags: number,
): Promise<TranscriptFileHandle> {
  const h = await fsP.open(p, flags);
  fdPaths.set(h.fd, p);
  return {
    fd: h.fd,
    stat: (q) => h.stat(q).then(tag),
    read: (b, o, l, pos) => h.read(b, o, l, pos),
    close: () => (fdPaths.delete(h.fd), h.close()),
  };
}
const realRootFs: TranscriptRootFs = {
  realpath: (p) => fsP.realpath(p),
  lstat: (p) => fsP.lstat(p, { bigint: true }).then(tag),
  openDir: openReal,
};
const realCwdFs: CwdIdentityFs = {
  realpath: (p) => fsP.realpath(p),
  lstat: (p) => fsP.lstat(p, { bigint: true }).then(tag),
  openDir: openReal,
};
/**
 * Node has no openat(2) or fstatat(2); macOS cases emulate them from the
 * descriptor's path. Linux uses the reader's `/proc/self/fd` defaults.
 */
const fdPath = (fd: number, name: string): string =>
  join(fdPaths.get(fd) ?? '/nonexistent', name);
const realReadFs: TranscriptReadFs =
  HOST === 'darwin'
    ? {
        open: openReal,
        openAt: (fd, name, flags) => openReal(fdPath(fd, name), flags),
        statAt: (fd, name) =>
          fsP.lstat(fdPath(fd, name), { bigint: true }).then(tag),
      }
    : { open: openReal };

export function registerClaudeWorkerHardeningSuite(): void {
  describe('Claude worker runner hardening: cwd identity, transcript, permission mode', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await fsP.realpath(
        await fsP.mkdtemp(join(tmpdir(), 'can9909-sc1-')),
      );
    });
    afterEach(async () => {
      await fsP.rm(dir, { recursive: true, force: true });
    });

    it('pins the real host cwd, binds the lease descriptor, and detects replacement', async () => {
      if (HOST === 'win32') return; // Native verifier is covered by the fake below.
      const checkout = join(dir, 'repo');
      const other = join(dir, 'other');
      const link = join(dir, 'link');
      await fsP.mkdir(checkout);
      await fsP.mkdir(other);
      await fsP.symlink(checkout, link);
      // The host OS comes from the host's PlatformServices.os in production.
      const opts = { platform: HOST, fs: realCwdFs, hostOs: HOST };
      const vOpts = { fs: realCwdFs, hostOs: HOST };
      const btime = (await fsP.stat(checkout, { bigint: true })).birthtimeNs;
      if (btime <= 0n) {
        await expect(
          resolvePinnedCwdIdentity(link, opts),
        ).rejects.toMatchObject({ code: 'unverifiable_identity' });
        return;
      }
      if (HOST === 'linux') {
        // Node's plain stat has no STATX_BTIME proof: the default refuses.
        await expect(
          resolvePinnedCwdIdentity(link, { platform: 'linux', hostOs: HOST }),
        ).rejects.toMatchObject({ code: 'unverifiable_identity' });
      }
      // The checkout and its ancestors need only search permission, as for
      // `cd` (O_PATH walk on Linux, O_SEARCH on macOS).
      const searchOnly = join(dir, 'search-only');
      const inner = join(searchOnly, 'repo');
      await fsP.mkdir(inner, { recursive: true });
      await fsP.chmod(inner, 0o111);
      await fsP.chmod(searchOnly, 0o111);
      try {
        const p = await resolvePinnedCwdIdentity(inner, opts);
        expect(p.realPath).toBe(inner);
      } finally {
        await fsP.chmod(searchOnly, 0o755);
        await fsP.chmod(inner, 0o755);
      }

      const held = await holdPinnedCwd(link, opts);
      const pinned = held.identity;
      expect(pinned.realPath).toBe(checkout);
      expect(await verifyPinnedCwdIdentity(pinned, link, vOpts)).toBe(true);
      await withVerifiedPinnedCwd(
        held,
        link,
        async (lease) => {
          expect(lease.realPath).toBe(checkout);
          expect(typeof lease.dirFd).toBe('number');
          if (HOST === 'linux') {
            expect(lease.fdPath).toBe(`/proc/self/fd/${lease.dirFd}`);
            const { stdout } = await execFileAsync('pwd', ['-P'], {
              cwd: lease.fdPath,
            });
            expect(stdout.trim()).toBe(checkout);
          } else {
            expect(lease.fdPath).toBeUndefined();
          }
          expect(await lease.recheckPath()).toBe(true);
          await fsP.rm(checkout, { recursive: true, force: true });
          await fsP.mkdir(checkout);
          expect(await lease.recheckPath()).toBe(false);
        },
        vOpts,
      );

      expect(await verifyPinnedCwdIdentity(pinned, checkout, vOpts)).toBe(
        false,
      );
      await expect(
        withVerifiedPinnedCwd(held, checkout, () => ok('ok'), vOpts),
      ).rejects.toThrow(PinnedCwdError);
      await fsP.rm(link);
      await fsP.symlink(other, link);
      expect(await verifyPinnedCwdIdentity(pinned, link, vOpts)).toBe(false);
      // A released pin is refused even for a path that still matches.
      const again = await holdPinnedCwd(other, opts);
      await again.release();
      await expect(
        withVerifiedPinnedCwd(again, other, () => ok('ok'), vOpts),
      ).rejects.toMatchObject({ code: 'unverifiable_identity' });
      await held.release();
    });

    it('opens macOS dirs with O_NOFOLLOW_ANY alone and refuses unverifiable identities', async () => {
      const flags: number[] = [];
      const mkFs = (st: StatIdentitySnapshot): CwdIdentityFs => ({
        realpath: (p) => ok(p),
        lstat: () => ok(st),
        openDir: (_p, f): Promise<DirHandleLike> => {
          flags.push(f);
          return ok({ fd: 9, stat: () => ok(st), close: done });
        },
      });
      const good = fakeStat({ dir: true });
      const pinned = await resolvePinnedCwdIdentity('/w/repo', {
        platform: 'darwin',
        fs: mkFs(good),
      });
      // Darwin's own O_NOFOLLOW, whatever the host OS: XNU rejects it beside
      // O_NOFOLLOW_ANY.
      const darwinNf = 0x100;
      expect((flags[0] ?? 0) & O_NOFOLLOW_ANY_DARWIN).toBe(
        O_NOFOLLOW_ANY_DARWIN,
      );
      expect((flags[0] ?? 0) & darwinNf).toBe(0);
      // Search-only access (O_SEARCH = O_EXEC | O_DIRECTORY), not O_RDONLY.
      const oExec = 0x40000000;
      expect((flags[0] ?? 0) & oExec).toBe(oExec);
      // Darwin's own O_DIRECTORY / O_NONBLOCK, whatever the host OS.
      expect((flags[0] ?? 0) & 0x100004).toBe(0x100004);
      // The default adapter only serves the injected host OS, and refuses
      // when no host OS is injected.
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const target = platform === 'win32' ? 'C:\\w' : dir;
        await expect(
          resolvePinnedCwdIdentity(target, { platform }),
        ).rejects.toMatchObject({ code: 'unverifiable_identity' });
        if (platform === HOST) continue;
        await expect(
          resolvePinnedCwdIdentity(target, { platform, hostOs: HOST }),
        ).rejects.toMatchObject({ code: 'unverifiable_identity' });
      }

      // Linux: every component, the target included, as a no-follow O_PATH dir.
      // Without the host OS, a Linux walk cannot choose its flags: refused.
      flags.length = 0;
      await expect(
        resolvePinnedCwdIdentity('/w/repo', {
          platform: 'linux',
          fs: mkFs(good),
        }),
      ).rejects.toMatchObject({ code: 'unverifiable_identity' });
      expect(flags).toEqual([]);
      const linuxPin = await resolvePinnedCwdIdentity('/w/repo', {
        platform: 'linux',
        fs: mkFs(good),
        hostOs: HOST,
      });
      const O_PATH = 0o10000000;
      // Linux O_DIRECTORY | O_NOFOLLOW: the host's values on a Linux host,
      // otherwise the x86-64 Linux ABI (never the host's darwin/win32 values).
      const x64DirNf = 0o200000 | 0o400000;
      const dirNf =
        HOST === 'linux'
          ? (fsConstants.O_DIRECTORY ?? 0o200000) |
            (fsConstants.O_NOFOLLOW ?? 0o400000)
          : x64DirNf;
      const walk = [
        [true, true],
        [true, true],
        [true, true],
      ];
      expect(
        flags.map((f) => [(f & O_PATH) !== 0, (f & dirNf) === dirNf]),
      ).toEqual(walk);
      // An injected Linux adapter on a non-Linux host uses the x86-64 ABI.
      for (const hostOs of ['darwin', 'win32'] as const) {
        flags.length = 0;
        await resolvePinnedCwdIdentity('/w/repo', {
          platform: 'linux',
          fs: mkFs(good),
          hostOs,
        });
        expect(
          flags.map((f) => [(f & O_PATH) !== 0, (f & x64DirNf) === x64DirNf]),
        ).toEqual(walk);
      }
      expect(linuxPin.birthtimeVerified).toBe(true);
      const noStatx = { ...good, statxMask: undefined };
      await expect(
        resolvePinnedCwdIdentity('/w/repo', {
          platform: 'linux',
          fs: mkFs(noStatx),
          hostOs: HOST,
        }),
      ).rejects.toMatchObject({ code: 'unverifiable_identity' });
      expect(
        await verifyPinnedCwdIdentity(linuxPin, '/w/repo', {
          fs: mkFs(noStatx),
          hostOs: HOST,
        }),
      ).toBe(false);
      // The named-path recheck must carry a statx birth time as well.
      await expect(
        resolvePinnedCwdIdentity('/w/repo', {
          platform: 'linux',
          fs: { ...mkFs(good), lstat: () => ok(noStatx) },
          hostOs: HOST,
        }),
      ).rejects.toMatchObject({ code: 'cwd_changed' });
      expect(
        await verifyPinnedCwdIdentity(
          { ...linuxPin, birthtimeVerified: false },
          '/w/repo',
          { fs: mkFs(good), hostOs: HOST },
        ),
      ).toBe(false);

      for (const platform of ['darwin', 'linux'] as const) {
        for (const bad of [
          fakeStat({ dir: true, birthtimeNs: 0n }),
          fakeStat({ dir: true, ino: 0n }),
        ]) {
          await expect(
            resolvePinnedCwdIdentity('/w/repo', {
              platform,
              fs: mkFs(bad),
              hostOs: HOST,
            }),
          ).rejects.toMatchObject({ code: 'unverifiable_identity' });
        }
      }
      // A recycled inode with a different birth time is a different directory.
      const recycled = fakeStat({ dir: true, birthtimeNs: 2000n });
      expect(
        await verifyPinnedCwdIdentity(pinned, '/w/repo', {
          fs: mkFs(recycled),
        }),
      ).toBe(false);
      expect(
        await verifyPinnedCwdIdentity(
          { ...pinned, birthtimeNs: 0n },
          '/w/repo',
          {
            fs: mkFs(fakeStat({ dir: true, birthtimeNs: 0n })),
          },
        ),
      ).toBe(false);
    });

    it('requires the native Windows dir verifier, holds its handle, and rejects file-ID drift', async () => {
      await expect(
        resolvePinnedCwdIdentity('C:\\Work\\Repo', {
          platform: 'win32',
          fs: {
            realpath: () => ok('C:\\Work\\Repo'),
            lstat: () => ok(fakeStat({ dir: true })),
          },
        }),
      ).rejects.toMatchObject({ code: 'unverifiable_identity' });

      let fileId = 'vol1:file-a';
      let open = 0;
      const winFs: CwdIdentityFs = {
        realpath: () => ok('C:\\Work\\Repo'),
        lstat: () => ok(fakeStat({ dir: true, ino: 77n })),
        openWin32Dir: () => {
          open += 1;
          return ok({
            realPath: 'C:\\Work\\Repo',
            dev: 1n,
            ino: 77n,
            birthtimeNs: 1000n,
            fileId,
            close: () => ((open -= 1), done()),
          });
        },
      };
      // The admission handle stays open until release; a lease adds its own.
      const held = await holdPinnedCwd('C:\\Work\\Repo', {
        platform: 'win32',
        fs: winFs,
      });
      const pinned = held.identity;
      expect(open).toBe(1);
      await withVerifiedPinnedCwd(
        held,
        'c:\\work\\repo',
        (lease) => {
          expect(lease.realPath).toBe('C:\\Work\\Repo');
          expect(open).toBe(2);
          return done();
        },
        { fs: winFs },
      );
      expect(open).toBe(1);
      await held.release();
      await held.release();
      expect(open).toBe(0);
      fileId = 'vol1:file-b';
      expect(
        await verifyPinnedCwdIdentity(pinned, 'C:\\Work\\Repo', { fs: winFs }),
      ).toBe(false);
    });

    it('reads real host transcripts via the admitted alias and refuses escapes', async () => {
      if (HOST === 'win32') return; // Win32 reads are covered by the native fake below.
      const real = join(dir, 'claude-root');
      const alias = join(dir, 'alias-root');
      const outside = join(dir, 'outside');
      const proj = join(real, 'proj');
      await fsP.mkdir(proj, { recursive: true });
      await fsP.mkdir(outside);
      await fsP.symlink(real, alias);
      const target = join(proj, `${SID}.jsonl`);
      await fsP.writeFile(target, line('real-ok'));
      const secret = join(outside, `${SID}.jsonl`);
      await fsP.writeFile(secret, line('secret'));
      const btime = (await fsP.stat(real, { bigint: true })).birthtimeNs;
      if (btime <= 0n) {
        await expect(
          pinTranscriptRoot(alias, { platform: HOST, fs: realRootFs }),
        ).rejects.toMatchObject({ code: 'unverifiable_identity' });
        return;
      }
      const root = await pinTranscriptRoot(alias, {
        platform: HOST,
        fs: realRootFs,
      });
      const opts: ReadClaudeTranscriptOptions = {
        platform: HOST,
        rootFs: realRootFs,
        readFs: realReadFs,
      };
      const read = (p: string): Promise<ClaudeTranscriptSummary> =>
        readClaudeTranscriptSummary(p, SID, [root], opts);
      const viaAlias = join(alias, 'proj', `${SID}.jsonl`);

      expect((await read(viaAlias)).finalText).toBe('real-ok');
      expect((await read(target)).finalText).toBe('real-ok');
      // An enclosing root, where the alias is a refused symlink, listed first
      // does not hide the separately pinned alias root.
      const parent = await pinTranscriptRoot(dir, {
        platform: HOST,
        fs: realRootFs,
      });
      expect(
        (await readClaudeTranscriptSummary(viaAlias, SID, [parent, root], opts))
          .finalText,
      ).toBe('real-ok');
      expect(
        await readClaudeTranscriptSummary(viaAlias, SID, [parent], opts),
      ).toEqual(EMPTY);
      // The default reader fails closed: macOS has no openat in Node, and a
      // plain Linux stat carries no STATX_BTIME proof for the root handle.
      const plain = await readClaudeTranscriptSummary(viaAlias, SID, [root], {
        platform: HOST,
        rootFs: realRootFs,
      });
      expect(plain).toEqual(EMPTY);
      // Raw dot segments are refused even though the file exists.
      expect(await read(`${real}/proj/../proj/${SID}.jsonl`)).toEqual(EMPTY);
      expect(await read(`${real}/proj/./${SID}.jsonl`)).toEqual(EMPTY);
      // Basename must be the expected session file.
      await fsP.writeFile(join(proj, 'other.jsonl'), line('other'));
      expect(await read(join(proj, 'other.jsonl'))).toEqual(EMPTY);

      await fsP.symlink(outside, join(real, 'escape'));
      expect(await read(join(real, 'escape', `${SID}.jsonl`))).toEqual(EMPTY);
      await fsP.rm(target);
      await fsP.symlink(secret, target);
      expect(await read(target)).toEqual(EMPTY);
      await fsP.rm(target);
      await fsP.link(secret, target);
      expect(await read(target)).toEqual(EMPTY);
      await fsP.rm(target);
      await execFileAsync('mkfifo', [target]);
      expect(await read(target)).toEqual(EMPTY);
      await fsP.rm(target);

      // Alias repointed elsewhere: the alias spelling no longer verifies, even
      // though the pinned root holds a readable file at the same suffix.
      await fsP.writeFile(join(real, `${SID}.jsonl`), line('canonical'));
      expect((await read(join(real, `${SID}.jsonl`))).finalText).toBe(
        'canonical',
      );
      await fsP.rm(alias);
      await fsP.symlink(outside, alias);
      expect(await read(join(alias, `${SID}.jsonl`))).toEqual(EMPTY);
      // Root replaced after admission: refused even with a valid file inside.
      await fsP.rm(real, { recursive: true, force: true });
      await fsP.mkdir(proj, { recursive: true });
      await fsP.writeFile(target, line('swapped-root'));
      expect(await read(target)).toEqual(EMPTY);
    });

    it('anchors macOS reads on openat and settles aborted POSIX reads without waiting on close', async () => {
      const opened: string[] = [];
      const at: string[] = [];
      const leafBytes = Buffer.from(line('mac-ok'));
      const mkh = (
        name: string,
        read?: TranscriptFileHandle['read'],
        close?: () => Promise<void>,
      ): TranscriptFileHandle => {
        const leaf = name.endsWith('.jsonl');
        let sent = false;
        return {
          fd: leaf ? 21 : name === 'p' ? 8 : 7,
          stat: () =>
            ok(
              leaf
                ? fakeStat({
                    file: true,
                    ino: 99n,
                    size: BigInt(leafBytes.length),
                  })
                : fakeStat({ dir: true }),
            ),
          read:
            read ??
            ((b) => {
              if (sent || !leaf) return ok({ bytesRead: 0 });
              sent = true;
              return ok({ bytesRead: leafBytes.copy(b) });
            }),
          close: close ?? done,
        };
      };
      const rootFs: TranscriptRootFs = {
        realpath: (p) => ok(p),
        lstat: () => ok(fakeStat({ dir: true })),
        openDir: (p) => ok(mkh(p)),
      };
      const mac: PinnedTranscriptRoot = {
        realPath: '/root',
        admittedPath: '/root',
        dev: 1n,
        ino: 42n,
        birthtimeNs: 1000n,
        platform: 'darwin',
      };
      const open: TranscriptReadFs['open'] = (p) => (
        opened.push(p),
        ok(mkh(p))
      );
      const openAt: TranscriptReadFs['openAt'] = (fd, n) => (
        at.push(`${fd}:${n}`),
        ok(mkh(n))
      );
      // Post-read name checks must look each entry up in its own parent.
      const stats: string[] = [];
      const statAt: TranscriptReadFs['statAt'] = (fd, n) => (
        stats.push(`${fd}:${n}`),
        mkh(n).stat({ bigint: true })
      );
      const path = `/root/p/${SID}.jsonl`;
      const noAt = await readClaudeTranscriptSummary(path, SID, [mac], {
        platform: 'darwin',
        rootFs,
        readFs: { open, statAt },
      });
      expect(noAt).toEqual(EMPTY);
      const withAt = await readClaudeTranscriptSummary(path, SID, [mac], {
        platform: 'darwin',
        rootFs,
        readFs: { open, openAt, statAt },
      });
      expect(withAt.finalText).toBe('mac-ok');
      expect(opened.filter((p) => p.endsWith('.jsonl'))).toEqual([]);
      // Every leaf open (including the reader's re-check) is relative to the
      // parent descriptor, which is relative to the verified root descriptor.
      expect(at[0]).toBe('7:p');
      expect(at.length).toBeGreaterThan(1);
      expect(at.slice(1).every((e) => e === `8:${SID}.jsonl`)).toBe(true);
      // Both name checks run, bottom-up: the leaf in its parent, then the
      // parent in the root.
      const leafAt = stats.indexOf(`8:${SID}.jsonl`);
      expect(leafAt).toBeGreaterThanOrEqual(0);
      expect(stats.indexOf('7:p', leafAt)).toBeGreaterThan(leafAt);
      expect(stats.every((e) => e === '7:p' || e === `8:${SID}.jsonl`)).toBe(
        true,
      );
      // The reader's own root handle must match the pin, even when the path
      // re-verification (rootFs) still sees the admitted root.
      at.length = 0;
      const swappedRoot: TranscriptReadFs['open'] = (p) =>
        ok({
          ...mkh(p),
          stat: () => ok(fakeStat({ dir: true, ino: 43n })),
        });
      const swapped = await readClaudeTranscriptSummary(path, SID, [mac], {
        platform: 'darwin',
        rootFs,
        readFs: { open: swappedRoot, openAt, statAt },
      });
      expect([swapped, at]).toEqual([EMPTY, []]);

      // Linux: an abort during a pending read settles before read/close finish.
      let release = (): void => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let closes = 0;
      const linux: PinnedTranscriptRoot = {
        ...mac,
        platform: 'linux',
        birthtimeVerified: true,
      };
      const stalled: TranscriptReadFs = {
        open: (p) =>
          ok(
            p.endsWith('.jsonl')
              ? mkh(
                  p,
                  () => gate.then(() => ({ bytesRead: 0 })),
                  () => ((closes += 1), gate),
                )
              : mkh(p),
          ),
      };
      const ac = new AbortController();
      const pending = readClaudeTranscriptSummary(path, SID, [linux], {
        platform: 'linux',
        rootFs,
        readFs: stalled,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 5);
      const timeout = new Promise((r) => setTimeout(() => r('stalled'), 100));
      expect(await Promise.race([pending, timeout])).toEqual(EMPTY);
      expect(closes).toBe(0);
      release();
      await new Promise((r) => setTimeout(r, 10));
      expect(closes).toBe(1);
    });

    it('reads Windows transcripts only through the verified native handle', async () => {
      const payload = Buffer.from(line('win-ok'));
      let rootId = 'vol:5';
      let readId = 'vol:5';
      let reads = 0;
      let pathOpens = 0;
      let hold: Promise<void> | null = null;
      const handle = (
        fileId: string,
      ): ReturnType<NonNullable<TranscriptReadFs['openWin32Dir']>> =>
        ok({
          realPath: 'C:\\claude',
          dev: 1n,
          ino: 5n,
          birthtimeNs: 1000n,
          fileId,
          close: done,
          readRelativeFile: (
            segs: readonly string[],
          ): Promise<ConfinedWindowResult> => {
            reads += 1;
            expect(segs).toEqual(['proj', `${SID}.jsonl`]);
            const res: ConfinedWindowResult = {
              state: 'present',
              revision: '1',
              fileSize: payload.byteLength,
              bytes: payload,
              truncated: false,
            };
            return hold ? hold.then(() => res) : ok(res);
          },
        });
      const rootFs: TranscriptRootFs = {
        realpath: (p) => ok(p),
        lstat: () => ok(fakeStat({ dir: true, ino: 5n })),
        openWin32Dir: () => handle(rootId),
      };
      const readFs: TranscriptReadFs = {
        open: () => (
          (pathOpens += 1),
          Promise.reject(new Error('no path open'))
        ),
        openWin32Dir: () => handle(readId),
      };
      const root = await pinTranscriptRoot('C:\\claude', {
        platform: 'win32',
        fs: rootFs,
      });
      const path = `C:\\claude\\proj\\${SID}.jsonl`;
      const opts: ReadClaudeTranscriptOptions = {
        platform: 'win32',
        rootFs,
        readFs,
      };

      expect(
        await readClaudeTranscriptSummary(path, SID, [root], {
          platform: 'win32',
          rootFs,
        }),
      ).toEqual(EMPTY);
      expect(
        (await readClaudeTranscriptSummary(path, SID, [root], opts)).finalText,
      ).toBe('win-ok');
      expect(
        (
          await readClaudeTranscriptSummary(
            `c:/claude/proj/${SID}.jsonl`,
            SID,
            [root],
            opts,
          )
        ).finalText,
      ).toBe('win-ok');
      expect([reads, pathOpens]).toEqual([2, 0]);
      // Refusals return a fresh empty summary each time.
      const r1 = await readClaudeTranscriptSummary('rel', SID, [root], opts);
      Reflect.set(r1.usage, 'messageCount', 7);
      expect(
        await readClaudeTranscriptSummary('rel', SID, [root], opts),
      ).toEqual(EMPTY);

      // Only the reader's handle drifts: path re-verification still passes,
      // and the read handle refuses before readRelativeFile.
      readId = 'vol:6';
      expect(
        await readClaudeTranscriptSummary(path, SID, [root], opts),
      ).toEqual(EMPTY);
      expect(reads).toBe(2);
      readId = 'vol:5';
      rootId = 'vol:6';
      expect(
        await readClaudeTranscriptSummary(path, SID, [root], opts),
      ).toEqual(EMPTY);
      expect(reads).toBe(2);

      rootId = 'vol:5';
      let release = (): void => undefined;
      hold = new Promise<void>((r) => (release = r));
      const ac = new AbortController();
      const pending = readClaudeTranscriptSummary(path, SID, [root], {
        ...opts,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 5);
      const timeout = new Promise((r) => setTimeout(() => r('stalled'), 100));
      expect(await Promise.race([pending, timeout])).toEqual(EMPTY);
      // The abort landed while readRelativeFile was in flight.
      expect(reads).toBe(3);
      release();
    });

    it('summarizes only exact-session JSONL with overflow-safe usage and truncation', () => {
      const rows = [
        JSON.stringify({ type: 'user', message: { content: 'no-sid' } }),
        JSON.stringify({
          type: 'user',
          sessionId: SID,
          message: { content: 'hi' },
        }),
        line('wrong-case', { sessionId: SID.toUpperCase() }),
        line('bad-sid', { sessionId: 123 }),
        '{not json',
        line('valid-answer', {
          message: {
            content: [
              { type: 'text', text: 'valid' },
              { type: 'tool_use', text: 'skip' },
              { type: 'text', text: 'answer' },
            ],
            usage: {
              input_tokens: Number.MAX_SAFE_INTEGER,
              output_tokens: Number.MAX_SAFE_INTEGER,
            },
          },
        }),
        line('', {
          message: {
            content: '',
            usage: {
              input_tokens: 1,
              output_tokens: 8,
              cache_read_input_tokens: 3,
              cache_creation_input_tokens: -1,
            },
          },
        }),
      ];
      const raw = rows.join('\n');
      expect(summarizeClaudeTranscript(raw, SID)).toEqual({
        finalText: 'valid\nanswer',
        usage: {
          inputTokens: 1,
          cacheReadInputTokens: 3,
          messageCount: 3,
          assistantMessageCount: 2,
        },
        // Only this session's rows, in order; other and unparseable rows
        // never reach the transcript.
        transcriptJsonl: [rows[1], rows[5], rows[6]]
          .map((row) => (row ?? '').trim())
          .join('\n'),
      });
      const long = 'x'.repeat(WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT + 5);
      expect(summarizeClaudeTranscript(line(long), SID).finalText).toHaveLength(
        WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT,
      );
      // Input and cache-read tokens are latest-wins; the latest invalid value
      // leaves them unknown, while output keeps adding.
      const u = (usage: object): string =>
        line('t', { message: { content: 't', usage } });
      expect(
        summarizeClaudeTranscript(
          [
            u({
              input_tokens: 100,
              cache_read_input_tokens: 20,
              output_tokens: 5,
            }),
            u({
              input_tokens: 150,
              cache_read_input_tokens: 70,
              output_tokens: 6,
            }),
            u({ input_tokens: -1, output_tokens: 1 }),
          ].join(''),
          SID,
        ).usage,
      ).toEqual({
        cacheReadInputTokens: 70,
        outputTokens: 12,
        messageCount: 3,
        assistantMessageCount: 3,
      });
      // One API response split across records sharing `message.id` counts
      // once: usage is the response's latest snapshot (never summed per
      // record) and its text keeps every fragment; a replayed record (same
      // `uuid`) adds nothing.
      const part = (
        id: string,
        uuid: string,
        content: unknown,
        usage?: object,
      ): string =>
        line('', { uuid, message: { id, content, ...(usage && { usage }) } });
      const r1 = {
        input_tokens: 10,
        output_tokens: 3,
        cache_creation_input_tokens: 5,
      };
      const r1Final = {
        input_tokens: 10,
        output_tokens: 7,
        cache_creation_input_tokens: 5,
      };
      const split = [
        `${JSON.stringify({ type: 'user', sessionId: SID, message: { content: 'q' } })}\n`,
        part('msg_1', 'u1', [{ type: 'text', text: 'part one' }], r1),
        part('msg_1', 'u2', [{ type: 'tool_use', name: 'Read' }], r1),
        part('msg_1', 'u2', [{ type: 'tool_use', name: 'Read' }], r1),
        part('msg_1', 'u3', [{ type: 'text', text: 'part two' }], r1Final),
        part('msg_1', 'u3', [{ type: 'text', text: 'part two' }], r1Final),
      ].join('');
      expect(summarizeClaudeTranscript(split, SID)).toEqual({
        finalText: 'part one\npart two',
        usage: {
          inputTokens: 10,
          outputTokens: 7,
          cacheCreationInputTokens: 5,
          messageCount: 2,
          assistantMessageCount: 1,
        },
        // Every row is this session's, newline-joined.
        transcriptJsonl: split.trim(),
      });
      // A later response adds its own usage once; the final text is its own.
      const two = `${split}${part(
        'msg_2',
        'u4',
        [{ type: 'text', text: 'done' }],
        {
          input_tokens: 20,
          output_tokens: 4,
          cache_creation_input_tokens: 1,
        },
      )}${part('msg_2', 'u5', [{ type: 'tool_use', name: 'Read' }], {
        input_tokens: 20,
        output_tokens: 4,
        cache_creation_input_tokens: 1,
      })}`;
      expect(summarizeClaudeTranscript(two, SID)).toEqual({
        finalText: 'done',
        usage: {
          inputTokens: 20,
          outputTokens: 11,
          cacheCreationInputTokens: 6,
          messageCount: 3,
          assistantMessageCount: 2,
        },
        // Every row is this session's, newline-joined.
        transcriptJsonl: two.trim(),
      });
      // Truncation never leaves a lone surrogate.
      const emoji = `${'x'.repeat(WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT - 1)}\u{1F600}tail`;
      const cut = summarizeClaudeTranscript(line(emoji), SID).finalText;
      expect([cut.length, cut.isWellFormed()]).toEqual([
        WORKER_AGENT_CLAUDE_WORKER_RESULT_MAX_TEXT - 1,
        true,
      ]);
    });

    it('never maps ask/planMode to bypassPermissions and rejects null/invalid runtime values', () => {
      expect(resolveClaudeWorkerPermission()).toEqual({});
      expect(resolveClaudeWorkerPermission({ approvalMode: 'ask' })).toEqual(
        {},
      );
      expect(
        resolveClaudeWorkerPermission({
          planMode: true,
          approvalMode: 'full-access',
        }),
      ).toEqual({ permissionMode: 'plan' });
      expect(resolveClaudeWorkerPermission({ approvalMode: 'auto' })).toEqual({
        permissionMode: 'acceptEdits',
      });
      expect(
        resolveClaudeWorkerPermission({ approvalMode: 'full-access' }),
      ).toEqual({
        permissionMode: 'acceptEdits',
      });
      expect(
        resolveClaudeWorkerPermission({
          approvalMode: 'full-access',
          permission: { permissionMode: 'bypassPermissions', tools: ['Read'] },
        }),
      ).toEqual({
        tools: ['Read'],
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
      });

      const invalid: ResolveClaudeWorkerPermissionInput[] = [
        {
          approvalMode: 'ask',
          permission: { permissionMode: 'bypassPermissions' },
        },
        {
          approvalMode: 'ask',
          permission: { allowDangerouslySkipPermissions: true },
        },
        {
          approvalMode: 'auto',
          permission: { permissionMode: 'bypassPermissions' },
        },
        {
          planMode: true,
          approvalMode: 'full-access',
          permission: { permissionMode: 'bypassPermissions' },
        },
        { planMode: true, permission: { permissionMode: 'acceptEdits' } },
        {
          approvalMode: 'full-access',
          permission: {
            permissionMode: 'bypassPermissions',
            allowDangerouslySkipPermissions: false,
          },
        },
      ];
      for (const bad of invalid) {
        expect(() => resolveClaudeWorkerPermission(bad)).toThrow(
          ClaudeWorkerLaunchRefusedError,
        );
      }
      const malformed: unknown[] = [
        {
          approvalMode: 'full-access',
          planMode: null,
          permission: { permissionMode: 'bypassPermissions' },
        },
        { approvalMode: null },
        { permission: null },
        null,
        // Tool lists are validated at resolution: never null or malformed.
        { permission: { disallowedTools: null } },
        { permission: { tools: null } },
        { permission: { allowedTools: null } },
        { permission: { tools: 'Read' } },
        { permission: { allowedTools: [1] } },
        { permission: { disallowedTools: [''] } },
        { permission: { disallowedTools: ['Bash,Read'] } },
        { permission: { tools: ['Read\0'] } },
        { approvalMode: 'full-access', permission: { tools: [null] } },
        // Accessors are refused, so a value can never change between check
        // and use.
        {
          get approvalMode(): string {
            return 'full-access';
          },
        },
        {
          approvalMode: 'full-access',
          permission: {
            get permissionMode(): string {
              return 'bypassPermissions';
            },
          },
        },
        {
          approvalMode: 'full-access',
          permission: {
            get disallowedTools(): string[] {
              return ['Bash'];
            },
          },
        },
      ];
      for (const raw of malformed) {
        expect(() => {
          Reflect.apply(resolveClaudeWorkerPermission, undefined, [raw]);
        }).toThrow(ClaudeWorkerLaunchRefusedError);
      }
      // An approval mode that reads differently on each access cannot pass
      // validation as 'ask' and then enable bypass as 'full-access'.
      let reads = 0;
      const flip = {
        get approvalMode(): string {
          reads += 1;
          return reads === 1 ? 'ask' : 'full-access';
        },
        permission: { permissionMode: 'bypassPermissions' },
      };
      expect(() => {
        Reflect.apply(resolveClaudeWorkerPermission, undefined, [flip]);
      }).toThrow(ClaudeWorkerLaunchRefusedError);
      // Inherited values are not explicit: a prototype's full-access or
      // bypass never applies.
      const inherited: unknown = Object.assign(
        Object.create({ approvalMode: 'full-access' }),
        { permission: { permissionMode: 'bypassPermissions' } },
      );
      expect(() => {
        Reflect.apply(resolveClaudeWorkerPermission, undefined, [inherited]);
      }).toThrow(ClaudeWorkerLaunchRefusedError);
      class InheritedOverrides {}
      Object.assign(InheritedOverrides.prototype, {
        permissionMode: 'bypassPermissions',
        disallowedTools: null,
      });
      const inheritedOverrides: unknown = {
        approvalMode: 'full-access',
        permission: new InheritedOverrides(),
      };
      expect(
        Reflect.apply(resolveClaudeWorkerPermission, undefined, [
          inheritedOverrides,
        ]),
      ).toEqual({ permissionMode: 'acceptEdits' });
      // Tool lists are snapshotted: mutating the caller's array afterwards
      // does not widen the resolved permission.
      const callerTools = ['Read'];
      const resolved = resolveClaudeWorkerPermission({
        approvalMode: 'auto',
        permission: { tools: callerTools, disallowedTools: ['Bash'] },
      });
      callerTools.push('Bash');
      expect(resolved).toEqual({
        tools: ['Read'],
        disallowedTools: ['Bash'],
        permissionMode: 'acceptEdits',
      });
      // Launch argv never treats an explicit null deny list as empty.
      const argvBase = {
        platform: 'linux' as const,
        settingsPath: '/tmp/settings.json',
        mcpConfigPath: '/tmp/mcp.json',
        sessionId: SID,
        resumeExistingSession: false,
      };
      expect(buildClaudeWorkerArgs({ ...argvBase, permission: {} })).toContain(
        '--disallowedTools=ScheduleWakeup',
      );
      const nullDeny: unknown = JSON.parse('{"disallowedTools":null}');
      expect(() => {
        Reflect.apply(buildClaudeWorkerArgs, undefined, [
          { ...argvBase, permission: nullDeny },
        ]);
      }).toThrow(ClaudeWorkerLaunchRefusedError);
    });
  });
}
