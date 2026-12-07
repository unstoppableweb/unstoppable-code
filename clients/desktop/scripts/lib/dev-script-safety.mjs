import { isProcessId, isSignalablePid } from './dev-script-pid.mjs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  availableParallelism,
  homedir,
  hostname,
  freemem,
  tmpdir,
  totalmem,
  userInfo,
} from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  hasProcessAncestor,
  hasProcessAncestorFallback,
  parseVmStatAvailableMb,
  readProcessTable,
  summarizeDevScriptArgv,
} from './dev-script-process-monitor.mjs';

export const DEFAULT_MEMORY_PRESSURE_THRESHOLD_MB = 4096;
export const MEMORY_PRESSURE_THRESHOLD_ENV =
  'CANOPY_DEV_SCRIPT_MEMORY_PRESSURE_THRESHOLD_MB';
export const MEMORY_SKIP_FLAG = '--danger-skip-memory-pressure-safety-check';
export const CONCURRENCY_SKIP_FLAG = '--danger-skip-concurrency-safety-lock';
export const NO_GUARD_WAIT_FLAG = '--no-guard-wait';
export const GUARD_WAIT_DELAYS_MS = Object.freeze([
  30_000, 30_000, 60_000, 60_000, 120_000, 120_000, 240_000, 240_000,
]);

export const CANOPY_DEV_STATE_ROOT = join(tmpdir(), 'canopy-dev');
export const DEV_SUITE_LOCK_ROOT_ENV = 'CANOPY_DEV_SUITE_LOCK_ROOT';
const LOCK_ROOT_NAME = 'canopy-dev-suite-safety-locks';

function accountHomeDirectory() {
  // The account's home from the user database, so an agent's HOME or TMPDIR
  // override cannot split the machine into separate lock roots.
  try {
    const home = userInfo().homedir;
    if (home) return home;
  } catch {
    // No user database entry (some containers): fall back to HOME.
  }
  return homedir();
}

/** A hostname as one safe path segment. */
function hostFolderName(host) {
  const name = String(host ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_');
  return name || 'unknown-host';
}

/**
 * One lock root per user on this machine. It never follows TMPDIR, so agents
 * and worktrees with their own temporary directories still queue behind each
 * other. A home shared by several hosts gets one folder per host, so no host
 * reads another host's holders. `CANOPY_DEV_SUITE_LOCK_ROOT` names another
 * root explicitly.
 */
export function resolveDevSuiteLockRoot({
  env = process.env,
  platform = process.platform,
  home = accountHomeDirectory(),
  host = hostname(),
} = {}) {
  const override = env[DEV_SUITE_LOCK_ROOT_ENV]?.trim();
  if (override) {
    if (!isAbsolute(override)) {
      throw new Error(`${DEV_SUITE_LOCK_ROOT_ENV} must be an absolute path.`);
    }
    return resolve(override);
  }
  const cacheRoot =
    platform === 'darwin'
      ? join(home, 'Library', 'Caches')
      : platform === 'win32'
        ? join(home, 'AppData', 'Local')
        : join(home, '.cache');
  return join(cacheRoot, 'canopy', LOCK_ROOT_NAME, hostFolderName(host));
}

/** The real path of `path`, resolving symlinks in its longest existing prefix. */
function canonicalPath(path) {
  const missing = [];
  let current = resolve(path);
  while (true) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * The root older checkouts use, under this process's own TMPDIR. Until every
 * checkout has the per-user root, a default lease also holds a slot here, so
 * an older guard sharing this TMPDIR and this one exclude each other.
 */
export const LEGACY_DEV_SUITE_SAFETY_LOCK_ROOT = join(tmpdir(), LOCK_ROOT_NAME);

function defaultLockRoots(env) {
  const lockRoot = resolveDevSuiteLockRoot({ env });
  // An explicit root is an isolated namespace (CI, tests): no legacy slot.
  if (env[DEV_SUITE_LOCK_ROOT_ENV]?.trim()) return { lockRoot, legacy: [] };
  return {
    lockRoot,
    legacy:
      lockRoot === LEGACY_DEV_SUITE_SAFETY_LOCK_ROOT
        ? []
        : [LEGACY_DEV_SUITE_SAFETY_LOCK_ROOT],
  };
}

let cachedBootId;
/** Identifies this boot, so slots left by an earlier boot are not kept by a reused PID. */
function currentBootId() {
  if (cachedBootId !== undefined) return cachedBootId;
  cachedBootId = null;
  try {
    if (process.platform === 'linux') {
      cachedBootId =
        readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    } else if (process.platform === 'darwin') {
      // kern.boottime shifts with clock steps and is printed in the local
      // timezone; the boot session UUID stays fixed for the whole boot.
      cachedBootId =
        execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2_000,
        }).trim() || null;
    }
  } catch {
    // Without a boot identity, liveness falls back to the holder PID alone.
  }
  return cachedBootId;
}

