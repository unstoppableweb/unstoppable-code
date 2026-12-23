/**
 * Keeps the development core daemon current for dev runs (GA5, CAN-5540).
 * Unpackaged Electron launches `dist/core-daemon/<name>` through the
 * owned-child addon under `.cache/native-owned-child/<platform>-<arch>/`
 * (`electron-daemon-host.ts`); neither exists until something builds it.
 * `build` mode rebuilds whichever one is missing or no longer matches its
 * source record (scripts/lib/core-daemon-sources.mjs) and refuses when a
 * build fails; `check` mode only reports. `watchDevCoreDaemon` reports
 * inputs edited while dev runs. Only macOS, Windows and Linux (CAN-4966) can
 * launch the daemon, so other hosts build nothing.
 */
import {
  readCloudBaseUrlForBundle,
  readLocalOnlyBuildEnv,
  readSelfHostBuildEnv,
} from './local-only-build-env.mjs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { daemonName } from '../../packages/protocol/src/brand.ts';
import { loadBrand } from '../brand/load-brand.mjs';
import { acquireDirectoryLock } from './directory-lock.mjs';
import { daemonBuildIdentity } from './check-migration-role-package.mjs';
import {
  CODE_GRAPH_RUNTIME_MODULES,
  COPILOT_SDK_RUNTIME_MODULES,
  DAEMON_BUNDLED_PIPELINES_DIRECTORY,
  STAGED_RUNTIME_MODULES,
  STAGED_RUNTIME_ROOTS,
} from '../../packages/core-platform/src/execution-host/daemon-payload.ts';
import {
  checkSourcesRecord,
  filesUnder,
  recordedInputs,
  sourcesRecordPath,
  writeSourcesRecord,
} from './core-daemon-sources.mjs';
import { walkOwnedReleaseTree } from './cli-release-paths.mjs';
import { stagedRuntimeFilter } from './staged-runtime-subset.mjs';
import {
  formatPinnedDiagnostic,
  sanitizeDiagnosticText,
} from './diagnostic-text.mjs';

export const SKIP_ENV = 'CANOPY_DEV_SKIP_CORE_DAEMON';
const LAUNCH_HOSTS = new Set(['darwin', 'win32', 'linux']);
const OWNED_CHILD_FILE = 'core-owned-child.node';
const OWNED_CHILD_NATIVE = join(
  'packages',
  'core-platform',
  'native',
  'owned-child',
);
const OWNED_CHILD_SCRIPT = join('scripts', 'build-owned-child.mjs');
const CORE_DAEMON_SCRIPT = join('scripts', 'build-core-daemon.mjs');
// A build takes minutes; a lock held past the stale limit is a hung or
// killed build whose pid was reused, and the wait gives up after that.
const BUILD_LOCK_GRACE_MS = 30_000;
const BUILD_LOCK_STALE_MS = 15 * 60_000;
const BUILD_LOCK_TIMEOUT_MS = 20 * 60_000;

function daemonReleaseFlavor(env) {
  return env.CANOPY_RELEASE_FLAVOR ?? 'stable';
}

/** Secure-folder build selection is independent of migration eligibility. */
export function daemonSecureDirectoryDefines({ brand, env = process.env }) {
  return {
    __CANOPY_DAEMON_DATA_DIR_NAMES__: JSON.stringify(
      brand.storage.dataDirNames,
    ),
    __CANOPY_DAEMON_SECURE_DIR_NAMES__: JSON.stringify(
      brand.storage.secureDataDirNames,
    ),
    __CANOPY_DAEMON_RELEASE_FLAVOR__: JSON.stringify(daemonReleaseFlavor(env)),
  };
}

/**
 * The Ollama build gate baked into the daemon bundle (CAN-9909): on unless
 * CANOPY_OLLAMA_ENABLED is set to something other than 1/true/yes/on. Keep in
 * step with the `__CANOPY_OLLAMA_ENABLED__` define in build-core-daemon.mjs.
 */
function readDaemonOllamaEnabled(env = process.env) {
  return env.CANOPY_OLLAMA_ENABLED === undefined
    ? true
    : ['1', 'true', 'yes', 'on'].includes(
        env.CANOPY_OLLAMA_ENABLED.trim().toLowerCase(),
      );
}

