import { promises as fsPromises } from 'node:fs';
import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  loadExecutionState,
  saveExecutionState,
  saveExecutionStateIfUnchanged,
  setExecutionHidden,
  isExecutionStateWriteRefusal,
} from '../execution-state';
import { resumePipeline, retryPipelineExecution } from '../pipeline-executor';
import {
  ExecutionControlAlreadyAppliedError,
  ExecutionRunChangedError,
} from '../run-claim';
import type { ExecutionOptions } from '../types';

async function meet(point: string, writers: number): Promise<void> {
  await writeFile(`${point}.${process.pid}`, '');
  const deadline = Date.now() + 40_000;
  const arrived = async (): Promise<number> =>
    (await readdir(dirname(point))).filter((name) =>
      name.startsWith(`${basename(point)}.`),
    ).length;
  while ((await arrived()) < writers) {
    if (Date.now() > deadline) throw new Error(`Nobody else at ${point}`);
    await delay(10);
  }
}

const runtimeIn = (dir: string): ExecutionOptions['runtime'] => ({
  isModelBlockedByOrgPolicy: () => Promise.resolve(false),
  isOrgModelPolicyActive: () => Promise.resolve(false),
  executionsDir: dir,
  tempRootDir: join(dir, 'tmp'),
  bundledActionsDir: dir,
  getProjectActionsDir: (repoPath) => repoPath,
  getProjectPipelinesDir: (repoPath) => repoPath,
});

async function claim(
  control: string,
  dir: string,
  {
    id,
    claimRevision,
    receipt,
  }: { id: string; claimRevision?: string; receipt?: string },
): Promise<string> {
  const run = control === 'resume' ? resumePipeline : retryPipelineExecution;
  try {
    const handle = await run(id, {
      cwd: dir,
      claimRevision,
      portalCommandId: receipt ?? `local:${process.pid}`,
      runtime: runtimeIn(dir),
    });
    return (await handle.waitForCompletion()).status;
  } catch (error) {
    if (error instanceof ExecutionRunChangedError) return 'changed';
    if (error instanceof ExecutionControlAlreadyAppliedError) return 'applied';
    throw error;
  }
}

async function main(): Promise<void> {
  const [role, dir, fixturePath, writersText] = process.argv.slice(2);
  const writers = Number(writersText);
  const parsed: unknown = JSON.parse(await readFile(fixturePath, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('id' in parsed) ||
    typeof parsed.id !== 'string'
  ) {
    throw new Error('Expected an execution fixture');
  }
  await meet(`${fixturePath}.begin`, writers);
  if (role.startsWith('claim-')) {
    const { id, ...given } = parsed;
    process.stdout.write(
      await claim(role.slice('claim-'.length), dir, { id, ...given }),
    );
    return;
  }
  const state = await loadExecutionState(parsed.id, dir);
  if (!state) throw new Error('Expected the installed execution fixture');
  if (role === 'first') {
    let attempted = false;
    Object.defineProperty(fsPromises, 'link', {
      value: (): Promise<never> => {
        attempted = true;
        return Promise.reject(
          Object.assign(new Error('No hard links'), { code: 'ENOTSUP' }),
        );
      },
    });
    syncBuiltinESMExports();
    const won = await saveExecutionStateIfUnchanged(
      { ...state, id: 'competing', env: { WRITER: String(process.pid) } },
      dir,
      null,
    );
    if (won && !attempted) throw new Error('Expected a try with a hard link');
    process.stdout.write(won ? 'won' : 'lost');
    return;
  }
  if (role === 'show') {
    await setExecutionHidden(state.id, false, dir, async (next) =>
      appendFile(`${fixturePath}.receipts`, `${next.hidden ?? false}\n`),
    );
    return;
  }
  Object.assign(state, parsed);
  state.status = 'running';
  state.owner_pid = process.pid;
  delete state.owner_start_identity;
  if (role === 'resumer') {
    try {
      await saveExecutionState(state, dir);
      process.stdout.write('admitted\n');
    } catch (error) {
      if (!isExecutionStateWriteRefusal(error)) throw error;
      process.stdout.write(`refused:${error.reason}\n`);
    }
    await meet(`${fixturePath}.tried`, writers);
    return;
  }
  const results: {
    saveSucceeded: number;
    hideSucceeded: number;
    refusals: Record<string, number>;
  } = {
    saveSucceeded: 0,
    hideSucceeded: 0,
    refusals: {},
  };
  for (let index = 0; index < 50; index += 1) {
    state.env = {
      ...state.env,
      TEST_SEQUENCE: role === 'owner' ? String(index) : 'intruder',
    };
    if (role === 'owner') {
      await saveExecutionState(structuredClone(state), dir);
      continue;
    }
    for (const kind of ['save', 'hide']) {
      try {
        if (kind === 'save') {
          await saveExecutionState(structuredClone(state), dir);
          results.saveSucceeded += 1;
        } else {
          await setExecutionHidden(state.id, true, dir);
          results.hideSucceeded += 1;
        }
      } catch (error) {
        if (!isExecutionStateWriteRefusal(error)) throw error;
        results.refusals[error.reason] =
          (results.refusals[error.reason] ?? 0) + 1;
      }
    }
  }
  if (role === 'owner') {
    process.stdout.write('writes-complete\n');
    await new Promise<void>((resolve) => {
      process.stdin.once('end', resolve);
      process.stdin.resume();
    });
  } else {
    process.stdout.write(`${JSON.stringify(results)}\n`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.stack : String(error)}\n`,
  );
  process.exitCode = 1;
});
