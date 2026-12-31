import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as waitFor } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import electronPath from 'electron';
import { parse as parseToml } from '@ltd/j-toml';
import {
  _electron as electron,
  test as playwrightTest,
} from '@playwright/test';
import { measureE2eHarnessOperation } from '../../../../scripts/lib/e2e-harness-measurement.mjs';
import {
  SUPERVISED_POSIX_TEARDOWN_ENV,
  SUPERVISED_RETAIN_FILE_ENV,
  groupIsRetained,
  killProcessTree,
  listPosixProcesses,
  listPosixProcessesSync,
  posixProcessGroupIsOwned,
  processGroupExists,
  readRetainedRoot,
  retainedProcessPids,
  retainedTreeRows,
} from '../performance/process-tree-supervisor.mjs';
import headlessBootstrap from '../performance/browser-profiles-production-headless-bootstrap.cjs';
import { assertProductionHeadlessTerminal } from '../performance/browser-profiles-evidence.mjs';
import {
  stageRendererPreload,
  rendererPreloadEvidence,
  rendererPreloadSnapshot,
  rendererPreloadHosts,
} from '../performance/renderer-collector-preload.mjs';
import { CanopyAppDriver, noteAppDataDir } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { RENDERER_GONE_MARKER } from './renderer-gone-marker.mjs';
import {
  LOGIN_SHELL_PATH_ENV,
  allowlistedInheritedEnvironment,
  isSameDirectory,
  isolatedHomeEnvironment,
  prepareIsolatedHome,
  writeLoginProfiles,
} from './helpers/launchEnvironment.mjs';

const currentFilePath = fileURLToPath(import.meta.url);
const currentDirPath = path.dirname(currentFilePath);
const repoRoot = path.resolve(currentDirPath, '../../../..');
const execFileAsync = promisify(execFile);
const REMOVE_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 20,
  retryDelay: 100,
};
const DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_WINDOWS_LAUNCHER_CLOSE_TIMEOUT_MS = 60_000;
const SUPERVISED_PID_FILE_TIMEOUT_MS = 5_000;
const CLOSE_TRACE_PATH_ENV = 'CANOPY_E2E_CLOSE_TRACE_PATH';

function traceCloseCanopy(event, detail = {}) {
  const tracePath = process.env[CLOSE_TRACE_PATH_ENV];
  if (!tracePath) return;
  try {
    appendFileSync(
      tracePath,
      `${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`,
      'utf8',
    );
  } catch {}
}

function isRecoverableRemovalError(error) {
  return (
    error &&
    typeof error === 'object' &&
    ['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code)
  );
}

export function makeTestTreeOwnerWritable(dirPath) {
  if (!existsSync(dirPath)) return;
  const stats = lstatSync(dirPath);
  if (stats.isSymbolicLink()) return;
  if (!stats.isDirectory()) {
    chmodSync(dirPath, 0o600);
    return;
  }
  chmodSync(dirPath, 0o700);
  for (const entry of readdirSync(dirPath)) {
    makeTestTreeOwnerWritable(path.join(dirPath, entry));
  }
}

export async function removeTestDataDir(
  dirPath,
  { remove = rmSync, makeWritable = makeTestTreeOwnerWritable } = {},
) {
  try {
    remove(dirPath, REMOVE_OPTIONS);
    return;
  } catch (error) {
    if (!isRecoverableRemovalError(error)) {
      throw error;
    }
  }

  makeWritable(dirPath);
  remove(dirPath, REMOVE_OPTIONS);
}
const supervisorEntryPath = path.join(
  currentDirPath,
  '..',
  'performance',
  process.platform === 'win32'
    ? 'process-tree-supervisor.cmd'
    : 'process-tree-supervisor.mjs',
);
const defaultViewportSize = { width: 1400, height: 900 };

const DEFAULT_E2E_CLIENT_FEATURE_FLAGS = {
  'canopy-desktop-labs-early-access': 'offered',
  'canopy-desktop-labs-statistics-page': 'on',
  'canopy-desktop-labs-audit-trail-page': 'on',
  'canopy-desktop-posthog-capture-enabled': true,
  'canopy-desktop-posthog-session-replay-sample-rate': 100,
  'canopy-desktop-posthog-autocapture-enabled': true,
  'canopy-cloud-sign-in-required': false,
  'canopy-desktop-claude-tui-workers': true,
  'canopy-desktop-claude-tui-chats': true,
  'canopy-shared-auto-model-routing': true,
  'canopy-desktop-chat-visuals': true,
  'canopy-desktop-slack-orchestrator-requests': true,
  'canopy-desktop-split-step-onboarding': false,
};

export const DAEMON_FILES_DRY_RUN_ENV = 'CANOPY_E2E_DAEMON_FILES_DRY_RUN';

export function isDaemonFilesDryRun(env = process.env) {
  return env[DAEMON_FILES_DRY_RUN_ENV] === '1';
}

export function resolveDefaultE2eClientFeatureFlags() {
  return {
    ...DEFAULT_E2E_CLIENT_FEATURE_FLAGS,
  };
}

const E2E_CLIENT_FEATURE_FLAGS_ENV = 'CANOPY_E2E_CLIENT_FEATURE_FLAGS';
const SUPERVISED_PID_FILE_ENV = 'CANOPY_E2E_SUPERVISED_PID_FILE';
const SUPERVISED_GROUPS_FILE_ENV = 'CANOPY_E2E_SUPERVISED_GROUPS_FILE';
const SUPERVISED_RUN_NONCE_ENV = 'CANOPY_E2E_SUPERVISED_RUN_NONCE';

function currentPlaywrightTestInfo() {
  try {
    return playwrightTest.info();
  } catch {
    return undefined;
  }
}

function launchMeasurementDetails(options) {
  return {
    configuration: {
      buildKind: options.buildKind ?? 'e2e',
      rootPath: options.rootPath,
      viewportSize: options.viewportSize ?? defaultViewportSize,
      reusesUserDataDir: options.userDataDir !== undefined,
      freshOnboarding: options.freshOnboarding === true,
      freshOnboardingTips: options.freshOnboardingTips === true,
      preserveProviderState: options.preserveProviderState === true,
      ...(options.disableCodexPlugins === true
        ? { disableCodexPlugins: true }
        : {}),
      seedDemoWorkspaces: options.seedDemoWorkspaces === true,
      demoWorkspaceSet: options.demoWorkspaceSet,
      demoWorkspaceApps: options.demoWorkspaceApps,
      recordVideo: Boolean(options.recordVideoDir),
      electronArgs: options.electronArgs,
      env: options.env,
    },
    identity: {
      testInfo: options.testInfo ?? currentPlaywrightTestInfo(),
      ...options.measurementIdentity,
    },
  };
}

export function parseSupervisedTreePid(rawPid) {
  const pid = Number(String(rawPid).trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('E2E supervisor did not record a valid process-tree PID.');
  }
  return pid;
}

export async function readSupervisedTreePid(
  pidFile,
  {
    platform = process.platform,
    readFile = readFileSync,
    wait = waitFor,
    now = () => Date.now(),
    timeoutMs = SUPERVISED_PID_FILE_TIMEOUT_MS,
    pollIntervalMs = 50,
    signal,
  } = {},
) {
  const read = () => parseSupervisedTreePid(readFile(pidFile, 'utf8'));
  if (platform !== 'win32' && !signal) return read();
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    signal?.throwIfAborted();
    try {
      const raw = String(readFile(pidFile, 'utf8'));
      if (raw.trim()) return parseSupervisedTreePid(raw);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    await wait(
      Math.min(pollIntervalMs, Math.max(0, deadline - now())),
      undefined,
      { signal },
    );
  }
  signal?.throwIfAborted();
  return read();
}

export async function launchWithSupervisedPid(pidFile, launch, onPublished) {
  rmSync(pidFile, { force: true });
  const controller = new AbortController();
  const published = readSupervisedTreePid(pidFile, {
    signal: controller.signal,
    timeoutMs: Infinity,
  }).then((pid) => {
    controller.signal.throwIfAborted();
    onPublished(pid);
  });
  void published.catch(() => {});
  let timer;
  try {
    const app = await launch();
    timer = setTimeout(
      () =>
        controller.abort(
          new Error(`Supervisor did not publish a PID: ${pidFile}`),
        ),
      SUPERVISED_PID_FILE_TIMEOUT_MS,
    );
    await published;
    return app;
  } finally {
    clearTimeout(timer);
    controller.abort();
    await published.catch(() => {});
  }
}

export function createAbruptTreeKiller(
  supervisedTreePid,
  killTree = killProcessTree,
) {
  return () => killTree(supervisedTreePid, 'SIGKILL');
}

const supervisedProcessTrees = new WeakMap();
const productionSidecars = new WeakMap();
const electronTerminalObservations = new WeakMap();

function boundedTerminalError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    name: error instanceof Error ? error.name : typeof error,
    message: message.length <= 512 ? message : `${message.slice(0, 511)}…`,
  };
}

const LAUNCHER_OUTPUT_TAIL_LINES = 30;
const LAUNCHER_OUTPUT_PINNED_LINES = 12;
const LAUNCHER_OUTPUT_LINE_LIMIT = 400;
const LAUNCHER_OUTPUT_PINNED_PATTERN =
  /\[e2e-(?:supervisor|watchdog)\]|Fatal uncaught exception|Unhandled rejection|Application shutdown could not/;

function boundedOutputLine(line) {
  return line.length <= LAUNCHER_OUTPUT_LINE_LIMIT
    ? line
    : `${line.slice(0, LAUNCHER_OUTPUT_LINE_LIMIT - 1)}…`;
}

function collectLauncherOutput(child) {
  const output = { pinned: [], tail: [] };
  const accept = (label, raw) => {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) return;
    const entry = `${label}: ${boundedOutputLine(line)}`;
    output.tail.push(entry);
    if (output.tail.length > LAUNCHER_OUTPUT_TAIL_LINES) output.tail.shift();
    if (
      output.pinned.length < LAUNCHER_OUTPUT_PINNED_LINES &&
      LAUNCHER_OUTPUT_PINNED_PATTERN.test(line)
    )
      output.pinned.push(entry);
  };
  for (const [label, stream] of [
    ['out', child?.stdout],
    ['err', child?.stderr],
  ]) {
    if (!stream || typeof stream.on !== 'function') continue;
    const decoder = new TextDecoder();
    let partial = '';
    stream.on('data', (chunk) => {
      partial +=
        typeof chunk === 'string'
          ? chunk
          : decoder.decode(chunk, { stream: true });
      const lines = partial.split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) accept(label, line);
      if (partial.length > LAUNCHER_OUTPUT_LINE_LIMIT) {
        accept(label, partial);
        partial = '';
      }
    });
    stream.on('end', () => {
      partial += decoder.decode();
      if (partial) accept(label, partial);
      partial = '';
    });
  }
  return output;
}

export function observeElectronTerminalResult(
  electronApp,
  { platform = process.platform } = {},
) {
  const result = {
    pid: undefined,
    exit: undefined,
    close: undefined,
    error: undefined,
  };
  let closeObservable = false;
  try {
    const child = electronApp.process();
    result.pid = child?.pid;
    if (!child || typeof child.once !== 'function') {
      result.error = boundedTerminalError(
        new Error(
          'Electron launch did not expose an observable child process.',
        ),
      );
      return result;
    }
    if (platform === 'win32')
      Object.defineProperty(result, 'launcherOutput', {
        value: collectLauncherOutput(child),
      });
    child.once('exit', (code, signal) => {
      result.exit = { code, signal };
    });
    child.once('close', (code, signal) => {
      result.close = { code, signal };
    });
    closeObservable = true;
    child.once('error', (error) => {
      result.error = boundedTerminalError(error);
    });
  } catch (error) {
    result.error = boundedTerminalError(error);
  } finally {
    if (!closeObservable)
      Object.defineProperty(result, 'closeUnobservable', { value: true });
  }
  return result;
}

export function registerElectronTerminalObservation(electronApp, observation) {
  if (electronTerminalObservations.has(electronApp))
    return electronTerminalObservations.get(electronApp);
  electronTerminalObservations.set(
    electronApp,
    observation ?? observeElectronTerminalResult(electronApp),
  );
  return electronTerminalObservations.get(electronApp);
}

function terminalTupleSnapshot(tuple) {
  if (!tuple || typeof tuple !== 'object') return undefined;
  return {
    code: tuple.code,
    signal: tuple.signal,
  };
}

function terminalObservationSnapshot(observation) {
  return {
    pid: observation?.pid,
    exit: terminalTupleSnapshot(observation?.exit),
    close: terminalTupleSnapshot(observation?.close),
    error: observation?.error
      ? boundedTerminalError(
          observation.error instanceof Error
            ? observation.error
            : new Error(
                String(observation.error?.message ?? observation.error),
              ),
        )
      : undefined,
  };
}

const TERMINAL_REPORT_SUFFIX_LIMIT = 2048;
const TERMINAL_REPORT_TRUNCATION_MARKER = '…[truncated]';

function terminalReportPrimitive(value) {
  if (value === undefined) return 'missing';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  )
    return String(value);
  return `invalid-${typeof value}`;
}

function terminalReportSuffix(result) {
  const suffix =
    ` [terminal.pid=${terminalReportPrimitive(result.pid)}` +
    ` terminal.exit.code=${terminalReportPrimitive(result.exit?.code)}` +
    ` terminal.exit.signal=${terminalReportPrimitive(result.exit?.signal)}` +
    ` terminal.close.code=${terminalReportPrimitive(result.close?.code)}` +
    ` terminal.close.signal=${terminalReportPrimitive(result.close?.signal)}` +
    ` terminal.child-error.name=${terminalReportPrimitive(result.error?.name)}` +
    ` terminal.child-error.message=${terminalReportPrimitive(result.error?.message)}]`;
  if (suffix.length <= TERMINAL_REPORT_SUFFIX_LIMIT) return suffix;
  return `${suffix.slice(0, TERMINAL_REPORT_SUFFIX_LIMIT - TERMINAL_REPORT_TRUNCATION_MARKER.length)}${TERMINAL_REPORT_TRUNCATION_MARKER}`;
}

const TERMINAL_DIAGNOSTICS_SUFFIX_LIMIT = 6144;

function stringEntries(value) {
  return Array.isArray(value)
    ? value.filter((entry) => typeof entry === 'string')
    : [];
}

function terminalDiagnostics(observation, closeSteps) {
  const output = observation?.launcherOutput;
  const diagnostics = {
    closeSteps: stringEntries(closeSteps),
    launcherOutput: {
      pinned: stringEntries(output?.pinned),
      tail: stringEntries(output?.tail),
    },
  };
  return diagnostics.closeSteps.length > 0 ||
    diagnostics.launcherOutput.pinned.length > 0 ||
    diagnostics.launcherOutput.tail.length > 0
    ? diagnostics
    : undefined;
}

