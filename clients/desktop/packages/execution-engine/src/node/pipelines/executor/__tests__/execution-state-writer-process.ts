import { access, appendFile, readFile, writeFile } from 'node:fs/promises';
import {
  loadExecutionState,
  saveExecutionState,
  setExecutionHidden,
  isExecutionStateWriteRefusal,
} from '../execution-state';

async function waitUntil(time: number): Promise<void> {
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, time - Date.now())),
  );
}

/** Waits for a barrier file another writer process creates. */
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

async function main(): Promise<void> {
  const [role, dir, fixturePath, countText, startText, releaseText] =
    process.argv.slice(2);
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
  Object.assign(state, parsed);
  state.status = 'running';
  state.owner_pid = process.pid;
  delete state.owner_start_identity;
  if (role === 'main-visibility' || role === 'daemon-visibility') {
    // CAN-9910 #12836: main takes the run, hides it, waits until the daemon
    // has been refused by the owner fence, settles the run and keeps hiding
    // while the daemon unhides it. Barrier files order those phases, not
    // wall-clock time. Each applied write appends to a log from inside the
    // store's cross-process lock (where the daemon commits its visibility
    // receipt), so the log is the lock order.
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
      // Main starts the run: it records this process as the live owner.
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
    await waitUntil(Number(releaseText));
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
