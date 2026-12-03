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
  type ScriptRunWriterFence,
} from '@canopy/core-runtime/node/script/execution';
import type { WorkerScriptDescriptor } from '@canopy/protocol/canopy-core';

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
const target = { projectId: 'project', worktreeId: 'task' };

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

function store(writerFence: ScriptRunWriterFence): ScriptRunLogStore {
  return new ScriptRunLogStore({
    paths: {
      runDir: (projectId: string, worktreeId: string): string =>
        join(dir, projectId, worktreeId),
      fileStem: scriptRunFileStem,
    },
    files: { writeFileAtomically: writeAtomically },
    writerFence,
  });
}

async function readMeta(): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(
    await readFile(
      join(dir, 'project', 'task', `${scriptRunFileStem('dev')}.json`),
      'utf8',
    ),
  );
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Unreadable run metadata.');
  return Object.fromEntries(Object.entries(value));
}

/** A run Electron main started and recorded, then crashed while it ran. */
async function crashedRun(recorded: ScriptRunChild): Promise<void> {
  const crashedPid = await departedPid();
  const crashed = store({
    spawner: 'electron',
    self: () => Promise.resolve({ pid: crashedPid, startIdentity: 'crashed' }),
    inspect: () => Promise.resolve('running'),
    identifyChild: () => Promise.resolve(recorded),
  });
  const ref = await crashed.start({
    ...target,
    script,
    invocation: 'manual-run',
  });
  await crashed.recordChild({ ref, pid: recorded.pid });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'c6485-'));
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

describePosix('Electron main proven reap after an app crash (CAN-6485)', () => {
  it('records a started script process: its PID, group, start identity and executable', async () => {
    const child = startScript();
    await identify(child.pid);
    const identified = await desktopScriptRunWriterFence.identifyChild?.(
      child.pid,
    );
    expect(identified).toMatchObject({
      pid: child.pid,
      processGroupId: child.pid,
      startIdentity: expect.any(String) as unknown,
      executablePath: expect.stringContaining('sleep') as unknown,
    });
  });

  it('ends a proven script process group it started', async () => {
    const child = startScript();
    const recorded = await identify(child.pid);
    await expect(
      desktopScriptRunWriterFence.reapChild?.(recorded, { signal: true }),
    ).resolves.toBe('reaped');
    expect(await exited(child, 5_000)).toBe(true);
  });

  it('reaps a proven run on the next launch after a crash and reads it lost', async () => {
    const child = startScript();
    await crashedRun(await identify(child.pid));
    const next = store(desktopScriptRunWriterFence);
    await expect(next.reapRuns(target)).resolves.toEqual({
      checked: 1,
      failed: [],
    });
    expect(await readMeta()).toMatchObject({
      status: 'failed',
      outcome: 'lost',
    });
    expect(await exited(child, 5_000)).toBe(true);
  });

  it('leaves an unproven run orphaned and running after a crash, and kills nothing', async () => {
    const child = startScript();
    const recorded = await identify(child.pid);
    await crashedRun({ ...recorded, executablePath: '/bin/not-the-script' });
    const next = store(desktopScriptRunWriterFence);
    await expect(next.reapRuns(target)).resolves.toEqual({
      checked: 1,
      failed: [],
    });
    expect(await readMeta()).toMatchObject({
      status: 'running',
      orphaned: true,
    });
    expect(alive(child.pid)).toBe(true);
  });

  it('never ends a proven run when the reap may not signal, as for another host', async () => {
    const child = startScript();
    const recorded = await identify(child.pid);
    await expect(
      desktopScriptRunWriterFence.reapChild?.(recorded, { signal: false }),
    ).resolves.toBe('unproven');
    expect(alive(child.pid)).toBe(true);
  });

  it('never ends a process whose start identity no longer matches the record', async () => {
    const child = startScript();
    const recorded = await identify(child.pid);
    await expect(
      desktopScriptRunWriterFence.reapChild?.(
        { ...recorded, startIdentity: 'an-earlier-process' },
        { signal: true },
      ),
    ).resolves.not.toBe('reaped');
    expect(alive(child.pid)).toBe(true);
  });
});