/** What a daemon build is for, beyond its inputs. */
export function coreDaemonFacts({
  identity,
  env = process.env,
  node = process.version,
  platform = process.platform,
  arch = process.arch,
  packageJson,
}) {
  const cloud = readCloudBaseUrlForBundle(env);
  const pin = packageJson?.['cli-node'];
  return {
    node,
    platform,
    arch,
    identity: { ...identity },
    releaseFlavor: daemonReleaseFlavor(env),
    secureStorageLayout: 'nested-v1',
    // Every profile bakes in its Cloud endpoint. In ordinary development
    // builds fingerprint the input without recording a raw environment URL.
    ...(readLocalOnlyBuildEnv(env) ? { localOnlyBuild: true } : {}),
    ...(readSelfHostBuildEnv(env)
      ? { selfHostBuild: true, cloudOrigin: cloud }
      : cloud
        ? { cloudBaseUrlHash: createHash('sha256').update(cloud).digest('hex') }
        : {}),
    // CAN-9909: the bundle bakes the Ollama gate into provider platform
    // support, so turning it off must rebuild. Recorded only when off.
    ...(readDaemonOllamaEnabled(env) ? {} : { ollamaEnabled: false }),
    ...(platform === 'win32' && arch === 'arm64' && packageJson
      ? {
          win32Arm64NodePin: {
            version: pin?.version ?? null,
            archiveSha256: pin?.artifacts?.['win32-arm64']?.sha256 ?? null,
            executableSha256:
              pin?.artifacts?.['win32-arm64']?.executableSha256 ?? null,
          },
        }
      : {}),
  };
}

const PIPELINES_SRC = 'packages/desktop-shared/resources/pipelines';
const PIPELINES_OUT = DAEMON_BUNDLED_PIPELINES_DIRECTORY.join('/');
const ARM64_RUNTIME_TREES = Object.freeze([
  PIPELINES_OUT,
  'node-pty',
  'execution-hosts',
  ...STAGED_RUNTIME_ROOTS,
]);

function listPipelineFiles(anchorRoot, baseDir, label) {
  return walkOwnedReleaseTree(baseDir, 'stage-dir', '', { anchorRoot, label })
    .files.filter((e) => basename(e.fullPath) !== '.DS_Store')
    .map((e) => e.fullPath)
    .sort();
}

/** The files the build stages from package `mod`, as checkout paths. */
function collectRuntimeModuleFiles(root, mod) {
  const pkgDir = join(root, 'node_modules', ...mod.split('/'));
  if (!existsSync(pkgDir)) return [];
  const realRoot = realpathSync(pkgDir);
  const staged = stagedRuntimeFilter(mod, realRoot);
  const files = [];
  const walk = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (!staged(full)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile())
        files.push(join(pkgDir, relative(realRoot, full)));
    }
  };
  walk(realRoot);
  return files.sort();
}

function sanitizeHostMsg(root, message) {
  let out = String(message);
  let real = root;
  try {
    real = realpathSync(root);
  } catch {
    // Keep lexical root when realpath is unavailable.
  }
  const prefixes = [
    ...new Set([root, real].flatMap((d) => [d, d.split(sep).join('/')])),
  ]
    .flatMap((d) => [`${d}${sep}`, `${d}/`, d])
    .sort((a, b) => b.length - a.length);
  for (const p of prefixes) {
    const rep = p.endsWith(sep) || p.endsWith('/') ? '' : '.';
    out =
      process.platform === 'win32'
        ? out.replace(
            new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
            rep,
          )
        : out.replaceAll(p, rep);
  }
  return sanitizeDiagnosticText(out);
}