/** Whether a holder was recorded in an earlier boot, whatever its PID now names. */
function holderFromEarlierBoot(holder) {
  const bootId = currentBootId();
  return (
    typeof holder?.bootId === 'string' &&
    bootId !== null &&
    holder.bootId !== bootId
  );
}
const HOLDER_FILE = 'holder.json';
const INCOMPLETE_HOLDER_GRACE_MS = 30_000;
const MUTATION_LOCK_STALE_GRACE_MS = 1_000;
const MUTATION_LOCK_RETRY_MS = 10;
const MUTATION_LOCK_TIMEOUT_MS = 5_000;
export const DEV_SUITE_LEASE_ENV = 'CANOPY_DEV_SUITE_LEASE';
export const DEV_SUITE_CONCURRENCY_ENV = 'CANOPY_DEV_SUITE_MAX_RUN_CONCURRENCY';
export const DEV_SUITE_E2E_CONCURRENCY_ENV =
  'CANOPY_DEV_SUITE_MAX_E2E_CONCURRENCY';
// Every lane shares the namespace older guards use, so an older guard counts
// every newer holder (and waits for all of them) and newer guards see its
// holders too.
const LOCK_NAMESPACE = 'desktop-runtime';
const GUARDED_SUITES = new Set(['performance', 'e2e', 'unit', 'lint']);
// Small runs take slots without a limit, so slot numbers go past the lane limits.
const MAX_SLOT_INDEX = 64;
const CORES_PER_HEAVY_SLOT = 8;
const MEMORY_GIB_PER_HEAVY_SLOT = 24;
const MAX_DERIVED_HEAVY_CONCURRENCY = 4;
// Default Electron E2E runs share the fixed mock-server port and reuse a
// listener another worktree started, so only one runs at a time by default.
const DEFAULT_E2E_CONCURRENCY = 1;
const SMALL_RUN_MAX_TEST_PATHS = 3;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SCRATCH_PATH_PATTERN = /(?:^|[\\/])__scratch__(?:[\\/]|$)/;
const GLOB_CHARACTERS = /[*?[\]{}]/;

class DevScriptGuardBlockedError extends Error {
  constructor(message, guard) {
    super(message);
    this.guard = guard;
  }
}

function isTruthyEnvironmentValue(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== '' && !['0', 'false', 'no', 'off'].includes(normalized);
}

export function isCiEnvironment(env = process.env) {
  return (
    isTruthyEnvironmentValue(env.CI) ||
    isTruthyEnvironmentValue(env.GITHUB_ACTIONS)
  );
}

export function readPositiveIntegerSetting(env, name, defaultValue) {
  const raw = env[name]?.trim();
  if (!raw) return defaultValue;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

function readAvailableMemoryFromProc() {
  if (process.platform !== 'linux') return null;
  try {
    const match = readFileSync('/proc/meminfo', 'utf8').match(
      /^MemAvailable:\s+(\d+)\s+kB$/m,
    );
    return match ? Number(match[1]) / 1024 : null;
  } catch {
    return null;
  }
}

function readAvailableMemoryFromVmStat() {
  if (process.platform !== 'darwin') return null;
  try {
    const pressureOutput = execFileSync('memory_pressure', ['-Q'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    });
    const totalBytes = Number(
      pressureOutput.match(/The system has (\d+) /)?.[1],
    );
    const availablePercent = Number(
      pressureOutput.match(/memory free percentage:\s*(\d+)%/)?.[1],
    );
    if (Number.isFinite(totalBytes) && Number.isFinite(availablePercent)) {
      return (totalBytes * availablePercent) / 100 / 1024 / 1024;
    }
  } catch {
    // Fall through to vm_stat on older or restricted macOS hosts.
  }
  try {
    const output = execFileSync('vm_stat', [], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    });
    return parseVmStatAvailableMb(output);
  } catch {
    return null;
  }
}

