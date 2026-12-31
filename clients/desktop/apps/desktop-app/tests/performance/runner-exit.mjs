import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  parsePosixProcessList,
  retainedTreeRows,
} from './process-tree-supervisor.mjs';

/**
 * Bounds on a perf runner that keeps running after its result (CAN-9584).
 *
 * The interleaved compare driver gives each runner a fixed exit timeout and
 * keeps a sample whose runner was killed at it after writing its result, with
 * a note. The runner arms its own exit watchdog at the end of `main()`: when
 * the event loop has not drained by then, it prints the handles and child
 * processes that held it, ends those children by PID and exits nonzero.
 */

/** Per-sample runner timeout: far above the longest sample seen (~200 s). */
export const RUNNER_EXIT_TIMEOUT_MS = 15 * 60_000;
/** A runner past its timeout is already stuck; it gets no grace. */
export const RUNNER_KILL_SIGNAL = 'SIGKILL';
/** How long the runner waits for its event loop to drain after its result. */
const RUNNER_EXIT_WATCHDOG_MS = 30_000;
/** How long the watchdog waits after SIGTERM before it sends SIGKILL. */
const WATCHDOG_TERM_GRACE_MS = 2_000;
const PROCESS_LIST_TIMEOUT_MS = 5_000;

/**
 * The runner writes the descendants alive when it armed its watchdog next to
 * its result, keyed by its own PID, so the driver can check them after a kill.
 */
function runnerProcessRecordPath(outputPath) {
  return `${outputPath}.runner-processes.json`;
}

/** Every process as `{ pid, parentPid, pgid, startTime }`, or null on Windows. */
function listProcesses() {
  if (process.platform === 'win32') return null;
  return parsePosixProcessList(
    execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
      timeout: PROCESS_LIST_TIMEOUT_MS,
    }),
  );
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * This process's descendants (not itself), with any process recorded in
 * `known` by PID and start time that has since been reparented. The `ps`
 * child that produced the listing has exited and is dropped.
 */
function ownDescendants(known) {
  const rows = listProcesses();
  if (!rows) return null;
  const self = rows.find((row) => row.pid === process.pid);
  return retainedTreeRows(rows, self, known).filter(
    (row) => row.pid !== process.pid && isAlive(row.pid),
  );
}

function describePids(rows) {
  return rows.map((row) => `${row.pid} (parent ${row.parentPid})`).join(', ');
}

/**
 * Arms the runner's exit watchdog. Call it last in `main()`, after the result
 * and its verdict are printed. The timer is unref'd, so a runner whose event
 * loop drains exits as before and the watchdog never fires.
 */
