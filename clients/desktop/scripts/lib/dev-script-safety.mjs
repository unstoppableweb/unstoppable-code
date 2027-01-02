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
  readHostMemorySnapshot,
  readProcessTable,
  summarizeDevScriptArgv,
} from './dev-script-process-monitor.mjs';

export const DEFAULT_MEMORY_PRESSURE_THRESHOLD_MB = 4096;
export const MEMORY_PRESSURE_THRESHOLD_ENV =
  'CANOPY_DEV_SCRIPT_MEMORY_PRESSURE_THRESHOLD_MB';
export const COMPRESSOR_LIMIT_ENV =
  'CANOPY_DEV_SCRIPT_WATCHDOG_COMPRESSOR_LIMIT_PERCENT';
export const DEFAULT_COMPRESSOR_LIMIT_PERCENT = 40;
const COMPRESSOR_START_HEADROOM_PERCENT = 5;
export const MEMORY_SKIP_FLAG = '--danger-skip-memory-pressure-safety-check';
export const CONCURRENCY_SKIP_FLAG = '--danger-skip-concurrency-safety-lock';
export const NO_GUARD_WAIT_FLAG = '--no-guard-wait';
export const GUARD_WAIT_DELAYS_MS = Object.freeze([
  30_000, 30_000, 60_000, 60_000, 120_000, 120_000, 240_000, 240_000,
]);
const SLOT_RECHECK_MS = 1_000;

export const CANOPY_DEV_STATE_ROOT = join(tmpdir(), 'canopy-dev');
export const DEV_SUITE_LOCK_ROOT_ENV = 'CANOPY_DEV_SUITE_LOCK_ROOT';
const LOCK_ROOT_NAME = 'canopy-dev-suite-safety-locks';

function accountHomeDirectory() {
  try {
    const home = userInfo().homedir;
    if (home) return home;
  } catch {}
  return homedir();
}

function hostFolderName(host) {
  const name = String(host ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_');
  return name || 'unknown-host';
}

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

export const LEGACY_DEV_SUITE_SAFETY_LOCK_ROOT = join(tmpdir(), LOCK_ROOT_NAME);

function defaultLockRoots(env) {
  const lockRoot = resolveDevSuiteLockRoot({ env });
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
function currentBootId() {
  if (cachedBootId !== undefined) return cachedBootId;
  cachedBootId = null;
  try {
    if (process.platform === 'linux') {
      cachedBootId =
        readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    } else if (process.platform === 'darwin') {
      cachedBootId =
        execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2_000,
        }).trim() || null;
    }
  } catch {}
  return cachedBootId;
}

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
const LOCK_NAMESPACE = 'desktop-runtime';
const GUARDED_SUITES = new Set(['performance', 'e2e', 'unit', 'lint']);
const MAX_SLOT_INDEX = 64;
const CORES_PER_HEAVY_SLOT = 8;
const MEMORY_GIB_PER_HEAVY_SLOT = 24;
const MAX_DERIVED_HEAVY_CONCURRENCY = 4;
const DEFAULT_E2E_CONCURRENCY = 1;
const SMALL_RUN_MAX_TEST_PATHS = 3;
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SCRATCH_PATH_PATTERN = /(?:^|[\\/])__scratch__(?:[\\/]|$)/;
const GLOB_CHARACTERS = /[*?[\]{}]/;

