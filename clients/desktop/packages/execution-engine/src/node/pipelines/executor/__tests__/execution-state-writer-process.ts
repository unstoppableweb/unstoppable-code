import { promises as fsPromises } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  access,
  appendFile,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  loadExecutionState,
  saveExecutionState,
  saveExecutionStateIfUnchanged,
  setExecutionHidden,
  isExecutionStateWriteRefusal,
} from '../execution-state';
import {
  executePipeline,
  resumePipeline,
  retryMatrixJobExecution,
  retryPipelineExecution,
} from '../pipeline-executor';
import {
  ExecutionControlAlreadyAppliedError,
  ExecutionRunChangedError,
} from '../run-claim';
import type { ExecutionHandle, ExecutionOptions } from '../types';

async function execute(executionsDir: string): Promise<void> {
  const handle = await executePipeline(
    {
      name: 'Another process',
      on: 'dispatch',
      jobs: { run: { steps: [{ id: 'wait', run: 'sleep 60' }] } },
    },
    {
      cwd: executionsDir,
      pipelineId: 'another-process',
      scope: 'directory',
      target: { scope: 'directory', path: executionsDir },
      runtime: {
        isModelBlockedByOrgPolicy: () => Promise.resolve(false),
        isOrgModelPolicyActive: () => Promise.resolve(false),
        executionsDir,
        tempRootDir: join(executionsDir, '.tmp'),
        bundledActionsDir: executionsDir,
        getProjectActionsDir: (repoPath) => repoPath,
        getProjectPipelinesDir: (repoPath) => repoPath,
      },
    },
  );
  process.stdout.write(`${handle.id}\n`);
  await handle.waitForCompletion();
}

async function waitUntil(time: number): Promise<void> {
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, time - Date.now())),
  );
}

