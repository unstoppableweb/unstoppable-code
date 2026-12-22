import { createHash } from 'node:crypto';
import { constants as fsC } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  isSafeCapabilityPackagePath,
  pipelinePackageCacheSegments,
} from '@canopy/protocol/pipelines';
import { getDataDir } from './host';
import { CUSTOM_SOURCE_ID, getSkillDir } from './paths';
import { runSkillMutation } from './skill-mutations';

const NO_FOLLOW = fsC.O_NOFOLLOW ?? 0;
const SYM_ERR = 'Skill package path crosses a symbolic link';

export type FsNodeIdentity = {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly ctimeNs?: bigint;
  readonly mtimeNs?: bigint;
};
export type RecordedFileWrite = FsNodeIdentity & {
  readonly file: string;
  readonly sha256: string;
};
export type RecordedDirectoryCreation = FsNodeIdentity & {
  readonly directory: string;
};
export type RecordedFolderCreation = RecordedDirectoryCreation & {
  readonly files: Map<string, RecordedFileWrite>;
  readonly subfolders: Map<string, RecordedDirectoryCreation>;
};
export type InstallUndo = {
  createdFolders: RecordedFolderCreation[];
  createdSubfolders: RecordedDirectoryCreation[];
  writtenFiles: RecordedFileWrite[];
};
export type VerifiedFileRead = FsNodeIdentity & {
  readonly sha256: string;
  readonly bytes: Buffer;
};
export type FolderRemoveOptions = {
  signal?: AbortSignal;
  beforeCommit?: () => void;
};

export const isErrnoCode = (e: unknown, code: string): boolean =>
  typeof e === 'object' && e !== null && 'code' in e && e.code === code;
const sha256 = (b: Buffer): string =>
  createHash('sha256').update(b).digest('hex');
const nodeId = (s: BigIntStats, file: boolean): FsNodeIdentity => ({
  dev: s.dev,
  ino: s.ino,
  birthtimeNs: s.birthtimeNs,
  ...(file ? { ctimeNs: s.ctimeNs, mtimeNs: s.mtimeNs } : {}),
});
const sameId = (a: FsNodeIdentity, b: FsNodeIdentity): boolean =>
  a.ino !== 0n &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  ((a.birthtimeNs === 0n && b.birthtimeNs === 0n) ||
    a.birthtimeNs === b.birthtimeNs) &&
  (b.ctimeNs === undefined || a.ctimeNs === b.ctimeNs) &&
  (b.mtimeNs === undefined || a.mtimeNs === b.mtimeNs);
const childSegs = (root: string, target: string): string[] | null => {
  const r = path.resolve(root);
  const t = path.resolve(target);
  if (t === r) return [];
  const pfx = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return t.startsWith(pfx)
    ? t.slice(pfx.length).split(path.sep).filter(Boolean)
    : null;
};

export function assertSafeSkillFolderName(v: string, field: string): void {
  const bad =
    !v || v.length > 255 || /[/\\]/.test(v) || v === '.' || v === '..';
  if (bad || !isSafeCapabilityPackagePath(v))
    throw new Error(`Invalid ${field}`);
}

export function resolvePackageCachePath(digest: string): string {
  const root = path.resolve(getDataDir(), 'pipeline-packages', 'v1');
  const out = path.resolve(root, ...pipelinePackageCacheSegments(digest));
  if (path.dirname(out) !== path.resolve(root, 'packages'))
    throw new Error('Invalid packageDigest');
  return out;
}
async function statDir(p: string): Promise<FsNodeIdentity> {
  const s = await fs.lstat(p, { bigint: true });
  if (s.isSymbolicLink()) throw new Error(SYM_ERR);
  if (!s.isDirectory())
    throw new Error('Skill package path is not a directory');
  return nodeId(s, false);
}