class DevScriptGuardBlockedError extends Error {
  constructor(
    message,
    guard,
    { reason = message, holders = [], isStillBlocked = null } = {},
  ) {
    super(message);
    this.guard = guard;
    this.reason = reason;
    this.holders = holders;
    this.isStillBlocked = isStillBlocked;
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
  } catch {}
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

export async function getCompressorPercent(
  readSnapshot = readHostMemorySnapshot,
) {
  const { compressorMb, totalMb } = await readSnapshot();
  return compressorMb === null ? null : (compressorMb / totalMb) * 100;
}

function processIsAlive(pid) {
  if (!isProcessId(pid)) return false;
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

function readActiveHolders(suitePath, isProcessAlive) {
  let entries;
  try {
    entries = readdirSync(suitePath, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('slot-'))
    .map((entry) => readHolder(join(suitePath, entry.name)) ?? {})
    .filter(
      (holder) =>
        holder.pid === undefined ||
        (!holderFromEarlierBoot(holder) && isProcessAlive(holder.pid)),
    );
}

function formatHolder(holder) {
  if (holder.status === 'initializing') {
    return `  - ${holder.slot}: holder metadata is still initializing`;
  }
  const command = summarizeDevScriptArgv(
    typeof holder.command === 'string' ? holder.command.split(/\s+/) : [],
  );
  const age = formatHolderAge(holder.startedAt);
  const checkout =
    typeof holder.checkout === 'string'
      ? ` checkout=${basename(holder.checkout)}`
      : '';
  return `  - pid=${holder.pid} parentPid=${holder.parentPid}${checkout} command=${command} startedAt=${holder.startedAt}${age ? ` (running for ${age})` : ''}`;
}

function formatHolderAge(startedAt) {
  const elapsed = Date.now() - Date.parse(startedAt);
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return 'less than a minute';
  return minutes < 60
    ? `${minutes}m`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function readHostResources() {
  return {
    cpuCount: availableParallelism(),
    totalMemoryMb: Math.floor(totalmem() / 1024 / 1024),
  };
}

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

function checkoutRoot(cwd = process.cwd()) {
  let current = resolve(cwd);
  while (true) {
    if (existsSync(join(current, '.git'))) return canonicalPath(current);
    const parent = dirname(current);
    if (parent === current) return canonicalPath(cwd);
    current = parent;
  }
}

function holderLane(holder) {
  if (['performance', 'e2e', 'heavy', 'small'].includes(holder?.lane))
    return holder.lane;
  if (holder?.suite === 'performance' || holder?.suite === 'e2e')
    return holder.suite;
  return 'heavy';
}

function concurrencyBlockedError(suite, blocker, holders, isStillBlocked) {
  return new DevScriptGuardBlockedError(
    `Cannot start the ${suite} suite: ${blocker.reason}\n` +
      `${holders.map(formatHolder).join('\n')}\n` +
      `Do not ${blocker.limited ? 'raise that limit or ' : ''}pass ${CONCURRENCY_SKIP_FLAG} unless the user asks for it.`,
    'concurrency',
    { reason: blocker.reason, holders, isStillBlocked },
  );
}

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
      throw concurrencyBlockedError(
        suite,
        blocker,
        activeHolders,
        () =>
          admissionBlocker(
            lane,
            readActiveHolders(suitePath, isProcessAlive),
            limits,
            metadata.checkout,
          ) !== null,
      );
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

  const slotPaths = [];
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
  if (env[DEV_SUITE_LEASE_ENV]) {
    try {
      const marker = JSON.parse(env[DEV_SUITE_LEASE_ENV]);
      const defaults = lockRoot === undefined ? defaultLockRoots(env) : null;
      const roots = [
        lockRoot ?? defaults.lockRoot,
        ...(legacyLockRoots ?? defaults?.legacy ?? []),
      ];
      const isSlotName = (name) =>
        typeof name === 'string' && /^slot-[1-9]\d*$/.test(name);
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
    } catch {}
  }

  return null;
}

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
  compressorPercent = getCompressorPercent,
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
          `Do not change ${MEMORY_PRESSURE_THRESHOLD_ENV} or pass ${MEMORY_SKIP_FLAG} unless the user asks for it.`,
        'memory-pressure',
        {
          reason: `only ${availableMb} MB of host memory is available; ${thresholdMb} MB is required.`,
        },
      );
    }
    if (!inheritedLease) {
      const startLimitPercent = Math.max(
        1,
        readPositiveIntegerSetting(
          env,
          COMPRESSOR_LIMIT_ENV,
          DEFAULT_COMPRESSOR_LIMIT_PERCENT,
        ) - COMPRESSOR_START_HEADROOM_PERCENT,
      );
      const compressedPercent = await compressorPercent();
      if (
        compressedPercent !== null &&
        compressedPercent >= startLimitPercent
      ) {
        const reason = `the macOS compressor holds ${Math.round(compressedPercent)}% of memory; a run starts below ${startLimitPercent}% because the watchdog would stop it soon after.`;
        throw new DevScriptGuardBlockedError(
          `Cannot start the ${suite} suite: ${reason} ` +
            `Do not pass ${MEMORY_SKIP_FLAG} unless the user asks for it.`,
          'memory-pressure',
          { reason },
        );
      }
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
  const seconds = Math.round(milliseconds / 1_000);
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

function defaultGuardWaitLogger(message) {
  process.stderr.write(`[dev-script-safety] ${message}\n`);
}

async function waitForGuard(error, budgetMs, sleep, signal) {
  if (!error.isStillBlocked) {
    await sleep(budgetMs, undefined, { signal });
    return budgetMs;
  }
  let waitedMs = 0;
  do {
    const stepMs = Math.min(
      Math.round(SLOT_RECHECK_MS * (0.75 + Math.random() / 2)),
      budgetMs - waitedMs,
    );
    await sleep(stepMs, undefined, { signal });
    waitedMs += stepMs;
  } while (waitedMs < budgetMs && error.isStillBlocked());
  return waitedMs;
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
  let waitedMs = 0;
  let remainingMs = 0;
  let reportedKey = null;
  const maximumWaitMs = guardWaitDelaysMs.reduce((sum, ms) => sum + ms, 0);

  while (true) {
    signal?.throwIfAborted();
    try {
      const safety = await applyDevScriptSafety(safetyOptions);
      if (completedPolls > 0)
        logGuardWait(
          `Wait over after ${formatGuardWaitDuration(waitedMs)}. Starting the ${safetyOptions.suite} run now.`,
        );
      return safety;
    } catch (error) {
      if (noGuardWait || !(error instanceof DevScriptGuardBlockedError)) {
        throw error;
      }

      if (remainingMs <= 0) {
        const nextDelayMs = guardWaitDelaysMs[completedPolls];
        if (nextDelayMs === undefined) {
          logGuardWait(
            `Gave up after waiting ${formatGuardWaitDuration(waitedMs)}. The ${safetyOptions.suite} run never started, so this is not a result for your change. Start the same command once more, later.`,
          );
          throw error;
        }
        const key = error.guard === 'concurrency' ? error.reason : error.guard;
        if (completedPolls === 0) {
          logGuardWait(
            `WAITING: the ${safetyOptions.suite} run has not started yet. Nothing has failed.\n` +
              `Reason: ${[error.reason, ...error.holders.map(formatHolder)].join('\n')}\n` +
              `This command waits by itself for up to ${formatGuardWaitDuration(maximumWaitMs)}, starts when it can, and exits with the result.\n` +
              'What to do: leave it running in the background and act when it exits. Do not tail this output, check the holder or start the command again; a second copy only joins the queue.\n' +
              `To fail at once instead of waiting, pass ${NO_GUARD_WAIT_FLAG}.`,
          );
        } else if (key !== reportedKey) {
          logGuardWait(
            `Still waiting after ${formatGuardWaitDuration(waitedMs)}, now for something else: ${error.reason}`,
          );
        } else {
          logGuardWait(
            `Still waiting after ${formatGuardWaitDuration(waitedMs)} of at most ${formatGuardWaitDuration(maximumWaitMs)}.`,
          );
        }
        reportedKey = key;
        completedPolls += 1;
        remainingMs = nextDelayMs;
      }
      const sleptMs = await waitForGuard(error, remainingMs, sleep, signal);
      waitedMs += sleptMs;
      remainingMs -= sleptMs;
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