export function getAvailableMemoryMb() {
  return Math.floor(
    readAvailableMemoryFromProc() ??
      readAvailableMemoryFromVmStat() ??
      freemem() / 1024 / 1024,
  );
}

function processIsAlive(pid) {
  // Holder metadata comes from a file. A value that is not an integer in
  // 2..2147483647 is malformed: it names no live process, so its lease is
  // stale. The guard never probes it.
  if (!isProcessId(pid)) return false;
  // This process is alive. Find it by its own PID, never by a signal probe.
  if (pid === process.pid) return true;
  if (!isSignalablePid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function holderFilePath(slotPath) {
  return join(slotPath, HOLDER_FILE);
}

function readHolder(slotPath) {
  try {
    return JSON.parse(readFileSync(holderFilePath(slotPath), 'utf8'));
  } catch {
    return null;
  }
}

function removeStaleSlot(slotPath, isProcessAlive) {
  const holder = readHolder(slotPath);
  if (holder) {
    if (!holderFromEarlierBoot(holder) && isProcessAlive(holder.pid))
      return false;
    // The supervisor owns teardown. Its diagnostic child/survivor metadata
    // must not strand a machine-wide slot after that owner has died, even
    // when process-table probes are unavailable or a PID has been reused.
  } else {
    try {
      if (
        Date.now() - statSync(slotPath).mtimeMs <
        INCOMPLETE_HOLDER_GRACE_MS
      ) {
        return false;
      }
    } catch {
      return true;
    }
  }
  rmSync(slotPath, { recursive: true, force: true });
  return true;
}

function listActiveHolders(suitePath, isProcessAlive) {
  if (!existsSync(suitePath)) return [];
  const holders = [];
  for (const entry of readdirSync(suitePath, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('slot-')) continue;
    const slotPath = join(suitePath, entry.name);
    if (removeStaleSlot(slotPath, isProcessAlive)) continue;
    const holder = readHolder(slotPath);
    holders.push(
      holder ?? {
        slot: entry.name,
        status: 'initializing',
      },
    );
  }
  return holders;
}

function formatHolder(holder) {
  if (holder.status === 'initializing') {
    return `  - ${holder.slot}: holder metadata is still initializing`;
  }
  // Older worktrees wrote raw argv into this shared namespace.
  const command = summarizeDevScriptArgv(
    typeof holder.command === 'string' ? holder.command.split(/\s+/) : [],
  );
  return `  - pid=${holder.pid} parentPid=${holder.parentPid} command=${command} startedAt=${holder.startedAt}`;
}

/** This host's CPU and memory, which size the default heavy-run limit. */
function readHostResources() {
  return {
    cpuCount: availableParallelism(),
    totalMemoryMb: Math.floor(totalmem() / 1024 / 1024),
  };
}

/**
 * The heavy-run limits: unit and lint share the machine limit, about one run
 * per 8 cores and per 24 GiB (at least 1, at most 4), and E2E has its own.
 * An environment setting replaces either derived value.
 */
export function resolveSuiteLimits({
  env = process.env,
  hostResources = readHostResources(),
} = {}) {
  const override = readPositiveIntegerSetting(
    env,
    DEV_SUITE_CONCURRENCY_ENV,
    null,
  );
  const cpuCount = Number(hostResources?.cpuCount);
  const totalMemoryMb = Number(hostResources?.totalMemoryMb);
  const derived = Math.max(
    1,
    Math.min(
      MAX_DERIVED_HEAVY_CONCURRENCY,
      Math.floor(cpuCount / CORES_PER_HEAVY_SLOT),
      Math.floor(totalMemoryMb / (MEMORY_GIB_PER_HEAVY_SLOT * 1024)),
    ) || 1,
  );
  const e2eOverride = readPositiveIntegerSetting(
    env,
    DEV_SUITE_E2E_CONCURRENCY_ENV,
    null,
  );
  return {
    machine: override ?? derived,
    machineSource:
      override === null
        ? `derived from ${cpuCount} CPU cores and ${Math.round(totalMemoryMb / 1024)} GiB of memory; set ${DEV_SUITE_CONCURRENCY_ENV} to override`
        : `set by ${DEV_SUITE_CONCURRENCY_ENV}`,
    e2e: e2eOverride ?? DEFAULT_E2E_CONCURRENCY,
    e2eSource:
      e2eOverride === null
        ? `the default; set ${DEV_SUITE_E2E_CONCURRENCY_ENV} to override`
        : `set by ${DEV_SUITE_E2E_CONCURRENCY_ENV}`,
  };
}

function isExistingFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The lane a guarded run waits in. Performance runs alone and E2E has its own
 * limit. A unit run that names 1 to 3 existing test files or files under
 * `__scratch__` is small and takes no heavy slot; every other unit or lint run
 * shares the machine limit. Only existing files count, because Jest reads its
 * positional arguments as patterns: `.test.ts` alone matches every test.
 */
export function guardedRunLane(suite, commandParts = [], cwd = process.cwd()) {
  if (suite === 'performance' || suite === 'e2e') return suite;
  if (suite !== 'unit') return 'heavy';
  const testPaths = commandParts.filter((argument) => {
    if (
      typeof argument !== 'string' ||
      argument.startsWith('-') ||
      GLOB_CHARACTERS.test(argument)
    )
      return false;
    return (
      (SCRATCH_PATH_PATTERN.test(argument) ||
        TEST_FILE_PATTERN.test(argument)) &&
      isExistingFile(resolve(cwd, argument))
    );
  });
  return testPaths.length >= 1 && testPaths.length <= SMALL_RUN_MAX_TEST_PATHS
    ? 'small'
    : 'heavy';
}

/**
 * The checkout a run belongs to: the nearest directory with a `.git` entry
 * (a worktree has a `.git` file), or `cwd` outside any checkout.
 */
function checkoutRoot(cwd = process.cwd()) {
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, '.git'))) return canonicalPath(current);
    const parent = dirname(current);
    if (parent === current) return canonicalPath(cwd);
    current = parent;
  }
}

