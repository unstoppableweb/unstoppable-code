import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { posix, win32 } from 'node:path';
import { isSea as nodeIsSea } from 'node:sea';
import {
  locatePackagedBinary,
  resolvePackagedRuntimeLayout,
  verifyBundledNodeRuntime,
  type BundledBinaryName,
  type PackagedRuntimeLayout,
  type PackagedRuntimeLocation,
  type VerifiedBundledNodeRuntime,
} from '@canopy/core-platform/packaged-runtime';
import {
  findExecutableOnPath,
  resolveWindowsGitBash,
} from '@canopy/core-platform/windows-shells';
import { createHostUserEnvironmentIo } from '@canopy/core-platform/user-environment';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  isClaudeWorkerAbsolutePath,
  type ClaudeLaunchBinaries,
  type ClaudeLaunchBrand,
  type ClaudeLaunchPlatform,
} from '@canopy/core-runtime/node/agent/claude-worker-launch';

/*
 * Packaged binary and private Node resolution for daemon Claude worker launches
 * (CAN-9909 B4 S-a). Zero Electron, desktop-shared, or execution-engine imports.
 */

export type ClaudeWorkerLaunchBinaryErrorCode =
  | 'unsupported_target'
  | 'binary_missing'
  | 'node_runtime_unavailable'
  | 'invalid_override';

export class ClaudeWorkerLaunchBinaryError extends Error {
  constructor(
    readonly code: ClaudeWorkerLaunchBinaryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ClaudeWorkerLaunchBinaryError';
  }
}

export interface ResolveClaudeWorkerLaunchBinariesOptions {
  readonly os: PlatformOperatingSystem;
  readonly arch?: string;
  readonly dataRoot: string;
  readonly brand: Pick<ClaudeLaunchBrand, 'envCandidates'>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly overrides?: Partial<ClaudeLaunchBinaries>;
  readonly isSea?: boolean;
  readonly execPath?: string;
  readonly argv1?: string | undefined;
  readonly cwd?: string;
  readonly isElectron?: boolean;
  readonly pathExists?: (candidate: string) => boolean;
  readonly directoryExists?: (candidate: string) => boolean;
  readonly realpath?: (candidate: string) => string;
  /**
   * Dev-only hook Node search hint: the daemon's user-environment PATH
   * entries (`UserEnvironmentPort`, login shell or registry). The launcher's
   * minimal PATH drops version-manager and NVM_SYMLINK entries. Packaged
   * builds ignore it.
   */
  readonly userSearchPath?: readonly string[];
  /** Directory listing test seam for versioned Node installs. */
  readonly readDirectory?: (dir: string) => readonly string[];
  /**
   * Whether a dev-discovered Node can run the staged hook wrappers. Defaults
   * to running it with the wrappers' flags from a neutral directory; the
   * resolver returns the canonical target it probed.
   */
  readonly probeNodeInterpreter?: (nodePath: string) => Promise<boolean>;
  readonly verifyNodeRuntime?: (
    directory: string,
    options: {
      readonly platform: NodeJS.Platform;
      readonly arch: string;
      readonly requireTsx?: boolean;
    },
  ) => Promise<VerifiedBundledNodeRuntime>;
}

const TOOL_ENV: Readonly<
  Record<'claude' | 'rg' | 'rtk', readonly [string, string]>
> = {
  claude: ['CLAUDE_BINARY_PATH', 'CLAUDE_CODE_EXECUTABLE'],
  rg: ['RG_BINARY_PATH', 'RG_EXECUTABLE'],
  rtk: ['RTK_BINARY_PATH', 'RTK_EXECUTABLE'],
};

const toPlatform = (os: PlatformOperatingSystem): ClaudeLaunchPlatform =>
  os === 'win32' || os === 'linux' ? os : 'darwin';

function isDriveQualifiedWin32Path(value: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(value) && isClaudeWorkerAbsolutePath('win32', value)
  );
}