/** Confines `target` lexically (exact case), across ancestor symlinks, and via `realpath`. */
export async function assertNoSymlinkBetween(
  root: string,
  target: string,
  strict = false,
): Promise<void> {
  const rRoot = path.resolve(root);
  const segs = childSegs(rRoot, target);
  if (!segs || (strict && segs.length === 0))
    throw new Error('Skill package path escapes its root');
  try {
    await statDir(rRoot);
  } catch (e) {
    if (isErrnoCode(e, 'ENOENT')) return;
    throw e;
  }
  let cur = rRoot;
  let deepest = rRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    try {
      if ((await fs.lstat(cur, { bigint: true })).isSymbolicLink())
        throw new Error(SYM_ERR);
      deepest = cur;
    } catch (e) {
      if (isErrnoCode(e, 'ENOENT')) break;
      throw e;
    }
  }
  if (!childSegs(await fs.realpath(rRoot), await fs.realpath(deepest)))
    throw new Error('Skill package path escapes its canonical root');
}

async function isLive(
  p: string,
  k: 'file' | 'dir',
  id: FsNodeIdentity,
): Promise<boolean> {
  const s = await fs.lstat(p, { bigint: true });
  return (
    !s.isSymbolicLink() &&
    sameId(nodeId(s, k === 'file'), id) &&
    (k === 'file' ? s.isFile() : s.isDirectory())
  );
}
async function rmMatch(
  root: string,
  p: string,
  k: 'file' | 'dir',
  id: FsNodeIdentity,
): Promise<boolean> {
  try {
    await assertNoSymlinkBetween(root, p, true);
    if (!(await isLive(p, k, id))) return false;
    await (k === 'file' ? fs.unlink(p) : fs.rmdir(p));
    return true;
  } catch (e) {
    return isErrnoCode(e, 'ENOENT');
  }
}

/** Confines ancestors under `root` BEFORE creating missing segments one-by-one. */
export async function mkdirConfined(
  root: string,
  targetDir: string,
  exclusive = false,
): Promise<RecordedDirectoryCreation[]> {
  const rRoot = path.resolve(root);
  const rTarget = path.resolve(targetDir);
  await assertNoSymlinkBetween(rRoot, rTarget, exclusive);
  const segs = childSegs(rRoot, rTarget) ?? [];
  const created: RecordedDirectoryCreation[] = [];
  let cur = rRoot;
  try {
    for (let i = 0; i < segs.length; i += 1) {
      cur = path.join(cur, segs[i]);
      let made = false;
      try {
        await fs.mkdir(cur, { recursive: false });
        made = true;
      } catch (e) {
        if (!isErrnoCode(e, 'EEXIST') || (exclusive && i === segs.length - 1))
          throw e;
      }
      const id = await statDir(cur);
      if (made) created.push({ directory: cur, ...id });
    }
    await assertNoSymlinkBetween(rRoot, rTarget, exclusive);
    return created;
  } catch (e) {
    for (const d of [...created].reverse())
      await rmMatch(rRoot, d.directory, 'dir', d);
    throw e;
  }
}

/**
 * CAN-9911 SEC C1: the creation record of a folder a writer has just created
 * with exactly `files` in it, as {@link rollBackInstall} verifies it: the
 * folder goes only while it still holds exactly these files, unchanged.
 */
export async function recordCreatedFolder(
  directory: string,
  files: readonly string[],
): Promise<RecordedFolderCreation> {
  const id = await statDir(directory);
  const recorded = new Map<string, RecordedFileWrite>();
  for (const rel of files) {
    const file = path.join(directory, rel);
    const read = await readRegularFileWithIdentity(file);
    if (!read) throw new Error('Skill folder file is not a regular file');
    const { dev, ino, birthtimeNs, ctimeNs, mtimeNs, sha256: h } = read;
    recorded.set(rel, {
      file,
      dev,
      ino,
      birthtimeNs,
      ctimeNs,
      mtimeNs,
      sha256: h,
    });
  }
  return { directory, ...id, files: recorded, subfolders: new Map() };
}

export async function readRegularFileWithIdentity(
  p: string,
): Promise<VerifiedFileRead | null> {
  const ls = await fs.lstat(p, { bigint: true });
  if (ls.isSymbolicLink() || !ls.isFile()) return null;
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(p, fsC.O_RDONLY | NO_FOLLOW);
  } catch (e) {
    if (isErrnoCode(e, 'ELOOP')) return null;
    throw e;
  }
  try {
    const s = await fh.stat({ bigint: true });
    if (!s.isFile() || !sameId(nodeId(s, true), nodeId(ls, true))) return null;
    const bytes = await fh.readFile();
    return { ...nodeId(s, true), sha256: sha256(bytes), bytes };
  } finally {
    await fh.close();
  }
}