/**
 * A holder's lane. Older guards record no lane: their performance and E2E
 * holders keep those lanes, and anything else, including a holder still
 * initializing, counts as a heavy run.
 */
function holderLane(holder) {
  if (['performance', 'e2e', 'heavy', 'small'].includes(holder?.lane))
    return holder.lane;
  if (holder?.suite === 'performance' || holder?.suite === 'e2e')
    return holder.suite;
  return 'heavy';
}

function concurrencyBlockedError(suite, blocker, holders) {
  return new DevScriptGuardBlockedError(
    `Cannot start the ${suite} suite: ${blocker.reason}\n` +
      `${holders.map(formatHolder).join('\n')}\n` +
      `${blocker.limited ? 'Raise that limit only when the host can safely support it, or pass' : 'Pass'} ${CONCURRENCY_SKIP_FLAG} to bypass this safeguard.`,
    'concurrency',
  );
}

/** Why `lane` cannot start beside `holders`, or null when it can. */
function admissionBlocker(lane, holders, limits, checkout) {
  const lanes = holders.map(holderLane);
  if (lanes.includes('performance')) {
    return {
      reason:
        'a performance run is active, and nothing else starts until it finishes.',
    };
  }
  if (lane === 'performance') {
    return holders.length === 0
      ? null
      : {
          reason: `performance runs alone, and ${holders.length} other guarded run(s) are active.`,
        };
  }
  if (lane === 'e2e') {
    const e2eRuns = lanes.filter((held) => held === 'e2e').length;
    if (e2eRuns >= limits.e2e) {
      return {
        reason: `the E2E maximum concurrency of ${limits.e2e} is in use (${limits.e2eSource}).`,
        limited: true,
      };
    }
  } else if (lane === 'heavy') {
    const heavyRuns = lanes.filter((held) => held === 'heavy').length;
    if (heavyRuns >= limits.machine) {
      return {
        reason: `the host-global maximum concurrency of ${limits.machine} unit and lint run(s) is in use (${limits.machineSource}).`,
        limited: true,
      };
    }
  }
  // Runs in one checkout share build output (brand resources, generated
  // clients, `.next`, `out-e2e`), and even a small run's runner can prepare
  // them, so one checkout runs one guarded run at a time.
  return holders.some((holder) => holder.checkout === checkout)
    ? {
        reason:
          'another guarded run from this checkout is active, and runs in one checkout share build output.',
      }
    : null;
}