function isExecFile(
  candidate: string,
  platform: ClaudeLaunchPlatform,
): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== 'win32') accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: ClaudeLaunchPlatform,
): string | undefined {
  if (platform !== 'win32') return env[name]?.trim() || undefined;
  const target = name.toUpperCase();
  const values = new Set<string>();
  for (const [k, raw] of Object.entries(env)) {
    if (k.toUpperCase() === target && raw?.trim()) values.add(raw.trim());
  }
  return values.size === 1 ? [...values][0] : undefined;
}

function sameExe(
  a: string,
  b: string,
  platform: ClaudeLaunchPlatform,
  canonicalize: (p: string) => string,
  customFs: boolean,
): boolean {
  const paths = platform === 'win32' ? win32 : posix;
  const left = paths.normalize(canonicalize(a));
  const right = paths.normalize(canonicalize(b));
  if (
    platform === 'win32'
      ? left.toLowerCase() === right.toLowerCase()
      : left === right
  ) {
    return true;
  }
  if (!customFs) {
    try {
      const sa = statSync(left);
      const sb = statSync(right);
      if (sa.ino !== 0 && sa.dev === sb.dev && sa.ino === sb.ino) return true;
    } catch {
      // Ignore stat errors; path comparison already ran.
    }
  }
  return false;
}

function normalizedDevPathDirs(
  pathEnv: string,
  platform: ClaudeLaunchPlatform,
): string[] {
  const sep = platform === 'win32' ? ';' : ':';
  const dirs: string[] = [];
  for (const raw of pathEnv.split(sep)) {
    const dir =
      platform === 'win32' ? raw.trim().replace(/^"(.*)"$/, '$1') : raw.trim();
    if (isValidDevDir(platform, dir)) {
      dirs.push(dir);
    }
  }
  return dirs;
}

function isValidDevDir(platform: ClaudeLaunchPlatform, value: string): boolean {
  return platform === 'win32'
    ? isDriveQualifiedWin32Path(value)
    : isClaudeWorkerAbsolutePath(platform, value);
}

const NODE_VERSION_DIR = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** Versioned Node install directory names, newest first. */
function newestNodeVersions(names: readonly string[]): string[] {
  const key = (name: string): number[] =>
    (NODE_VERSION_DIR.exec(name) ?? []).slice(1).map(Number);
  return names
    .filter((name) => NODE_VERSION_DIR.test(name))
    .sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      for (let i = 0; i < 3; i += 1) {
        if (x[i] !== y[i]) return (y[i] ?? 0) - (x[i] ?? 0);
      }
      return 0;
    });
}

/**
 * Directories a headless dev SEA searches for a hook Node, in order: the
 * daemon's user-environment PATH (login shell / registry, so nvm-windows
 * NVM_SYMLINK and keg-only Homebrew exports survive the launcher's minimal
 * PATH), the launcher PATH, then versioned version-manager installs (newest
 * first) and standard install locations. Version-manager shim directories
 * are deliberately absent: a shim picks Node by the hook's working
 * directory, so the worker's project could run a different Node or none.
 */