export async function writeRegularFileWithIdentity(
  target: string,
  bytes: Buffer,
  mode: number,
  exclusive: boolean,
): Promise<RecordedFileWrite> {
  const dataDir = getDataDir();
  const p = path.resolve(target);
  await assertNoSymlinkBetween(dataDir, p, true);
  let fh: fs.FileHandle;
  let createdNew = false;
  try {
    const fl = fsC.O_WRONLY | fsC.O_CREAT | fsC.O_EXCL | NO_FOLLOW;
    fh = await fs.open(p, fl, mode);
    createdNew = true;
  } catch (e) {
    if (exclusive || !isErrnoCode(e, 'EEXIST')) throw e;
    const ls = await fs.lstat(p, { bigint: true });
    if (ls.isSymbolicLink() || !ls.isFile() || ls.nlink > 1n)
      throw new Error('Refusing non-regular or hard-linked write target');
    const fl = fsC.O_WRONLY | (fsC.O_NONBLOCK ?? 0) | NO_FOLLOW;
    fh = await fs.open(p, fl, mode);
    const s = await fh.stat({ bigint: true });
    if (!s.isFile() || s.nlink > 1n || s.dev !== ls.dev || s.ino !== ls.ino) {
      await fh.close().catch(() => {});
      throw new Error('Write target changed during open');
    }
    await fh.truncate(0);
  }
  let failed = false;
  let pre: FsNodeIdentity | null = null;
  try {
    pre = nodeId(await fh.stat({ bigint: true }), false);
    await fh.writeFile(bytes);
    const s = await fh.stat({ bigint: true });
    return { file: p, ...nodeId(s, true), sha256: sha256(bytes) };
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    await fh.close().catch(() => {});
    if (failed && createdNew && pre)
      await rmMatch(dataDir, p, 'file', pre).catch(() => false);
  }
}

type TreeNodes = {
  files: RecordedFileWrite[];
  subfolders: RecordedDirectoryCreation[];
};
type TreeAllow = (
  rel: string,
  kind: 'dir' | 'file',
  id: FsNodeIdentity,
  hash?: string,
) => boolean;