function terminalDiagnosticsSuffix(diagnostics) {
  if (!diagnostics) return '';
  const { closeSteps, launcherOutput } = diagnostics;
  const suffix =
    ` [terminal.close-steps=${closeSteps.join(' > ') || 'missing'}]` +
    ` [terminal.launcher-output.pinned=${launcherOutput.pinned.join(' | ') || 'none'}]` +
    ` [terminal.launcher-output.tail=${launcherOutput.tail.join(' | ') || 'none'}]`;
  if (suffix.length <= TERMINAL_DIAGNOSTICS_SUFFIX_LIMIT) return suffix;
  return `${suffix.slice(0, TERMINAL_DIAGNOSTICS_SUFFIX_LIMIT - TERMINAL_REPORT_TRUNCATION_MARKER.length)}${TERMINAL_REPORT_TRUNCATION_MARKER}`;
}

export class ElectronTerminalResultError extends Error {
  constructor(observation, { closeSteps } = {}) {
    const result = terminalObservationSnapshot(observation);
    const diagnostics = terminalDiagnostics(observation, closeSteps);
    super(
      'Electron launch did not complete with matching exit(0, null) and close(0, null).' +
        terminalReportSuffix(result) +
        terminalDiagnosticsSuffix(diagnostics),
    );
    this.name = 'ElectronTerminalResultError';
    this.result = result;
    if (diagnostics) this.diagnostics = diagnostics;
  }
}

function assertSuccessfulElectronTerminalResult(observation, details) {
  const result = terminalObservationSnapshot(observation);
  const hasZeroExit = result.exit?.code === 0 && result.exit.signal === null;
  const hasZeroClose = result.close?.code === 0 && result.close.signal === null;
  const matchingTuples =
    result.exit?.code === result.close?.code &&
    result.exit?.signal === result.close?.signal;
  if (
    !Number.isInteger(result.pid) ||
    result.pid <= 0 ||
    result.error ||
    !hasZeroExit ||
    !hasZeroClose ||
    !matchingTuples
  )
    throw new ElectronTerminalResultError(observation, details);
}

export function registerSupervisedProcessTree(
  electronApp,
  supervisedTreePid,
  tracking = {},
) {
  supervisedProcessTrees.set(electronApp, {
    pid: supervisedTreePid,
    trackedGroupsFile: tracking.trackedGroupsFile,
    runNonce: tracking.runNonce,
    retainFile: tracking.retainFile,
    requirePosixTeardown: tracking.requirePosixTeardown === true,
  });
}

const retainedDaemons = new Map();
let retainedDaemonExitGuard = false;

function retainedDaemonGroups(rows, root, known) {
  return [
    ...new Set(retainedTreeRows(rows, root, known).map((row) => row.pgid)),
  ].filter((pgid) => pgid > 1);
}

function killRetainedDaemonsSync() {
  if (retainedDaemons.size === 0) return;
  let rows;
  try {
    rows = listPosixProcessesSync();
  } catch {
    return;
  }
  for (const [pid, { startTime, known }] of retainedDaemons) {
    for (const pgid of retainedDaemonGroups(rows, { pid, startTime }, known)) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {}
    }
  }
  retainedDaemons.clear();
}

export async function killRetainedDaemons({
  listProcesses = listPosixProcesses,
  killTree = killProcessTree,
  treeExists = processGroupExists,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  deadlineMs = 5_000,
} = {}) {
  const signaled = [];
  for (const [pid, { startTime, known }] of retainedDaemons) {
    const rows = await listProcesses();
    for (const pgid of retainedDaemonGroups(rows, { pid, startTime }, known)) {
      await killTree(pgid, 'SIGKILL');
      signaled.push(pgid);
    }
    retainedDaemons.delete(pid);
  }
  const deadline = Date.now() + deadlineMs;
  while (signaled.some((pgid) => treeExists(pgid)) && Date.now() < deadline)
    await delay(50);
}

async function retainDaemonAcrossClose(userDataDir, supervisedTree) {
  const descriptor = path.join(
    realpathSync(userDataDir),
    'runtime',
    'core.json',
  );
  const pid = existsSync(descriptor)
    ? JSON.parse(readFileSync(descriptor, 'utf8')).pid
    : undefined;
  const rows = await listPosixProcesses();
  const root = Number.isInteger(pid)
    ? rows.find((row) => row.pid === pid)
    : undefined;
  if (!root) throw new Error('retainDaemon: no running daemon to retain');
  const controller = rows.find((row) => row.pid === process.pid);
  if (!controller)
    throw new Error(
      'retainDaemon: this test worker is not in the process list',
    );
  writeFileSync(
    supervisedTree.retainFile,
    JSON.stringify({
      v: 1,
      nonce: supervisedTree.runNonce,
      pid,
      startTime: root.startTime,
      controller: { pid: process.pid, startTime: controller.startTime },
    }),
  );
  const known = new Map();
  retainedTreeRows(rows, { pid, startTime: root.startTime }, known);
  retainedDaemons.set(pid, { startTime: root.startTime, known });
  if (!retainedDaemonExitGuard) {
    retainedDaemonExitGuard = true;
    process.on('exit', killRetainedDaemonsSync);
  }
}

function readSupervisedPosixGroups(
  supervisedTreePid,
  trackedGroupsFile,
  runNonce,
  readFile,
  finalized = false,
) {
  if (!trackedGroupsFile || !runNonce) return null;
  try {
    const parseMembers = (value) => {
      if (!Array.isArray(value)) return null;
      const members = new Map();
      for (const member of value) {
        if (
          !Array.isArray(member) ||
          member.length !== 2 ||
          !Number.isInteger(member[0]) ||
          member[0] <= 0 ||
          typeof member[1] !== 'string' ||
          !member[1]
        ) {
          return null;
        }
        members.set(member[0], member[1]);
      }
      return members;
    };
    const lines = String(readFile(trackedGroupsFile, 'utf8')).split(/\r?\n/);
    const header = JSON.parse(lines.shift() ?? '');
    if (
      !header ||
      header.v !== 1 ||
      header.nonce !== runNonce ||
      header.rootPid !== supervisedTreePid ||
      (finalized && header.finalized !== true) ||
      typeof header.rootStart !== 'string' ||
      !header.rootStart
    ) {
      return null;
    }
    const rootMembers =
      header.rootMembers === undefined
        ? new Map([[supervisedTreePid, header.rootStart]])
        : parseMembers(header.rootMembers);
    if (rootMembers?.get(supervisedTreePid) !== header.rootStart) return null;
    const groups = lines.flatMap((line) => {
      if (!line.trim()) return [];
      try {
        const record = JSON.parse(line);
        if (
          !record ||
          !Number.isInteger(record.pgid) ||
          record.pgid <= 1 ||
          record.pgid === supervisedTreePid ||
          (!(finalized && record.leaderStart === null) &&
            (typeof record.leaderStart !== 'string' || !record.leaderStart)) ||
          !Array.isArray(record.members)
        ) {
          throw new Error('Invalid supervised group record');
        }
        const members = parseMembers(record.members);
        if (!members) throw new Error('Invalid supervised group members');
        return [
          { pgid: record.pgid, leaderStart: record.leaderStart, members },
        ];
      } catch (error) {
        if (finalized) throw error;
        return [];
      }
    });
    return {
      root: {
        pgid: supervisedTreePid,
        leaderStart: header.rootStart,
        members: rootMembers,
      },
      groups,
    };
  } catch {
    return null;
  }
}

export function w5StartupClaimIsQuiescent(userDataDir, stat = lstatSync) {
  for (const name of ['startup-claim.json', 'startup-claim.guard']) {
    try {
      stat(path.join(userDataDir, 'runtime', name));
      return false;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return true;
}

const PROCESS_STATE_ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/;

export async function listPosixProcessStates() {
  if (process.platform === 'darwin') return listPosixProcesses();
  const { stdout } = await execFileAsync(
    'ps',
    ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='],
    {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
      timeout: 5_000,
    },
  );
  return String(stdout)
    .split('\n')
    .flatMap((line) => {
      const match = line.match(PROCESS_STATE_ROW);
      if (!match) return [];
      const [, pid, parentPid, pgid, state, startTime] = match;
      return [
        {
          pid: Number(pid),
          parentPid: Number(parentPid),
          pgid: Number(pgid),
          state,
          startTime,
        },
      ];
    });
}

const isStoppedOrExited = (row) => /^[TZ]/.test(row.state);
const isZombie = (row) => row.state.startsWith('Z');

export function w5RuntimeTree(rows, tracking, known) {
  const rootPid = tracking.root.pgid;
  const rootRow = rows.find((row) => row.pid === rootPid);
  if (
    rootRow?.pgid !== rootPid ||
    rootRow.startTime !== tracking.root.leaderStart ||
    isZombie(rootRow)
  )
    return null;
  const ownedGroups = new Set([rootPid]);
  for (const group of tracking.groups)
    if (posixProcessGroupIsOwned(group, rows)) ownedGroups.add(group.pgid);
  let members;
  let byPid;
  let groups;
  for (;;) {
    members = retainedTreeRows(
      rows,
      { pid: rootPid, startTime: rootRow.startTime },
      known,
    );
    byPid = new Map(members.map((row) => [row.pid, row]));
    groups = new Set(ownedGroups);
    for (const row of members)
      if (row.pgid === row.pid && row.pgid > 1) groups.add(row.pgid);
    const joined = rows.filter(
      (row) => groups.has(row.pgid) && !byPid.has(row.pid),
    );
    if (joined.length === 0) break;
    for (const row of joined) known.set(row.pid, row.startTime);
  }
  const depths = new Map();
  const depthOf = (row) => {
    if (depths.has(row.pid)) return depths.get(row.pid);
    depths.set(row.pid, 0);
    const parent = row.pid === rootPid ? undefined : byPid.get(row.parentPid);
    const depth = parent ? depthOf(parent) + 1 : 0;
    depths.set(row.pid, depth);
    return depth;
  };
  const targets = new Map();
  for (const row of members) {
    const byGroup = groups.has(row.pgid);
    const key = byGroup ? `group:${row.pgid}` : `pid:${row.pid}`;
    const target = targets.get(key) ?? {
      key,
      id: byGroup ? -row.pgid : row.pid,
      isRoot: byGroup && row.pgid === rootPid,
      depth: Infinity,
      rows: [],
    };
    target.depth = Math.min(target.depth, depthOf(row));
    target.rows.push(row);
    targets.set(key, target);
  }
  return {
    members,
    targets: [...targets.values()],
    identity: members
      .map((row) => `${row.pid}:${row.startTime}`)
      .sort()
      .join(','),
  };
}

export async function crashW5SupervisedRuntime(
  supervisedTreePid,
  {
    userDataDir,
    trackedGroupsFile,
    runNonce,
    platform = process.platform,
    signal = (id, name) => process.kill(id, name),
    listProcessStates = listPosixProcessStates,
    readFile = readFileSync,
    claimIsQuiescent = () => w5StartupClaimIsQuiescent(userDataDir),
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    deadlineMs = 5_000,
    claimDeadlineMs = 10_000,
    pollIntervalMs = 50,
  },
) {
  if (platform === 'win32')
    return killProcessTree(supervisedTreePid, 'SIGKILL');

  const fatal = new WeakSet();
  const fail = (message, options) => {
    const error = new Error(`W5 coordinated crash: ${message}`, options);
    fatal.add(error);
    return error;
  };
  const until = async (check, message, timeoutMs = deadlineMs) => {
    const deadline = now() + timeoutMs;
    let lastError;
    for (;;) {
      try {
        const value = await check();
        if (value) return value;
      } catch (error) {
        if (fatal.has(error)) throw error;
        lastError = error;
      }
      if (now() >= deadline)
        throw new Error(
          `W5 coordinated crash: ${typeof message === 'function' ? message() : message}`,
          { cause: lastError },
        );
      await delay(Math.min(pollIntervalMs, deadline - now()));
    }
  };
  const readTracking = () =>
    readSupervisedPosixGroups(
      supervisedTreePid,
      trackedGroupsFile,
      runNonce,
      readFile,
    );
  const publishedDaemonPid = () => {
    try {
      const { pid } = JSON.parse(
        readFile(path.join(userDataDir, 'runtime', 'core.json'), 'utf8'),
      );
      return Number.isInteger(pid) && pid > 1 ? pid : undefined;
    } catch {
      return undefined;
    }
  };
  const known = new Map();
  const snapshot = async () => {
    const tracking = readTracking();
    if (!tracking) return null;
    const daemonPid = publishedDaemonPid();
    const rows = await listProcessStates();
    const tree = w5RuntimeTree(rows, tracking, known);
    if (!tree) return null;
    const daemon = tree.members.find((row) => row.pid === daemonPid);
    return { tracking, rows, tree, daemon };
  };
  const noDaemon = 'published daemon is not a live descendant of Electron';

  let unmet;
  const first = await until(
    async () => {
      unmet = 'startup claim did not become quiescent';
      if (!claimIsQuiescent()) return null;
      unmet = noDaemon;
      const current = await snapshot();
      return current?.daemon && !isZombie(current.daemon) ? current : null;
    },
    () => unmet,
    claimDeadlineMs,
  );
  const rootIdentity = {
    pid: supervisedTreePid,
    startTime: first.tracking.root.leaderStart,
  };

  const stopped = new Map();
  let frozen;
  try {
    let previousIdentity;
    frozen = await until(async () => {
      const current = await snapshot();
      if (!current) return null;
      const self = current.rows.find((row) => row.pid === process.pid);
      if (
        current.tree.targets.some(
          (target) =>
            target.rows.some((row) => row.pid === process.pid) ||
            (self !== undefined && target.id === -self.pgid),
        )
      )
        throw fail('the runtime tree holds the test process');
      for (const target of [...current.tree.targets].sort(
        (a, b) => a.depth - b.depth,
      )) {
        if (target.rows.every(isStoppedOrExited)) continue;
        try {
          signal(target.id, 'SIGSTOP');
        } catch (error) {
          if (error?.code !== 'ESRCH')
            throw fail('SIGSTOP was refused', { cause: error });
        }
        if (!stopped.has(target.key)) stopped.set(target.key, target.id);
      }
      const allStopped = current.tree.members.every(isStoppedOrExited);
      const settled = allStopped && current.tree.identity === previousIdentity;
      previousIdentity = allStopped ? current.tree.identity : undefined;
      return settled ? current : null;
    }, 'runtime tree did not freeze');
    if (!frozen.daemon || isZombie(frozen.daemon)) throw fail(noDaemon);
    if (!claimIsQuiescent()) throw fail('startup claim held while frozen');
  } catch (error) {
    for (const id of [...stopped.values()].reverse()) {
      try {
        signal(id, 'SIGCONT');
      } catch (resumeError) {
        if (
          resumeError?.code !== 'ESRCH' &&
          error instanceof Error &&
          error.cleanupError === undefined
        )
          error.cleanupError = resumeError;
      }
    }
    throw error;
  }

  const signalErrors = [];
  for (const target of frozen.tree.targets
    .filter((target) => !target.rows.every(isZombie))
    .sort((a, b) => Number(a.isRoot) - Number(b.isRoot) || b.depth - a.depth)) {
    try {
      signal(target.id, 'SIGKILL');
    } catch (error) {
      if (error?.code !== 'ESRCH') signalErrors.push(error);
    }
  }
  if (signalErrors.length > 0)
    throw new AggregateError(
      signalErrors,
      'W5 coordinated crash: SIGKILL was refused',
    );
  await until(async () => {
    const rows = await listProcessStates();
    return retainedTreeRows(rows, rootIdentity, known).every(isZombie);
  }, 'runtime survived SIGKILL');
  if (!claimIsQuiescent())
    throw new Error('W5 coordinated crash: startup claim held after the kill');
}

async function confirmPosixTreeExit({
  supervisedTreePid,
  trackedGroupsFile,
  runNonce,
  readFile,
  listProcesses,
  delay,
  now,
  deadlineMs,
  pollIntervalMs,
  killTree,
}) {
  let watchdog = 'unconfirmed';
  let receiptExists = false;
  const readTerminal = (suffix) => {
    try {
      const { nonce, rootPid, ...terminal } = JSON.parse(
        readFile(`${trackedGroupsFile}${suffix}`, 'utf8'),
      );
      if (runNonce && nonce === runNonce && rootPid === supervisedTreePid)
        return terminal;
    } catch {}
    return null;
  };
  const watchdogTerminal = readTerminal('.watchdog.terminal');
  const supervisorTerminal = readTerminal('.supervisor.terminal');
  try {
    const contents = readFile(`${trackedGroupsFile}.watchdog.closed`, 'utf8');
    receiptExists = true;
    const receipt = JSON.parse(contents);
    if (
      runNonce &&
      receipt.nonce === runNonce &&
      receipt.rootPid === supervisedTreePid
    )
      watchdog = 'closed';
  } catch {}
  const files = [trackedGroupsFile, `${trackedGroupsFile}.watchdog`];
  const records = files.map((file) =>
    readSupervisedPosixGroups(
      supervisedTreePid,
      file,
      runNonce,
      readFile,
      true,
    ),
  );
  const complete =
    records.every(Boolean) &&
    records[0].root.leaderStart === records[1].root.leaderStart;
  const groups = files.flatMap((file, index) => {
    const record =
      records[index] ??
      readSupervisedPosixGroups(supervisedTreePid, file, runNonce, readFile);
    return record ? [record.root, ...record.groups] : [];
  });
  const ids = [...new Set(groups.map(({ pgid }) => pgid))].reverse();
  const deadline = now() + deadlineMs;
  const signaled = new Set();
  let result;
  do {
    const remainingGroups = [];
    const unverifiedGroups = complete ? [] : [supervisedTreePid];
    let timer;
    try {
      const rows = await Promise.race([
        listProcesses({ requireComplete: true }),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - now()));
        }),
      ]);
      if (!rows?.length) throw new Error('Process snapshot unavailable');
      for (const pgid of ids) {
        const candidates = groups.filter((group) => group.pgid === pgid);
        const owned = candidates.some((group) =>
          posixProcessGroupIsOwned(group, rows),
        );
        const knownAlive = rows.some(({ pid, startTime }) =>
          candidates.some((group) => group.members.get(pid) === startTime),
        );
        if (owned || knownAlive) remainingGroups.push(pgid);
        else if (rows.some((row) => row.pgid === pgid))
          unverifiedGroups.push(pgid);
        const controllerGroup = rows.find(
          ({ pid }) => pid === process.pid,
        )?.pgid;
        if (
          owned &&
          pgid !== controllerGroup &&
          !signaled.has(pgid) &&
          now() < deadline
        ) {
          signaled.add(pgid);
          await killTree(pgid, 'SIGKILL');
          break;
        }
      }
    } catch {
      unverifiedGroups.push(...ids);
    } finally {
      clearTimeout(timer);
    }
    result = {
      watchdog,
      watchdogTerminal,
      supervisorTerminal,
      receiptExists,
      remainingGroups,
      unverifiedGroups: [...new Set(unverifiedGroups)],
      status: 'unconfirmed',
    };
    if (
      watchdog === 'closed' &&
      complete &&
      !remainingGroups.length &&
      !unverifiedGroups.length
    )
      return { ...result, status: 'confirmed' };
    if ((!complete || watchdog !== 'closed') && !remainingGroups.length) break;
    if (now() >= deadline) break;
    await delay(Math.min(pollIntervalMs, deadline - now()));
  } while (now() <= deadline);
  return result;
}