function devSeaNodeSearchDirs(
  platform: ClaudeLaunchPlatform,
  env: Readonly<Record<string, string | undefined>>,
  userSearchPath: readonly string[],
  readDirectory: (dir: string) => readonly string[],
): string[] {
  const paths = platform === 'win32' ? win32 : posix;
  const dirs: string[] = [];
  const add = (dir: string | undefined): void => {
    if (dir && isValidDevDir(platform, dir) && !dirs.includes(dir))
      dirs.push(dir);
  };
  const fromEnv = (name: string, sub = ''): string | undefined => {
    const base = readEnv(env, name, platform);
    if (!base || !isValidDevDir(platform, base)) return undefined;
    return sub ? paths.join(base, sub) : base;
  };
  // installs/<version>[/bin] under a version-manager root, newest first.
  const addVersions = (root: string | undefined, bin: string): void => {
    if (root === undefined) return;
    for (const version of newestNodeVersions(readDirectory(root))) {
      add(bin ? paths.join(root, version, bin) : paths.join(root, version));
    }
  };
  for (const dir of userSearchPath) add(dir.trim());
  const pathEnv = readEnv(env, 'PATH', platform);
  if (pathEnv) for (const d of normalizedDevPathDirs(pathEnv, platform)) add(d);
  if (platform === 'win32') {
    const miseRoots = [
      fromEnv('MISE_DATA_DIR', 'installs\\node'),
      fromEnv('LOCALAPPDATA', 'mise\\installs\\node'),
      fromEnv('USERPROFILE', '.local\\share\\mise\\installs\\node'),
    ];
    for (const root of miseRoots) addVersions(root, '');
    addVersions(fromEnv('LOCALAPPDATA', 'Volta\\tools\\image\\node'), '');
    add(fromEnv('NVM_SYMLINK'));
    addVersions(fromEnv('NVM_HOME'), '');
    addVersions(fromEnv('APPDATA', 'nvm'), '');
    add(fromEnv('ProgramFiles', 'nodejs'));
    add(fromEnv('ProgramFiles(x86)', 'nodejs'));
    add(fromEnv('LOCALAPPDATA', 'Programs\\nodejs'));
    const sysRoot = readEnv(env, 'SystemRoot', 'win32');
    if (sysRoot && isDriveQualifiedWin32Path(sysRoot))
      add(win32.join(win32.parse(sysRoot).root, 'Program Files\\nodejs'));
    return dirs;
  }
  const miseRoots = [
    fromEnv('MISE_DATA_DIR', 'installs/node'),
    fromEnv('XDG_DATA_HOME', 'mise/installs/node'),
    fromEnv('HOME', '.local/share/mise/installs/node'),
  ];
  for (const root of miseRoots) addVersions(root, 'bin');
  addVersions(fromEnv('ASDF_DATA_DIR', 'installs/nodejs'), 'bin');
  addVersions(fromEnv('HOME', '.asdf/installs/nodejs'), 'bin');
  add(fromEnv('NVM_BIN'));
  addVersions(fromEnv('NVM_DIR', 'versions/node'), 'bin');
  addVersions(fromEnv('HOME', '.nvm/versions/node'), 'bin');
  addVersions(fromEnv('HOME', '.volta/tools/image/node'), 'bin');
  const brewPrefixes =
    platform === 'darwin'
      ? ['/opt/homebrew', '/usr/local']
      : ['/home/linuxbrew/.linuxbrew'];
  for (const prefix of brewPrefixes) {
    add(posix.join(prefix, 'bin'));
    // Keg-only versioned formulae (node@24) are linked only under opt/.
    const kegs = readDirectory(posix.join(prefix, 'opt'))
      .filter((name) => /^node(@\d+)?$/.test(name))
      .sort((a, b) => Number(b.slice(5) || 0) - Number(a.slice(5) || 0));
    for (const keg of kegs) add(posix.join(prefix, 'opt', keg, 'bin'));
  }
  add('/usr/local/bin');
  add('/usr/bin');
  add('/bin');
  return dirs;
}

/**
 * A hook interpreter must be a real Node binary whose version does not
 * depend on the hook's working directory: not inside a `shims` directory,
 * not a symlink to another launcher (mise, volta-shim), and not a script.
 */
