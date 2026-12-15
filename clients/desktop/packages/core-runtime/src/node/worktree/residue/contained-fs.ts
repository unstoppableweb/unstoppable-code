import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, readlink, realpath } from 'node:fs/promises';
import { posix, win32, type PlatformPath } from 'node:path';
import type { W5ConfinedFileRead } from '../../w5/commit-log/capture-contract';

export type ResiduePlatform = 'darwin' | 'linux' | 'win32';
export type ReadFailureState =
  | 'absent'
  | 'unsafe'
  | 'unreadable'
  | 'oversized'
  | 'partial';
export class ResidueReadError extends Error {
  constructor(
    readonly state: ReadFailureState,
    readonly reason:
      | 'symlinked-root'
      | 'not-directory'
      | 'root-changed'
      | 'permission'
      | 'time-budget'
      | 'entry-budget'
      | 'marker-budget'
      | 'marker-oversized' = 'root-changed',
  ) {
    super(`Residue read refused: ${state}`);
  }
}
export function ioError(error: unknown): ResidueReadError {
  if (error instanceof ResidueReadError) return error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined;
  if (code === 'ENOENT') return new ResidueReadError('absent');
  if (code === 'ELOOP') return new ResidueReadError('unsafe', 'symlinked-root');
  return new ResidueReadError('unreadable', 'permission');
}
export interface ReadBudget {
  deadline: number;
  signal?: AbortSignal;
  entries: number;
  entryLimit: number;
  markerBytes: number;
}
/** Aggregate bytes one report may read from owner markers. */
const MARKER_BYTE_BUDGET = 32 * 1024 * 1024;

/*
 * Windows (CAN-9905). Node cannot open a Windows directory handle, so every
 * Windows listing, presence probe and marker read goes through the host's
 * asynchronous handle-confined calls (the owned-child addon's
 * `listConfinedDirectory` and `readConfinedFileAsync`, run on a libuv pool
 * thread). They open the trusted data root, check its final path, then open
 * every component below it relative to its parent's handle on the root's
 * volume and refuse every reparse point; file reads also require a single-link
 * file whose identity is unchanged across the read, so neither a swapped
 * junction nor a hard link to an outside file can leak a name or a byte.
 * No Windows path reaches `lstat`, `realpath`, `opendir` or `open` here, and
 * there is no pathname fallback: a missing port refuses the whole report.
 */

/** The addon's own bound on one listing. */
const WIN32_CONFINED_MAX_ENTRIES = 65_536;
/** The NT path limit, in UTF-16 units, as the addon bounds a request. */
const WIN32_CONFINED_PATH_MAX_CHARS = 32_767;
/** The longest device prefix the addon adds: `\\?\UNC\` less `\\`. */
const WIN32_CONFINED_PREFIX_CHARS = 6;
const WIN32_CONFINED_MAX_NAME_CHARS = 255;
// eslint-disable-next-line no-control-regex -- control characters are refused
const WIN32_CONFINED_NAME_FORBIDDEN = /[\u0000-\u001f\\/:*?"<>|]/;
// The base before any extension, less trailing spaces; ASCII case only, as the
// addon folds it.
const WIN32_CONFINED_RESERVED_NAME =
  /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3]|CONIN\$|CONOUT\$) *(?:\.|$)/i;

export type ResidueConfinedEntryKind = 'file' | 'directory' | 'reparse';
export interface ResidueConfinedEntry {
  readonly name: string;
  readonly kind: ResidueConfinedEntryKind;
  readonly size: number;
}
export type ResidueConfinedListing =
  | {
      readonly state: 'listed';
      readonly entries: readonly ResidueConfinedEntry[];
      readonly truncated: boolean;
    }
  | { readonly state: 'absent' | 'root-unavailable' | 'root-changed' }
  | {
      readonly state: 'unreadable';
      readonly reason: 'unsafe-path' | 'not-directory' | 'io';
    }
  | { readonly state: 'unavailable' };
export type ResidueConfinedRead =
  | W5ConfinedFileRead
  | { readonly state: 'unavailable' };

/**
 * The host's asynchronous handle-confined Windows calls; structurally the
 * owned-child addon's `WindowsConfinedFs` (`@canopy/core-platform`).
 */