async function waitForFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await access(filePath);
      return;
    } catch {
      if (Date.now() > deadline)
        throw new Error(`Timed out waiting for ${filePath}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

async function claim(
  control: string,
  dir: string,
  fixturePath: string,
  startAt: number,
): Promise<void> {
  const fixture: unknown = JSON.parse(await readFile(fixturePath, 'utf8'));
  if (
    typeof fixture !== 'object' ||
    fixture === null ||
    !('id' in fixture) ||
    typeof fixture.id !== 'string' ||
    !('revision' in fixture) ||
    typeof fixture.revision !== 'string'
  )
    throw new Error('Expected a claim fixture');
  const { id, revision } = fixture;
  const receipt = 'receipt' in fixture ? fixture.receipt : undefined;
  const options: Omit<ExecutionOptions, 'pipelineId'> = {
    cwd: dir,
    claimRevision: revision,
    portalCommandId:
      typeof receipt === 'string' ? receipt : `local:${process.pid}`,
    runtime: {
      isModelBlockedByOrgPolicy: () => Promise.resolve(false),
      isOrgModelPolicyActive: () => Promise.resolve(false),
      executionsDir: dir,
      tempRootDir: join(dir, 'tmp'),
      bundledActionsDir: dir,
      getProjectActionsDir: (repoPath: string) => repoPath,
      getProjectPipelinesDir: (repoPath: string) => repoPath,
    },
  };
  const begin = (): Promise<ExecutionHandle> => {
    if (control === 'resume') return resumePipeline(id, options);
    if (control === 'retry') return retryPipelineExecution(id, options);
    return retryMatrixJobExecution(
      { executionId: id, jobId: 'main', mode: 'failed' },
      options,
    );
  };
  await waitUntil(startAt);
  try {
    const handle = await begin();
    const ended = await handle.waitForCompletion();
    process.stdout.write(`${ended.status}\n`);
  } catch (error) {
    if (error instanceof ExecutionRunChangedError)
      process.stdout.write('changed\n');
    else if (error instanceof ExecutionControlAlreadyAppliedError)
      process.stdout.write('applied\n');
    else throw error;
  }
}

async function main(): Promise<void> {
  const [role, dir, fixturePath, countText, startText, releaseText] =
    process.argv.slice(2);
  if (role === 'execute') return execute(dir);
  if (role.startsWith('claim-'))
    return claim(
      role.slice('claim-'.length),
      dir,
      fixturePath,
      Number(startText),
    );
  await waitUntil(Number(startText));
  const parsed: unknown = JSON.parse(await readFile(fixturePath, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('id' in parsed) ||
    typeof parsed.id !== 'string'
  ) {
    throw new Error('Expected an execution fixture');
  }
  const state = await loadExecutionState(parsed.id, dir);
  if (!state) throw new Error('Expected the installed execution fixture');
  if (role === 'first-a' || role === 'first-b') {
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
    await writeFile(`${fixturePath}.${role}`, '');
    await waitForFile(
      `${fixturePath}.${role === 'first-a' ? 'first-b' : 'first-a'}`,
    );
    const installed = await saveExecutionStateIfUnchanged(
      { ...state, id: 'competing', status: 'success', env: { WRITER: role } },
      dir,
      null,
    );
    if (installed && !attempted)
      throw new Error('Expected a first install without hard links');
    process.stdout.write(installed ? 'won' : 'lost');
    return;
  }
  Object.assign(state, parsed);
  state.status = 'running';
  state.owner_pid = process.pid;
  delete state.owner_start_identity;
  if (role === 'main-visibility' || role === 'daemon-visibility') {
    const log = `${fixturePath}.visibility.log`;
    const mainOwned = `${fixturePath}.main-owned`;
    const daemonRefused = `${fixturePath}.daemon-refused`;
    const isMain = role === 'main-visibility';
    const record = async (next: { status: string }): Promise<void> => {
      await appendFile(
        log,
        `${JSON.stringify({ writer: isMain ? 'main' : 'daemon', status: next.status, hidden: isMain })}\n`,
      );
    };
    const count = Number(countText);
    if (isMain) {
      await saveExecutionState(state, dir);
      await writeFile(mainOwned, '');
      await setExecutionHidden(state.id, true, dir, record);
      await waitForFile(daemonRefused);
      for (let index = 1; index < count; index += 1)
        await setExecutionHidden(state.id, true, dir, record);
      const settled = await loadExecutionState(state.id, dir);
      if (!settled) throw new Error('Expected the running execution');
      settled.status = 'success';
      settled.env = { ...settled.env, TEST_SEQUENCE: 'settled' };
      await saveExecutionState(settled, dir);
      process.stdout.write('settled\n');
      for (let index = 0; index < count; index += 1)
        await setExecutionHidden(state.id, true, dir, record);
      return;
    }
    await waitForFile(mainOwned);
    const refusals: Record<string, number> = {};
    let applied = 0;
    const deadline = Date.now() + 30_000;
    while (applied < count && Date.now() < deadline) {
      try {
        await setExecutionHidden(state.id, false, dir, record);
        applied += 1;
      } catch (error) {
        if (!isExecutionStateWriteRefusal(error)) throw error;
        refusals[error.reason] = (refusals[error.reason] ?? 0) + 1;
        await writeFile(daemonRefused, '');
      }
    }
    process.stdout.write(`${JSON.stringify({ applied, refusals })}\n`);
    return;
  }
  if (role === 'resumer') {
    try {
      await saveExecutionState(state, dir);
      process.stdout.write('admitted\n');
    } catch (error) {
      if (!isExecutionStateWriteRefusal(error)) throw error;
      process.stdout.write(`refused:${error.reason}\n`);
    }
    await writeFile(join(dir, `${releaseText}.${process.pid}`), '');
    const deadline = Date.now() + 40_000;
    while (
      (await readdir(dir)).filter((name) => name.startsWith(`${releaseText}.`))
        .length < 2
    ) {
      if (Date.now() > deadline) throw new Error('The other never tried.');
      await waitUntil(Date.now() + 20);
    }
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
  for (let index = 0; index < Number(countText); index += 1) {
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
