import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  ScriptRunLogStore,
  ScriptRunReapPass,
} from '@canopy/core-runtime/node/script/execution';

import { logMainProcessWarn } from './main-process-logging';
import {
  getAppWorkspacesRootDir,
  getWorkspacesRootDir,
  resolveScriptRunDir,
} from './paths';

/** What Electron main's start-up reap reads and calls. */
export interface DesktopScriptRunStartupReapDeps {
  readonly loadLogs: () => Promise<Pick<ScriptRunLogStore, 'reapRuns'>>;
  readonly roots: () => {
    readonly workspaces: string;
    readonly appWorkspaces: string;
  };
  readonly resolveRunDir: (projectId: string, worktreeId: string) => string;
  readonly warn: (message: string, details?: unknown) => void;
}

const desktopDeps: DesktopScriptRunStartupReapDeps = {
  loadLogs: async () =>
    (await import('./script-runner')).desktopScriptWorker.logs,
  roots: () => ({
    workspaces: getWorkspacesRootDir(),
    appWorkspaces: getAppWorkspacesRootDir(),
  }),
  resolveRunDir: resolveScriptRunDir,
  warn: logMainProcessWarn,
};

interface RunPlace {
  readonly projectId: string;
  readonly worktreeId: string;
}

async function childDirectories(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/**
 * The places whose run directory one of the `script_runs` layouts names and
 * the store resolves to, so `reapRuns` reads the same directory.
 */
async function runPlaces(
  deps: DesktopScriptRunStartupReapDeps,
): Promise<RunPlace[]> {
  const { workspaces, appWorkspaces } = deps.roots();
  const places = new Map<string, RunPlace>();
  const add = (projectId: string, worktreeId: string, dir: string): void => {
    let resolved: string;
    try {
      resolved = deps.resolveRunDir(projectId, worktreeId);
    } catch {
      return;
    }
    if (resolved === dir)
      places.set(`${projectId}\0${worktreeId}`, { projectId, worktreeId });
  };
  for (const root of [workspaces, appWorkspaces]) {
    for (const projectId of await childDirectories(root)) {
      const project = join(root, projectId);
      const runs = join(project, 'script-runs');
      for (const worktreeId of await childDirectories(runs))
        add(projectId, worktreeId, join(runs, worktreeId));
      const data = join(project, 'worktree-data');
      for (const worktreeId of await childDirectories(data))
        add(projectId, worktreeId, join(data, worktreeId, 'script-runs'));
    }
  }
  return [...places.values()];
}

/**
 * Reaps the script runs an Electron main crash left behind, once per place
 * (CAN-6485). The store ends a run's process group only when Electron main
 * started the run and its PID, group, start identity and executable still
 * match; anything else reads orphaned or lost and nothing is signalled.
 */
export async function reapDesktopScriptRunsAtStartup(
  deps: DesktopScriptRunStartupReapDeps = desktopDeps,
): Promise<ScriptRunReapPass> {
  const logs = await deps.loadLogs();
  let checked = 0;
  const failed: string[] = [];
  for (const place of await runPlaces(deps)) {
    const label = `${place.projectId}/${place.worktreeId}`;
    try {
      const pass = await logs.reapRuns(place);
      checked += pass.checked;
      for (const file of pass.failed) failed.push(`${label}/${file}`);
    } catch {
      failed.push(label);
    }
  }
  if (failed.length > 0)
    deps.warn('[script-run] Start-up reap skipped some runs', { failed });
  return { checked, failed };
}

const started = new WeakMap<
  DesktopScriptRunStartupReapDeps,
  Promise<ScriptRunReapPass>
>();

/**
 * Starts the start-up reap once, after a macrotask so it never delays
 * startup, and never throws: a failure is logged and reads as nothing
 * checked.
 */
export function startDesktopScriptRunStartupReap(
  deps: DesktopScriptRunStartupReapDeps = desktopDeps,
): Promise<ScriptRunReapPass> {
  const existing = started.get(deps);
  if (existing) return existing;
  const run = new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  })
    .then(() => reapDesktopScriptRunsAtStartup(deps))
    .catch((error: unknown): ScriptRunReapPass => {
      deps.warn('[script-run] Start-up reap did not finish', error);
      return { checked: 0, failed: [] };
    });
  started.set(deps, run);
  return run;
}