async function acquireMutationLease(suitePath) {
  const mutationPath = join(suitePath, '.mutation-lock');
  const deadline = Date.now() + MUTATION_LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      mkdirSync(mutationPath);
      try {
        writeFileSync(
          holderFilePath(mutationPath),
          `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), ...(currentBootId() ? { bootId: currentBootId() } : {}) })}\n`,
          'utf8',
        );
      } catch (error) {
        rmSync(mutationPath, { recursive: true, force: true });
        throw error;
      }
      return {
        release() {
          rmSync(mutationPath, { recursive: true, force: true });
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const holder = readHolder(mutationPath);
      let oldEnoughToReclaim = false;
      try {
        oldEnoughToReclaim =
          Date.now() - statSync(mutationPath).mtimeMs >=
          MUTATION_LOCK_STALE_GRACE_MS;
      } catch {
        continue;
      }
      // The root survives reboots, so a lock from an earlier boot is stale
      // even when its PID now names a live, unrelated process.
      if (
        oldEnoughToReclaim &&
        (!holder ||
          holderFromEarlierBoot(holder) ||
          !processIsAlive(holder.pid))
      ) {
        rmSync(mutationPath, { recursive: true, force: true });
        continue;
      }
      await delay(MUTATION_LOCK_RETRY_MS);
    }
  }
  throw new Error(
    `Timed out while coordinating concurrency slots in ${suitePath}.`,
  );
}

async function acquireSlot({
  suite,
  suitePath,
  lane,
  limits,
  metadata,
  isProcessAlive,
}) {
  mkdirSync(suitePath, { recursive: true, mode: 0o700 });
  const mutationLease = await acquireMutationLease(suitePath);
  try {
    const activeHolders = listActiveHolders(suitePath, isProcessAlive);
    const blocker = admissionBlocker(
      lane,
      activeHolders,
      limits,
      metadata.checkout,
    );
    if (blocker) {
      throw concurrencyBlockedError(suite, blocker, activeHolders);
    }
    for (let index = 1; index <= MAX_SLOT_INDEX; index += 1) {
      const slotPath = join(suitePath, `slot-${index}`);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          mkdirSync(slotPath, { mode: 0o700 });
          try {
            writeFileSync(
              holderFilePath(slotPath),
              `${JSON.stringify(metadata, null, 2)}\n`,
              { encoding: 'utf8', mode: 0o600 },
            );
          } catch (error) {
            rmSync(slotPath, { recursive: true, force: true });
            throw error;
          }
          return slotPath;
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          if (!removeStaleSlot(slotPath, isProcessAlive)) break;
        }
      }
    }

    throw new DevScriptGuardBlockedError(
      `Cannot start the ${suite} suite: no free concurrency slot was found among ${MAX_SLOT_INDEX} with ${activeHolders.length} active holder(s).`,
      'concurrency',
    );
  } finally {
    mutationLease.release();
  }
}