function isCwdIndependentNode(
  candidate: string,
  platform: ClaudeLaunchPlatform,
  canonicalize: (p: string) => string,
): boolean {
  const paths = platform === 'win32' ? win32 : posix;
  const fold = (s: string): string =>
    platform === 'win32' ? s.toLowerCase() : s;
  // Volta's launchers (Windows MSI `Program Files\Volta\node.exe`, a native
  // copy, and `~/.volta/bin/node`) live under a Volta directory; only its
  // versioned `tools/image` installs are direct Node binaries.
  const isLauncherPath = (p: string): boolean => {
    const parts = p.split(platform === 'win32' ? /[\\/]/ : '/').map(fold);
    if (parts[parts.length - 2] === 'shims') return true;
    const volta = parts.findIndex((s) => s === 'volta' || s === '.volta');
    return (
      volta >= 0 &&
      !(parts[volta + 1] === 'tools' && parts[volta + 2] === 'image')
    );
  };
  if (isLauncherPath(candidate)) return false;
  const target = canonicalize(candidate);
  if (isLauncherPath(target)) return false;
  const name = fold(paths.basename(target));
  if (name !== (platform === 'win32' ? 'node.exe' : 'node')) return false;
  let fd: number | undefined;
  try {
    fd = openSync(target, 'r');
    const head = Buffer.alloc(2);
    if (readSync(fd, head, 0, 2, 0) === 2 && head.toString('latin1') === '#!')
      return false;
  } catch {
    // Not readable on the real filesystem (virtual test seam): judged by path.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return true;
}

/** Flags every staged hook wrapper passes to Node (claude-worker-launch/hooks.ts). */
const HOOK_NODE_FLAGS = ['--disable-sigusr1'] as const;
const NODE_PROBE_TIMEOUT_MS = 5_000;
const NODE_PROBE_TOKEN = 'canopy-hook-node-ok';

/**
 * Runs a dev-discovered Node with the hook wrappers' flags from the
 * filesystem root, with an empty environment, and requires it to execute
 * JavaScript. An interpreter too old for those flags (Node 16 rejects
 * --disable-sigusr1), or a binary that exits without running anything, is
 * skipped up front instead of failing every PreToolUse hook later. Uses the
 * user-environment host runner: bounded output, timeout, own process group.
 */
async function probeHookNode(
  nodePath: string,
  platform: ClaudeLaunchPlatform,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  const paths = platform === 'win32' ? win32 : posix;
  const systemRoot =
    platform === 'win32' ? readEnv(env, 'SystemRoot', 'win32') : undefined;
  const { run } = createHostUserEnvironmentIo({ diagnostic: () => undefined });
  const result = await run({
    file: nodePath,
    args: [
      ...HOOK_NODE_FLAGS,
      '-e',
      `process.stdout.write(${JSON.stringify(NODE_PROBE_TOKEN)})`,
    ],
    env: systemRoot !== undefined ? { SystemRoot: systemRoot } : {},
    cwd: paths.parse(nodePath).root,
    timeoutMs: NODE_PROBE_TIMEOUT_MS,
    maxBytes: 4_096,
    processGroup: platform !== 'win32',
  });
  return (
    result.kind === 'exit' &&
    result.code === 0 &&
    result.stdout === NODE_PROBE_TOKEN
  );
}

function findDevOnPath(
  exe: string,
  platform: ClaudeLaunchPlatform,
  env: Readonly<Record<string, string | undefined>>,
  customPathExists: ((p: string) => boolean) | undefined,
): string | null {
  const pathEnv = readEnv(env, 'PATH', platform);
  if (!pathEnv) return null;
  const dirs = normalizedDevPathDirs(pathEnv, platform);
  if (dirs.length === 0) return null;
  if (!customPathExists) {
    return findExecutableOnPath(exe, {
      os: platform,
      pathEnv: dirs.join(platform === 'win32' ? ';' : ':'),
      ...(platform === 'win32' && {
        pathExt: readEnv(env, 'PATHEXT', platform),
      }),
    });
  }
  const paths = platform === 'win32' ? win32 : posix;
  for (const dir of dirs) {
    const candidate = paths.join(dir, exe);
    if (customPathExists(candidate)) return candidate;
  }
  return null;
}

function checkOverride(
  label: string,
  candidate: string,
  platform: ClaudeLaunchPlatform,
  exists: (p: string) => boolean,
): string {
  const trimmed = candidate.trim();
  if (!isClaudeWorkerAbsolutePath(platform, trimmed) || !exists(trimmed)) {
    throw new ClaudeWorkerLaunchBinaryError(
      'invalid_override',
      `Configured ${label} override is missing or invalid.`,
    );
  }
  return trimmed;
}

function sanitizedWindowsGitEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    'CANOPY_GIT_EXECUTABLE',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'LOCALAPPDATA',
  ] as const) {
    const value = readEnv(env, key, 'win32');
    if (value !== undefined && isDriveQualifiedWin32Path(value)) {
      out[key] = value;
    }
  }
  return out;
}

