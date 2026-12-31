import { constants as fsConstants } from 'node:fs';
import { lstat, open as openFile, realpath } from 'node:fs/promises';
import { isSea } from 'node:sea';
import {
  copyChildFailed,
  createMainFileCopier,
  type CopyMainFile,
  type MainFileCopierLaunch,
  nonBlockFlag,
  readAtMost,
} from '@canopy/core-runtime/node/sqlite-store/main-file-copier';
import { runMainFileCopierProcess } from '@canopy/core-runtime/node/sqlite-store/main-file-copier-child';

/*
 * The daemon's SQLite main-file copier role (CAN-7173): a single executable
 * cannot run a script, so the daemon launches itself with a fixed role
 * argument. Identity is build facts plus an executable pin: the staged
 * `<executable>.identity.json` must repeat the compiled brand, build ID and
 * flavor (not the version: the build writes the package version there, while
 * the daemon compiles CANOPY_VERSION), and the executable must keep its dev,
 * ino, size and mtime from launcher creation. This does not prove the bytes,
 * and Node cannot spawn by descriptor, so the pin is by pathname: a same-user
 * writer can replace the executable between the check and the spawn (L1).
 * A source run (not a single executable) has no copier.
 */

declare const __CANOPY_DAEMON_BUILD_BRAND_ID__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_ID__: string | undefined;
declare const __CANOPY_DAEMON_BUILD_FLAVOR__: string | undefined;

export const SQLITE_MAIN_COPIER_ROLE = '__sqlite-main-copier';

const IDENTITY_MAX_BYTES = 16 * 1024;
const FACT_KEYS = ['brandId', 'buildId', 'flavor'] as const;

export interface DaemonCopierBuildFacts {
  readonly brandId: string;
  readonly buildId: string;
  readonly flavor: string;
}

export interface DaemonCopierLaunchOptions {
  readonly executable: string;
  readonly sea: boolean;
  readonly build: DaemonCopierBuildFacts;
}

/** True when `args` select the copier role; the copy then runs alone. */
export function runRequestedSqliteMainCopier(args: readonly string[]): boolean {
  if (args[0] !== SQLITE_MAIN_COPIER_ROLE) return false;
  runMainFileCopierProcess(args.slice(1));
  return true;
}

function compiledBuildFacts(): DaemonCopierBuildFacts {
  return {
    brandId:
      typeof __CANOPY_DAEMON_BUILD_BRAND_ID__ === 'string'
        ? __CANOPY_DAEMON_BUILD_BRAND_ID__
        : '',
    buildId:
      typeof __CANOPY_DAEMON_BUILD_ID__ === 'string'
        ? __CANOPY_DAEMON_BUILD_ID__
        : '',
    flavor:
      typeof __CANOPY_DAEMON_BUILD_FLAVOR__ === 'string'
        ? __CANOPY_DAEMON_BUILD_FLAVOR__
        : '',
  };
}

/** Own user, no group or other write, at most 16 KiB, strict JSON. */
async function requireStagedIdentity(
  executable: string,
  build: DaemonCopierBuildFacts,
): Promise<void> {
  const noFollow: unknown = Reflect.get(fsConstants, 'O_NOFOLLOW');
  if (typeof noFollow !== 'number') throw copyChildFailed();
  const flags = fsConstants.O_RDONLY | noFollow | nonBlockFlag();
  const handle = await openFile(`${executable}.identity.json`, flags);
  let bytes: Buffer | undefined;
  try {
    const held = await handle.stat({ bigint: true });
    const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
    if (
      !held.isFile() ||
      held.uid !== BigInt(uid) ||
      (held.mode & 0o022n) !== 0n ||
      held.size > BigInt(IDENTITY_MAX_BYTES)
    )
      throw copyChildFailed();
    bytes = await readAtMost(handle, IDENTITY_MAX_BYTES);
  } finally {
    await handle.close();
  }
  if (bytes === undefined) throw copyChildFailed();
  const text = bytes.toString('utf8');
  const value: unknown = JSON.parse(text);
  if (
    !Buffer.from(text, 'utf8').equals(bytes) ||
    typeof value !== 'object' ||
    value === null ||
    FACT_KEYS.some((key) => Reflect.get(value, key) !== build[key]) ||
    build.brandId === '' ||
    build.flavor === ''
  )
    throw copyChildFailed();
}

interface ExecutablePin {
  readonly path: string;
  readonly facts: string;
}

async function executableFacts(path: string): Promise<string> {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile()) throw copyChildFailed();
  return [entry.dev, entry.ino, entry.size, entry.mtimeNs].join(':');
}

async function pinExecutable(
  options: DaemonCopierLaunchOptions,
): Promise<ExecutablePin> {
  if (!options.sea) throw copyChildFailed();
  const path = await realpath(options.executable);
  await requireStagedIdentity(path, options.build);
  return { path, facts: await executableFacts(path) };
}

/** The pin is taken once; any failure then or later launches nothing. */
export function daemonMainFileCopierLaunch(
  options: DaemonCopierLaunchOptions = {
    executable: process.execPath,
    sea: isSea(),
    build: compiledBuildFacts(),
  },
): MainFileCopierLaunch {
  const pinned = pinExecutable(options).catch((): undefined => undefined);
  return {
    prepare: async () => {
      const pin = await pinned;
      if (pin === undefined) throw copyChildFailed();
      if ((await executableFacts(pin.path)) !== pin.facts)
        throw copyChildFailed();
      await requireStagedIdentity(pin.path, options.build);
      return { executable: pin.path, prefix: [SQLITE_MAIN_COPIER_ROLE] };
    },
  };
}

/** The copier port as the daemon's store worker will compose it. */
export function daemonMainFileCopier(): CopyMainFile {
  return createMainFileCopier(daemonMainFileCopierLaunch());
}