export interface ResidueConfinedFs {
  readonly available: boolean;
  listDirectory(
    root: string,
    components: readonly string[],
    limit: number,
  ): Promise<ResidueConfinedListing>;
  readFile(
    root: string,
    components: readonly string[],
    maxBytes: number,
  ): Promise<ResidueConfinedRead>;
}
/** Loads the host's calls on first use; null where they are unavailable. */
export type ResidueConfinedFsSource = () => ResidueConfinedFs | null;

export function checkBudget(budget: ReadBudget): void {
  if (Date.now() >= budget.deadline || budget.signal?.aborted)
    throw new ResidueReadError('partial', 'time-budget');
}
export interface DiskEntry {
  name: Buffer;
  path: string;
  rawPath: Buffer;
  kind: 'directory' | 'file' | 'symlink' | 'other';
  /** What a changed entry changes; compared between the two owner captures. */
  identity: string;
  /**
   * Last modification, when the host reports it. Windows confined listings do
   * not, so a Windows entry is never old enough to classify as an orphan.
   */
  mtimeMs: number | undefined;
}
export interface Listing {
  entries: DiskEntry[];
  state: 'scanned' | 'absent' | 'partial' | 'unsafe';
  reason?:
    | 'symlinked-root'
    | 'not-directory'
    | 'root-changed'
    | 'permission'
    | 'time-budget'
    | 'entry-budget';
  vanished: boolean;
  aliases: boolean;
}
const O_NOFOLLOW_ANY = 0x20000000;
const same = (a: BigIntStats, b: BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino;

function stripWindowsLongPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:\\/.test(value)) return value.slice(4);
  return value;
}

function isValidWindowsPath(value: string): boolean {
  if (!value || value.includes('\0') || value.includes('/')) return false;
  const stripped = stripWindowsLongPrefix(value);
  if (stripped.startsWith('\\\\?\\') || stripped.startsWith('\\\\.\\'))
    return false;
  const isDrive = /^[A-Za-z]:\\/.test(stripped);
  const isUnc = /^\\\\[^\\?.][^\\]*\\[^\\]+(?:\\|$)/.test(stripped);
  if (!isDrive && !isUnc) return false;
  if ((isDrive ? stripped.slice(2) : stripped).includes(':')) return false;
  return win32.resolve(stripped) === stripped;
}

/**
 * One component the Windows confined addon accepts (confined_read_win.c
 * `cr_valid_name`): any Win32 name, Unicode and spaces included, of 1-255
 * UTF-16 units, without a control character, `\`, `/`, `:` (streams),
 * wildcard syntax, a trailing dot or space (so never `.` or `..`) or a
 * reserved device name such as `CON` or `nul.txt`.
 */
function isConfinedWindowsName(part: string): boolean {
  return (
    part.length > 0 &&
    part.length <= WIN32_CONFINED_MAX_NAME_CHARS &&
    !WIN32_CONFINED_NAME_FORBIDDEN.test(part) &&
    !part.endsWith('.') &&
    !part.endsWith(' ') &&
    !WIN32_CONFINED_RESERVED_NAME.test(part)
  );
}

/** Platform-aware canonical path equality: exact on POSIX, case-insensitive on Windows. */
function sameResiduePath(
  a: string,
  b: string,
  platform: ResiduePlatform,
): boolean {
  if (platform !== 'win32') return a === b;
  if (!isValidWindowsPath(a) || !isValidWindowsPath(b)) return false;
  return (
    stripWindowsLongPrefix(a).toUpperCase() ===
    stripWindowsLongPrefix(b).toUpperCase()
  );
}

/**
 * Normalizes a persisted host path (which may use forward slashes on Windows)
 * for comparison against a canonical residue path on the same platform.
 */