interface ToolContext {
  readonly platform: ClaudeLaunchPlatform;
  readonly packaged: boolean;
  readonly location: PackagedRuntimeLocation;
  readonly layout: PackagedRuntimeLayout;
  readonly brand: Pick<ClaudeLaunchBrand, 'envCandidates'>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly fileExists: (p: string) => boolean;
  readonly customPathExists: ((p: string) => boolean) | undefined;
  readonly devResourcesDir: string | undefined;
}

async function resolveTool(
  tool: Extract<BundledBinaryName, 'claude' | 'rg' | 'rtk'>,
  override: string | undefined,
  ctx: ToolContext,
): Promise<string> {
  if (override !== undefined) {
    if (ctx.packaged) {
      throw new ClaudeWorkerLaunchBinaryError(
        'invalid_override',
        `Packaged builds cannot override bundled ${tool} binary.`,
      );
    }
    return checkOverride(tool, override, ctx.platform, ctx.fileExists);
  }
  const exe = ctx.platform === 'win32' ? `${tool}.exe` : tool;
  if (!ctx.packaged) {
    const [brandSuffix, execEnv] = TOOL_ENV[tool];
    const envOverride =
      ctx.brand
        .envCandidates(brandSuffix)
        .map((k) => readEnv(ctx.environment, k, ctx.platform))
        .find((v): v is string => v !== undefined) ??
      readEnv(ctx.environment, execEnv, ctx.platform);
    if (envOverride !== undefined)
      return checkOverride(tool, envOverride, ctx.platform, ctx.fileExists);
    if (ctx.devResourcesDir !== undefined) {
      const candidate = (ctx.platform === 'win32' ? win32 : posix).join(
        ctx.devResourcesDir,
        'bin',
        exe,
      );
      if (ctx.fileExists(candidate)) return candidate;
    }
  }
  const bundled = await locatePackagedBinary(tool, ctx.location, ctx.layout);
  if (bundled !== null && isClaudeWorkerAbsolutePath(ctx.platform, bundled))
    return bundled;
  if (!ctx.packaged) {
    const onPath = findDevOnPath(
      exe,
      ctx.platform,
      ctx.environment,
      ctx.customPathExists,
    );
    if (onPath !== null && isClaudeWorkerAbsolutePath(ctx.platform, onPath))
      return onPath;
  }
  throw new ClaudeWorkerLaunchBinaryError(
    'binary_missing',
    `Bundled ${tool} binary is unavailable for Claude worker launch.`,
  );
}