/** The non-bundled inputs a host daemon build stages or reads. */
export function coreDaemonStaticInputs({
  root,
  brandId,
  platform = process.platform,
  arch = process.arch,
}) {
  const native = (name) =>
    filesUnder(join(root, 'packages', 'core-platform', 'native', name));
  return [
    join(root, 'brands', brandId, 'brand.json'),
    ...filesUnder(
      join(root, 'packages', 'desktop-shared', 'resources', 'code-graph'),
    ),
    ...(platform === 'win32' && arch === 'arm64'
      ? listPipelineFiles(
          root,
          join(root, ...PIPELINES_SRC.split('/')),
          'bundled pipeline sources',
        )
      : []),
    // The packages the build copies or builds from, as it resolves them.
    ...[...STAGED_RUNTIME_MODULES, 'node-pty'].map((name) =>
      join(root, 'node_modules', name, 'package.json'),
    ),
    // Staging copies this JavaScript without bundling it. Same-version pnpm
    // patches must invalidate the daemon even when package.json is unchanged.
    ...filesUnder(join(root, 'node_modules', 'node-pty', 'lib')).filter(
      (path) => path.endsWith('.js') && !path.endsWith('.test.js'),
    ),
    // The Copilot SDK subset is an input on every host (CAN-10638); the
    // code-graph packages' files are inputs only on win32-arm64 below.
    ...COPILOT_SDK_RUNTIME_MODULES.flatMap((mod) =>
      collectRuntimeModuleFiles(root, mod),
    ),
    // Native node-pty rebuilds from binding.gyp, src/, and deps/ on Windows,
    // stages LICENSE, and copies the code-graph packages' subset.
    ...(platform === 'win32' && arch === 'arm64'
      ? [
          join(root, 'node_modules', 'node-pty', 'binding.gyp'),
          ...(existsSync(join(root, 'node_modules', 'node-pty', 'LICENSE'))
            ? [join(root, 'node_modules', 'node-pty', 'LICENSE')]
            : []),
          ...filesUnder(join(root, 'node_modules', 'node-pty', 'src')),
          ...(existsSync(join(root, 'node_modules', 'node-pty', 'deps'))
            ? filesUnder(join(root, 'node_modules', 'node-pty', 'deps'))
            : []),
          ...CODE_GRAPH_RUNTIME_MODULES.flatMap((mod) =>
            collectRuntimeModuleFiles(root, mod),
          ),
        ]
      : []),
    // Windows host builds also stage the W5 worker's owned-child addon.
    ...(platform === 'win32'
      ? [
          ...native('windows-pipe'),
          ...native('windows-process'),
          ...native('owned-child'),
        ]
      : []),
  ];
}

function ownedChildFacts({ platform, arch }) {
  return { node: process.version, platform, arch };
}

function ownedChildInputs(root) {
  return [
    join(root, OWNED_CHILD_SCRIPT),
    ...filesUnder(join(root, OWNED_CHILD_NATIVE)),
  ];
}

/** The unpackaged lookup paths `createElectronDaemonHost` resolves. */
export function devCoreDaemonPaths({ root, brand, platform, arch }) {
  return {
    executable: resolve(
      root,
      'dist',
      'core-daemon',
      `${daemonName(brand)}${platform === 'win32' ? '.exe' : ''}`,
    ),
    ownedChild: resolve(
      root,
      '.cache',
      'native-owned-child',
      `${platform}-${arch}`,
      OWNED_CHILD_FILE,
    ),
  };
}

/**
 * Why the staged files of `modules` no longer match the source record, or
 * null. Content edits already stale the record; this catches added files.
 */