export function armRunnerExitWatchdog({
  outputPath,
  delayMs = RUNNER_EXIT_WATCHDOG_MS,
} = {}) {
  const known = new Map();
  try {
    const descendants = ownDescendants(known) ?? [];
    if (outputPath && descendants.length > 0)
      writeFileSync(
        runnerProcessRecordPath(outputPath),
        `${JSON.stringify({ runnerPid: process.pid, descendants }, null, 2)}\n`,
        'utf8',
      );
  } catch (error) {
    console.error(
      `[perf] Exit watchdog could not record child processes: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const timer = setTimeout(
    () => fireRunnerExitWatchdog(delayMs, known),
    delayMs,
  );
  timer.unref();
  return timer;
}

function fireRunnerExitWatchdog(delayMs, known) {
  const resources = process.getActiveResourcesInfo();
  let descendants = null;
  try {
    descendants = ownDescendants(known);
  } catch (error) {
    console.error(
      `[perf] Exit watchdog could not list child processes: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  console.error(
    `[perf] The runner did not exit within ${Math.round(delayMs / 1000)} s after its result; active resources: ${resources.join(', ') || 'none'}`,
  );
  console.error(
    descendants === null
      ? `[perf] Exit watchdog: child processes not listed on ${process.platform}`
      : `[perf] Exit watchdog: child processes still alive: ${describePids(descendants) || 'none'}`,
  );
  if (!process.exitCode) process.exitCode = 1;
  const owned = descendants ?? [];
  // By PID only. The whole tree was listed before any signal, so a child
  // reparented to init when its parent exits is still signalled.
  for (const row of owned) signal(row.pid, 'SIGTERM');
  setTimeout(
    () => {
      let survivors = [];
      try {
        survivors = owned.length > 0 ? (ownDescendants(known) ?? owned) : [];
      } catch {
        survivors = owned.filter((row) => isAlive(row.pid));
      }
      for (const row of survivors) signal(row.pid, 'SIGKILL');
      if (survivors.length > 0)
        console.error(
          `[perf] Exit watchdog: SIGKILL sent to ${describePids(survivors)}`,
        );
      process.exit();
    },
    owned.length > 0 ? WATCHDOG_TERM_GRACE_MS : 0,
  );
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
}

/**
 * The recorded descendants of a killed runner that are still alive, matched
 * by PID and start time, plus their own children. `survivors` is null when
 * this platform cannot list processes.
 */
function survivingDescendants(outputPath, runnerPid) {
  const recordPath = runnerProcessRecordPath(outputPath);
  if (!existsSync(recordPath)) return { recorded: false, survivors: [] };
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  rmSync(recordPath, { force: true });
  // A record left by an earlier run of the same sample name is not this one.
  if (record.runnerPid !== runnerPid) return { recorded: false, survivors: [] };
  const rows = listProcesses();
  if (!rows) return { recorded: true, survivors: null };
  const known = new Map(
    record.descendants.map((row) => [row.pid, row.startTime]),
  );
  return {
    recorded: true,
    survivors: retainedTreeRows(rows, null, known)
      .filter((row) => row.pid !== process.pid)
      .map(({ pid, parentPid, startTime }) => ({ pid, parentPid, startTime })),
  };
}

/**
 * For a runner killed at its timeout after it wrote its result: adds a
 * `runnerExit` note to the result file (and to each scenario record, so it
 * reaches the combined side artifact) and returns it. The driver then reads
 * the file back as usual.
 */
export function noteRunnerKilledAfterResult(
  outputPath,
  child,
  timeoutMs = RUNNER_EXIT_TIMEOUT_MS,
) {
  const artifact = JSON.parse(readFileSync(outputPath, 'utf8'));
  let descendants;
  try {
    descendants = survivingDescendants(outputPath, child.pid);
  } catch (error) {
    descendants = {
      recorded: true,
      survivors: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const survivors = descendants.survivors;
  const detail = !descendants.recorded
    ? 'the runner recorded no live child process at its end'
    : survivors === null
      ? `child processes not checked${descendants.error ? ` (${descendants.error})` : ` on ${process.platform}`}`
      : survivors.length === 0
        ? 'no recorded child process is still alive'
        : `child processes still alive after the kill: ${survivors.length} (pid ${survivors.map((row) => row.pid).join(', ')})`;
  const runnerExit = {
    killed: true,
    timeoutMs,
    signal: child.signal ?? null,
    note: `runner did not exit within ${Math.round(timeoutMs / 1000)} s of launch; killed by ${child.signal ?? 'its timeout'} after it wrote its result; ${detail}`,
    ...(survivors ? { survivingDescendants: survivors } : {}),
  };
  artifact.runnerExit = runnerExit;
  for (const scenario of artifact.scenarios ?? [])
    scenario.runnerExit = runnerExit;
  writeFileSync(outputPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  console.error(`[interleave] ${runnerExit.note}`);
  return runnerExit;
}

/** Summary lines naming the samples whose runner was killed, per side. */
export function formatRunnerExitLines(
  runs,
  timeoutMs = RUNNER_EXIT_TIMEOUT_MS,
) {
  const killed = Object.fromEntries(
    Object.entries(runs).map(([side, entries]) => [
      side,
      entries.filter((run) => run.artifact?.runnerExit?.killed),
    ]),
  );
  const counts = Object.entries(killed)
    .map(([side, entries]) => `${side} ${entries.length}`)
    .join(', ');
  const total = Object.values(killed).flat();
  return [
    `${total.length > 0 ? 'WARNING: ' : ''}Runners killed at the ${Math.round(timeoutMs / 1000)} s exit timeout: ${counts}`,
    ...total.map(
      (run) =>
        `  ${run.side} ${run.scenario} sample ${run.sample + 1}: ${run.artifact.runnerExit.note}`,
    ),
  ];
}