export async function reapSupervisedProcessTree(
  supervisedTreePid,
  {
    killTree = killProcessTree,
    treeExists = processGroupExists,
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    pollIntervalMs = 50,
    deadlineMs = 2_000,
    trackedGroupsFile,
    runNonce,
    retainFile,
    listProcesses = listPosixProcesses,
    readFile = readFileSync,
    requirePosixTeardown = false,
  } = {},
) {
  if (requirePosixTeardown)
    return confirmPosixTreeExit({
      supervisedTreePid,
      trackedGroupsFile,
      runNonce,
      readFile,
      listProcesses,
      delay,
      now,
      deadlineMs,
      pollIntervalMs,
      killTree,
    });
  const tracking =
    process.platform === 'win32'
      ? null
      : readSupervisedPosixGroups(
          supervisedTreePid,
          trackedGroupsFile,
          runNonce,
          readFile,
        );
  const trackedGroups = tracking?.groups ?? [];
  if (!treeExists(supervisedTreePid) && trackedGroups.length === 0) return;

  const retainedRoot =
    process.platform === 'win32'
      ? null
      : readRetainedRoot(retainFile, runNonce, readFile);
  const signaledGroups = [];
  for (const group of trackedGroups) {
    try {
      const rows = await listProcesses();
      if (!posixProcessGroupIsOwned(group, rows)) continue;
      if (groupIsRetained(group, rows, retainedProcessPids(rows, retainedRoot)))
        continue;
      await killTree(group.pgid, 'SIGKILL');
      signaledGroups.push(group.pgid);
    } catch {}
  }
  if (treeExists(supervisedTreePid)) {
    let rootIsOwned = !tracking;
    if (tracking) {
      try {
        const rows = await listProcesses();
        rootIsOwned = posixProcessGroupIsOwned(tracking.root, rows);
      } catch {
        rootIsOwned = false;
      }
    }
    if (rootIsOwned) {
      await killTree(supervisedTreePid, 'SIGKILL');
      signaledGroups.push(supervisedTreePid);
    }
  }
  if (signaledGroups.length === 0) return;
  const deadline = now() + deadlineMs;
  while (signaledGroups.some((pgid) => treeExists(pgid)) && now() < deadline) {
    await delay(Math.min(pollIntervalMs, deadline - now()));
  }
}

async function waitForSupervisedProcessExit(
  supervisedTreePid,
  {
    treeExists = processGroupExists,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    timeoutMs,
    pollIntervalMs = 50,
  },
) {
  const deadline = now() + timeoutMs;
  while (treeExists(supervisedTreePid) && now() < deadline) {
    await wait(Math.min(pollIntervalMs, deadline - now()));
  }
  return !treeExists(supervisedTreePid);
}

export async function waitForElectronTerminalResult(
  observation,
  {
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    timeoutMs = DEFAULT_WINDOWS_LAUNCHER_CLOSE_TIMEOUT_MS,
    pollIntervalMs = 50,
  } = {},
) {
  const settled = () => Boolean(observation?.close);
  if (observation?.closeUnobservable) return settled();
  const deadline = now() + timeoutMs;
  while (!settled() && now() < deadline) {
    await wait(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
  }
  return settled();
}

async function closeElectronAppWithDeadline(
  electronApp,
  { timeoutMs, scheduleTimeout, cancelTimeout },
) {
  const closePromise = Promise.resolve().then(() => electronApp.close());
  let timeoutHandle;
  const closeOutcome = await Promise.race([
    closePromise.then(
      () => ({ status: 'closed' }),
      (error) => ({ status: 'failed', error }),
    ),
    new Promise((resolve) => {
      timeoutHandle = scheduleTimeout(
        () => resolve({ status: 'timed-out' }),
        timeoutMs,
      );
    }),
  ]).finally(() => {
    if (timeoutHandle !== undefined) {
      cancelTimeout(timeoutHandle);
    }
  });
  if (closeOutcome.status === 'failed') {
    throw closeOutcome.error;
  }
  return closeOutcome.status;
}

export function mergeE2eClientFeatureFlags(extraEnv, env = process.env) {
  const defaults = resolveDefaultE2eClientFeatureFlags(env);
  const raw = extraEnv?.[E2E_CLIENT_FEATURE_FLAGS_ENV];
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return JSON.stringify({
          ...defaults,
          ...parsed,
        });
      }
    } catch {
      return raw;
    }
  }
  return JSON.stringify(defaults);
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function resolveViewportSizeOption(value) {
  if (value === undefined) {
    return defaultViewportSize;
  }
  if (value === null) {
    return null;
  }
  if (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    isPositiveInteger(value.width) &&
    isPositiveInteger(value.height)
  ) {
    return value;
  }
  throw new Error(
    'launchCanopy viewportSize must be null or an object with positive integer width and height.',
  );
}

const mainWindowSelections = new WeakMap();
const mainWindowRendererUrls = new WeakMap();
const LAUNCH_OBSERVATION_RECORD_LIMIT = 64;
const LAUNCH_OBSERVATION_BYTE_LIMIT = 30_000;

function emitLaunchObservation(observer, stage, details) {
  if (!observer) return;
  try {
    const result = observer(stage, details);
    if (result !== undefined) void Promise.resolve(result).catch(() => {});
  } catch {}
}

function createLaunchObserver(record) {
  if (typeof record !== 'function') return undefined;
  let records = 0,
    bytes = 0,
    stopped = false;
  const markerReserve = Buffer.byteLength(
    JSON.stringify({
      stage: 'launch-observation-truncated',
      sequence: LAUNCH_OBSERVATION_RECORD_LIMIT,
      records: LAUNCH_OBSERVATION_RECORD_LIMIT - 1,
    }),
  );
  return (stage, details = {}) => {
    if (stopped) return;
    const nextDetails = { ...details, sequence: records + 1 };
    const eventBytes = Buffer.byteLength(
      JSON.stringify({ stage, ...nextDetails }),
    );
    if (
      records >= LAUNCH_OBSERVATION_RECORD_LIMIT - 1 ||
      bytes + eventBytes + markerReserve > LAUNCH_OBSERVATION_BYTE_LIMIT
    ) {
      const markerDetails = { sequence: records + 1, records };
      const markerBytes = Buffer.byteLength(
        JSON.stringify({
          stage: 'launch-observation-truncated',
          ...markerDetails,
        }),
      );
      stopped = true;
      if (
        records < LAUNCH_OBSERVATION_RECORD_LIMIT &&
        bytes + markerBytes <= LAUNCH_OBSERVATION_BYTE_LIMIT
      ) {
        records++;
        bytes += markerBytes;
        emitLaunchObservation(
          record,
          'launch-observation-truncated',
          markerDetails,
        );
      }
      return;
    }
    records++;
    bytes += eventBytes;
    emitLaunchObservation(record, stage, nextDetails);
  };
}

function rendererEntryIdentity(value) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  url.hash = '';
  return url.href;
}