export async function acquireSuiteConcurrencyLease({
  suite,
  lane = guardedRunLane(suite),
  limits = resolveSuiteLimits(),
  lockRoot = resolveDevSuiteLockRoot(),
  legacyLockRoots = [],
  holder = {},
  isProcessAlive = processIsAlive,
}) {
  if (!GUARDED_SUITES.has(suite)) {
    throw new Error(
      `Suite ${JSON.stringify(suite)} does not use a concurrency lease.`,
    );
  }
  for (const limit of [limits?.machine, limits?.e2e]) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('Suite concurrency limits must be positive integers.');
    }
  }

  const token = randomUUID();
  const bootId = currentBootId();
  const metadata = {
    token,
    suite,
    lane,
    checkout: holder.checkout ?? checkoutRoot(),
    pid: holder.pid ?? process.pid,
    parentPid: holder.parentPid ?? process.ppid,
    command: summarizeDevScriptArgv(holder.argv ?? process.argv),
    hostname: holder.hostname ?? hostname(),
    startedAt: holder.startedAt ?? new Date().toISOString(),
    ...(bootId ? { bootId } : {}),
  };

  // The primary slot first, then one per legacy root, all with one token. A
  // blocked root gives back every slot taken so far, so no lease waits while
  // holding another.
  const slotPaths = [];
  // A legacy root that is the primary under another spelling (a symlinked
  // TMPDIR, for example) is the same directory: one slot is enough.
  const seen = new Set([canonicalPath(lockRoot)]);
  const roots = [lockRoot];
  for (const root of legacyLockRoots) {
    const canonical = canonicalPath(root);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    roots.push(root);
  }
  try {
    for (const root of roots) {
      slotPaths.push(
        await acquireSlot({
          suite,
          suitePath: join(root, LOCK_NAMESPACE),
          lane,
          limits,
          metadata,
          isProcessAlive,
        }),
      );
    }
  } catch (error) {
    for (const slotPath of slotPaths) {
      if (readHolder(slotPath)?.token === token)
        rmSync(slotPath, { recursive: true, force: true });
    }
    throw error;
  }

  const rewrite = () => {
    for (const slotPath of slotPaths) {
      if (readHolder(slotPath)?.token === token) {
        writeFileSync(
          holderFilePath(slotPath),
          `${JSON.stringify(metadata, null, 2)}\n`,
          { mode: 0o600 },
        );
      }
    }
  };
  let released = false;
  return {
    metadata,
    slotPath: slotPaths[0],
    slotPaths,
    recordChild(childPid, processGroupId) {
      metadata.childPid = childPid;
      metadata.processGroupId = processGroupId;
      rewrite();
    },
    retainSurvivors(survivors) {
      metadata.cleanupUnconfirmed = true;
      metadata.survivors = survivors.map(({ pid, startedAt }) => ({
        pid,
        startedAt,
      }));
      rewrite();
    },
    async release() {
      if (metadata.cleanupUnconfirmed) return;
      if (released) return;
      released = true;
      for (const slotPath of slotPaths) {
        if (readHolder(slotPath)?.token === token) {
          rmSync(slotPath, { recursive: true, force: true });
        }
      }
    },
  };
}

export function inheritedSuiteLease({
  env = process.env,
  lockRoot,
  legacyLockRoots,
  isProcessAlive = processIsAlive,
  processTable = readProcessTable,
  ancestorFallback = hasProcessAncestorFallback,
} = {}) {
  // A nested wrapper shares only a live ancestor's lease. An inherited env
  // marker alone must never disable machine-wide exclusion.

  if (env[DEV_SUITE_LEASE_ENV]) {
    try {
      const marker = JSON.parse(env[DEV_SUITE_LEASE_ENV]);
      const defaults = lockRoot === undefined ? defaultLockRoots(env) : null;
      const roots = [
        lockRoot ?? defaults.lockRoot,
        ...(legacyLockRoots ?? defaults?.legacy ?? []),
      ];
      // `slot` names the legacy slot, which older checkouts read, and
      // `primarySlot` the slot in the per-user root. A parent from an older
      // checkout holds only its legacy slot.
      const isSlotName = (name) =>
        typeof name === 'string' && /^slot-[1-9]\d*$/.test(name);
      // A marker forwarded by an older wrapper has no `primarySlot`, so the
      // primary slot is found by its token.
      const primaryNamespace = join(roots[0], LOCK_NAMESPACE);
      const primaryCandidates = isSlotName(marker.primarySlot)
        ? [marker.primarySlot]
        : (() => {
            try {
              return readdirSync(primaryNamespace).filter(isSlotName);
            } catch {
              return [];
            }
          })();
      const slotPath = [
        ...primaryCandidates.map((name) => join(primaryNamespace, name)),
        ...(isSlotName(marker.slot)
          ? roots
              .slice(1)
              .map((root) => join(root, LOCK_NAMESPACE, marker.slot))
          : []),
      ].find((path) => readHolder(path)?.token === marker.token);
      if (slotPath) {
        const metadata = readHolder(slotPath);
        if (
          metadata?.token === marker.token &&
          metadata?.pid === marker.pid &&
          (isProcessAlive ?? processIsAlive)(marker.pid)
        ) {
          let related;
          try {
            related = hasProcessAncestor(
              process.pid,
              marker.pid,
              processTable(),
            );
          } catch {
            related = ancestorFallback(process.pid, marker.pid);
          }
          if (related)
            return {
              metadata,
              slotPath,
              inherited: true,
              marker,
              async release() {},
            };
        }
      }
    } catch {
      // A missing, stale or malformed marker falls back to normal acquisition.
    }
  }

  return null;
}

