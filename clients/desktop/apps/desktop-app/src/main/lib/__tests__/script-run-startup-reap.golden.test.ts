import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import {
  ScriptRunLogStore,
  scriptRunFileStem,
  type ScriptRunChild,
  type ScriptRunReapPass,
  type ScriptRunSpawner,
  type ScriptRunWriterFence,
} from '@canopy/core-runtime/node/script/execution';
import type { WorkerScriptDescriptor } from '@canopy/protocol/canopy-core';

import {
  startDesktopScriptRunStartupReap,
  type DesktopScriptRunStartupReapDeps,
} from '../script-run-startup-reap';
import { desktopScriptRunWriterFence } from '../script-run-writer-fence';

const describePosix = process.platform === 'win32' ? describe.skip : describe;
const supervision = hostPlatformServices(
  createPlatformEndpointServices(hostPlatformOperatingSystem()),
).supervision;
const script: WorkerScriptDescriptor = {
  scriptKey: 'dev',
  scriptName: 'dev',
  label: 'Dev',
  command: 'sleep 30',
  lifecycle: 'custom',
  target: 'project',
};
const place = { projectId: 'project', worktreeId: 'task' };

let dir: string;
const spawned: ChildProcess[] = [];

/** A script process in its own group, as the runner starts one off Windows. */
function startScript(): ChildProcess & { pid: number } {
  const child = spawn('/bin/sleep', ['30'], {
    detached: true,
    stdio: 'ignore',
  });
  spawned.push(child);
  if (child.pid === undefined) throw new Error('No script process.');
  return Object.assign(child, { pid: child.pid });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function exited(child: ChildProcess, withinMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, withinMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** The child's identity once it runs its own executable, read as the OS reports it. */
async function identify(pid: number): Promise<ScriptRunChild> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const found = await supervision.identifyProcess?.({ pid });
    if (found?.state === 'running' && found.executablePath !== process.execPath)
      return {
        pid,
        processGroupId: found.processGroupId,
        startIdentity: found.startIdentity,
        executablePath: found.executablePath,
      };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('The script process could not be identified.');
}

/** A PID no process holds: a finished child's. */
function departedPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', () => {
      if (child.pid === undefined) reject(new Error('The child had no PID.'));
      else resolve(child.pid);
    });
  });
}

async function writeAtomically(path: string, text: string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, text, 'utf8');
  await rename(temp, path);
}

/** The run directory the store resolves for a place, as Electron main's paths do for a workspace. */
function resolveRunDir(projectId: string, worktreeId: string): string {
  return join(dir, 'workspaces', projectId, 'script-runs', worktreeId);
}

function store(
  writerFence: ScriptRunWriterFence,
  runDir: (projectId: string, worktreeId: string) => string = resolveRunDir,
): ScriptRunLogStore {
  return new ScriptRunLogStore({
    paths: { runDir, fileStem: scriptRunFileStem },
    files: { writeFileAtomically: writeAtomically },
    writerFence,
  });
}

async function readMeta(
  runDir: string = resolveRunDir(place.projectId, place.worktreeId),
): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(
    await readFile(join(runDir, `${scriptRunFileStem('dev')}.json`), 'utf8'),
  );
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Unreadable run metadata.');
  return Object.fromEntries(Object.entries(value));
}

/** A run a host started and recorded, then crashed while it ran. */
async function crashedRun(
  recorded: ScriptRunChild,
  spawner: ScriptRunSpawner | undefined,
  runDir?: (projectId: string, worktreeId: string) => string,
): Promise<void> {
  const crashedPid = await departedPid();
  const crashed = store(
    {
      ...(spawner === undefined ? {} : { spawner }),
      self: () =>
        Promise.resolve({ pid: crashedPid, startIdentity: 'crashed' }),
      inspect: () => Promise.resolve('running'),
      identifyChild: () => Promise.resolve(recorded),
    },
    runDir,
  );
  const ref = await crashed.start({
    ...place,
    script,
    invocation: 'manual-run',
  });
  await crashed.recordChild({ ref, pid: recorded.pid });
}

function launchDeps(
  overrides: Partial<DesktopScriptRunStartupReapDeps> = {},
): DesktopScriptRunStartupReapDeps {
  return {
    loadLogs: () => Promise.resolve(store(desktopScriptRunWriterFence)),
    roots: () => ({
      workspaces: join(dir, 'workspaces'),
      appWorkspaces: join(dir, 'app-workspaces'),
    }),
    resolveRunDir,
    warn: jest.fn(),
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'c6485l-'));
});

afterEach(async () => {
  for (const child of spawned.splice(0)) {
    if (child.pid === undefined) continue;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    expect(await exited(child, 5_000)).toBe(true);
    expect(alive(child.pid)).toBe(false);
  }
  await rm(dir, { recursive: true, force: true });
});

describePosix(
  'Electron main reaps a crashed app script run at launch (CAN-6485)',
  () => {
    it('ends the proven group of a run Electron main started, and reads it lost', async () => {
      const child = startScript();
      await crashedRun(await identify(child.pid), 'electron');
      await expect(
        startDesktopScriptRunStartupReap(launchDeps()),
      ).resolves.toEqual({
        checked: 1,
        failed: [],
      });
      expect(await readMeta()).toMatchObject({
        status: 'failed',
        outcome: 'lost',
      });
      expect(await exited(child, 5_000)).toBe(true);
    });

    it('never signals a run recorded without a spawner, a daemon of an earlier version, and reads it orphaned', async () => {
      const child = startScript();
      await crashedRun(await identify(child.pid), undefined);
      await expect(
        startDesktopScriptRunStartupReap(launchDeps()),
      ).resolves.toEqual({
        checked: 1,
        failed: [],
      });
      expect(await readMeta()).toMatchObject({
        status: 'running',
        orphaned: true,
      });
      expect(alive(child.pid)).toBe(true);
    });

    it('leaves a run directory the store does not resolve to as it is', async () => {
      const child = startScript();
      const stray = (projectId: string, worktreeId: string): string =>
        join(
          dir,
          'app-workspaces',
          projectId,
          'worktree-data',
          worktreeId,
          'script-runs',
        );
      await crashedRun(await identify(child.pid), 'electron', stray);
      await expect(
        startDesktopScriptRunStartupReap(launchDeps()),
      ).resolves.toEqual({
        checked: 0,
        failed: [],
      });
      const meta = await readMeta(stray(place.projectId, place.worktreeId));
      expect(meta).toMatchObject({ status: 'running' });
      expect(meta).not.toHaveProperty('orphaned');
      expect(alive(child.pid)).toBe(true);
    });
  },
);

describe('Electron main start-up reap wiring (CAN-6485)', () => {
  it('starts once per caller after a macrotask, and logs a failed load without throwing', async () => {
    const warn = jest.fn();
    const loadLogs = jest.fn(
      (): Promise<Pick<ScriptRunLogStore, 'reapRuns'>> =>
        Promise.reject(new Error('no store')),
    );
    const deps = launchDeps({ loadLogs, warn });
    const first = startDesktopScriptRunStartupReap(deps);
    expect(loadLogs).not.toHaveBeenCalled();
    expect(startDesktopScriptRunStartupReap(deps)).toBe(first);
    await expect(first).resolves.toEqual<ScriptRunReapPass>({
      checked: 0,
      failed: [],
    });
    expect(loadLogs).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[script-run] Start-up reap did not finish',
      expect.any(Error) as unknown,
    );
  });
});