export function getMainWindow(
  electronApp,
  {
    timeout = 30_000,
    rendererUrl = mainWindowRendererUrls.get(electronApp),
    launchObserver,
  } = {},
) {
  const cached = mainWindowSelections.get(electronApp);
  if (cached) return cached;
  if (!rendererUrl)
    return Promise.reject(
      new Error('The application renderer entry is not configured.'),
    );
  const expectedUrl = rendererEntryIdentity(rendererUrl);
  let diagnosticAttachments;
  try {
    diagnosticAttachments = playwrightTest.info().attachments;
  } catch {}
  const selection = new Promise((resolve, reject) => {
    let settled = false;
    const observeLaunch = launchObserver
      ? (stage, outcome) => {
          if (!settled)
            emitLaunchObservation(launchObserver, stage, { outcome });
        }
      : undefined;
    observeLaunch?.('main-window-selection', 'entered');
    const observed = new Map();
    const evidence = { expectedUrl: undefined, events: [], truncated: false };
    const diagnosticPages = new WeakMap();
    let windowCount = 0,
      eventBytes = 0;
    const safeUrl = (value) => {
      try {
        const url = new URL(value);
        const scheme = url.protocol === 'app-renderer:';
        const local =
          url.protocol === 'file:' ||
          scheme ||
          ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        const surface = url.searchParams.get('surface');
        return `${local ? `${url.protocol === 'file:' ? 'file://' : scheme ? `app-renderer://${url.host}` : url.origin}${url.pathname}` : url.protocol === 'about:' ? 'about:blank' : url.origin}${local && surface && /^[a-z-]{1,64}$/.test(surface) ? `?surface=${surface}` : ''}`.slice(
          0,
          512,
        );
      } catch {
        return 'unavailable';
      }
    };
    evidence.expectedUrl = safeUrl(expectedUrl);
    const note = (stage, page, details = {}) => {
      if (settled) return;
      let windowId = page && diagnosticPages.get(page);
      if (page && windowId === undefined) {
        if (windowCount >= 16) {
          evidence.truncated = true;
          return;
        }
        windowId = ++windowCount;
        diagnosticPages.set(page, windowId);
      }
      const event = {
        stage,
        windowId,
        order: evidence.events.length + 1,
        monotonicNs: process.hrtime.bigint().toString(),
        ...details,
      };
      const bytes = Buffer.byteLength(JSON.stringify(event));
      if (evidence.events.length >= 64 || eventBytes + bytes > 30000) {
        evidence.truncated = true;
        return;
      }
      eventBytes += bytes;
      evidence.events.push(event);
    };
    const forget = (page) => {
      const listeners = observed.get(page);
      if (!listeners) return;
      page.off('framenavigated', listeners.navigated);
      page.off('load', listeners.loaded);
      page.off('close', listeners.closed);
      observed.delete(page);
    };
    const finish = (error, page, native) => {
      if (settled) return;
      const preload = rendererPreloadEvidence.get(electronApp);
      if (preload && native)
        preload.selected = {
          contentsId: native.contentsId,
          frameToken: native.frameToken,
          pid: native.pid,
        };
      note(error ? 'selection-rejected' : 'selected', page);
      observeLaunch?.(
        'main-window-selection',
        error ? 'rejected' : 'fulfilled',
      );
      if (error) {
        try {
          Object.defineProperty(error, 'mainWindowSelection', {
            value: evidence,
            enumerable: true,
            configurable: true,
          });
        } catch {}
      }
      settled = true;
      clearTimeout(timer);
      electronApp.off('window', observe);
      electronApp.off('close', closed);
      for (const candidate of observed.keys()) forget(candidate);
      if (error) {
        try {
          diagnosticAttachments?.push({
            name: 'main-window-selection.json',
            contentType: 'application/json',
            body: Buffer.from(JSON.stringify(evidence)),
          });
        } catch {}
        reject(error);
      } else resolve(page);
    };
    const closed = () =>
      finish(
        new Error('Electron closed before its application window opened.'),
      );
    const inspect = async (page) => {
      if (settled || page.isClosed()) return;
      try {
        note('inspection-entered', page);
        observeLaunch?.('main-window-native-association', 'entered');
        let handle;
        try {
          handle = await electronApp.browserWindow(page);
          observeLaunch?.('main-window-native-association', 'fulfilled');
        } catch (error) {
          observeLaunch?.('main-window-native-association', 'rejected');
          throw error;
        }
        let nativeUrl, native;
        try {
          observeLaunch?.('main-window-native-evaluate', 'entered');
          try {
            native = await handle.evaluate((window) => {
              if (!window)
                return {
                  nativeOwner: false,
                  destroyed: null,
                  parent: null,
                  url: null,
                };
              if (window.isDestroyed())
                return {
                  nativeOwner: true,
                  destroyed: true,
                  parent: null,
                  url: null,
                };
              if (window.getParentWindow())
                return {
                  nativeOwner: true,
                  destroyed: false,
                  parent: true,
                  url: null,
                };
              return {
                nativeOwner: true,
                destroyed: false,
                parent: false,
                url: window.webContents.getURL(),
                contentsId: window.webContents.id,
                frameToken: window.webContents.mainFrame?.frameToken,
                pid: window.webContents.mainFrame?.osProcessId,
              };
            });
            observeLaunch?.('main-window-native-evaluate', 'fulfilled');
          } catch (error) {
            observeLaunch?.('main-window-native-evaluate', 'rejected');
            throw error;
          }
          nativeUrl = native.url;
          let observedPageUrl = 'unavailable';
          try {
            observedPageUrl = safeUrl(page.url());
          } catch {}
          note('inspection', page, {
            nativeOwner: native.nativeOwner,
            destroyed: native.destroyed,
            parent: native.parent,
            nativeUrl: nativeUrl === null ? null : safeUrl(nativeUrl),
            pageUrl: observedPageUrl,
          });
        } finally {
          observeLaunch?.('main-window-native-dispose', 'entered');
          try {
            await handle.dispose();
            observeLaunch?.('main-window-native-dispose', 'fulfilled');
          } catch (error) {
            observeLaunch?.('main-window-native-dispose', 'rejected');
            // eslint-disable-next-line no-unsafe-finally
            throw error;
          }
        }
        if (
          nativeUrl &&
          rendererEntryIdentity(nativeUrl) === expectedUrl &&
          !page.isClosed() &&
          rendererEntryIdentity(page.url()) === expectedUrl
        )
          finish(undefined, page, native);
      } catch (error) {
        note('inspection-rejected', page, { pageClosed: page.isClosed() });
        if (!page.isClosed()) finish(error);
      }
    };
    const observe = (page) => {
      if (settled || page.isClosed() || observed.has(page)) return;
      const navigated = (frame) => {
        if (frame === page.mainFrame()) {
          note('main-frame-navigation', page);
          void inspect(page);
        }
      };
      const pageClosed = () => {
        note('window-close', page);
        forget(page);
      };
      const loaded = () => {
        note('main-frame-load', page);
        void inspect(page);
      };
      note('window-observed', page);
      observed.set(page, { navigated, loaded, closed: pageClosed });
      page.on('framenavigated', navigated);
      page.on('load', loaded);
      page.once('close', pageClosed);
      void inspect(page);
    };
    const timer = setTimeout(
      () => finish(new Error('Timed out identifying the application window.')),
      timeout,
    );
    electronApp.on('window', observe);
    electronApp.once('close', closed);
    for (const page of electronApp.windows()) observe(page);
  });
  mainWindowSelections.set(electronApp, selection);
  void selection.then(
    (page) => {
      const invalidate = () => {
        if (mainWindowSelections.get(electronApp) === selection)
          mainWindowSelections.delete(electronApp);
      };
      if (page.isClosed()) invalidate();
      else page.once('close', invalidate);
    },
    () => {
      if (mainWindowSelections.get(electronApp) === selection)
        mainWindowSelections.delete(electronApp);
    },
  );
  return selection;
}

export function resolveE2eMainEntryPath(
  rootPath = repoRoot,
  pathExists = existsSync,
  outDirName = process.env.CANOPY_E2E_OUT_DIR ?? 'out-e2e',
) {
  const mainEntryPath = path.join(rootPath, outDirName, 'main', 'index.js');
  if (!pathExists(mainEntryPath)) {
    throw new Error(
      'Missing the E2E main bundle. Run `npm run build:e2e` before launching Electron tests.',
    );
  }
  return mainEntryPath;
}

export function buildE2eLaunchMarkerEnv(buildKind, showWindow = false) {
  return {
    ...(buildKind === 'production' ? { CANOPY_E2E_ISOLATED_LOGGING: '1' } : {}),
    CANOPY_E2E_SHOW_WINDOW: showWindow ? '1' : '0',
  };
}

export function resolveProductionMainEntryPath(
  rootPath = repoRoot,
  pathExists = existsSync,
) {
  const mainEntryPath = path.join(rootPath, 'out', 'main', 'index.js');
  if (!pathExists(mainEntryPath)) {
    throw new Error(
      'Missing the production main bundle. Run `npm run build` before launching Electron tests.',
    );
  }
  return mainEntryPath;
}

function isolatedProviderStatePaths(userDataDir) {
  return {
    claude: path.join(userDataDir, 'provider-state', 'claude'),
    codex: path.join(userDataDir, 'provider-state', 'codex'),
    home: path.join(userDataDir, 'provider-state', 'home'),
    bin: path.join(userDataDir, 'provider-state', 'bin'),
    keychainRefusalLog: path.join(
      userDataDir,
      'provider-state',
      'keychain-refusals.log',
    ),
  };
}

const ISOLATED_CODEX_PLUGINS_DISABLED_CONFIG = [
  '# Performance fixture (CAN-7010): no curated plugin sync to GitHub.',
  '[features]',
  'plugins = false',
  '',
].join('\n');

function disableIsolatedCodexPlugins(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  const config = lstatSync(configPath, { throwIfNoEntry: false });
  if (!config) {
    writeFileSync(configPath, ISOLATED_CODEX_PLUGINS_DISABLED_CONFIG, {
      flag: 'wx',
    });
    return;
  }
  if (!config.isFile() || config.nlink !== 1) {
    throw new Error(`Expected an isolated regular file at ${configPath}`);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(
    readFileSync(configPath),
  );
  const { features } = parseToml(text, { joiner: '\n' });
  if (features?.plugins !== false) {
    throw new Error(
      `The launch-local Codex config ${configPath} no longer sets features.plugins = false`,
    );
  }
}

export function prepareIsolatedProviderState(
  userDataDir,
  { disableCodexPlugins = false } = {},
) {
  const providerState = isolatedProviderStatePaths(userDataDir);
  if (disableCodexPlugins) {
    for (const directory of [
      path.dirname(providerState.codex),
      providerState.codex,
      providerState.claude,
      providerState.home,
      providerState.bin,
    ]) {
      const entry = lstatSync(directory, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) {
        throw new Error(`Expected an isolated directory at ${directory}`);
      }
    }
  }
  mkdirSync(providerState.claude, { recursive: true });
  mkdirSync(providerState.codex, { recursive: true });
  prepareIsolatedHome({
    home: providerState.home,
    stubBinDir: providerState.bin,
    keychainRefusalLog: providerState.keychainRefusalLog,
  });
  if (disableCodexPlugins) disableIsolatedCodexPlugins(providerState.codex);
}

export function isolatedCodexPluginStartupSyncStarted(userDataDir) {
  return existsSync(
    path.join(
      isolatedProviderStatePaths(userDataDir).codex,
      '.tmp',
      'plugins.sync.lock',
    ),
  );
}

function resolveCanonicalDataPath(candidate) {
  const missingSegments = [];
  let existingAncestor = path.resolve(candidate);
  while (!existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) break;
    missingSegments.unshift(path.basename(existingAncestor));
    existingAncestor = parent;
  }
  const canonicalAncestor = existsSync(existingAncestor)
    ? realpathSync(existingAncestor)
    : existingAncestor;
  return path.resolve(canonicalAncestor, ...missingSegments);
}

export function assertIsolatedCanopyDataDir(
  variableName,
  value,
  homeDir = os.homedir(),
  { allowEmpty = false } = {},
) {
  const reject = (reason) => {
    throw new Error(
      `${variableName} must point at an isolated test directory, but it ${reason}: ${String(value)}\n` +
        'E2E launches build one with ' +
        "mkdtempSync(path.join(os.tmpdir(), 'canopy-electron-')). " +
        "Pointing a launch at a real namespace lets the suite overwrite the developer's live Canopy data.",
    );
  };
  if (typeof value !== 'string' || value.trim().length === 0) {
    if (allowEmpty && typeof value === 'string') return;
    reject(
      'is empty, so the app would fall back to the real brand data directory',
    );
  }
  const raw = value.trim();
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith(`~${path.sep}`)) {
    reject('uses an unexpanded `~`, which Node resolves against the cwd');
  }

  const candidatePaths = new Set([
    path.resolve(raw),
    resolveCanonicalDataPath(raw),
  ]);
  const homePaths = new Set([
    path.resolve(homeDir),
    resolveCanonicalDataPath(homeDir),
  ]);
  const pathsMatch = (left, right) => {
    if (left === right) return true;
    try {
      const leftStats = statSync(left);
      const rightStats = statSync(right);
      return (
        leftStats.dev === rightStats.dev && leftStats.ino === rightStats.ino
      );
    } catch {
      return false;
    }
  };
  const containsHome = (candidatePath, homePath) => {
    const relativeHome = path.relative(candidatePath, homePath);
    if (
      relativeHome.length > 0 &&
      !relativeHome.startsWith('..') &&
      !path.isAbsolute(relativeHome)
    ) {
      return true;
    }
    let homeAncestor = path.dirname(homePath);
    while (homeAncestor !== path.dirname(homeAncestor)) {
      if (pathsMatch(candidatePath, homeAncestor)) return true;
      homeAncestor = path.dirname(homeAncestor);
    }
    return pathsMatch(candidatePath, homeAncestor);
  };
  const protectedNamespaceTargets = new Set();
  for (const homePath of homePaths) {
    try {
      for (const entry of readdirSync(homePath, { withFileTypes: true })) {
        if (!entry.name.startsWith('.')) continue;
        const namespacePath = path.join(homePath, entry.name);
        try {
          protectedNamespaceTargets.add(realpathSync(namespacePath));
        } catch {}
      }
    } catch {}
  }
  for (const candidatePath of candidatePaths) {
    for (const namespaceTarget of protectedNamespaceTargets) {
      if (pathsMatch(candidatePath, namespaceTarget)) {
        reject('is the canonical target of a home dot-namespace');
      }
    }
    for (const homePath of homePaths) {
      if (pathsMatch(candidatePath, homePath)) {
        reject('is the home directory itself');
      }
      if (containsHome(candidatePath, homePath)) {
        reject('contains the home directory');
      }
      if (
        pathsMatch(path.dirname(candidatePath), homePath) &&
        path.basename(candidatePath).startsWith('.')
      ) {
        reject('is a dot-namespace directly under the home directory');
      }
    }
  }
}

function resolveDataDirValidationPolicy(extraEnv, effectiveHome) {
  const hostHome = os.userInfo().homedir;
  const hasExplicitHome = Object.prototype.hasOwnProperty.call(
    extraEnv,
    'HOME',
  );
  let explicitHomeIsIsolated = false;
  if (hasExplicitHome && typeof effectiveHome === 'string') {
    try {
      assertIsolatedCanopyDataDir('HOME', effectiveHome, hostHome);
      explicitHomeIsIsolated = true;
    } catch {
      explicitHomeIsIsolated = false;
    }
  }
  return {
    allowEmpty: explicitHomeIsIsolated,
    primaryHome:
      explicitHomeIsIsolated || typeof effectiveHome !== 'string'
        ? hostHome
        : effectiveHome,
    hostHome,
  };
}

function assertDataRootWithPolicy(variableName, value, policy) {
  assertIsolatedCanopyDataDir(variableName, value, policy.primaryHome, {
    allowEmpty: policy.allowEmpty,
  });
  if (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    path.resolve(policy.primaryHome) !== path.resolve(policy.hostHome)
  ) {
    assertIsolatedCanopyDataDir(variableName, value, policy.hostHome);
  }
}

function assertUsableE2eUserDataFallback(primaryDataDir, fallbackDataDir) {
  if (typeof primaryDataDir === 'string' && primaryDataDir.trim().length > 0) {
    return;
  }
  if (
    typeof fallbackDataDir !== 'string' ||
    fallbackDataDir.trim().length === 0
  ) {
    throw new Error(
      'CANOPY_E2E_USER_DATA_DIR must be a non-empty existing directory when CANOPY_DATA_DIR is blank',
    );
  }
  try {
    if (statSync(path.resolve(fallbackDataDir.trim())).isDirectory()) return;
  } catch {}
  throw new Error(
    'CANOPY_E2E_USER_DATA_DIR must be a non-empty existing directory when CANOPY_DATA_DIR is blank',
  );
}

function normalizedLaunchHome(extraEnv) {
  const candidate = extraEnv.HOME ?? process.env.HOME ?? os.homedir();
  if (
    typeof candidate === 'string' &&
    (candidate.includes('__codex-homes__') ||
      candidate.includes(`${path.sep}codex-home${path.sep}`))
  ) {
    return os.userInfo().homedir;
  }
  return candidate;
}