async function verifyTree(
  dir: string,
  prefix: string,
  allow: TreeAllow,
): Promise<TreeNodes | null> {
  const files: RecordedFileWrite[] = [];
  const subfolders: RecordedDirectoryCreation[] = [];
  try {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) return null;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        const s = await fs.lstat(abs, { bigint: true });
        const id = nodeId(s, false);
        if (s.isSymbolicLink() || !s.isDirectory() || !allow(rel, 'dir', id))
          return null;
        const child = await verifyTree(abs, rel, allow);
        if (!child) return null;
        subfolders.push({ directory: abs, ...id }, ...child.subfolders);
        files.push(...child.files);
      } else if (e.isFile()) {
        const cur = await readRegularFileWithIdentity(abs);
        if (!cur || !allow(rel, 'file', cur, cur.sha256)) return null;
        const { dev, ino, birthtimeNs, ctimeNs, mtimeNs, sha256: h } = cur;
        files.push({
          file: abs,
          dev,
          ino,
          birthtimeNs,
          ctimeNs,
          mtimeNs,
          sha256: h,
        });
      } else return null;
    }
    return { files, subfolders };
  } catch (e) {
    if (isErrnoCode(e, 'ENOENT')) return null;
    throw e;
  }
}
async function rmTree(
  root: string,
  dir: RecordedDirectoryCreation,
  t: TreeNodes,
): Promise<boolean> {
  for (const f of t.files) {
    try {
      await assertNoSymlinkBetween(root, f.file, true);
      if (!(await isLive(f.file, 'file', f))) return false;
    } catch (e) {
      if (!isErrnoCode(e, 'ENOENT')) return false;
    }
  }
  let ok = true;
  for (const f of t.files)
    if (!(await rmMatch(root, f.file, 'file', f))) ok = false;
  for (const d of [...t.subfolders].reverse())
    if (!(await rmMatch(root, d.directory, 'dir', d))) ok = false;
  return (await rmMatch(root, dir.directory, 'dir', dir)) && ok;
}
/** Rechecks ancestors and `{ dev, ino, birthtimeNs, ctimeNs, sha256 }` before removal. */
export async function rollBackInstall(undo: InstallUndo): Promise<boolean> {
  const dataDir = getDataDir();
  let ok = true;
  for (const f of [...undo.writtenFiles].reverse()) {
    try {
      await assertNoSymlinkBetween(dataDir, f.file, true);
      const cur = await readRegularFileWithIdentity(f.file);
      const match = cur && sameId(cur, f) && cur.sha256 === f.sha256;
      if (!match || !(await rmMatch(dataDir, f.file, 'file', f))) ok = false;
    } catch (e) {
      if (!isErrnoCode(e, 'ENOENT')) ok = false;
    }
  }
  // Subfolders go before whole folders: one an install added inside a
  // folder it also created must be gone before that folder's tree check.
  for (const s of [...undo.createdSubfolders].reverse())
    if (!(await rmMatch(dataDir, s.directory, 'dir', s))) ok = false;
  for (const folder of [...undo.createdFolders].reverse()) {
    try {
      await assertNoSymlinkBetween(dataDir, folder.directory, true);
      if (!(await isLive(folder.directory, 'dir', folder))) {
        ok = false;
        continue;
      }
    } catch (e) {
      if (!isErrnoCode(e, 'ENOENT')) ok = false;
      continue;
    }
    try {
      const v = await verifyTree(folder.directory, '', (rel, kind, id, h) => {
        const exp =
          kind === 'dir' ? folder.subfolders.get(rel) : folder.files.get(rel);
        return (
          exp !== undefined &&
          sameId(id, exp) &&
          (kind === 'dir' || h === ('sha256' in exp ? exp.sha256 : undefined))
        );
      });
      if (!v || !(await rmTree(dataDir, folder, v))) ok = false;
    } catch {
      ok = false;
    }
  }
  return ok;
}
export async function removeMaterializedSkillFolderInStoreUnlocked(
  localName: string,
  files: readonly { readonly path: string; readonly sha256: string }[],
  opts: FolderRemoveOptions = {},
): Promise<'removed' | 'kept' | 'missing'> {
  assertSafeSkillFolderName(localName, 'skillName');
  opts.signal?.throwIfAborted();
  const dataDir = getDataDir();
  const folder = getSkillDir(CUSTOM_SOURCE_ID, localName);
  await assertNoSymlinkBetween(dataDir, path.dirname(folder));
  let stat: FsNodeIdentity;
  try {
    const s = await fs.lstat(folder, { bigint: true });
    if (s.isSymbolicLink() || !s.isDirectory()) return 'kept';
    stat = nodeId(s, false);
  } catch (e) {
    if (isErrnoCode(e, 'ENOENT')) return 'missing';
    throw e;
  }
  const hashes = new Map<string, Set<string>>();
  const dirs = new Set<string>();
  for (const f of files) {
    hashes.set(f.path, (hashes.get(f.path) ?? new Set()).add(f.sha256));
    for (let i = f.path.indexOf('/'); i !== -1; i = f.path.indexOf('/', i + 1))
      dirs.add(f.path.slice(0, i));
  }
  const v = await verifyTree(folder, '', (rel, kind, _id, h) =>
    kind === 'dir'
      ? dirs.has(rel)
      : h !== undefined && Boolean(hashes.get(rel)?.has(h)),
  );
  if (!v) return 'kept';
  await assertNoSymlinkBetween(dataDir, path.dirname(folder));
  const id: RecordedDirectoryCreation = { directory: folder, ...stat };
  try {
    if (!(await isLive(folder, 'dir', id))) return 'kept';
  } catch (e) {
    if (isErrnoCode(e, 'ENOENT')) return 'missing';
    throw e;
  }
  opts.signal?.throwIfAborted();
  opts.beforeCommit?.();
  return (await rmTree(dataDir, id, v)) ? 'removed' : 'kept';
}
export async function removeMaterializedSkillFolderInStore(
  localName: string,
  files: readonly { readonly path: string; readonly sha256: string }[],
  opts: FolderRemoveOptions = {},
): Promise<'removed' | 'kept' | 'missing'> {
  assertSafeSkillFolderName(localName, 'skillName');
  return runSkillMutation(() =>
    removeMaterializedSkillFolderInStoreUnlocked(localName, files, opts),
  );
}
