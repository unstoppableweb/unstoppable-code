import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const PIPELINE_HOST_RUN_TEMP_DIR = 'canopy-exec';

export interface RunTempRootEntry {
  readonly isDirectory: boolean;
  readonly uid: number;
  readonly mode: number;
}

export interface RunTempRootFileSystem {
  lstat(target: string): RunTempRootEntry | null;
  mkdir(target: string): void;
  mkdirp(target: string): void;
  chmod(target: string, mode: number): void;
  mkdtemp(prefix: string): string;
}

export interface RunTempRootOptions {
  readonly tmpdir?: string;
  readonly uid?: number | null;
  readonly fileSystem?: RunTempRootFileSystem;
  readonly warn?: (message: string) => void;
}

const OWNER_ONLY = 0o700;
const PERMISSIONS = 0o777;

const nodeFileSystem: RunTempRootFileSystem = {
  lstat(target) {
    const stats = fs.lstatSync(target, { throwIfNoEntry: false });
    return stats === undefined
      ? null
      : { isDirectory: stats.isDirectory(), uid: stats.uid, mode: stats.mode };
  },
  mkdir(target) {
    fs.mkdirSync(target, { mode: OWNER_ONLY });
  },
  mkdirp(target) {
    fs.mkdirSync(target, { recursive: true });
  },
  chmod(target, mode) {
    fs.chmodSync(target, mode);
  },
  mkdtemp(prefix) {
    return fs.mkdtempSync(prefix);
  },
};

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

const warned = new Set<string>();

function defaultWarn(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message, details: { code: 'CANOPY_RUN_TEMP_ROOT' } })}\n`,
  );
}

function ownedFolder(
  fileSystem: RunTempRootFileSystem,
  target: string,
  uid: number,
): boolean {
  const entry = fileSystem.lstat(target);
  if (entry === null || !entry.isDirectory || entry.uid !== uid) return false;
  if ((entry.mode & PERMISSIONS) === OWNER_ONLY) return true;
  try {
    fileSystem.chmod(target, OWNER_ONLY);
    return true;
  } catch {
    return false;
  }
}

function claimFolder(
  fileSystem: RunTempRootFileSystem,
  target: string,
  uid: number,
): boolean {
  if (fileSystem.lstat(target) === null) {
    try {
      try {
        fileSystem.mkdir(target);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
        fileSystem.mkdirp(path.dirname(target));
        fileSystem.mkdir(target);
      }
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') return false;
    }
  }
  return ownedFolder(fileSystem, target, uid);
}

const freshRoots = new Map<string, string>();

export function resolvePipelineHostRunTempRoot(
  options: RunTempRootOptions = {},
): string {
  const tmpdir = options.tmpdir ?? os.tmpdir();
  const uid = options.uid === undefined ? currentUid() : options.uid;
  const preferred = path.join(tmpdir, PIPELINE_HOST_RUN_TEMP_DIR);
  if (uid === null) return preferred;
  const fileSystem = options.fileSystem ?? nodeFileSystem;
  const warn = options.warn ?? defaultWarn;
  try {
    if (claimFolder(fileSystem, preferred, uid)) return preferred;
    const perAccount = `${preferred}-${uid}`;
    if (claimFolder(fileSystem, perAccount, uid)) {
      warn(
        `${preferred} belongs to another account or is not a folder; workflow runs keep their files in ${perAccount}.`,
      );
      return perAccount;
    }
    const fresh = freshRoots.get(preferred);
    if (fresh !== undefined && ownedFolder(fileSystem, fresh, uid))
      return fresh;
    const made = fileSystem.mkdtemp(`${perAccount}-`);
    if (!ownedFolder(fileSystem, made, uid))
      throw new Error(`${made} is not a private folder.`);
    freshRoots.set(preferred, made);
    warn(
      `${preferred} and ${perAccount} belong to another account or are not folders; workflow runs keep their files in ${made}.`,
    );
    return made;
  } catch (error) {
    warn(
      `No private folder for workflow run files under ${tmpdir} (${error instanceof Error ? error.message : String(error)}); using ${preferred}.`,
    );
    return preferred;
  }
}

export function predictPipelineHostRunTempRoot(
  options: RunTempRootOptions & { readonly tmpdir: string },
): string | undefined {
  const uid = options.uid === undefined ? currentUid() : options.uid;
  const preferred = path.join(options.tmpdir, PIPELINE_HOST_RUN_TEMP_DIR);
  if (uid === null) return preferred;
  const fileSystem = options.fileSystem ?? nodeFileSystem;
  const claimable = (target: string): boolean => {
    const entry = fileSystem.lstat(target);
    return entry === null || (entry.isDirectory && entry.uid === uid);
  };
  try {
    if (claimable(preferred)) return preferred;
    const perAccount = `${preferred}-${uid}`;
    return claimable(perAccount) ? perAccount : undefined;
  } catch {
    return undefined;
  }
}
