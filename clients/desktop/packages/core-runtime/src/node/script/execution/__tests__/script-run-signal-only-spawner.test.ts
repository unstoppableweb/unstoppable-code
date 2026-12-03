import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PlatformProcessIdentity } from '../../../../platform/platform-services';
import {
  reapScriptRunChild,
  ScriptRunLogStore,
  scriptRunFileStem,
  type ScriptRunChild,
  type ScriptRunChildReapOptions,
  type ScriptRunSpawner,
  type ScriptRunWriterFence,
} from '..';

let dir: string;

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

/** A child as a fence records it: every part a reap proves. */
function recorded(pid: number): ScriptRunChild {
  return {
    pid,
    processGroupId: pid,
    startIdentity: `child-${pid}`,
    executablePath: '/bin/sleep',
  };
}

/** One running run per spawner, each started by a writer that has since gone. */
async function leftRuns(): Promise<void> {
  const rows: [string, ScriptRunSpawner | undefined, number][] = [
    ['earlier', undefined, 101],
    ['daemon-run', 'daemon', 102],
    ['electron-run', 'electron', 103],
  ];
  for (const [scriptKey, spawner, pid] of rows) {
    const writer = store({
      ...(spawner === undefined ? {} : { spawner }),
      self: () => Promise.resolve({ pid: 999_999, startIdentity: 'gone' }),
      inspect: () => Promise.resolve('running'),
      identifyChild: () => Promise.resolve(recorded(pid)),
    });
    const ref = await writer.start({
      projectId: 'project',
      worktreeId: 'task',
      script: {
        scriptKey,
        scriptName: scriptKey,
        label: scriptKey,
        command: 'sleep 30',
        lifecycle: 'custom',
        target: 'project',
      },
      invocation: 'manual-run',
    });
    await writer.recordChild({ ref, pid });
  }
}

/** Reaps as a host would at start-up, and returns whether each child was signalled. */
async function signalsFrom(
  fence: Pick<ScriptRunWriterFence, 'spawner' | 'signalOnlySpawner'>,
): Promise<Record<number, boolean | undefined>> {
  const signals: Record<number, boolean | undefined> = {};
  const reader = store({
    ...fence,
    self: () => Promise.resolve({ pid: process.pid, startIdentity: 'reader' }),
    inspect: () => Promise.resolve('gone'),
    reapChild: (child: ScriptRunChild, options?: ScriptRunChildReapOptions) => {
      signals[child.pid] = options?.signal;
      return Promise.resolve('unproven');
    },
  });
  await expect(
    reader.reapRuns({ projectId: 'project', worktreeId: 'task' }),
  ).resolves.toEqual({ checked: 3, failed: [] });
  return signals;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'c6485s-'));
  await leftRuns();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('a reap signals only the runs its host may end (CAN-6485)', () => {
  it('a fence without signalOnlySpawner signals its own runs and records without a spawner, as before', async () => {
    await expect(signalsFrom({ spawner: 'daemon' })).resolves.toEqual({
      101: true,
      102: true,
      103: false,
    });
  });

  it("a fence with signalOnlySpawner signals only that spawner's runs, never a record without one", async () => {
    await expect(
      signalsFrom({ spawner: 'electron', signalOnlySpawner: 'electron' }),
    ).resolves.toEqual({
      101: false,
      102: false,
      103: true,
    });
  });
});

describe('a second reaper of one run (CAN-6485)', () => {
  function noGroup(): jest.SpyInstance {
    return jest
      .spyOn(process, 'kill')
      .mockImplementation((_pid: number, signal?: string | number): true => {
        if (signal === 0)
          throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        return true;
      });
  }

  function seeing(
    identity: PlatformProcessIdentity,
  ): Parameters<typeof reapScriptRunChild>[2] {
    return {
      inspectProcess: () => Promise.resolve({ state: 'absent' }),
      identifyProcess: () => Promise.resolve(identity),
    };
  }

  it('is a no-op on a group the first reaper already ended', async () => {
    const kill = noGroup();
    await expect(
      reapScriptRunChild(
        recorded(103),
        { signal: true },
        seeing({ state: 'absent' }),
      ),
    ).resolves.toBe('gone');
    expect(kill).not.toHaveBeenCalledWith(
      expect.any(Number) as unknown,
      'SIGKILL',
    );
  });

  it('never signals another process that now holds the recorded PID', async () => {
    const kill = noGroup();
    await expect(
      reapScriptRunChild(
        recorded(103),
        { signal: true },
        seeing({
          state: 'running',
          processGroupId: 103,
          startIdentity: 'a-later-process',
          executablePath: '/bin/sleep',
        }),
      ),
    ).resolves.toBe('gone');
    expect(kill).not.toHaveBeenCalledWith(
      expect.any(Number) as unknown,
      'SIGKILL',
    );
  });
});
