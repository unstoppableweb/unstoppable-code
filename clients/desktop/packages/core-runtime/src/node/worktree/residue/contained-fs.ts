import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir, readlink, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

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
export function checkBudget(budget: ReadBudget): void {
  if (Date.now() >= budget.deadline || budget.signal?.aborted)
    throw new ResidueReadError('partial', 'time-budget');
}
export interface DiskEntry {
  name: Buffer;
  path: string;
  rawPath: Buffer;
  kind: 'directory' | 'file' | 'symlink' | 'other';
  stat: Stats;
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
const same = (a: Stats, b: Stats): boolean =>
  a.dev === b.dev && a.ino === b.ino;

/** Only read and incremental enumerate ports; no write-capable API is imported. */
export class ContainedResidueFs {
  private rootIdentity: Stats | undefined;
  readonly observations = new Map<string, string>();

  async presence(path: string): Promise<boolean> {
    await this.anchor(dirname(path));
    await lstat(Buffer.from(path));
    return true;
  }
  constructor(
    readonly root: string,
    readonly platform: 'darwin' | 'linux',
  ) {}

  private flags(directory: boolean): number {
    return (
      constants.O_RDONLY |
      constants.O_NONBLOCK |
      (directory ? constants.O_DIRECTORY : 0) |
      (this.platform === 'darwin' ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW)
    );
  }

  async anchor(path: string): Promise<Stats> {
    if (resolve(this.root) !== this.root) throw new ResidueReadError('unsafe');
    const suffix = relative(this.root, path);
    if (
      suffix === '..' ||
      suffix.startsWith(`..${sep}`) ||
      resolve(this.root, suffix) !== path
    )
      throw new ResidueReadError('unsafe');
    let cursor = this.root;
    let last = await lstat(Buffer.from(cursor));
    if (
      !last.isDirectory() ||
      last.isSymbolicLink() ||
      (await realpath(Buffer.from(cursor))) !== cursor
    )
      throw new ResidueReadError('unsafe', 'symlinked-root');
    if (this.rootIdentity && !same(last, this.rootIdentity))
      throw new ResidueReadError('unsafe');
    this.rootIdentity ??= last;
    for (const part of suffix.split(sep).filter(Boolean)) {
      cursor = join(cursor, part);
      last = await lstat(Buffer.from(cursor));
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
    const before = await this.anchor(path);
    const handle = await open(Buffer.from(path), this.flags(true));
    try {
      const opened = await handle.stat();
      if (
        !opened.isDirectory() ||
        !same(before, opened) ||
        !same(opened, await this.anchor(path)) ||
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
    const entries: DiskEntry[] = [];
    let vanished = false;
    let aliases = false;
    let acquired = false;
    try {
      checkBudget(budget);
      const handle = await this.directory(path);
      acquired = true;
      try {
        const identity = await handle.stat();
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
            let stat: Stats;
            try {
              stat = await lstat(rawPath);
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
              path: join(path, name.toString('utf8')),
              rawPath: Buffer.concat([Buffer.from(`${path}/`), name]),
              stat,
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
          if (!same(identity, await after.stat()))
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
  }

  async read(
    path: string,
    maxBytes: number,
    budget: ReadBudget,
    rawPath: Buffer = Buffer.from(path),
  ): Promise<Buffer> {
    let acquired = false;
    try {
      checkBudget(budget);
      const parent = await this.anchor(dirname(path));
      const before = await lstat(rawPath);
      if (!before.isFile() || before.isSymbolicLink())
        throw new ResidueReadError('unsafe');
      const handle = await open(rawPath, this.flags(false));
      acquired = true;
      try {
        const opened = await handle.stat();
        const current = await lstat(rawPath);
        if (
          !opened.isFile() ||
          !same(before, opened) ||
          !same(current, opened) ||
          current.isSymbolicLink() ||
          (await realpath(rawPath)) !== path ||
          !same(parent, await this.anchor(dirname(path))) ||
          (this.platform === 'linux' &&
            (await readlink(`/proc/self/fd/${handle.fd}`)) !== path)
        )
          throw new ResidueReadError('unsafe');
        if (opened.size > maxBytes)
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
        const end = await handle.stat();
        if (
          !same(opened, end) ||
          opened.size !== end.size ||
          opened.mtimeMs !== end.mtimeMs ||
          opened.ctimeMs !== end.ctimeMs ||
          !same(end, await lstat(rawPath)) ||
          !same(parent, await this.anchor(dirname(path)))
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
}