export function samePersistedResiduePath(
  persisted: string,
  canonical: string,
  platform: ResiduePlatform,
): boolean {
  if (platform !== 'win32') return persisted === canonical;
  if (!persisted || persisted.includes('\0')) return false;
  const normalized = persisted.replace(/\//g, '\\');
  if (!isValidWindowsPath(normalized)) return false;
  return sameResiduePath(normalized, canonical, 'win32');
}

/** A Windows request: the data root and every relative component below it. */
interface ConfinedTarget {
  readonly root: string;
  readonly components: readonly string[];
}

/** The refusal a non-success confined state maps to. */
function confinedRefusal(
  state: Exclude<
    ResidueConfinedListing['state'] | ResidueConfinedRead['state'],
    'listed' | 'present' | 'too-large'
  >,
  reason?: string,
): ResidueReadError {
  switch (state) {
    case 'absent':
      return new ResidueReadError('absent');
    case 'root-changed':
    case 'root-unavailable':
    case 'unavailable':
      return new ResidueReadError('unsafe', 'root-changed');
    case 'unreadable':
      if (reason === 'unsafe-path')
        return new ResidueReadError('unsafe', 'symlinked-root');
      if (reason === 'not-directory')
        return new ResidueReadError('unsafe', 'not-directory');
      if (reason === 'not-file') return new ResidueReadError('unsafe');
      return new ResidueReadError('unreadable', 'permission');
  }
}

/** Only read and incremental enumerate ports; no write-capable API is imported. */
export class ContainedResidueFs {
  private rootIdentity: BigIntStats | undefined;
  readonly observations = new Map<string, string>();
  private readonly pathMod: PlatformPath;

  constructor(
    readonly root: string,
    readonly platform: ResiduePlatform,
    private readonly confined?: ResidueConfinedFs,
  ) {
    this.pathMod = platform === 'win32' ? win32 : posix;
  }

  join(...parts: string[]): string {
    return this.pathMod.join(...parts);
  }

  joinRaw(rawDir: Buffer, child: string): Buffer {
    return this.platform === 'win32'
      ? Buffer.from(win32.join(rawDir.toString('utf8'), child), 'utf8')
      : Buffer.concat([rawDir, Buffer.from(`/${child}`)]);
  }

  /** The Windows port; its absence refuses rather than reading by path. */
  private port(): ResidueConfinedFs {
    if (!this.confined?.available) throw new ResidueReadError('unsafe');
    return this.confined;
  }

  /**
   * Splits `path` below the data root into that root and all relative
   * components, validated against the addon's Win32 name and NT path-length
   * bounds. Every component is walked from the data root through relative
   * handle opens without splitting onto a deeper root.
   */
  private confinedTarget(path: string): ConfinedTarget {
    if (!isValidWindowsPath(this.root) || !isValidWindowsPath(path))
      throw new ResidueReadError('unsafe');
    const root = stripWindowsLongPrefix(this.root);
    const target = stripWindowsLongPrefix(path);
    const suffix = win32.relative(root, target);
    if (
      suffix === '..' ||
      suffix.startsWith('..\\') ||
      win32.isAbsolute(suffix) ||
      /^[A-Za-z]:/.test(suffix) ||
      !sameResiduePath(win32.resolve(root, suffix), target, 'win32')
    )
      throw new ResidueReadError('unsafe');
    const parts = suffix ? suffix.split('\\') : [];
    let chars = WIN32_CONFINED_PREFIX_CHARS + root.length;
    if (chars >= WIN32_CONFINED_PATH_MAX_CHARS)
      throw new ResidueReadError('unsafe');
    for (const part of parts) {
      if (!isConfinedWindowsName(part)) throw new ResidueReadError('unsafe');
      chars += part.length + 1;
      if (chars >= WIN32_CONFINED_PATH_MAX_CHARS)
        throw new ResidueReadError('unsafe');
    }
    return { root, components: parts };
  }

  async presence(path: string): Promise<boolean> {
    if (this.platform === 'win32') {
      const target = this.confinedTarget(path);
      if (target.components.length === 0) throw new ResidueReadError('unsafe');
      // A zero-byte read opens the name confined and reads nothing past it.
      const result = await this.port().readFile(
        target.root,
        target.components,
        0,
      );
      if (result.state === 'present' || result.state === 'too-large')
        return true;
      // A directory by that name is present, as POSIX lstat reports it.
      if (result.state === 'unreadable' && result.reason === 'not-file')
        return true;
      throw confinedRefusal(
        result.state,
        result.state === 'unreadable' ? result.reason : undefined,
      );
    }
    await this.anchorPosix(posix.dirname(path));
    await lstat(Buffer.from(path), { bigint: true });
    return true;
  }

  private flags(directory: boolean): number {
    return (
      constants.O_RDONLY |
      constants.O_NONBLOCK |
      (directory ? constants.O_DIRECTORY : 0) |
      (this.platform === 'darwin' ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW)
    );
  }

  /** Refuses unless `path` is a directory reached without any link. */
  async anchor(path: string): Promise<void> {
    if (this.platform === 'win32') {
      const target = this.confinedTarget(path);
      // A zero-entry listing walks the same confined handles as a full one.
      const result = await this.port().listDirectory(
        target.root,
        target.components,
        0,
      );
      if (result.state !== 'listed')
        throw confinedRefusal(
          result.state,
          result.state === 'unreadable' ? result.reason : undefined,
        );
      return;
    }
    await this.anchorPosix(path);
  }

  private async anchorPosix(path: string): Promise<BigIntStats> {
    if (posix.resolve(this.root) !== this.root)
      throw new ResidueReadError('unsafe');
    const suffix = posix.relative(this.root, path);
    if (
      suffix === '..' ||
      suffix.startsWith('../') ||
      posix.isAbsolute(suffix) ||
      posix.resolve(this.root, suffix) !== path
    )
      throw new ResidueReadError('unsafe');
    let cursor = this.root;
    let last = await lstat(Buffer.from(cursor), { bigint: true });
    if (
      !last.isDirectory() ||
      last.isSymbolicLink() ||
      (await realpath(Buffer.from(cursor))) !== cursor
    )
      throw new ResidueReadError('unsafe', 'symlinked-root');
    if (this.rootIdentity && !same(last, this.rootIdentity))
      throw new ResidueReadError('unsafe');
    this.rootIdentity ??= last;
    for (const part of suffix.split('/').filter(Boolean)) {
      cursor = posix.join(cursor, part);
      last = await lstat(Buffer.from(cursor), { bigint: true });
      if (
        last.isSymbolicLink() ||
        (await realpath(Buffer.from(cursor))) !== cursor
      )
        throw new ResidueReadError('unsafe', 'symlinked-root');
      if (!last.isDirectory())
        throw new ResidueReadError('unsafe', 'not-directory');
    }
    return last;
  }

  private async directory(
    path: string,
  ): Promise<Awaited<ReturnType<typeof open>>> {
    const before = await this.anchorPosix(path);
    const handle = await open(Buffer.from(path), this.flags(true));
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isDirectory() ||
        !same(before, opened) ||
        !same(opened, await this.anchorPosix(path)) ||
        (this.platform === 'linux' &&
          (await readlink(`/proc/self/fd/${handle.fd}`)) !== path)
      )
        throw new ResidueReadError('unsafe');
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async list(
    path: string,
    budget: ReadBudget,
    limit = budget.entryLimit,
  ): Promise<Listing> {
    if (this.platform === 'win32') return this.listWindows(path, budget, limit);
    const entries: DiskEntry[] = [];
    let vanished = false;
    let aliases = false;
    let acquired = false;
    try {
      checkBudget(budget);
      const handle = await this.directory(path);
      acquired = true;
      try {
        const identity = await handle.stat({ bigint: true });
        // Darwin cannot opendir /dev/fd. A swap restored during pathname listing
        // can evade this before/after identity check: wrong names only, no content.
        // Marker reads independently use whole-path no-follow opens.
        const listingPath =
          this.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : path;
        // opendir accepts string encodings, unlike readdir's buffer overload.
        // latin1 maps each raw filename byte reversibly to one code unit.
        const dir = await opendir(listingPath, {
          encoding: 'latin1',
          bufferSize: 32,
        });
        let reason: Listing['reason'];
        const seen = new Set<string>();
        try {
          while (true) {
            checkBudget(budget);
            if (
              budget.entries >= budget.entryLimit ||
              entries.length >= limit
            ) {
              reason = 'entry-budget';
              break;
            }
            const entry = await dir.read();
            if (entry === null) break;
            budget.entries += 1;
            const name = Buffer.from(entry.name, 'latin1');
            const rawPath = Buffer.concat([
              Buffer.from(`${listingPath}/`),
              name,
            ]);
            let stat: BigIntStats;
            try {
              stat = await lstat(rawPath, { bigint: true });
            } catch (error) {
              if (ioError(error).state === 'absent') {
                vanished = true;
                continue;
              }
              reason = 'permission';
              break;
            }
            const key = `${stat.dev}:${stat.ino}`;
            if (seen.has(key)) {
              aliases = true;
              continue;
            }
            seen.add(key);
            entries.push({
              name,
              path: posix.join(path, name.toString('utf8')),
              rawPath: Buffer.concat([Buffer.from(`${path}/`), name]),
              identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
              mtimeMs: Number(stat.mtimeMs),
              kind: stat.isSymbolicLink()
                ? 'symlink'
                : stat.isDirectory()
                  ? 'directory'
                  : stat.isFile()
                    ? 'file'
                    : 'other',
            });
          }
        } catch (error) {
          if (error instanceof ResidueReadError && error.state === 'partial')
            reason = 'time-budget';
          else throw error;
        } finally {
          await dir.close();
        }
        const after = await this.directory(path);
        try {
          if (!same(identity, await after.stat({ bigint: true })))
            throw new ResidueReadError('unsafe');
        } finally {
          await after.close();
        }
        return {
          entries,
          state: reason ? 'partial' : 'scanned',
          ...(reason && { reason }),
          vanished,
          aliases,
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      return this.listingError(error, acquired, vanished, aliases);
    }
  }

  /**
   * One confined listing of the directory's own handle: names come from the
   * handle the addon walked to, never from a pathname re-resolved later.
   */
  private async listWindows(
    path: string,
    budget: ReadBudget,
    limit: number,
  ): Promise<Listing> {
    try {
      checkBudget(budget);
      const target = this.confinedTarget(path);
      const room = Math.min(
        limit,
        budget.entryLimit - budget.entries,
        WIN32_CONFINED_MAX_ENTRIES,
      );
      if (room <= 0)
        return {
          entries: [],
          state: 'partial',
          reason: 'entry-budget',
          vanished: false,
          aliases: false,
        };
      const result = await this.port().listDirectory(
        target.root,
        target.components,
        room,
      );
      if (result.state !== 'listed')
        throw confinedRefusal(
          result.state,
          result.state === 'unreadable' ? result.reason : undefined,
        );
      budget.entries += result.entries.length;
      const entries: DiskEntry[] = [];
      // NTFS is case-insensitive by default; two names one folding apart are
      // aliases a case-sensitive directory can hold.
      const seen = new Set<string>();
      let aliases = false;
      for (const entry of result.entries) {
        const folded = entry.name.toUpperCase();
        if (seen.has(folded)) {
          aliases = true;
          continue;
        }
        seen.add(folded);
        const child = win32.join(path, entry.name);
        entries.push({
          name: Buffer.from(entry.name, 'utf8'),
          path: child,
          rawPath: Buffer.from(child, 'utf8'),
          identity: `${entry.kind}:${entry.size}`,
          mtimeMs: undefined,
          // A reparse point (symlink, junction, mount point) is never followed.
          kind:
            entry.kind === 'reparse'
              ? 'symlink'
              : entry.kind === 'directory'
                ? 'directory'
                : 'file',
        });
      }
      let reason: Listing['reason'];
      if (result.truncated) reason = 'entry-budget';
      else if (Date.now() >= budget.deadline || budget.signal?.aborted)
        reason = 'time-budget';
      return {
        entries,
        state: reason ? 'partial' : 'scanned',
        ...(reason && { reason }),
        vanished: false,
        aliases,
      };
    } catch (error) {
      return this.listingError(error, false, false, false);
    }
  }

  private listingError(
    error: unknown,
    acquired: boolean,
    vanished: boolean,
    aliases: boolean,
  ): Listing {
    const refusal = ioError(error);
    if (acquired && refusal.state !== 'partial')
      return {
        entries: [],
        state: 'unsafe',
        reason: 'root-changed',
        vanished,
        aliases,
      };
    return {
      entries: [],
      state:
        refusal.state === 'absent'
          ? 'absent'
          : refusal.state === 'unsafe'
            ? 'unsafe'
            : 'partial',
      ...(refusal.state !== 'absent' && {
        reason:
          refusal.reason === 'marker-budget' ||
          refusal.reason === 'marker-oversized'
            ? 'permission'
            : refusal.reason,
      }),
      vanished,
      aliases,
    };
  }

  async read(
    path: string,
    maxBytes: number,
    budget: ReadBudget,
    rawPath: Buffer = Buffer.from(path),
  ): Promise<Buffer> {
    if (this.platform === 'win32')
      return this.readWindows(path, maxBytes, budget);
    let acquired = false;
    try {
      checkBudget(budget);
      const parent = await this.anchorPosix(posix.dirname(path));
      const before = await lstat(rawPath, { bigint: true });
      if (!before.isFile() || before.isSymbolicLink())
        throw new ResidueReadError('unsafe');
      const handle = await open(rawPath, this.flags(false));
      acquired = true;
      try {
        const opened = await handle.stat({ bigint: true });
        const current = await lstat(rawPath, { bigint: true });
        if (
          !opened.isFile() ||
          !same(before, opened) ||
          !same(current, opened) ||
          current.isSymbolicLink() ||
          (await realpath(rawPath)) !== path ||
          !same(parent, await this.anchorPosix(posix.dirname(path))) ||
          (this.platform === 'linux' &&
            (await readlink(`/proc/self/fd/${handle.fd}`)) !== path)
        )
          throw new ResidueReadError('unsafe');
        if (opened.size > BigInt(maxBytes))
          throw new ResidueReadError('oversized', 'marker-oversized');
        const chunks: Buffer[] = [];
        let total = 0;
        while (true) {
          checkBudget(budget);
          const left = MARKER_BYTE_BUDGET - budget.markerBytes;
          if (left <= 0) throw new ResidueReadError('partial', 'marker-budget');
          // One byte past either limit is enough to detect the overrun.
          const chunk = Buffer.alloc(
            Math.min(65536, maxBytes - total + 1, left + 1),
          );
          const { bytesRead } = await handle.read(chunk);
          if (!bytesRead) break;
          total += bytesRead;
          budget.markerBytes += bytesRead;
          if (total > maxBytes)
            throw new ResidueReadError('oversized', 'marker-oversized');
          if (budget.markerBytes > MARKER_BYTE_BUDGET)
            throw new ResidueReadError('partial', 'marker-budget');
          chunks.push(chunk.subarray(0, bytesRead));
        }
        const end = await handle.stat({ bigint: true });
        if (
          !same(opened, end) ||
          opened.size !== end.size ||
          opened.mtimeMs !== end.mtimeMs ||
          opened.ctimeMs !== end.ctimeMs ||
          !same(end, await lstat(rawPath, { bigint: true })) ||
          !same(parent, await this.anchorPosix(posix.dirname(path)))
        )
          throw new ResidueReadError('unsafe');
        this.observations.set(
          path,
          `${end.dev}:${end.ino}:${end.size}:${end.mtimeMs}:${end.ctimeMs}`,
        );
        return Buffer.concat(chunks);
      } finally {
        await handle.close();
      }
    } catch (error) {
      const refusal = ioError(error);
      if (acquired && refusal.state === 'absent')
        throw new ResidueReadError('unreadable');
      throw refusal;
    }
  }

  /** One confined asynchronous read, bounded by the marker and byte budgets. */
  private async readWindows(
    path: string,
    maxBytes: number,
    budget: ReadBudget,
  ): Promise<Buffer> {
    checkBudget(budget);
    const left = MARKER_BYTE_BUDGET - budget.markerBytes;
    if (left <= 0) throw new ResidueReadError('partial', 'marker-budget');
    const target = this.confinedTarget(path);
    if (target.components.length === 0) throw new ResidueReadError('unsafe');
    const result = await this.port().readFile(
      target.root,
      target.components,
      Math.min(maxBytes, left),
    );
    checkBudget(budget);
    switch (result.state) {
      case 'present': {
        const length = result.bytes.byteLength;
        if (length > maxBytes)
          throw new ResidueReadError('oversized', 'marker-oversized');
        if (length > left)
          throw new ResidueReadError('partial', 'marker-budget');
        budget.markerBytes += length;
        // The content hash is the identity; a confined read has no other.
        this.observations.set(path, `win32:${length}`);
        return Buffer.from(
          result.bytes.buffer,
          result.bytes.byteOffset,
          length,
        );
      }
      case 'too-large':
        throw left < maxBytes
          ? new ResidueReadError('partial', 'marker-budget')
          : new ResidueReadError('oversized', 'marker-oversized');
      case 'unreadable':
        throw confinedRefusal(result.state, result.reason);
      default:
        throw confinedRefusal(result.state);
    }
  }
}
