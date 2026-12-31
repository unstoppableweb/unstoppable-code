import * as fs from 'node:fs/promises';
import { writeFileAtomically } from '../../lib/atomic-file';
import {
  ExecutionStateWriteRefusedError,
  executionStoreEntries,
  installRestoredExecutionState,
  isExecutionStateWriteRefusal,
  type RestoredExecutionStateInstall,
} from './execution-state';
import { pipelineOwnerFence } from './owner-fence';

function fileErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error))
    return undefined;
  const { code } = error;
  return typeof code === 'string' ? code : undefined;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (error) {
    if (fileErrorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function copyTree(from: string, to: string): Promise<void> {
  if (!(await exists(from))) return;
  await fs.cp(from, to, {
    recursive: true,
    force: true,
    errorOnExist: false,
    verbatimSymlinks: true,
  });
}

export async function exportExecutionHandoff(
  executionsDir: string,
  executionId: string,
  destination: string,
): Promise<void> {
  const from = executionStoreEntries(executionId, executionsDir);
  const to = executionStoreEntries(executionId, destination);
  const state = await fs.readFile(from.state, 'utf8');
  await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  await fs.rm(to.directory, { recursive: true, force: true });
  await fs.rm(to.cancellation, { force: true });
  await writeFileAtomically(to.state, state, {
    encoding: 'utf8',
    durable: true,
  });
  if (await exists(from.cancellation))
    await fs.copyFile(from.cancellation, to.cancellation);
  await copyTree(from.directory, to.directory);
}

export async function restoreExecutionHandoff(
  source: string,
  executionsDir: string,
  executionId: string,
  options: { readonly leaseHeld?: () => boolean } = {},
): Promise<RestoredExecutionStateInstall> {
  const fenced = (): boolean =>
    pipelineOwnerFence().fenced.aborted || options.leaseHeld?.() === false;
  if (fenced())
    throw new ExecutionStateWriteRefusedError(executionId, 'owner_fenced');
  const from = executionStoreEntries(executionId, source);
  const to = executionStoreEntries(executionId, executionsDir);
  const document: unknown = JSON.parse(await fs.readFile(from.state, 'utf8'));
  if (!document || typeof document !== 'object' || Array.isArray(document))
    throw new Error(`The handoff of execution "${executionId}" has no state.`);
  const record: Readonly<Record<string, unknown>> = { ...document };
  const copied: string[] = [];
  return installRestoredExecutionState(executionId, executionsDir, record, {
    prepare: async () => {
      if (!(await exists(to.directory))) copied.push(to.directory);
      await copyTree(from.directory, to.directory);
      if (await exists(from.cancellation)) {
        if (!(await exists(to.cancellation))) copied.push(to.cancellation);
        await fs.copyFile(from.cancellation, to.cancellation);
      }
      if (fenced())
        throw new ExecutionStateWriteRefusedError(executionId, 'owner_fenced');
    },
    ...(options.leaseHeld && { leaseHeld: options.leaseHeld }),
    rollback: async (error) => {
      if (!isExecutionStateWriteRefusal(error, 'owner_fenced')) return;
      await Promise.all(
        copied.map((target) => fs.rm(target, { recursive: true, force: true })),
      );
    },
  });
}