/**
 * The lease marker nested guards inherit through DEV_SUITE_LEASE_ENV. `slot`
 * names the legacy slot when there is one, because older checkouts look it up
 * in their TMPDIR root; `primarySlot` names the slot in the per-user root.
 */
export function suiteLeaseMarker(lease) {
  if (lease.inherited && lease.marker) return lease.marker;
  const slotPaths = lease.slotPaths ?? [lease.slotPath];
  const primarySlot = basename(slotPaths[0]);
  const legacySlot =
    slotPaths.length > 1 ? basename(slotPaths[1]) : primarySlot;
  return {
    slot: legacySlot,
    ...(legacySlot === primarySlot ? {} : { primarySlot }),
    token: lease.metadata.token,
    pid: lease.metadata.pid,
  };
}

export async function applyDevScriptSafety({
  suite,
  command,
  commandArgs = [],
  cwd = process.cwd(),
  hostResources,
  env = process.env,
  forceCiBypass = false,
  skipConcurrencySafetyLock = false,
  skipMemoryPressureSafetyCheck = false,
  availableMemoryMb = getAvailableMemoryMb,
  lockRoot,
  legacyLockRoots,
  holder,
  isProcessAlive,
  processTable = readProcessTable,
} = {}) {
  if (!GUARDED_SUITES.has(suite)) {
    throw new Error(`Unknown guarded suite ${JSON.stringify(suite)}.`);
  }
  if (forceCiBypass || isCiEnvironment(env)) {
    return { ciBypass: true, memory: { skipped: true }, lease: null };
  }

  // An explicit lockRoot (tests) takes no legacy slot unless one is named.
  const defaults = lockRoot === undefined ? defaultLockRoots(env) : null;
  const roots = {
    lockRoot: lockRoot ?? defaults.lockRoot,
    legacyLockRoots: legacyLockRoots ?? defaults?.legacy ?? [],
  };
  const inheritedLease = inheritedSuiteLease({
    env,
    ...roots,
    isProcessAlive,
    processTable,
  });

  let memory;
  if (skipMemoryPressureSafetyCheck) {
    memory = { skipped: true };
  } else {
    const thresholdMb = readPositiveIntegerSetting(
      env,
      MEMORY_PRESSURE_THRESHOLD_ENV,
      DEFAULT_MEMORY_PRESSURE_THRESHOLD_MB,
    );
    const availableMb = Math.floor(await availableMemoryMb());
    if (!Number.isFinite(availableMb) || availableMb < 0) {
      throw new Error('Unable to determine available host memory safely.');
    }
    if (availableMb < thresholdMb) {
      throw new DevScriptGuardBlockedError(
        `Cannot start the ${suite} suite: only ${availableMb} MB of host memory is available; ${thresholdMb} MB is required. ` +
          `Adjust ${MEMORY_PRESSURE_THRESHOLD_ENV} only for an intentionally different host threshold, or pass ${MEMORY_SKIP_FLAG} to bypass this safeguard.`,
        'memory-pressure',
      );
    }
    memory = { skipped: false, availableMb, thresholdMb };
  }

  let lease = inheritedLease;
  if (!lease && !skipConcurrencySafetyLock) {
    lease = await acquireSuiteConcurrencyLease({
      suite,
      lane: guardedRunLane(
        suite,
        command === undefined ? commandArgs : [command, ...commandArgs],
        cwd,
      ),
      limits: resolveSuiteLimits({
        env,
        ...(hostResources ? { hostResources } : {}),
      }),
      ...roots,
      holder: { checkout: checkoutRoot(cwd), ...holder },
      ...(isProcessAlive ? { isProcessAlive } : {}),
    });
  }
  return { ciBypass: false, memory, lease };
}