function assertLaunchDataRootsBeforeMutation(userDataDir, extraEnv = {}) {
  const effectiveHome = normalizedLaunchHome(extraEnv);
  const policy = resolveDataDirValidationPolicy(extraEnv, effectiveHome);
  assertDataRootWithPolicy('CANOPY_DATA_DIR', userDataDir, policy);
  assertDataRootWithPolicy(
    'CANOPY_SECURE_DATA_DIR',
    `${userDataDir}-secure`,
    policy,
  );
  if (Object.prototype.hasOwnProperty.call(extraEnv, 'CANOPY_DATA_DIR')) {
    assertDataRootWithPolicy(
      'CANOPY_DATA_DIR',
      extraEnv.CANOPY_DATA_DIR,
      policy,
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(extraEnv, 'CANOPY_SECURE_DATA_DIR')
  ) {
    assertDataRootWithPolicy(
      'CANOPY_SECURE_DATA_DIR',
      extraEnv.CANOPY_SECURE_DATA_DIR,
      policy,
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(extraEnv, 'CANOPY_E2E_USER_DATA_DIR')
  ) {
    assertDataRootWithPolicy(
      'CANOPY_E2E_USER_DATA_DIR',
      extraEnv.CANOPY_E2E_USER_DATA_DIR,
      policy,
    );
  }
  const primaryDataDir = Object.prototype.hasOwnProperty.call(
    extraEnv,
    'CANOPY_DATA_DIR',
  )
    ? extraEnv.CANOPY_DATA_DIR
    : userDataDir;
  const fallbackDataDir = Object.prototype.hasOwnProperty.call(
    extraEnv,
    'CANOPY_E2E_USER_DATA_DIR',
  )
    ? extraEnv.CANOPY_E2E_USER_DATA_DIR
    : process.env.CANOPY_E2E_USER_DATA_DIR;
  assertUsableE2eUserDataFallback(primaryDataDir, fallbackDataDir);
}

export function assertPrivateLinuxSession(
  env,
  uid = process.getuid?.(),
  session = env,
) {
  const real = `/run/user/${uid}`;
  const under = (target) => `${target}/`.startsWith(`${real}/`);
  const inReal = (target) => {
    if (!target || under(path.resolve(target))) return true;
    try {
      return under(realpathSync.native(target));
    } catch {
      return true;
    }
  };
  const privateBus = (address = '') => {
    const match = /^unix:((?:[a-z]+=[^,;]*)(?:,[a-z]+=[^,;]*)*)$/.exec(address);
    if (!match) return false;
    let params;
    try {
      params = Object.fromEntries(
        match[1].split(',').map((pair) => {
          const [key, value] = pair.split(/=(.*)/s);
          return [key, decodeURIComponent(value)];
        }),
      );
    } catch {
      return false;
    }
    const keys = Object.keys(params).filter((key) => key !== 'guid');
    if (keys.length !== 1) return false;
    if (keys[0] === 'abstract') return params.abstract !== '';
    return (
      keys[0] === 'path' && path.isAbsolute(params.path) && !inReal(params.path)
    );
  };
  const ownRuntime = () => {
    const root = session.CANOPY_LINUX_UI_SESSION_ROOT;
    if (!root || inReal(root) || inReal(session.XDG_RUNTIME_DIR)) return false;
    try {
      return (
        realpathSync.native(session.XDG_RUNTIME_DIR) ===
        path.join(realpathSync.native(root), 'runtime')
      );
    } catch {
      return false;
    }
  };
  if (
    inReal(env.XDG_RUNTIME_DIR) ||
    !privateBus(env.DBUS_SESSION_BUS_ADDRESS) ||
    !privateBus(session.DBUS_SESSION_BUS_ADDRESS) ||
    !ownRuntime()
  )
    throw new Error(
      `Linux desktop launches need a private D-Bus session and XDG_RUNTIME_DIR, never ${real}. Run the harness through \`node scripts/run-linux-ui-command.mjs -- <command>\`.`,
    );
}

export function buildElectronEnv(
  userDataDir,
  extraEnv = {},
  {
    preserveProviderState = false,
    sharesClaudeFolderWithCoreDaemon = false,
    hostHome = os.userInfo().homedir,
  } = {},
) {
  const mockBaseUrl = (
    process.env.CANOPY_E2E_MOCK_BASE_URL ?? 'http://127.0.0.1:4011'
  ).replace(/\/+$/, '');
  const providerState = isolatedProviderStatePaths(userDataDir);
  const inherited = preserveProviderState
    ? process.env
    : allowlistedInheritedEnvironment(process.env);
  const env = {
    ...inherited,
    ...(preserveProviderState
      ? {}
      : isolatedHomeEnvironment({
          home: providerState.home,
          stubBinDir: providerState.bin,
          inheritedPath: inherited.PATH,
        })),
    CANOPY_ENV: 'development',
    CANOPY_DATA_DIR: userDataDir,
    CANOPY_SECURE_DATA_DIR: `${userDataDir}-secure`,
    TZ: 'UTC',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    SHELL: '/bin/bash',
    GIT_AUTHOR_NAME: 'Canopy E2E',
    GIT_AUTHOR_EMAIL: 'e2e@canopy.test',
    GIT_COMMITTER_NAME: 'Canopy E2E',
    GIT_COMMITTER_EMAIL: 'e2e@canopy.test',
    CANOPY_MOCK_LLM_BASE_URL: mockBaseUrl,
    CANOPY_MOCK_API_KEY: 'mock',
    CANOPY_E2E_CLAUDE_USAGE_FRESHNESS_MS: '0',
    CANOPY_GITHUB_API_BASE_URL: mockBaseUrl,
    CANOPY_LINEAR_API_BASE_URL: `${mockBaseUrl}/graphql`,
    CANOPY_JIRA_API_BASE_URL: `${mockBaseUrl}/jira`,
    CANOPY_E2E_GUEST_MODE: 'off',
    ...extraEnv,
    ...(preserveProviderState
      ? {}
      : {
          CLAUDE_CONFIG_DIR: providerState.claude,
          CODEX_HOME: providerState.codex,
          CANOPY_CURSOR_USER_HOME: providerState.home,
          CANOPY_CLAUDE_DESKTOP_DATA_DIR:
            extraEnv.CANOPY_CLAUDE_DESKTOP_DATA_DIR ??
            path.join(providerState.claude, 'desktop'),
          T3CODE_HOME:
            extraEnv.T3CODE_HOME ?? path.join(providerState.home, '.t3'),
          OPENCODE_DB:
            extraEnv.OPENCODE_DB ??
            path.join(
              extraEnv.XDG_DATA_HOME ??
                path.join(providerState.home, '.local', 'share'),
              'opencode',
              'opencode.db',
            ),
        }),
    ...(sharesClaudeFolderWithCoreDaemon
      ? {
          HOME: providerState.home,
          CLAUDE_CONFIG_DIR: path.join(providerState.home, '.claude'),
        }
      : {}),
  };
  env.CANOPY_E2E_SHOW_WINDOW =
    extraEnv.CANOPY_E2E_SHOW_WINDOW === '1' ? '1' : '0';
  if (extraEnv.CANOPY_E2E_OFFSCREEN_WINDOW !== '1')
    delete env.CANOPY_E2E_OFFSCREEN_WINDOW;
  const inheritedHome = env.HOME;
  if (
    typeof inheritedHome === 'string' &&
    (inheritedHome.includes('__codex-homes__') ||
      inheritedHome.includes(`${path.sep}codex-home${path.sep}`))
  ) {
    env.HOME = os.userInfo().homedir;
  }
  env[E2E_CLIENT_FEATURE_FLAGS_ENV] = mergeE2eClientFeatureFlags(extraEnv);
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CHROME_CRASHPAD_PIPE_NAME;
  delete env.LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID;
  const fixtureClientId = extraEnv.LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID?.trim();
  if (fixtureClientId) {
    const fixtureUrl = new URL(
      extraEnv.CANOPY_E2E_LAUNCHDARKLY_BASE_URL ?? 'http://invalid',
    );
    if (
      fixtureUrl.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(fixtureUrl.hostname)
    ) {
      throw new Error(
        'Explicit LaunchDarkly test client ids require an HTTP loopback endpoint',
      );
    }
    env.LAUNCHDARKLY_DESKTOP_CLIENT_SIDE_ID = fixtureClientId;
  }
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  for (const key of Object.keys(env)) {
    if (/^CANOPY_[A-Z0-9]+_BINARY_PATH$/.test(key)) {
      delete env[key];
    }
  }
  for (const key of [
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_ENTERPRISE_TOKEN',
    'GITHUB_ENTERPRISE_TOKEN',
  ]) {
    if (!Object.prototype.hasOwnProperty.call(extraEnv, key)) {
      delete env[key];
    }
  }
  if (
    !preserveProviderState &&
    process.platform === 'darwin' &&
    typeof env.PATH === 'string'
  ) {
    env[LOGIN_SHELL_PATH_ENV] = env.PATH;
    if (typeof env.HOME === 'string' && env.HOME !== providerState.home) {
      if (isSameDirectory(env.HOME, hostHome))
        throw new Error('An E2E launch HOME must not be the host home');
      writeLoginProfiles(env.HOME, { keepExisting: true });
    }
  }
  const validationPolicy = resolveDataDirValidationPolicy(
    extraEnv,
    normalizedLaunchHome(extraEnv),
  );
  assertDataRootWithPolicy(
    'CANOPY_DATA_DIR',
    env.CANOPY_DATA_DIR,
    validationPolicy,
  );
  assertDataRootWithPolicy(
    'CANOPY_SECURE_DATA_DIR',
    env.CANOPY_SECURE_DATA_DIR,
    validationPolicy,
  );
  if (Object.prototype.hasOwnProperty.call(env, 'CANOPY_E2E_USER_DATA_DIR')) {
    assertDataRootWithPolicy(
      'CANOPY_E2E_USER_DATA_DIR',
      env.CANOPY_E2E_USER_DATA_DIR,
      validationPolicy,
    );
  }
  assertUsableE2eUserDataFallback(
    env.CANOPY_DATA_DIR,
    env.CANOPY_E2E_USER_DATA_DIR,
  );
  return env;
}

function pickEphemeralMcpProxyPort() {
  return 20000 + Math.floor(Math.random() * 15000);
}

function seedOnboardingCompleted(userDataDir) {
  const preferencesPath = path.join(userDataDir, 'preferences.json');
  if (existsSync(preferencesPath)) {
    let persisted;
    try {
      persisted = JSON.parse(readFileSync(preferencesPath, 'utf8'));
    } catch {
      return;
    }
    if (!persisted || typeof persisted !== 'object') {
      return;
    }
    const preferences =
      persisted.preferences && typeof persisted.preferences === 'object'
        ? persisted.preferences
        : {};
    writeFileSync(
      preferencesPath,
      JSON.stringify(
        {
          ...persisted,
          version: persisted.version ?? 1,
          preferences: {
            ...preferences,
            onboardingCompleted: preferences.onboardingCompleted ?? ['v1'],
            legalConsentAcceptedAt:
              preferences.legalConsentAcceptedAt ?? '2026-07-06T00:00:00.000Z',
            legalConsentTosVersion:
              preferences.legalConsentTosVersion ?? '2026-07-06',
            mcpProxyPort:
              preferences.mcpProxyPort ?? pickEphemeralMcpProxyPort(),
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    return;
  }
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(
    preferencesPath,
    JSON.stringify(
      {
        version: 1,
        preferences: {
          onboardingCompleted: ['v1'],
          initializedCuratedPluginDefaults: [],
          legalConsentAcceptedAt: '2026-07-06T00:00:00.000Z',
          legalConsentTosVersion: '2026-07-06',
          mcpProxyPort: pickEphemeralMcpProxyPort(),
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  const migrationsPath = path.join(userDataDir, 'migrations.json');
  let migrations = {};
  if (existsSync(migrationsPath)) {
    try {
      migrations = JSON.parse(readFileSync(migrationsPath, 'utf8'));
    } catch {
      migrations = {};
    }
  }
  writeFileSync(
    migrationsPath,
    `${JSON.stringify(
      {
        ...migrations,
        version: 1,
        approval_defaults_full_access: true,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

function seedDismissedOnboardingTips(userDataDir) {
  const preferencesPath = path.join(userDataDir, 'preferences.json');
  if (!existsSync(preferencesPath)) return;
  let persisted;
  try {
    persisted = JSON.parse(readFileSync(preferencesPath, 'utf8'));
  } catch {
    return;
  }
  if (!persisted || typeof persisted !== 'object') return;
  const preferences =
    persisted.preferences && typeof persisted.preferences === 'object'
      ? persisted.preferences
      : {};
  if (preferences.onboardingTipsDismissed !== undefined) return;
  const at = '2026-01-01T00:00:00.000Z';
  writeFileSync(
    preferencesPath,
    JSON.stringify(
      {
        ...persisted,
        preferences: {
          ...preferences,
          onboardingTipsDismissed: {
            workflows: at,
            'worktree-chat': at,
            'workflows-schedule': at,
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
}

export const RENDERER_CODE_CACHE_SCHEME_ENV =
  'CANOPY_E2E_RENDERER_CODE_CACHE_SCHEME';

const RENDERER_SCHEME_MAIN_PAGE_URL = 'app-renderer://bundle/index.html';

function rendererCodeCacheSchemeRequested(env) {
  return env[RENDERER_CODE_CACHE_SCHEME_ENV] === '1';
}

export function seedRendererCodeCacheScheme(userDataDir, env = process.env) {
  if (!rendererCodeCacheSchemeRequested(env)) return;
  const preferencesPath = path.join(userDataDir, 'preferences.json');
  let persisted = {};
  if (existsSync(preferencesPath)) {
    try {
      persisted = JSON.parse(readFileSync(preferencesPath, 'utf8'));
    } catch {
      return;
    }
  }
  if (!persisted || typeof persisted !== 'object') return;
  const preferences =
    persisted.preferences && typeof persisted.preferences === 'object'
      ? persisted.preferences
      : {};
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(
    preferencesPath,
    JSON.stringify(
      {
        ...persisted,
        version: persisted.version ?? 1,
        preferences: { ...preferences, rendererCodeCacheSchemeEnabled: true },
      },
      null,
      2,
    ),
    'utf8',
  );
}

function assertLinuxUiIdentity(options) {
  const uid = (options.uid ?? (() => process.getuid?.()))();
  const euid = (options.euid ?? (() => process.geteuid?.()))();
  if (
    !Number.isInteger(uid) ||
    uid <= 0 ||
    !Number.isInteger(euid) ||
    euid <= 0
  )
    throw new Error(
      'Linux UI automation requires a non-root user and effective user.',
    );
}

export function platformElectronArgs(
  userDataDir,
  electronArgs = [],
  options = {},
) {
  if ((options.platform ?? process.platform) !== 'linux') {
    const ownProfile = electronArgs.some((arg) =>
      arg.startsWith('--user-data-dir='),
    );
    return [
      '--use-mock-keychain',
      ...(ownProfile ? [] : [`--user-data-dir=${userDataDir}`]),
      ...electronArgs,
    ];
  }
  assertLinuxUiIdentity(options);
  const values = new Map();
  const rest = [];
  for (const arg of electronArgs) {
    const [name, ...parts] = arg.split('=');
    if (
      [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu-sandbox',
        '--disable-seccomp-filter-sandbox',
        '--disable-namespace-sandbox',
        '--no-zygote',
        '--single-process',
        '--use-mock-keychain',
        '--display',
        '--ozone-platform-hint',
      ].includes(name)
    )
      throw new Error(
        `Linux UI automation rejects unsafe sandbox/display argument ${name}.`,
      );
    if (
      !['--user-data-dir', '--ozone-platform', '--password-store'].includes(
        name,
      )
    ) {
      rest.push(arg);
      continue;
    }
    if (values.has(name))
      throw new Error(`Linux UI automation rejects duplicate ${name}.`);
    const value = parts.join('=');
    if (!value) throw new Error(`Linux UI automation requires ${name}=value.`);
    values.set(name, value);
  }
  const profile =
    values.get('--user-data-dir') ?? path.join(userDataDir, 'electron-profile');
  const relativeProfile = path.relative(
    resolveCanonicalDataPath(userDataDir),
    resolveCanonicalDataPath(profile),
  );
  if (
    !path.isAbsolute(profile) ||
    !relativeProfile ||
    relativeProfile === '..' ||
    relativeProfile.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeProfile)
  )
    throw new Error(
      'Linux Chromium profile must be an isolated child of userDataDir.',
    );
  assertIsolatedCanopyDataDir(
    'Linux Chromium profile',
    profile,
    normalizedLaunchHome(options.env ?? {}),
  );
  if (
    values.has('--ozone-platform') &&
    values.get('--ozone-platform') !== 'x11'
  )
    throw new Error('Linux UI automation requires X11.');
  if (
    values.has('--password-store') &&
    values.get('--password-store') !== 'gnome-libsecret'
  )
    throw new Error('Linux UI automation requires gnome-libsecret.');
  return [
    `--user-data-dir=${profile}`,
    '--ozone-platform=x11',
    '--password-store=gnome-libsecret',
    ...rest,
  ];
}

export function rendererCodeCacheSchemeElectronArgs(
  userDataDir,
  electronArgs = [],
  env = process.env,
) {
  if (
    !rendererCodeCacheSchemeRequested(env) ||
    electronArgs.some((arg) => arg.startsWith('--user-data-dir='))
  ) {
    return electronArgs;
  }
  return [
    `--user-data-dir=${path.join(userDataDir, 'electron-profile')}`,
    ...electronArgs,
  ];
}

export function packagedMainWindowRendererUrl(
  mainEntryPath,
  env = process.env,
) {
  return rendererCodeCacheSchemeRequested(env)
    ? RENDERER_SCHEME_MAIN_PAGE_URL
    : pathToFileURL(
        path.resolve(
          path.dirname(realpathSync(mainEntryPath)),
          '../renderer/index.html',
        ),
      ).href;
}

export function seedCaptureColorMode(userDataDir, env = process.env) {
  const colorMode = env.CANOPY_E2E_CAPTURE_COLOR_MODE;
  if (colorMode !== 'light' && colorMode !== 'dark') return;
  seedPreferencesColorMode(
    userDataDir,
    path.join(userDataDir, 'client-preferences.json'),
    colorMode,
    { onlyIfPresent: true },
  );
  seedPreferencesColorMode(
    userDataDir,
    path.join(userDataDir, 'preferences.json'),
    colorMode,
  );
}

function seedPreferencesColorMode(
  userDataDir,
  preferencesPath,
  colorMode,
  { onlyIfPresent = false } = {},
) {
  if (onlyIfPresent && !existsSync(preferencesPath)) return;
  let persisted = {};
  if (existsSync(preferencesPath)) {
    try {
      persisted = JSON.parse(readFileSync(preferencesPath, 'utf8'));
    } catch {
      return;
    }
  }
  if (!persisted || typeof persisted !== 'object') return;
  const preferences =
    persisted.preferences && typeof persisted.preferences === 'object'
      ? persisted.preferences
      : {};
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(
    preferencesPath,
    JSON.stringify(
      {
        ...persisted,
        version: persisted.version ?? 1,
        preferences: { ...preferences, colorMode },
      },
      null,
      2,
    ),
    'utf8',
  );
}

export function launchCanopy(options = {}) {
  if (process.platform === 'linux')
    assertPrivateLinuxSession(
      { ...process.env, ...options.env },
      undefined,
      process.env,
    );
  return measureE2eHarnessOperation(
    'launch-canopy',
    launchMeasurementDetails(options),
    () => launchCanopyUnmeasured(options),
  );
}

export const DAEMON_LANE_RUNTIME_ROOT_ENV = 'CANOPY_E2E_LANE_RUNTIME_ROOT';

export function resolveLaunchRuntimeRoot(rootPath) {
  return path.resolve(
    rootPath ?? process.env[DAEMON_LANE_RUNTIME_ROOT_ENV] ?? repoRoot,
  );
}

async function relayRendererCrashes(electronApp) {
  electronApp.on('console', (message) => {
    const text = message.text();
    if (text.startsWith(RENDERER_GONE_MARKER))
      process.stderr.write(`${text}\n`);
  });
  await electronApp.evaluate(({ app }, marker) => {
    app.on('render-process-gone', (_event, contents, details) => {
      console.error(
        `${marker} ${JSON.stringify({ url: contents.getURL(), ...details })}`,
      );
    });
  }, RENDERER_GONE_MARKER);
}

export async function launchCanopyApp(
  options = {},
  {
    launch = launchCanopy,
    AppDriver = CanopyAppDriver,
    close = closeCanopy,
  } = {},
) {
  const { waitForShellOptions, ...launchOptions } = options;
  const launched = await launch(launchOptions);
  try {
    const window = await launched.electronApp.firstWindow();
    const app = new AppDriver(window);
    await app.waitForShell(waitForShellOptions);
    return { ...launched, window, app };
  } catch (error) {
    await close(launched.electronApp, launched.userDataDir, {
      keepUserData: options.userDataDir !== undefined,
    }).catch(() => undefined);
    throw error;
  }
}

async function launchCanopyUnmeasured(options) {
  if (
    options.disableCodexPlugins === true &&
    options.preserveProviderState === true
  ) {
    throw new Error(
      'disableCodexPlugins requires the isolated provider state, not preserveProviderState',
    );
  }
  if ((options.platform ?? process.platform) === 'linux') {
    assertLinuxUiIdentity(options);
    if (options.userDataDir !== undefined)
      platformElectronArgs(
        options.userDataDir,
        options.electronArgs ?? [],
        options,
      );
  }
  if (options.userDataDir !== undefined) {
    assertLaunchDataRootsBeforeMutation(options.userDataDir, options.env);
  }
  if (
    options.productionWindowMode !== undefined &&
    (options.productionWindowMode !== 'headless' ||
      options.buildKind !== 'production')
  )
    throw new Error('productionWindowMode requires production headless');
  const runtimeRoot = resolveLaunchRuntimeRoot(options.rootPath);
  const mainEntryPath =
    options.buildKind === 'production'
      ? resolveProductionMainEntryPath(runtimeRoot)
      : resolveE2eMainEntryPath(runtimeRoot);

  const viewportSize = resolveViewportSizeOption(options.viewportSize);
  const launchObserver = createLaunchObserver(options.boundaryRecord);
  const preload = options.rendererInitScript
    ? { main: null, renderer: null, selected: null, teardown: null }
    : undefined;
  if (preload)
    launchObserver?.('renderer-preload-evidence', { evidence: preload });
  const showWindow =
    options.showWindow === true ||
    (options.showWindow === undefined &&
      process.env.CANOPY_E2E_RUN_HEADED === '1');
  const reuseDir = options.userDataDir !== undefined;
  const userDataDir =
    options.userDataDir ??
    mkdtempSync(path.join(os.tmpdir(), 'canopy-electron-'));
  if (options.userDataDir === undefined) {
    assertLaunchDataRootsBeforeMutation(userDataDir, options.env);
  }

  let demoSeed = null;
  let electronApp;
  let supervisedTreePid;
  let sidecar;
  let launchInvoked = false;
  const supervisedRunNonce = randomUUID();
  const supervisedPidFile = path.join(
    userDataDir,
    '.e2e-supervised-electron.pid',
  );
  const supervisedGroupsFile = path.join(
    userDataDir,
    '.e2e-supervised-groups.ndjson',
  );
  const supervisedRetainFile =
    options.retainDaemon === true && process.platform !== 'win32'
      ? path.join(userDataDir, '.e2e-supervised-retain.json')
      : undefined;
  const registerTree = () =>
    registerSupervisedProcessTree(electronApp, supervisedTreePid, {
      trackedGroupsFile: supervisedGroupsFile,
      runNonce: supervisedRunNonce,
      retainFile: supervisedRetainFile,
      requirePosixTeardown: options.requirePosixTeardown,
    });
  try {
    if (supervisedRetainFile) rmSync(supervisedRetainFile, { force: true });
    const electronArgs = platformElectronArgs(
      userDataDir,
      rendererCodeCacheSchemeElectronArgs(
        userDataDir,
        options.electronArgs ?? [],
        { ...process.env, ...options.env },
      ),
      options,
    );
    if (!options.freshOnboarding) {
      seedOnboardingCompleted(userDataDir);
    }
    if (!options.freshOnboardingTips) {
      seedDismissedOnboardingTips(userDataDir);
    }
    seedCaptureColorMode(userDataDir, { ...process.env, ...options.env });
    seedRendererCodeCacheScheme(userDataDir, {
      ...process.env,
      ...options.env,
    });
    if (!options.preserveProviderState) {
      prepareIsolatedProviderState(userDataDir, {
        disableCodexPlugins: options.disableCodexPlugins === true,
      });
    }

    demoSeed = options.seedDemoWorkspaces
      ? await measureE2eHarnessOperation(
          'seed-demo-workspaces',
          launchMeasurementDetails(options),
          () =>
            seedDemoWorkspaces({
              userDataDir,
              set: options.demoWorkspaceSet,
              apps: options.demoWorkspaceApps,
              checkRuntimes: options.demoWorkspaceCheckRuntimes ?? false,
              createWorktrees: options.demoWorkspaceCreateWorktrees ?? true,
            }),
        )
      : null;

    const electronEnv = buildElectronEnv(
      userDataDir,
      {
        ...options.env,
        ...buildE2eLaunchMarkerEnv(options.buildKind, showWindow),
        [DAEMON_LANE_RUNTIME_ROOT_ENV]: runtimeRoot,
        CANOPY_E2E_OWNER_PID: String(process.pid),
        CANOPY_E2E_SUPERVISED_EXECUTABLE: electronPath,
        [SUPERVISED_PID_FILE_ENV]: supervisedPidFile,
        [SUPERVISED_GROUPS_FILE_ENV]: supervisedGroupsFile,
        [SUPERVISED_RUN_NONCE_ENV]: supervisedRunNonce,
        ...(supervisedRetainFile && {
          [SUPERVISED_RETAIN_FILE_ENV]: supervisedRetainFile,
        }),
      },
      {
        preserveProviderState: options.preserveProviderState === true,
        sharesClaudeFolderWithCoreDaemon:
          options.sharesClaudeFolderWithCoreDaemon === true,
      },
    );
    if (options.requirePosixTeardown)
      electronEnv[SUPERVISED_POSIX_TEARDOWN_ENV] = '1';
    else delete electronEnv[SUPERVISED_POSIX_TEARDOWN_ENV];
    if (options.productionWindowMode === 'headless') {
      const require = createRequire(import.meta.url);
      const packagePath = require.resolve('playwright-core/package.json');
      const launcher = headlessBootstrap.buildExpectedArgv({
        productMainEntryPath: mainEntryPath,
        executablePath: electronPath,
        electronArgs,
        launcherSourcePath: path.join(
          path.dirname(packagePath),
          'lib/coreBundle.js',
        ),
        launcherVersion: JSON.parse(readFileSync(packagePath, 'utf8')).version,
      });
      sidecar = headlessBootstrap.stageBootstrap(mainEntryPath, {
        archivePath: options.productionAdapterArchivePath,
        ...launcher,
      });
    }
    const rendererUrl = () =>
      electronEnv.ELECTRON_RENDERER_URL ||
      packagedMainWindowRendererUrl(mainEntryPath, electronEnv);
    const rendererPreloadArgs = [];
    if (options.rendererInitScript) {
      const staging = mkdtempSync(path.join(userDataDir, '.perf-renderer-'));
      const staged = path.join(staging, 'renderer-collector.cjs');
      writeFileSync(
        staged,
        stageRendererPreload(rendererUrl(), options.rendererInitScript),
        { flag: 'wx', mode: 0o600 },
      );
      rendererPreloadArgs.push('-r', staged);
    }
    launchObserver?.('electron-launch', { outcome: 'entered' });
    const launchElectron = async () => {
      launchInvoked = true;
      electronApp = await electron.launch({
        executablePath: supervisorEntryPath,
        cwd: runtimeRoot,
        args: [
          ...rendererPreloadArgs,
          ...electronArgs,
          ...(sidecar?.contractArgs ?? []),
          sidecar?.launchEntryPath ?? mainEntryPath,
          ...(options.applicationArgs ?? []),
        ],
        env: electronEnv,
        chromiumSandbox: true,
        ...(options.recordVideoDir
          ? { recordVideo: { dir: options.recordVideoDir } }
          : {}),
      });
      noteAppDataDir(electronApp.context(), userDataDir);
      if (options.requirePosixTeardown)
        registerElectronTerminalObservation(electronApp);
      if (preload) {
        rendererPreloadHosts.set(electronApp.context(), electronApp);
        rendererPreloadEvidence.set(electronApp, preload);
      }
      return electronApp;
    };
    try {
      await measureE2eHarnessOperation(
        'electron-process-start',
        launchMeasurementDetails(options),
        () =>
          options.onSupervisedPidPublished
            ? launchWithSupervisedPid(
                supervisedPidFile,
                launchElectron,
                (pid) => {
                  supervisedTreePid = pid;
                  options.onSupervisedPidPublished(pid, supervisedPidFile);
                },
              )
            : launchElectron(),
      );
      if (process.platform === 'win32' && !sidecar)
        registerElectronTerminalObservation(electronApp);
      launchObserver?.('electron-launch', { outcome: 'fulfilled' });
    } catch (error) {
      launchObserver?.('electron-launch', { outcome: 'rejected' });
      throw error;
    }
    if (sidecar) productionSidecars.set(electronApp, sidecar);
    mainWindowRendererUrls.set(electronApp, rendererUrl());
    supervisedTreePid ??= await readSupervisedTreePid(supervisedPidFile);
    registerTree();
    options.onSupervisedProcessStarted?.({ electronApp, supervisedTreePid });
    trackDaemonDryRunLaunch(electronApp, userDataDir, {
      testInfo: options.testInfo ?? currentPlaywrightTestInfo(),
      intentionalDaemonFault: options.intentionalDaemonFault,
    });
    await relayRendererCrashes(electronApp).catch(() => undefined);
    if (sidecar)
      sidecar.evidence = { ...sidecar.identity, pid: supervisedTreePid };

    if (viewportSize !== null) {
      const mainWindow = await getMainWindow(electronApp, { launchObserver });
      launchObserver?.('viewport-set', { outcome: 'entered' });
      try {
        await mainWindow.setViewportSize(viewportSize);
        launchObserver?.('viewport-set', { outcome: 'fulfilled' });
      } catch (error) {
        launchObserver?.('viewport-set', { outcome: 'rejected' });
        throw error;
      }
      launchObserver?.('resize-dispatch', { outcome: 'entered' });
      try {
        await mainWindow.evaluate(() => {
          window.dispatchEvent(new Event('resize'));
        });
        launchObserver?.('resize-dispatch', { outcome: 'fulfilled' });
      } catch (error) {
        launchObserver?.('resize-dispatch', { outcome: 'rejected' });
        throw error;
      }
    }
  } catch (error) {
    if (options.requirePosixTeardown && launchInvoked) {
      if (electronApp) {
        supervisedTreePid ??= await readSupervisedTreePid(
          supervisedPidFile,
        ).catch(() => undefined);
        registerTree();
      }
      await cleanupFailedLaunch(electronApp, userDataDir, error, {
        reuseDir,
        keepRootsWithoutHandle: true,
        boundaryRecord: options.boundaryRecord,
      });
    }
    if (sidecar) {
      await closeWithRetainedFailures(
        async () => {
          throw error;
        },
        () =>
          closeWithRetainedFailures(
            async () => {
              if (electronApp) await electronApp.close();
            },
            async () => {
              assert(
                supervisedTreePid !== undefined,
                'Headless launch failed before process identity; owned sidecar retained',
              );
              await reapSupervisedProcessTree(supervisedTreePid);
              assert(
                !processGroupExists(supervisedTreePid),
                'Headless process group remains; owned sidecar retained',
              );
              try {
                await finalizeProductionSidecar(sidecar, supervisedTreePid);
              } finally {
                if (sidecar.archiveCompleted)
                  productionSidecars.delete(electronApp);
              }
              if (!reuseDir) {
                await removeTestDataDir(userDataDir);
                await removeTestDataDir(`${userDataDir}-secure`);
              }
            },
          ),
      );
    }
    await cleanupFailedLaunch(electronApp, userDataDir, error, { reuseDir });
  }

  return {
    electronApp,
    userDataDir,
    demoSeed,
    productMainEntryPath: mainEntryPath,
    launchEntryPath: sidecar?.launchEntryPath ?? mainEntryPath,
    headlessAdapter: sidecar?.evidence,
    supervisedTreePid,
    killAbruptly: endingWithDaemonDryRunEvidence(
      electronApp,
      createAbruptTreeKiller(supervisedTreePid),
    ),
    crashW5Runtime: endingWithDaemonDryRunEvidence(electronApp, () =>
      crashW5SupervisedRuntime(supervisedTreePid, {
        userDataDir,
        trackedGroupsFile: supervisedGroupsFile,
        runNonce: supervisedRunNonce,
      }),
    ),
  };
}

export async function cleanupFailedLaunch(
  electronApp,
  userDataDir,
  launchError,
  {
    reuseDir = false,
    keepRootsWithoutHandle = false,
    boundaryRecord,
    removeDataDir = removeTestDataDir,
    platform = process.platform,
    windowsLauncherCloseTimeoutMs = DEFAULT_WINDOWS_LAUNCHER_CLOSE_TIMEOUT_MS,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
  } = {},
) {
  if (
    supervisedProcessTrees.get(electronApp)?.requirePosixTeardown ||
    (!electronApp && keepRootsWithoutHandle)
  )
    return closeWithRetainedFailures(
      async () => {
        throw launchError;
      },
      async () => {
        if (!electronApp)
          throw new Error(
            `Electron shutdown unconfirmed; retained ${userDataDir} and ${userDataDir}-secure`,
          );
        await closeCanopy(electronApp, userDataDir, {
          keepUserData: reuseDir,
          removeDataDir,
        });
        emitLaunchObservation(
          boundaryRecord,
          'failed-launch-teardown-confirmed',
          {},
        );
      },
    );
  const closeStartedAt = now();
  if (electronApp) await electronApp.close().catch(() => undefined);
  if (reuseDir) throw launchError;
  const terminalObservation =
    platform === 'win32' && electronApp
      ? electronTerminalObservations.get(electronApp)
      : undefined;
  if (terminalObservation) {
    const waitStartedAt = now();
    const launcherClosed = await waitForElectronTerminalResult(
      terminalObservation,
      { wait, now, timeoutMs: windowsLauncherCloseTimeoutMs },
    );
    if (!launcherClosed) {
      const observedAtDeadline = {
        ...terminalObservationSnapshot(terminalObservation),
        launcherOutput: terminalObservation.launcherOutput,
      };
      const completedAt = now();
      const sinceClose = completedAt - closeStartedAt;
      const retained = new ElectronTerminalResultError(observedAtDeadline, {
        closeSteps: [
          `launcher-close-wait-complete@${sinceClose}ms(launcherClosed=false,waitedMs=${completedAt - waitStartedAt})`,
          `user-data-retained@${sinceClose}ms(reason=launcher-open,userDataDir=${userDataDir})`,
        ],
      });
      throw new AggregateError(
        [launchError, retained],
        `Electron launch failed and its data roots were kept: ${launchError?.message ?? String(launchError)}; ${retained.message}`,
      );
    }
  }
  await removeDataDir(userDataDir);
  await removeDataDir(`${userDataDir}-secure`);
  throw launchError;
}

async function finalizeProductionSidecar(sidecar, pid) {
  const failures = [];
  sidecar.evidence ??= { ...sidecar.identity, pid };
  try {
    sidecar.evidence.terminalEvidence = headlessBootstrap.readTerminalLifecycle(
      sidecar.identity,
      pid,
    );
    sidecar.evidence.terminalEvidence.processGroupGone = true;
    assertProductionHeadlessTerminal(
      sidecar.evidence.terminalEvidence,
      sidecar.evidence,
    );
  } catch (error) {
    sidecar.evidence.terminalFailure = error.stack ?? String(error);
    failures.push(error);
  }
  try {
    sidecar.cleanup();
    sidecar.archiveCompleted = true;
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `Terminal lifecycle and sidecar archive failed: ${failures.map(String).join('; ')}`,
    );
}

export async function closeWithRetainedFailures(close, cleanup, validate) {
  const failures = [];
  try {
    await close();
  } catch (error) {
    failures.push(error);
  }
  try {
    await cleanup();
  } catch (error) {
    failures.push(error);
  }
  if (validate) {
    try {
      await validate();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `Electron close and headless cleanup failed: ${failures.map((error) => error.message ?? String(error)).join('; ')}`,
    );
}

const DAEMON_DRY_RUN_EVIDENCE_TIMEOUT_MS = 2_000;
const DAEMON_FALLBACK_COUNTER =
  /(?:^|\.)daemon\.(?:fallback(?:\.|$)|bypassed$)/;

export function daemonFallbackCounters(snapshot) {
  const found = {};
  const visit = (value, at) => {
    if (typeof value === 'number') {
      if (value !== 0 && DAEMON_FALLBACK_COUNTER.test(at)) found[at] = value;
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value))
        visit(child, at ? `${at}.${key}` : key);
    }
  };
  visit(snapshot, '');
  return found;
}

function requiresZeroDaemonFallbacks(testInfo) {
  if (!testInfo?.file) return false;
  const spec = path.relative(currentDirPath, testInfo.file);
  return (
    !path.isAbsolute(spec) &&
    !spec.startsWith(`..${path.sep}`) &&
    !spec.endsWith('.capture-spec.ts') &&
    !spec.endsWith('.demo-spec.ts')
  );
}

function observePortalResets({ app }) {
  const prior = { resets: 0, overflow: 0, route: {}, invocations: {} };
  const install = () => {
    const query = globalThis.__CANOPY_WORK_COUNTERS__;
    if (!query) return;
    Object.defineProperty(globalThis, '__CANOPY_WORK_COUNTERS__', {
      configurable: true,
      value: Object.freeze({
        ...query,
        reset(options) {
          const { counters } =
            globalThis.__CANOPY_FILES_MAIN_EVIDENCE__.snapshot();
          prior.overflow +=
            Number.isSafeInteger(counters.overflow) && counters.overflow >= 0
              ? counters.overflow
              : NaN;
          for (const family of ['route', 'invocations'])
            for (const [key, count] of Object.entries(counters[family]))
              prior[family][key] = (prior[family][key] ?? 0) + count;
          prior.resets++;
          return query.reset(options);
        },
      }),
    });
  };
  if (globalThis.__CANOPY_WORK_COUNTERS__) install();
  else app.once('browser-window-created', install);
  return prior;
}

async function readFilesEvidence(electronApp, launch) {
  const prior = await launch?.prior;
  return electronApp.evaluate((_, saved) => {
    const snapshot =
      globalThis.__CANOPY_FILES_MAIN_EVIDENCE__?.snapshot() ?? null;
    if (!snapshot?.counters?.route) return snapshot;
    const { counters } = snapshot;
    if (!Number.isSafeInteger(counters.overflow) || counters.overflow < 0)
      counters.overflow = null;
    else if (saved) counters.overflow += saved.overflow;
    if (saved) {
      snapshot.observedResets = saved.resets;
      for (const family of ['route', 'invocations'])
        for (const [key, count] of Object.entries(saved[family]))
          counters[family][key] = (counters[family][key] ?? 0) + count;
    }
    return snapshot;
  }, prior);
}

const DAEMON_SOCKET_LIMIT = { darwin: 103, linux: 107 };

export function daemonSocketBudget(userDataDir, platform = process.platform) {
  const limit = DAEMON_SOCKET_LIMIT[platform];
  if (typeof userDataDir !== 'string' || limit === undefined) return null;
  let root = userDataDir;
  try {
    root = realpathSync(userDataDir);
  } catch {}
  const bytes = Buffer.byteLength(path.join(root, 'runtime', '.000000000000'));
  return { bytes, limit, fits: bytes <= limit };
}

const FILES_EVIDENCE_SOURCE = 'desktop-main-files-singleton-v1';
const isRecord = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function filesEvidenceContractError(snapshot) {
  const problem = (() => {
    if (!isRecord(snapshot)) return 'no snapshot (missing evidence hook?)';
    if (snapshot.source !== FILES_EVIDENCE_SOURCE)
      return `source ${String(snapshot.source)}`;
    if (!('route' in snapshot)) return 'no route';
    const { route } = snapshot;
    if (route !== null) {
      if (!isRecord(route) || typeof route.enabled !== 'boolean')
        return 'route.enabled is not a boolean';
      if (
        !isRecord(route.cursor) ||
        !Number.isSafeInteger(route.cursor.sequence) ||
        route.cursor.sequence < 0
      )
        return 'route.cursor.sequence is not a count';
    }
    if (!isRecord(snapshot.counters) || !isRecord(snapshot.counters.route))
      return 'counters.route is not an object';
    const { overflow } = snapshot.counters;
    if (!Number.isSafeInteger(overflow) || overflow < 0)
      return 'counters.overflow is not a count';
    if ((snapshot.counters.generation ?? 0) !== (snapshot.observedResets ?? 0))
      return 'Files counters reset without matching evidence';
    return null;
  })();
  return (
    problem &&
    `Files evidence snapshot is not ${FILES_EVIDENCE_SOURCE}: ${problem}`
  );
}

function summarizeDaemonDryRunLaunch({
  snapshot,
  descriptorPresent,
  evidenceError = null,
  evidenceInvalid = false,
}) {
  const routeCounters = snapshot?.counters?.route ?? {};
  const total = (suffix) =>
    Object.entries(routeCounters)
      .filter(([key]) => key.endsWith(suffix))
      .reduce((sum, [, value]) => sum + (Number(value) || 0), 0);
  return {
    descriptorPresent,
    evidenceError,
    evidenceInvalid,
    routeEnabled: snapshot?.route?.enabled ?? null,
    daemonRouted: total('.daemon'),
    daemonServed: total('.daemon.served'),
    direct: total('.direct'),
    daemonFailed: Object.fromEntries(
      Object.entries(routeCounters).filter(
        ([key, value]) => key.includes('.daemon.failed.') && value !== 0,
      ),
    ),
    fallbacks: daemonFallbackCounters(snapshot),
    routeEventsRecorded: snapshot?.route?.cursor?.sequence ?? 0,
    counters: snapshot?.counters ?? null,
  };
}

export const DAEMON_DRY_RUN_DIRECTORY = path.join(
  repoRoot,
  '.playwright',
  'daemon-dry-run',
);
export const DAEMON_DRY_RUN_ID_ENV = 'CANOPY_E2E_DAEMON_DRY_RUN_ID';

export function daemonDryRunVerifierPath(directory, pid, runId) {
  return path.join(directory, `verifier-${pid}-${runId}`);
}

function hasDaemonDryRunVerifier(launch) {
  return (
    process.connected === true &&
    typeof launch?.runId === 'string' &&
    /^[a-f0-9-]{36}$/.test(launch.runId) &&
    existsSync(
      daemonDryRunVerifierPath(launch.directory, process.ppid, launch.runId),
    )
  );
}

function dryRunTestIdentity(testInfo) {
  return testInfo
    ? {
        file: path.relative(repoRoot, testInfo.file ?? ''),
        title: testInfo.titlePath?.slice(1).join(' > ') ?? testInfo.title,
        project: testInfo.project?.name ?? null,
        retry: testInfo.retry ?? 0,
      }
    : null;
}

function appendDryRunLine(directory, prefix, record) {
  mkdirSync(directory, { recursive: true });
  appendFileSync(
    path.join(directory, `${prefix}-${process.pid}.ndjson`),
    `${JSON.stringify(record)}\n`,
  );
}

const daemonDryRunLaunches = new WeakMap();
const daemonDryRunEvidence = new WeakMap();

export function trackDaemonDryRunLaunch(
  electronApp,
  userDataDir,
  {
    directory = DAEMON_DRY_RUN_DIRECTORY,
    env = process.env,
    testInfo = currentPlaywrightTestInfo(),
    intentionalDaemonFault,
  } = {},
) {
  const dryRun = isDaemonFilesDryRun(env);
  if (!dryRun && !requiresZeroDaemonFallbacks(testInfo)) return null;
  if (
    !dryRun &&
    typeof intentionalDaemonFault === 'string' &&
    intentionalDaemonFault.trim()
  ) {
    testInfo.annotations?.push({
      type: 'intentional-daemon-fault',
      description: intentionalDaemonFault,
    });
    return null;
  }
  const launch = {
    launchId: randomUUID(),
    runId: env[DAEMON_DRY_RUN_ID_ENV] ?? null,
    dryRun,
    userDataDir,
    directory,
  };
  appendDryRunLine(directory, 'registered', {
    at: new Date().toISOString(),
    runId: launch.runId,
    launchId: launch.launchId,
    lane: env.CANOPY_UI_TIMINGS_LANE ?? null,
    test: dryRunTestIdentity(testInfo),
  });
  if (testInfo?.project?.name === 'portal') {
    launch.prior = electronApp
      .evaluateHandle(observePortalResets)
      .catch(() => null);
  }
  daemonDryRunLaunches.set(electronApp, launch);
  const close = electronApp.close;
  electronApp.close = (...args) =>
    closeWithDaemonDryRunEvidence(electronApp, () =>
      close.apply(electronApp, args),
    );
  return launch;
}

async function recordDaemonDryRunLaunch(
  electronApp,
  userDataDir,
  launch,
  {
    directory = launch?.directory ?? DAEMON_DRY_RUN_DIRECTORY,
    timeoutMs = DAEMON_DRY_RUN_EVIDENCE_TIMEOUT_MS,
    env = process.env,
    testInfo = currentPlaywrightTestInfo(),
    platform = process.platform,
  } = {},
) {
  let snapshot = null;
  let evidenceError = null;
  let timer;
  try {
    snapshot = await Promise.race([
      readFilesEvidence(electronApp, launch),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Files evidence read timed out')),
          timeoutMs,
        );
      }),
    ]);
  } catch (error) {
    evidenceError =
      String(error?.message ?? error ?? '') || 'Files evidence read failed';
  } finally {
    clearTimeout(timer);
  }
  const contractError =
    evidenceError === null ? filesEvidenceContractError(snapshot) : null;
  const record = {
    at: new Date().toISOString(),
    runId: launch?.runId ?? env[DAEMON_DRY_RUN_ID_ENV] ?? null,
    launchId: launch?.launchId ?? null,
    lane: env.CANOPY_UI_TIMINGS_LANE ?? null,
    test: dryRunTestIdentity(testInfo),
    ...summarizeDaemonDryRunLaunch({
      snapshot,
      descriptorPresent:
        typeof userDataDir === 'string' &&
        existsSync(path.join(userDataDir, 'runtime', 'core.json')),
      evidenceError: evidenceError ?? contractError,
      evidenceInvalid: contractError !== null,
    }),
    socket: daemonSocketBudget(userDataDir, platform),
  };
  appendDryRunLine(directory, 'launches', record);
  return record;
}

async function recordDaemonDryRunOnce(
  electronApp,
  userDataDir,
  options,
  { report = true } = {},
) {
  let entry = daemonDryRunEvidence.get(electronApp);
  if (!entry) {
    const launch = daemonDryRunLaunches.get(electronApp);
    entry = {
      reportPending: true,
      launch,
      settled: recordDaemonDryRunLaunch(
        electronApp,
        userDataDir ?? launch?.userDataDir,
        launch,
        options,
      ).then(
        (record) => ({ record, error: null }),
        (error) => ({ record: null, error }),
      ),
    };
    if (electronApp && typeof electronApp === 'object')
      daemonDryRunEvidence.set(electronApp, entry);
  }
  const outcome = await entry.settled;
  if (!report || !entry.reportPending) return { ...outcome, reports: false };
  entry.reportPending = false;
  const standalone = !hasDaemonDryRunVerifier(entry.launch);
  return {
    ...outcome,
    reports: standalone || entry.launch?.dryRun,
    standalone,
  };
}

function daemonDryRunFailures(evidence) {
  if (!evidence?.reports) return [[], []];
  const { evidenceError, fallbacks = {} } = evidence.record ?? {};
  const after = [];
  if (evidence.standalone && evidenceError != null)
    after.push(new Error(`Files dry run: ${evidenceError}`));
  if (Object.keys(fallbacks).length > 0)
    after.push(
      new Error(
        `Files dry run: the daemon route fell back ${JSON.stringify(fallbacks)}`,
      ),
    );
  return [evidence.error ? [evidence.error] : [], after];
}

function throwCloseFailures(failures) {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `Electron close and its Files dry run failed: ${failures.map((error) => error?.message ?? String(error)).join('; ')}`,
    );
}

async function closeWithDaemonDryRunEvidence(electronApp, close) {
  const [before, after] = daemonDryRunFailures(
    await recordDaemonDryRunOnce(electronApp, undefined, {}),
  );
  const failures = [...before];
  try {
    await close();
  } catch (error) {
    failures.push(error);
  }
  throwCloseFailures([...failures, ...after]);
}

export function endingWithDaemonDryRunEvidence(electronApp, end) {
  return (...args) =>
    daemonDryRunLaunches.has(electronApp)
      ? captureDaemonDryRunEvidence(electronApp).then(() => end(...args))
      : end(...args);
}

export async function captureDaemonDryRunEvidence(electronApp) {
  if (!daemonDryRunLaunches.has(electronApp)) return null;
  const { record } = await recordDaemonDryRunOnce(
    electronApp,
    undefined,
    {},
    { report: false },
  );
  return record;
}

export async function closeCanopy(electronApp, userDataDir, options = {}) {
  const dryRunOptions = options.daemonDryRun ?? {};
  const evidence =
    daemonDryRunLaunches.has(electronApp) ||
    isDaemonFilesDryRun(dryRunOptions.env ?? process.env)
      ? await recordDaemonDryRunOnce(electronApp, userDataDir, dryRunOptions)
      : null;
  const [before, after] = daemonDryRunFailures(evidence);
  const failures = [...before];
  try {
    await closeCanopyUnrecorded(electronApp, userDataDir, options);
  } catch (error) {
    failures.push(error);
  }
  throwCloseFailures([...failures, ...after]);
}

async function closeCanopyUnrecorded(electronApp, userDataDir, options) {
  const supervisedTree = supervisedProcessTrees.get(electronApp);
  const requirePosixTeardown = supervisedTree?.requirePosixTeardown === true;
  const {
    retainDaemon = false,
    keepUserData = false,
    requireLauncherExit: launcherExitRequired = false,
    reapTree = reapSupervisedProcessTree,
    removeDataDir = removeTestDataDir,
    gracefulCloseTimeoutMs = requirePosixTeardown
      ? 15_000
      : DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS,
    windowsLauncherCloseTimeoutMs = DEFAULT_WINDOWS_LAUNCHER_CLOSE_TIMEOUT_MS,
    forcedCloseTimeoutMs = 2_000,
    scheduleTimeout = setTimeout,
    cancelTimeout = clearTimeout,
    platform = process.platform,
    treeExists = processGroupExists,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
  } = options;
  const requireLauncherExit = launcherExitRequired || requirePosixTeardown;
  if (requirePosixTeardown && (retainDaemon || platform === 'win32'))
    throw new Error(
      'Confirmed POSIX teardown requires a POSIX launch without retained daemons',
    );
  return measureE2eHarnessOperation(
    'close-canopy',
    {
      configuration: { keepUserData, gracefulCloseTimeoutMs },
      identity: { testInfo: currentPlaywrightTestInfo() },
    },
    async () => {
      const sidecar = productionSidecars.get(electronApp);
      const record = options.boundaryRecord;
      const observed = (stage, action) =>
        record?.observe ? record.observe(stage, action) : action();
      const supervisedTreePid = supervisedTree?.pid;
      let retainError;
      if (retainDaemon) {
        try {
          if (!keepUserData)
            throw new Error(
              'retainDaemon needs keepUserData: the daemon uses the data root',
            );
          if (!supervisedTree?.retainFile || sidecar)
            throw new Error(
              'retainDaemon needs a POSIX launchCanopy({ retainDaemon: true })',
            );
          await retainDaemonAcrossClose(userDataDir, supervisedTree);
        } catch (error) {
          retainError = error;
        }
      }
      const terminalObservation = electronTerminalObservations.get(electronApp);
      const preload = rendererPreloadEvidence.get(electronApp);
      if (preload) {
        const pending = [
          electronApp
            .evaluate(
              () => globalThis.__CANOPY_RENDERER_PRELOAD_STEPS__ ?? null,
            )
            .then((main) => {
              preload.main = main;
            }),
        ];
        if (!preload.renderer)
          pending.push(
            mainWindowSelections.get(electronApp)?.then(async (page) => {
              preload.renderer = await page.evaluate(rendererPreloadSnapshot);
            }),
          );
        await Promise.race([
          Promise.allSettled(pending),
          waitFor(2_000, null, { ref: false }),
        ]);
      }
      const closeSteps = [];
      const closeStartedAt = now();
      const trace = (event, detail = {}) => {
        if (platform === 'win32') {
          const fields = Object.entries(detail)
            .filter(([, value]) =>
              ['string', 'number', 'boolean'].includes(typeof value),
            )
            .map(([key, value]) => `${key}=${value}`);
          closeSteps.push(
            `${event}@${now() - closeStartedAt}ms${fields.length > 0 ? `(${fields.join(',')})` : ''}`,
          );
        }
        traceCloseCanopy(event, detail);
      };
      trace('start', {
        platform,
        supervisedTreePid,
        controllerPid: process.pid,
      });
      let playwrightCloseStatus;
      let expiredLauncherObservation;
      const close = async () => {
        if (platform === 'win32' && supervisedTreePid !== undefined) {
          await electronApp
            .evaluate(({ app }) => app.quit())
            .catch(() => undefined);
          trace('quit-requested');
          const gracefullyExited = await waitForSupervisedProcessExit(
            supervisedTreePid,
            {
              treeExists,
              wait,
              now,
              timeoutMs: gracefulCloseTimeoutMs,
            },
          );
          trace('quit-wait-complete', { gracefullyExited });
          if (!gracefullyExited) {
            await electronApp
              .evaluate(({ app }) => app.exit(0))
              .catch(() => undefined);
            trace('exit-requested');
            const forciblyExited = await waitForSupervisedProcessExit(
              supervisedTreePid,
              {
                treeExists,
                wait,
                now,
                timeoutMs: forcedCloseTimeoutMs,
              },
            );
            trace('exit-wait-complete', { forciblyExited });
          }
        }
        trace('playwright-close-start');
        playwrightCloseStatus = await observed('electronApp.close', () =>
          closeElectronAppWithDeadline(electronApp, {
            timeoutMs: gracefulCloseTimeoutMs,
            scheduleTimeout,
            cancelTimeout,
          }),
        );
        trace('playwright-close-complete', {
          status: playwrightCloseStatus,
        });
      };
      const reap = async () => {
        const shouldReap =
          supervisedTreePid !== undefined &&
          !(platform === 'win32' && playwrightCloseStatus === 'closed');
        if (shouldReap) {
          trace('reap-start');
          const result = await observed('owned-tree-reap', () =>
            reapTree(supervisedTreePid, {
              trackedGroupsFile: supervisedTree.trackedGroupsFile,
              runNonce: supervisedTree.runNonce,
              retainFile: supervisedTree.retainFile,
              ...(requirePosixTeardown && { requirePosixTeardown }),
            }),
          );
          trace('reap-complete');
          return result;
        } else if (supervisedTreePid !== undefined) {
          trace('reap-skipped-retired-windows-pid');
        }
      };
      const cleanup = async () => {
        const waitBeforeReap =
          requireLauncherExit &&
          terminalObservation &&
          playwrightCloseStatus === 'closed';
        let reaped = waitBeforeReap ? undefined : await reap();
        if (
          terminalObservation &&
          (requireLauncherExit || (platform === 'win32' && !sidecar))
        ) {
          const startedAt = now();
          const launcherClosed = await waitForElectronTerminalResult(
            terminalObservation,
            { wait, now, timeoutMs: windowsLauncherCloseTimeoutMs },
          );
          if (!launcherClosed) {
            expiredLauncherObservation = {
              ...terminalObservationSnapshot(terminalObservation),
              launcherOutput: terminalObservation.launcherOutput,
            };
          }
          trace('launcher-close-wait-complete', {
            launcherClosed,
            waitedMs: now() - startedAt,
          });
          if (expiredLauncherObservation && !keepUserData)
            trace('user-data-retained', {
              reason: 'launcher-open',
              userDataDir,
            });
        }
        if (waitBeforeReap) reaped = await reap();
        if (preload)
          preload.teardown = {
            ...reaped,
            playwrightCloseStatus,
            launcher: terminalObservationSnapshot(terminalObservation),
          };
        if (requirePosixTeardown && reaped?.status !== 'confirmed') {
          const closePath = waitBeforeReap
            ? 'clean-close'
            : playwrightCloseStatus === 'closed'
              ? 'backstop-no-launcher-observation'
              : 'playwright-failure-backstop';
          throw new Error(
            `Electron shutdown unconfirmed: watchdog and process groups ${JSON.stringify({ closePath, playwrightCloseStatus: playwrightCloseStatus ?? 'error', receiptExists: null, watchdogTerminal: null, ...reaped })}`,
          );
        }
        if (requireLauncherExit) {
          if (playwrightCloseStatus !== 'closed' || !terminalObservation)
            throw new Error(
              'Electron cleanup requires a clean Playwright close and an observed launcher exit',
            );
          if (expiredLauncherObservation)
            throw new ElectronTerminalResultError(expiredLauncherObservation, {
              closeSteps,
            });
          assertSuccessfulElectronTerminalResult(terminalObservation, {
            closeSteps,
          });
        }
        if (sidecar) {
          assert(
            supervisedTreePid !== undefined &&
              !processGroupExists(supervisedTreePid),
            'Headless process cleanup unverified; owned sidecar retained',
          );
          try {
            await finalizeProductionSidecar(sidecar, supervisedTreePid);
          } finally {
            if (sidecar.archiveCompleted)
              productionSidecars.delete(electronApp);
          }
        }
        if (!keepUserData && !expiredLauncherObservation) {
          await observed('user-data-remove', () => removeDataDir(userDataDir));
          await observed('secure-user-data-remove', () =>
            removeDataDir(`${userDataDir}-secure`),
          );
        }
        trace('complete');
      };
      if (sidecar || requireLauncherExit) {
        await closeWithRetainedFailures(close, cleanup);
        if (retainError) throw retainError;
        return;
      }
      if (terminalObservation) {
        await closeWithRetainedFailures(close, cleanup, () => {
          if (expiredLauncherObservation)
            throw new ElectronTerminalResultError(expiredLauncherObservation, {
              closeSteps,
            });
          assertSuccessfulElectronTerminalResult(terminalObservation, {
            closeSteps,
          });
        });
        if (retainError) throw retainError;
        return;
      }
      try {
        await close();
      } finally {
        await cleanup();
      }
      if (retainError) throw retainError;
    },
  );
}
