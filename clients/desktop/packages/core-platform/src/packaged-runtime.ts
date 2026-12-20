import { constants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import { posix, win32, type PlatformPath } from 'node:path';

/* Shared Electron-free packaged binary and private Node runtime resolution (CAN-9909 B4 S-a). */

export const BUNDLED_RUNTIME_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'win32-x64',
  'win32-arm64',
  'linux-x64',
  'linux-arm64',
] as const;

export type BundledRuntimeTarget = (typeof BUNDLED_RUNTIME_TARGETS)[number];
export type BundledBinaryName = 'claude' | 'codex' | 'gh' | 'rg' | 'rtk';

const MAX_RECEIPT_BYTES = 262_144;

export interface PackagedBinDirectoryOptions {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly isDev: boolean;
  readonly resourcesPath?: string | undefined;
  readonly execPath: string;
  readonly cwd?: string | undefined;
  readonly siblingBinDirExists?: (candidate: string) => boolean;
}

export interface PackagedRuntimeLocation {
  readonly isSea: boolean;
  readonly execPath: string;
  readonly argv1?: string | undefined;
  readonly cwd?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly pathExists?: (candidate: string) => boolean | Promise<boolean>;
  readonly directoryExists?: (candidate: string) => boolean;
  readonly realpath?: (candidate: string) => string | Promise<string>;
}

export interface PackagedRuntimeLayout {
  readonly kind: 'packaged' | 'dev-sea' | 'dev-source';
  readonly target: BundledRuntimeTarget;
  readonly canonicalExecPath: string;
  readonly checkoutRoot: string | null;
  readonly siblingBinDir: string | null;
  readonly binDir: string | null;
  readonly nodeRuntimeDir: string | null;
}

export interface VerifiedBundledNodeRuntime {
  readonly nodeExecutablePath: string;
  readonly tsxCli: string;
}

export function bundledRuntimeTarget(
  platform: NodeJS.Platform,
  arch: string,
): BundledRuntimeTarget | null {
  const candidate = `${platform}-${arch}`;
  return BUNDLED_RUNTIME_TARGETS.find((t) => t === candidate) ?? null;
}

function pathApiFor(platform: NodeJS.Platform, sample: string): PlatformPath {
  return platform === 'win32' &&
    (sample.includes('\\') || /^[A-Za-z]:/.test(sample))
    ? win32
    : posix;
}

const seg = (v: string, p: NodeJS.Platform): string =>
  p === 'win32' ? v.toLowerCase() : v;

/**
 * Shared bundled `bin/` directory resolver used by both Electron/execution-engine
 * (`getBundledBinDir`) and `core-daemon` (`resolvePackagedRuntimeLayout`).
 */
export function resolveBundledBinDirectory(
  options: PackagedBinDirectoryOptions,
): string {
  const target = bundledRuntimeTarget(options.platform, options.arch);
  if (target === null) return '';
  const sample = options.resourcesPath || options.execPath || options.cwd || '';
  const paths = pathApiFor(options.platform, sample);
  if (options.isDev) {
    return options.cwd
      ? paths.resolve(options.cwd, '.cache', 'bin', target)
      : '';
  }
  if (typeof options.resourcesPath === 'string') {
    return paths.join(options.resourcesPath, 'bin');
  }
  const execDir = paths.dirname(options.execPath);
  // A Linux standalone CLI/daemon keeps its tools beside the executable; only
  // the in-app CLI under `resources/cli` uses `resources/bin`.
  if (
    target.startsWith('linux-') &&
    (paths.basename(execDir) !== 'cli' ||
      paths.basename(paths.dirname(execDir)) !== 'resources')
  ) {
    return execDir;
  }
  const siblingBinDir = paths.resolve(execDir, '..', 'bin');
  if (options.siblingBinDirExists?.(siblingBinDir)) {
    return siblingBinDir;
  }
  return execDir;
}

function checkoutOfBuild(
  dir: string,
  paths: PlatformPath,
  platform: NodeJS.Platform,
): string | null {
  const parent = paths.dirname(dir);
  const name = seg(paths.basename(dir), platform);
  const parentName = seg(paths.basename(parent), platform);
  return (name === 'core-daemon' && parentName === 'dist') ||
    (name === 'e2e-core-daemon-build' && parentName === '.cache')
    ? paths.dirname(parent)
    : null;
}

function checkoutOfSource(
  dir: string,
  paths: PlatformPath,
  platform: NodeJS.Platform,
): string | null {
  const app = paths.dirname(dir);
  return seg(paths.basename(dir), platform) === 'src' &&
    seg(paths.basename(app), platform) === 'core-daemon' &&
    seg(paths.basename(paths.dirname(app)), platform) === 'apps'
    ? paths.dirname(paths.dirname(app))
    : null;
}