function formatGuardWaitDuration(milliseconds) {
  if (milliseconds % 60_000 === 0) {
    const minutes = milliseconds / 60_000;
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  const seconds = milliseconds / 1_000;
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

function defaultGuardWaitLogger(message) {
  process.stderr.write(`[dev-script-safety] ${message}\n`);
}

export async function applyDevScriptSafetyWithWait({
  noGuardWait = false,
  guardWaitDelaysMs = GUARD_WAIT_DELAYS_MS,
  sleep = delay,
  logGuardWait = defaultGuardWaitLogger,
  signal,
  ...safetyOptions
} = {}) {
  let completedPolls = 0;

  while (true) {
    signal?.throwIfAborted();
    try {
      return await applyDevScriptSafety(safetyOptions);
    } catch (error) {
      if (noGuardWait || !(error instanceof DevScriptGuardBlockedError)) {
        throw error;
      }

      const nextDelayMs = guardWaitDelaysMs[completedPolls];
      if (completedPolls === 0 && nextDelayMs !== undefined) {
        logGuardWait(
          `The ${error.guard} guard blocked this run. Entering the guard polling loop. Pass ${NO_GUARD_WAIT_FLAG} to fail immediately instead. ` +
            `Next check in ${formatGuardWaitDuration(nextDelayMs)}.\n${error.message}`,
        );
      } else if (nextDelayMs !== undefined) {
        logGuardWait(
          `Guard poll ${completedPolls} was unsuccessful. Next check in ${formatGuardWaitDuration(nextDelayMs)}.\n${error.message}`,
        );
      } else {
        logGuardWait(
          `Guard poll ${completedPolls} was unsuccessful. No further checks will run; failing now.\n${error.message}`,
        );
        throw error;
      }

      completedPolls += 1;
      await sleep(nextDelayMs, undefined, { signal });
    }
  }
}

export function parseGuardedCommandArgs(argv) {
  const separator = argv.indexOf('--');
  if (separator === -1) {
    throw new Error('Expected `--` before the guarded command.');
  }
  const wrapperArgs = argv.slice(0, separator);
  const rawCommand = argv.slice(separator + 1);
  const suiteIndex = wrapperArgs.indexOf('--suite');
  const suite = suiteIndex === -1 ? null : wrapperArgs[suiteIndex + 1];
  if (!suite || !GUARDED_SUITES.has(suite)) {
    throw new Error('--suite must be one of: performance, e2e, unit, lint.');
  }
  const skipConcurrencySafetyLock = rawCommand.includes(CONCURRENCY_SKIP_FLAG);
  const skipMemoryPressureSafetyCheck = rawCommand.includes(MEMORY_SKIP_FLAG);
  const noGuardWait = rawCommand.includes(NO_GUARD_WAIT_FLAG);
  if (
    wrapperArgs.includes('--reject-safety-flags') &&
    (skipConcurrencySafetyLock || skipMemoryPressureSafetyCheck || noGuardWait)
  ) {
    throw new Error(
      'This guarded command does not support safety bypass or no-wait flags. Use the individual guarded check entrypoints instead.',
    );
  }
  const commandParts = rawCommand.filter(
    (argument) =>
      argument !== CONCURRENCY_SKIP_FLAG &&
      argument !== MEMORY_SKIP_FLAG &&
      argument !== NO_GUARD_WAIT_FLAG,
  );
  if (commandParts.length === 0) throw new Error('Missing guarded command.');
  // pnpm appends `--test-shard=<i>/<n>` after `node --test`'s file list, where
  // Node silently ignores it; move it right after `--test`.
  const isShard = (argument) => argument.startsWith('--test-shard=');
  const rest = commandParts.filter((argument) => !isShard(argument));
  const afterTest = rest.indexOf('--test') + 1;
  const command =
    afterTest > 0
      ? [
          ...rest.slice(0, afterTest),
          ...commandParts.filter(isShard),
          ...rest.slice(afterTest),
        ]
      : commandParts;
  return {
    suite,
    command: command[0],
    commandArgs: command.slice(1),
    noGuardWait,
    skipConcurrencySafetyLock,
    skipMemoryPressureSafetyCheck,
  };
}