/** Resolves bundled `claude`, `rg`, `rtk`, private hook Node interpreter, RTK env, and Windows Git Bash. */
export async function resolveClaudeWorkerLaunchBinaries(
  options: ResolveClaudeWorkerLaunchBinariesOptions,
): Promise<ClaudeLaunchBinaries> {
  const platform = toPlatform(options.os);
  const arch = options.arch ?? process.arch;
  const isSea = options.isSea ?? nodeIsSea();
  const execPath = options.execPath ?? process.execPath;
  const isElectron =
    options.isElectron ?? process.versions.electron !== undefined;
  if (!isClaudeWorkerAbsolutePath(platform, options.dataRoot)) {
    throw new ClaudeWorkerLaunchBinaryError(
      'invalid_override',
      'Claude worker dataRoot must be an absolute path.',
    );
  }
  const customFs = options.pathExists !== undefined;
  const fileExists =
    options.pathExists ?? ((p: string): boolean => isExecFile(p, platform));
  const dirExists =
    options.directoryExists ??
    (options.pathExists
      ? (p: string): boolean => options.pathExists?.(p) ?? false
      : existsSync);
  const canonicalize = (p: string): string => {
    if (options.realpath) {
      try {
        return options.realpath(p);
      } catch {
        return p;
      }
    }
    if (customFs) return p;
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  // Pass `pathExists` into `location` ONLY when a virtual-FS test seam is
  // supplied so production runs execute real `fs.promises.realpath(execPath)`.
  const location: PackagedRuntimeLocation = {
    isSea,
    execPath,
    argv1: 'argv1' in options ? options.argv1 : process.argv[1],
    cwd: options.cwd ?? process.cwd(),
    platform,
    arch,
    ...(options.pathExists && { pathExists: options.pathExists }),
    ...(options.directoryExists && {
      directoryExists: options.directoryExists,
    }),
    ...(options.realpath && { realpath: options.realpath }),
  };
  const layout = await resolvePackagedRuntimeLayout(location);
  if (layout === null) {
    throw new ClaudeWorkerLaunchBinaryError(
      'unsupported_target',
      `Unsupported Claude worker runtime target: ${platform}-${arch}.`,
    );
  }
  const packaged = layout.kind === 'packaged';
  const paths = platform === 'win32' ? win32 : posix;
  const devResourcesDir = !packaged
    ? options.brand
        .envCandidates('BUNDLED_RESOURCES_DIR')
        .map((k) => readEnv(options.environment, k, platform))
        .find(
          (v): v is string =>
            v !== undefined && isClaudeWorkerAbsolutePath(platform, v),
        )
    : undefined;
  const toolCtx: ToolContext = {
    platform,
    packaged,
    location,
    layout,
    brand: options.brand,
    environment: options.environment,
    fileExists,
    customPathExists: options.pathExists,
    devResourcesDir,
  };
  const [claudeBinaryPath, ripgrepBinaryPath, rtkBinaryPath] =
    await Promise.all([
      resolveTool('claude', options.overrides?.claudeBinaryPath, toolCtx),
      resolveTool('rg', options.overrides?.ripgrepBinaryPath, toolCtx),
      resolveTool('rtk', options.overrides?.rtkBinaryPath, toolCtx),
    ]);

  const verifyNode = options.verifyNodeRuntime ?? verifyBundledNodeRuntime;
  let nodeExecutablePath: string;
  if (options.overrides?.nodeExecutablePath !== undefined) {
    if (packaged) {
      throw new ClaudeWorkerLaunchBinaryError(
        'invalid_override',
        'Packaged builds cannot override the private hook Node interpreter.',
      );
    }
    const candidate = checkOverride(
      'nodeExecutablePath',
      options.overrides.nodeExecutablePath,
      platform,
      fileExists,
    );
    if (
      isSea &&
      sameExe(
        candidate,
        layout.canonicalExecPath,
        platform,
        canonicalize,
        customFs,
      )
    ) {
      throw new ClaudeWorkerLaunchBinaryError(
        'node_runtime_unavailable',
        'SEA daemon executable cannot be used as the hook Node interpreter.',
      );
    }
    nodeExecutablePath = candidate;
  } else {
    const devNodeDir =
      devResourcesDir !== undefined
        ? paths.join(devResourcesDir, 'node-runtime')
        : null;
    const nodeDir =
      devNodeDir !== null && dirExists(devNodeDir)
        ? devNodeDir
        : layout.nodeRuntimeDir;
    const mustVerifyStagedNode =
      packaged || (nodeDir !== null && dirExists(nodeDir));
    let resolvedNode: string | null = null;
    if (nodeDir !== null && mustVerifyStagedNode) {
      try {
        const verified = await verifyNode(nodeDir, {
          platform,
          arch,
          requireTsx: false,
        });
        if (
          !isClaudeWorkerAbsolutePath(platform, verified.nodeExecutablePath) ||
          (isSea &&
            sameExe(
              verified.nodeExecutablePath,
              layout.canonicalExecPath,
              platform,
              canonicalize,
              customFs,
            ))
        ) {
          throw new Error('Invalid hook Node executable');
        }
        resolvedNode = verified.nodeExecutablePath;
      } catch {
        throw new ClaudeWorkerLaunchBinaryError(
          'node_runtime_unavailable',
          `Bundled private Node runtime is unavailable at ${nodeDir}; Claude worker hooks require the staged Node interpreter.`,
        );
      }
    }
    if (resolvedNode !== null) {
      nodeExecutablePath = resolvedNode;
    } else if (layout.kind === 'dev-sea') {
      // Headless dev SEA may lack `.cache/desktop-node` and runs under the
      // launcher's minimal PATH; search the user's PATH, dev PATH, versioned
      // installs and standard locations for a cwd-independent Node.
      const nodeExe = platform === 'win32' ? 'node.exe' : 'node';
      const readDirectory =
        options.readDirectory ??
        ((dir: string): readonly string[] => {
          if (customFs) return [];
          try {
            return readdirSync(dir);
          } catch {
            return [];
          }
        });
      const probe =
        options.probeNodeInterpreter ??
        ((candidate: string): Promise<boolean> =>
          // A virtual test filesystem has nothing to run: judged by path.
          customFs
            ? Promise.resolve(true)
            : probeHookNode(candidate, platform, options.environment));
      let devNode: string | undefined;
      for (const dir of devSeaNodeSearchDirs(
        platform,
        options.environment,
        options.userSearchPath ?? [],
        readDirectory,
      )) {
        const p = paths.join(dir, nodeExe);
        if (
          !isValidDevDir(platform, p) ||
          !fileExists(p) ||
          !isCwdIndependentNode(p, platform, canonicalize)
        ) {
          continue;
        }
        // Hand the hooks the canonical target that was probed, not the
        // discovery alias: `nvm use` / a relinked NVM_SYMLINK would
        // otherwise swap the interpreter mid-session.
        const target = canonicalize(p);
        if (
          isValidDevDir(platform, target) &&
          !sameExe(
            target,
            layout.canonicalExecPath,
            platform,
            canonicalize,
            customFs,
          ) &&
          (await probe(target))
        ) {
          devNode = target;
          break;
        }
      }
      if (devNode !== undefined) {
        nodeExecutablePath = devNode;
      } else {
        throw new ClaudeWorkerLaunchBinaryError(
          'node_runtime_unavailable',
          'Development private Node runtime is unavailable; refusing to invoke the SEA daemon binary as a hook interpreter.',
        );
      }
    } else if (
      !isSea &&
      !isElectron &&
      isClaudeWorkerAbsolutePath(platform, layout.canonicalExecPath) &&
      fileExists(layout.canonicalExecPath)
    ) {
      nodeExecutablePath = layout.canonicalExecPath;
    } else {
      throw new ClaudeWorkerLaunchBinaryError(
        'node_runtime_unavailable',
        'Packaged private Node runtime is unavailable; refusing to invoke the SEA daemon binary as a hook interpreter.',
      );
    }
  }

  let gitBashPath: string | undefined;
  if (options.overrides?.gitBashPath !== undefined) {
    if (packaged) {
      throw new ClaudeWorkerLaunchBinaryError(
        'invalid_override',
        'Packaged builds cannot override Git Bash.',
      );
    }
    if (platform !== 'win32') {
      throw new ClaudeWorkerLaunchBinaryError(
        'invalid_override',
        'Configured gitBashPath override is only supported on Windows.',
      );
    }
    const candidate = checkOverride(
      'gitBashPath',
      options.overrides.gitBashPath,
      'win32',
      fileExists,
    );
    if (win32.basename(candidate).toLowerCase() !== 'bash.exe') {
      throw new ClaudeWorkerLaunchBinaryError(
        'invalid_override',
        'Configured gitBashPath override must point to bash.exe.',
      );
    }
    gitBashPath = candidate;
  } else if (platform === 'win32') {
    const envBash = !packaged
      ? readEnv(options.environment, 'CLAUDE_CODE_GIT_BASH_PATH', 'win32')
      : undefined;
    const discovered =
      envBash &&
      isDriveQualifiedWin32Path(envBash) &&
      win32.basename(envBash).toLowerCase() === 'bash.exe' &&
      fileExists(envBash)
        ? envBash
        : (resolveWindowsGitBash(
            sanitizedWindowsGitEnv(options.environment),
            fileExists,
          ) ?? undefined);
    if (
      discovered !== undefined &&
      isDriveQualifiedWin32Path(discovered) &&
      win32.basename(discovered).toLowerCase() === 'bash.exe'
    ) {
      gitBashPath = discovered;
    }
  }

  const rtkDir = paths.join(options.dataRoot, 'rtk');
  const rtkManagedEnv = options.overrides?.rtkManagedEnv ?? {
    RTK_TELEMETRY_DISABLED: '1',
    RTK_DB_PATH: paths.join(rtkDir, 'history.db'),
    RTK_TEE_DIR: paths.join(rtkDir, 'tee'),
  };
  if (options.overrides?.rtkManagedEnv !== undefined) {
    for (const key of ['RTK_DB_PATH', 'RTK_TEE_DIR'] as const) {
      const val = options.overrides.rtkManagedEnv[key];
      if (val !== undefined && !isClaudeWorkerAbsolutePath(platform, val)) {
        throw new ClaudeWorkerLaunchBinaryError(
          'invalid_override',
          `Configured rtkManagedEnv.${key} override must be an absolute path.`,
        );
      }
    }
  }
  return {
    claudeBinaryPath,
    ripgrepBinaryPath,
    rtkBinaryPath,
    nodeExecutablePath,
    rtkManagedEnv,
    ...(gitBashPath !== undefined && { gitBashPath }),
  };
}

/**
 * Resolves only the bundled `claude` binary across macOS, Linux, and Windows
 * without requiring `rg`, `rtk`, or the private hook Node interpreter.
 */
export async function resolveDaemonClaudeBinaryPath(
  options: Pick<
    ResolveClaudeWorkerLaunchBinariesOptions,
    | 'os'
    | 'arch'
    | 'brand'
    | 'environment'
    | 'isSea'
    | 'execPath'
    | 'argv1'
    | 'cwd'
    | 'pathExists'
    | 'directoryExists'
    | 'realpath'
  > & { readonly overridePath?: string },
): Promise<string> {
  const platform = toPlatform(options.os);
  const arch = options.arch ?? process.arch;
  const isSea = options.isSea ?? nodeIsSea();
  const execPath = options.execPath ?? process.execPath;
  const fileExists =
    options.pathExists ?? ((p: string): boolean => isExecFile(p, platform));
  const location: PackagedRuntimeLocation = {
    isSea,
    execPath,
    argv1: 'argv1' in options ? options.argv1 : process.argv[1],
    cwd: options.cwd ?? process.cwd(),
    platform,
    arch,
    ...(options.pathExists && { pathExists: options.pathExists }),
    ...(options.directoryExists && {
      directoryExists: options.directoryExists,
    }),
    ...(options.realpath && { realpath: options.realpath }),
  };
  const layout = await resolvePackagedRuntimeLayout(location);
  if (layout === null) {
    throw new ClaudeWorkerLaunchBinaryError(
      'unsupported_target',
      `Unsupported Claude runtime target: ${platform}-${arch}.`,
    );
  }
  const packaged = layout.kind === 'packaged';
  const devResourcesDir = !packaged
    ? options.brand
        .envCandidates('BUNDLED_RESOURCES_DIR')
        .map((k) => readEnv(options.environment, k, platform))
        .find(
          (v): v is string =>
            v !== undefined && isClaudeWorkerAbsolutePath(platform, v),
        )
    : undefined;
  const toolCtx: ToolContext = {
    platform,
    packaged,
    location,
    layout,
    brand: options.brand,
    environment: options.environment,
    fileExists,
    customPathExists: options.pathExists,
    devResourcesDir,
  };
  return resolveTool('claude', options.overridePath, toolCtx);
}