function runtimeModuleMembershipReason(root, record, modules, label) {
  for (const mod of modules) {
    const prefix = `node_modules/${mod}/`;
    const recMod = Object.keys(record?.inputs ?? {})
      .filter((k) => k.startsWith(prefix))
      .sort();
    let curMod;
    try {
      curMod = collectRuntimeModuleFiles(root, mod)
        .map((p) => relative(root, p).split(sep).join('/'))
        .sort();
    } catch (error) {
      return sanitizeHostMsg(
        root,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (curMod.join('\0') !== recMod.join('\0'))
      return `${label} in node_modules/${mod} changed membership`;
  }
  return null;
}

/**
 * Why the staged files under any of `trees` beside the daemon no longer
 * match its record's companions, or null. The companion hashes catch
 * changed and missing files; this catches added ones.
 */
function runtimeOutputMembershipReason(root, dir, record, trees) {
  const companionKeys = Object.keys(record?.companions ?? {});
  for (const tree of trees) {
    const recTree = companionKeys
      .filter((k) => k.startsWith(`${tree}/`))
      .sort();
    if (!recTree.length) return `source record omits runtime outputs (${tree})`;
    let curTree;
    try {
      curTree = listPipelineFiles(
        root,
        join(dir, ...tree.split('/')),
        `runtime outputs (${tree})`,
      )
        .map((p) => relative(dir, p).split(sep).join('/'))
        .sort();
    } catch (error) {
      return sanitizeHostMsg(
        root,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (curTree.join('\0') !== recTree.join('\0'))
      return `runtime outputs in ${tree} changed membership`;
  }
  return null;
}

/**
 * The Copilot SDK source subset on every host, and the staged runtime roots
 * beside the daemon except on win32-arm64, whose own check covers them.
 */
function checkStagedRuntimeFreshness(root, artifactPath, status, outputTrees) {
  if (status.state !== 'fresh') return status;
  let record;
  try {
    record = JSON.parse(readFileSync(sourcesRecordPath(artifactPath), 'utf8'));
  } catch {
    return {
      ...status,
      state: 'stale',
      reason: 'has no readable source record',
    };
  }
  const reason =
    runtimeModuleMembershipReason(
      root,
      record,
      COPILOT_SDK_RUNTIME_MODULES,
      'staged runtime inputs',
    ) ??
    runtimeOutputMembershipReason(
      root,
      dirname(artifactPath),
      record,
      outputTrees,
    );
  return reason ? { ...status, state: 'stale', reason } : status;
}

function checkWin32Arm64RuntimeFreshness(root, artifactPath, status) {
  if (status.state !== 'fresh') return status;
  const stale = (reason) => ({ ...status, state: 'stale', reason });
  let record;
  try {
    record = JSON.parse(readFileSync(sourcesRecordPath(artifactPath), 'utf8'));
  } catch {
    return stale('has no readable source record');
  }
  const recSrc = Object.keys(record?.inputs ?? {})
    .filter((k) => k.startsWith(`${PIPELINES_SRC}/`))
    .sort();
  if (!recSrc.length)
    return stale(
      `source record omits bundled pipeline sources (${PIPELINES_SRC})`,
    );
  const rels = (base, dirPath, label) =>
    listPipelineFiles(root, dirPath, label)
      .map((p) => relative(base, p).split(sep).join('/'))
      .sort();
  let curSrc;
  try {
    curSrc = rels(
      root,
      join(root, ...PIPELINES_SRC.split('/')),
      'bundled pipeline sources',
    );
  } catch (error) {
    return stale(
      sanitizeHostMsg(
        root,
        error instanceof Error ? error.message : String(error),
      ),
    );
  }
  if (curSrc.join('\0') !== recSrc.join('\0'))
    return stale(
      `bundled pipeline sources in ${PIPELINES_SRC} changed membership`,
    );
  const ptyLicenseKey = 'node_modules/node-pty/LICENSE';
  if (
    existsSync(join(root, ...ptyLicenseKey.split('/'))) &&
    !Object.hasOwn(record?.inputs ?? {}, ptyLicenseKey)
  )
    return stale(`source record omits ${ptyLicenseKey}`);
  const moduleReason = runtimeModuleMembershipReason(
    root,
    record,
    CODE_GRAPH_RUNTIME_MODULES,
    'code-graph runtime inputs',
  );
  if (moduleReason) return stale(moduleReason);
  const outputReason = runtimeOutputMembershipReason(
    root,
    dirname(artifactPath),
    record,
    ARM64_RUNTIME_TREES,
  );
  return outputReason ? stale(outputReason) : status;
}

/** Both artifacts' states; reads the checkout, never builds. */
export function inspectDevCoreDaemon({
  root,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
}) {
  const brand = loadBrand(env.CANOPY_BRAND ?? 'canopy');
  const isArm64 = platform === 'win32' && arch === 'arm64';
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const identity = daemonBuildIdentity({ brand, version: pkg.version, env });
  const paths = devCoreDaemonPaths({ root, brand, platform, arch });
  let daemon = {
    label: 'core daemon',
    path: paths.executable,
    ...checkSourcesRecord({
      root,
      artifactPath: paths.executable,
      facts: coreDaemonFacts({
        identity,
        env,
        platform,
        arch,
        ...(isArm64 ? { packageJson: pkg } : {}),
      }),
    }),
  };
  daemon = checkStagedRuntimeFreshness(
    root,
    paths.executable,
    daemon,
    isArm64 ? [] : STAGED_RUNTIME_ROOTS,
  );
  if (isArm64) {
    daemon = checkWin32Arm64RuntimeFreshness(root, paths.executable, daemon);
    if (daemon.state === 'stale' && typeof daemon.reason === 'string')
      daemon = { ...daemon, reason: sanitizeHostMsg(root, daemon.reason) };
  }
  return {
    ownedChild: {
      label: 'owned-child addon',
      path: paths.ownedChild,
      ...checkSourcesRecord({
        root,
        artifactPath: paths.ownedChild,
        facts: ownedChildFacts({ platform, arch }),
      }),
    },
    daemon,
  };
}

function describe(root, status) {
  const where = relative(root, status.path);
  if (status.state === 'missing')
    return `The ${status.label} is not built at ${where}`;
  if (status.state === 'stale')
    return `The ${status.label} at ${where} ${status.reason}`;
  return `The ${status.label} at ${where} is current`;
}

function runNodeScript({ root, script, env }) {
  const result = spawnSync(process.execPath, [join(root, script)], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function refuseFailedBuild(label, status) {
  return new Error(
    `The ${label} build failed (exit ${status}), so Electron was not started. ` +
      `Fix the build, or set ${SKIP_ENV}=1 to start without a current daemon; ` +
      'Files reads through the daemon then fail or run stale code.',
  );
}

// `ps` reports start times to the second.
const START_TIME_SLACK_MS = 1_000;

/** Running processes on macOS; other hosts report none. */
export function listHostProcesses(platform = process.platform) {
  if (platform !== 'darwin') return [];
  const result = spawnSync('ps', ['-axww', '-o', 'pid=,lstart=,command='], {
    encoding: 'utf8',
    env: { PATH: '/bin:/usr/bin', LC_ALL: 'C' },
  });
  if (result.status !== 0) return [];
  return result.stdout.split('\n').flatMap((line) => {
    // `lstart` is fixed-width C-locale text: "Sun Nov  1 06:40:12 2026".
    const match = line.match(
      /^\s*(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.+)$/,
    );
    const startedAtMs = match ? Date.parse(match[2]) : Number.NaN;
    return Number.isFinite(startedAtMs)
      ? [{ pid: Number(match[1]), startedAtMs, command: match[3] }]
      : [];
  });
}

/**
 * Daemons still running from `executable` that started before its current
 * build was written: a launcher attaches to them, so they serve older code
 * until they exit.
 */
export function olderRunningDaemons({ executable, processes }) {
  let builtAtMs;
  try {
    builtAtMs = statSync(executable).mtimeMs;
  } catch {
    return [];
  }
  return processes.filter(
    ({ command, startedAtMs }) =>
      (command === executable || command.startsWith(`${executable} `)) &&
      startedAtMs + START_TIME_SLACK_MS <= builtAtMs,
  );
}

const DATA_ROOT_SWITCH = ' --data-root ';

/** The launch command before the launcher's switches, or `null` for a non-daemon. */
function daemonLaunchPrefix(command, name) {
  const end = command.indexOf(DATA_ROOT_SWITCH);
  if (end < 0) return null;
  const prefix = command.slice(0, end);
  // Launchers pass the executable path, with no extra arguments in dev.
  return basename(prefix) === name ? prefix : null;
}

const fromExecutable = (command, executable) =>
  command === executable || command.startsWith(`${executable} `);

/**
 * The daemon a launcher for `dataRoot` attaches to: the live process its
 * descriptor (`<data root>/runtime/core.json`, read-only) names, launched for
 * that data root. `null` when none is registered or the descriptor is stale.
 */
export function registeredDaemon({ dataRoot, processes, name }) {
  let canonical;
  let pid;
  try {
    // Launchers serve the native realpath (local-authority.ts), which, unlike
    // the JS one, also restores the on-disk letter case.
    canonical = realpathSync.native(dataRoot);
    ({ pid } = JSON.parse(
      readFileSync(join(canonical, 'runtime', 'core.json'), 'utf8'),
    ));
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const switches = `${DATA_ROOT_SWITCH}${canonical} `;
  const daemon = processes.find(
    ({ pid: candidate, command }) =>
      candidate === pid &&
      `${command} `.includes(switches) &&
      daemonLaunchPrefix(command, name) !== null,
  );
  return daemon
    ? {
        ...daemon,
        dataRoot: canonical,
        executable: daemonLaunchPrefix(daemon.command, name),
      }
    : null;
}

const DATA_ROOT_PROBE = `
const [file, mode] = process.argv.slice(1);
import(require('node:url').pathToFileURL(file).href).then((paths) => {
  const resolve =
    paths.getResolvedCanopyDataDir ?? paths.default.getResolvedCanopyDataDir;
  process.stdout.write(JSON.stringify(resolve(mode).path));
});`;

/**
 * The data root dev Electron serves, from canopy-paths' own resolver (its
 * install-data checks decide between candidates), run through tsx.
 */
export function resolveDevDataRoot({ root, env = process.env }) {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      DATA_ROOT_PROBE,
      join(root, 'packages', 'execution-engine', 'src', 'canopy-paths.ts'),
      'dev',
    ],
    { cwd: root, env, encoding: 'utf8', timeout: 15_000, windowsHide: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      result.stderr.trim().split('\n').at(-1) || `exit ${result.status}`,
    );
  const dataRoot = JSON.parse(result.stdout);
  if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot))
    throw new Error(`unexpected data root ${result.stdout}`);
  return dataRoot;
}

/**
 * The daemon dev attaches to when another executable runs it, as from
 * another worktree or an installed app sharing the data root. Resolves the
 * data root only when such a daemon runs.
 */
export function foreignRegisteredDaemon({
  executable,
  processes,
  resolveDataRoot,
}) {
  const name = basename(executable);
  const foreign = processes.some(
    ({ command }) =>
      daemonLaunchPrefix(command, name) !== null &&
      !fromExecutable(command, executable),
  );
  if (!foreign) return null;
  const daemon = registeredDaemon({
    dataRoot: resolveDataRoot(),
    processes,
    name,
  });
  return daemon && !fromExecutable(daemon.command, executable) ? daemon : null;
}

function warnRunningDaemons({
  root,
  executable,
  env,
  listProcesses,
  resolveDataRoot,
  platform,
  warn,
}) {
  const processes = listProcesses(platform);
  const advice =
    'Clients attach to it until it exits, about 30 seconds after its last client disconnects; quit the app or CLI using it, or stop it.';
  for (const { pid, command } of olderRunningDaemons({
    executable,
    processes,
  })) {
    const dataRoot = command.match(/--data-root (\S+)/)?.[1];
    warn(
      `Warning: core daemon ${pid}${dataRoot ? ` (data root ${dataRoot})` : ''} started before ${relative(root, executable)} was last built and still runs the older build. ${advice}`,
    );
  }
  // Launchers attach to a live compatible daemon without comparing executables.
  let foreign;
  try {
    foreign = foreignRegisteredDaemon({
      executable,
      processes,
      resolveDataRoot: () => resolveDataRoot({ root, env }),
    });
  } catch (error) {
    warn(
      `Warning: could not resolve the dev data root, so a core daemon from another checkout that dev may attach to goes unreported: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  if (foreign)
    warn(
      `Warning: core daemon ${foreign.pid}, registered for this dev run's data root ${foreign.dataRoot}, runs ${foreign.executable}, not ${relative(root, executable)}. ` +
        `This run is served by that build, not this checkout's. ${advice}`,
    );
}

function notFresh(state) {
  return [state.ownedChild, state.daemon].filter(
    (status) => status.state !== 'fresh',
  );
}

/** One build at a time per checkout; see `ensureDevCoreDaemon`. */
function buildLockPath(root) {
  return join(root, '.cache', 'dev-core-daemon.lock');
}

/**
 * `build` mode brings both artifacts up to date before Electron starts and
 * throws when a build fails; `check` mode only reports. Both say why any
 * artifact is not current.
 */
export function ensureDevCoreDaemon({
  root,
  mode = 'build',
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  log = (line) => console.log(line),
  warn = (line) => console.warn(line),
  run = runNodeScript,
  listProcesses = listHostProcesses,
  resolveDataRoot = resolveDevDataRoot,
}) {
  if (!LAUNCH_HOSTS.has(platform)) {
    log(
      `Core daemon: not built on ${platform}, where the desktop host cannot launch it yet.`,
    );
    return { built: [] };
  }
  const inspect = () => inspectDevCoreDaemon({ root, env, platform, arch });
  const initial = inspect();
  const reportOlderDaemons = () =>
    warnRunningDaemons({
      root,
      executable: initial.daemon.path,
      env,
      listProcesses,
      resolveDataRoot,
      platform,
      warn,
    });
  const pending = notFresh(initial);
  const upToDate = () => {
    log(
      `The core daemon at ${relative(root, initial.daemon.path)} and its owned-child addon match their sources.`,
    );
    reportOlderDaemons();
    return { built: [] };
  };
  if (pending.length === 0) return upToDate();
  if (mode === 'check' || env[SKIP_ENV] === '1') {
    const why =
      mode === 'check'
        ? 'Run `pnpm run dev:core-daemon` first.'
        : `${SKIP_ENV}=1, so dev does not build it.`;
    for (const status of pending)
      warn(
        formatPinnedDiagnostic(
          `Warning: ${describe(root, status)}. ${status.state === 'missing' ? 'This run cannot launch the core daemon, so Files reads through it fail.' : 'A daemon launched in this run serves that older build.'} ${why}`,
          platform === 'win32' && arch === 'arm64',
        ),
      );
    reportOlderDaemons();
    return { built: [] };
  }
  // Two dev runs (or two test workers) building at once overwrite and
  // re-sign the same files under each other; the second waits instead, then
  // builds only what the first left stale.
  const lock = acquireDirectoryLock({
    lockPath: buildLockPath(root),
    timeoutMs: BUILD_LOCK_TIMEOUT_MS,
    graceMs: BUILD_LOCK_GRACE_MS,
    staleMs: BUILD_LOCK_STALE_MS,
    timeoutMessage: `Timed out after ${BUILD_LOCK_TIMEOUT_MS / 60_000} minutes waiting for another process to build the core daemon (${relative(root, buildLockPath(root))}).`,
    onWait: (holder) =>
      log(
        `Another process${holder?.pid ? ` (pid ${holder.pid})` : ''} is building the core daemon; waiting for it…`,
      ),
  });
  try {
    // Another process may have built between the first look and taking
    // the lock, with or without this one waiting, so only what is still
    // stale gets built.
    const toBuild = notFresh(inspect());
    if (toBuild.length === 0) return upToDate();
    return buildPending({
      root,
      env,
      platform,
      arch,
      log,
      warn,
      run,
      inspect,
      reportOlderDaemons,
      pending: toBuild,
      daemonStatusPath: initial.daemon.path,
    });
  } finally {
    lock.release();
  }
}

function buildPending({
  root,
  env,
  platform,
  arch,
  log,
  warn,
  run,
  inspect,
  reportOlderDaemons,
  pending,
  daemonStatusPath,
}) {
  const built = [];
  for (const status of pending) {
    log(`${describe(root, status)}; building it…`);
    const startedAtMs = Date.now();
    const isDaemon = status.path === daemonStatusPath;
    const exit = run({
      root,
      env,
      script: isDaemon ? CORE_DAEMON_SCRIPT : OWNED_CHILD_SCRIPT,
    });
    if (exit !== 0) throw refuseFailedBuild(status.label, exit);
    // A missing artifact is refused below, after every build.
    if (!isDaemon && existsSync(status.path)) {
      const record = writeSourcesRecord({
        root,
        artifactPath: status.path,
        facts: ownedChildFacts({ platform, arch }),
        inputs: ownedChildInputs(root),
        startedAtMs,
      });
      if (!record.written)
        warn(
          `Warning: ${record.changed} changed during the owned-child addon build; the next dev run rebuilds it.`,
        );
    }
    built.push(status.label);
    // CAN-10418: macOS ties each data root's vault key to the ad-hoc
    // signature of the daemon that created it, so a rebuilt one is refused.
    if (isDaemon && platform === 'darwin')
      warn(
        'Note: this daemon build has a new ad-hoc signature, so profiles whose vault an earlier build created cannot open it (Labs stays "unresolved", for example). See "Daemon rebuilds and the vault" in docs/development-workflow.md.',
      );
  }
  const final = inspect();
  for (const status of [final.ownedChild, final.daemon]) {
    if (status.state === 'missing')
      throw new Error(
        `${describe(root, status)} after a successful build, so Electron was not started.`,
      );
    if (status.state === 'stale')
      warn(
        formatPinnedDiagnostic(
          `Warning: ${describe(root, status)} after its build; the next dev run rebuilds it.`,
          platform === 'win32' && arch === 'arm64',
        ),
      );
  }
  reportOlderDaemons();
  return { built };
}

// Coalesces an editor's save burst into one check.
const WATCH_DELAY_MS = 300;

/**
 * Watches the directories of both artifacts' recorded inputs while dev runs.
 * The running daemon keeps its build, and Electron restarts reattach to it,
 * so each new reason an artifact is stale is reported once, and again only
 * after the artifact matches its sources and goes stale once more. Returns a handle whose `close` stops it.
 */
export function watchDevCoreDaemon({
  root,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  log = (line) => console.log(line),
  warn = (line) => console.warn(line),
  listProcesses = listHostProcesses,
  resolveDataRoot = resolveDevDataRoot,
  watch: watchDirectory = watch,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  if (!LAUNCH_HOSTS.has(platform)) return { close() {} };
  const inspect = () => {
    const { ownedChild, daemon } = inspectDevCoreDaemon({
      root,
      env,
      platform,
      arch,
    });
    return [ownedChild, daemon];
  };
  const initial = inspect();
  // Reasons already reported per artifact, startup's included, until it
  // matches its sources again.
  const reported = new Map(
    initial
      .filter((status) => status.state !== 'fresh')
      .map((status) => [status.label, new Set([describe(root, status)])]),
  );
  const check = () => {
    let statuses;
    try {
      statuses = inspect();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      warn(
        `Warning: could not check the core daemon: ${platform === 'win32' && arch === 'arm64' ? sanitizeHostMsg(root, msg) : msg}`,
      );
      return;
    }
    for (const status of statuses) {
      const description = describe(root, status);
      if (status.state === 'fresh') {
        if (!reported.delete(status.label)) continue;
        log(`The ${status.label} matches its sources again.`);
        if (status.label === 'core daemon')
          warnRunningDaemons({
            root,
            executable: status.path,
            env,
            listProcesses,
            resolveDataRoot,
            platform,
            warn,
          });
      } else if (!reported.get(status.label)?.has(description)) {
        reported.set(
          status.label,
          (reported.get(status.label) ?? new Set()).add(description),
        );
        warn(
          formatPinnedDiagnostic(
            `Warning: ${description} while dev runs. The running daemon keeps serving its older build, and Electron restarts reattach to it; restart \`pnpm run dev\` to rebuild it.`,
            platform === 'win32' && arch === 'arm64',
          ),
        );
      }
    }
  };
  let timer = null;
  const schedule = () => {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      check();
    }, WATCH_DELAY_MS);
  };
  const directories = new Set(
    initial.flatMap((status) =>
      recordedInputs({ root, artifactPath: status.path }).map((path) =>
        dirname(path),
      ),
    ),
  );
  const watchers = [];
  for (const directory of directories) {
    try {
      const watcher = watchDirectory(
        directory,
        { persistent: false },
        schedule,
      );
      // A removed directory ends its watcher; the importing file still changes.
      watcher.on('error', () => {});
      watchers.push(watcher);
    } catch {
      // A directory gone since the build changes a recorded file elsewhere.
    }
  }
  const resolvedRoot = resolve(root);
  if (
    platform === 'win32' &&
    arch === 'arm64' &&
    !directories.has(resolvedRoot)
  ) {
    try {
      const w = watchDirectory(
        resolvedRoot,
        { persistent: false },
        (_, name) => {
          if (!name || String(name).toLowerCase() === 'package.json')
            schedule();
        },
      );
      w.on('error', () => {});
      watchers.push(w);
    } catch {
      // Same non-fatal handling as recorded-input directories.
    }
  }
  return {
    close() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      for (const watcher of watchers.splice(0)) watcher.close();
    },
  };
}