async function canonicalPath(
  candidate: string,
  location: Pick<PackagedRuntimeLocation, 'pathExists' | 'realpath'>,
): Promise<string> {
  if (location.realpath) {
    try {
      return await location.realpath(candidate);
    } catch {
      return candidate;
    }
  }
  // Skip OS realpath only when a virtual-FS `pathExists` seam is injected.
  if (location.pathExists) return candidate;
  try {
    return await realpath(candidate);
  } catch {
    return candidate;
  }
}

async function defaultDirectoryExists(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

/** Classifies packaged SEA vs dev checkout layout and derives `bin/` and `node-runtime/` paths. */
export async function resolvePackagedRuntimeLayout(
  location: PackagedRuntimeLocation,
): Promise<PackagedRuntimeLayout | null> {
  const target = bundledRuntimeTarget(location.platform, location.arch);
  if (target === null) return null;
  const canonicalExecPath = await canonicalPath(location.execPath, location);
  const paths = pathApiFor(
    location.platform,
    canonicalExecPath || location.argv1 || location.cwd || '',
  );
  if (location.isSea) {
    const execDir = paths.dirname(canonicalExecPath);
    const checkoutRoot = checkoutOfBuild(execDir, paths, location.platform);
    if (checkoutRoot !== null) {
      return {
        kind: 'dev-sea',
        target,
        canonicalExecPath,
        checkoutRoot,
        siblingBinDir: execDir,
        binDir: resolveBundledBinDirectory({
          platform: location.platform,
          arch: location.arch,
          isDev: true,
          execPath: canonicalExecPath,
          cwd: checkoutRoot,
        }),
        nodeRuntimeDir: paths.join(
          checkoutRoot,
          '.cache',
          'desktop-node',
          target,
        ),
      };
    }
    const parentDir = paths.dirname(execDir);
    const siblingBinDir = paths.resolve(execDir, '..', 'bin');
    const execName = paths.basename(execDir).toLowerCase();
    const parentIsResources =
      paths.basename(parentDir).toLowerCase() === 'resources';
    const siblingExists = location.directoryExists
      ? location.directoryExists(siblingBinDir)
      : location.pathExists
        ? (execName === 'bin' || execName === 'cli') && parentIsResources
        : await defaultDirectoryExists(siblingBinDir);
    const binDir = resolveBundledBinDirectory({
      platform: location.platform,
      arch: location.arch,
      isDev: false,
      execPath: canonicalExecPath,
      siblingBinDirExists: (candidate) =>
        candidate === siblingBinDir && siblingExists,
    });
    const inResources =
      (execName === 'bin' || execName === 'cli') && parentIsResources;
    return {
      kind: 'packaged',
      target,
      canonicalExecPath,
      checkoutRoot: null,
      siblingBinDir: null,
      binDir: binDir || null,
      nodeRuntimeDir:
        inResources || siblingExists
          ? paths.join(parentDir, 'node-runtime')
          : paths.join(execDir, 'node-runtime'),
    };
  }
  const sourceCheckout =
    location.argv1 && paths.isAbsolute(location.argv1)
      ? checkoutOfSource(
          paths.dirname(location.argv1),
          paths,
          location.platform,
        )
      : null;
  const checkoutRoot =
    sourceCheckout ??
    (location.cwd && paths.isAbsolute(location.cwd) ? location.cwd : null);
  return {
    kind: 'dev-source',
    target,
    canonicalExecPath,
    checkoutRoot,
    siblingBinDir: null,
    binDir: checkoutRoot
      ? resolveBundledBinDirectory({
          platform: location.platform,
          arch: location.arch,
          isDev: true,
          execPath: canonicalExecPath,
          cwd: checkoutRoot,
        })
      : null,
    nodeRuntimeDir: checkoutRoot
      ? paths.join(checkoutRoot, '.cache', 'desktop-node', target)
      : null,
  };
}

async function defaultExecutableExists(
  candidate: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  try {
    if (!(await stat(candidate)).isFile()) return false;
    if (platform !== 'win32') await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Locates an existing bundled binary in the packaged bundle or dev checkout; returns `null` when absent. */
export async function locatePackagedBinary(
  name: BundledBinaryName,
  location: PackagedRuntimeLocation,
  precomputed?: PackagedRuntimeLayout | null,
): Promise<string | null> {
  const layout =
    precomputed !== undefined
      ? precomputed
      : await resolvePackagedRuntimeLayout(location);
  if (layout === null) return null;
  const exe = location.platform === 'win32' ? `${name}.exe` : name;
  const exists =
    location.pathExists ??
    ((p: string): Promise<boolean> =>
      defaultExecutableExists(p, location.platform));
  const paths = pathApiFor(
    location.platform,
    layout.siblingBinDir ?? layout.binDir ?? layout.canonicalExecPath,
  );
  for (const dir of [layout.siblingBinDir, layout.binDir]) {
    if (dir === null) continue;
    const candidate = paths.join(dir, exe);
    if (await exists(candidate)) return candidate;
  }
  return null;
}

function isValidNodeHeader(
  header: Buffer,
  length: number,
  platform: NodeJS.Platform,
  arch: string,
): boolean {
  if (platform === 'darwin') {
    return (
      length >= 32 &&
      header.readUInt32LE(0) === 0xfeedfacf &&
      header.readUInt32LE(4) === (arch === 'arm64' ? 0x0100000c : 0x01000007)
    );
  }
  if (platform === 'linux') {
    return (
      length >= 64 &&
      header.toString('hex', 0, 7) === '7f454c46020101' &&
      header.readUInt16LE(18) === (arch === 'arm64' ? 183 : 62)
    );
  }
  if (platform === 'win32' && length >= 64) {
    const off = header.readUInt32LE(0x3c);
    const pe64 =
      off <= length - 26 &&
      header.toString('hex', 0, 2) === '4d5a' &&
      header.toString('hex', off, off + 4) === '50450000' &&
      header.readUInt16LE(off + 24) === 0x20b;
    if (!pe64) return false;
    return arch === 'x64'
      ? header.readUInt16LE(off + 4) === 0x8664
      : arch === 'arm64' &&
          off >= 64 &&
          off <= 4096 &&
          header.readUInt16LE(off + 4) === 0xaa64;
  }
  return false;
}

async function readBoundedRegularFile(
  filePath: string,
  noFollow: number,
  maxBytes: number,
): Promise<string> {
  if (!(await lstat(filePath)).isFile())
    throw new Error('Invalid runtime receipt');
  const handle = await open(filePath, constants.O_RDONLY | noFollow);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes)
      throw new Error('Invalid runtime receipt');
    const buf = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(
        buf,
        total,
        buf.length - total,
        total,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) throw new Error('Invalid runtime receipt');
    return buf.subarray(0, total).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Verifies a staged private Node runtime (`node-runtime.json`, regular binary,
 * arch header, optional TSX). Rejects symlinked or oversized (>256 KiB)
 * receipts on both desktop and daemon so staging integrity matches across hosts.
 */
export async function verifyBundledNodeRuntime(
  directory: string,
  options: {
    readonly platform: NodeJS.Platform;
    readonly arch: string;
    readonly requireTsx?: boolean;
  },
): Promise<VerifiedBundledNodeRuntime> {
  const expectedTarget = bundledRuntimeTarget(options.platform, options.arch);
  if (expectedTarget === null)
    throw new Error(
      `Unsupported desktop Node target: ${options.platform}-${options.arch}`,
    );
  if (!(await lstat(directory)).isDirectory())
    throw new Error('Invalid runtime directory');
  const paths = pathApiFor(options.platform, directory);
  const noFollow =
    options.platform !== 'win32' && typeof constants.O_NOFOLLOW === 'number'
      ? constants.O_NOFOLLOW
      : 0;
  const receiptRaw = await readBoundedRegularFile(
    paths.join(directory, 'node-runtime.json'),
    noFollow,
    MAX_RECEIPT_BYTES,
  );
  const parsed: unknown = JSON.parse(receiptRaw);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Reflect.get(parsed, 'schemaVersion') !== 1 ||
    Reflect.get(parsed, 'target') !== expectedTarget
  ) {
    throw new Error('Runtime target mismatch');
  }
  const command = paths.join(
    directory,
    options.platform === 'win32' ? 'node.exe' : 'node',
  );
  if (!(await lstat(command)).isFile())
    throw new Error(
      `Bundled Node runtime member is not a regular file: ${command}`,
    );
  await access(command, constants.X_OK);
  const fd = await open(command, constants.O_RDONLY | noFollow);
  try {
    if (!(await fd.stat()).isFile())
      throw new Error(
        `Bundled Node runtime member is not a regular file: ${command}`,
      );
    const header = Buffer.alloc(
      options.platform === 'win32' && options.arch === 'arm64' ? 4122 : 4096,
    );
    const { bytesRead } = await fd.read(header, 0, header.length, 0);
    if (!isValidNodeHeader(header, bytesRead, options.platform, options.arch)) {
      throw new Error(
        `Bundled Node runtime has the wrong architecture: ${command}`,
      );
    }
  } finally {
    await fd.close();
  }
  const tsxCli = paths.join(
    directory,
    'node_modules',
    'tsx',
    'dist',
    'cli.mjs',
  );
  if (options.requireTsx !== false && !(await lstat(tsxCli)).isFile())
    throw new Error('Missing TSX CLI');
  return { nodeExecutablePath: command, tsxCli };
}
