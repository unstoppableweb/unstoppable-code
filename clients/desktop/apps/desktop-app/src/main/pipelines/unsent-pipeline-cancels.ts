import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import { validateId } from '@canopy/execution-engine/node/lib/validation';
import { getDataDir } from '../lib/paths';
import { isErrnoException } from '../lib/type-guards';

function unsentDir(): string {
  return path.join(getDataDir(), 'pipeline-unsent-cancels');
}

function fileOf(executionId: string): string {
  validateId(executionId, 'executionId');
  return path.join(unsentDir(), executionId);
}

export async function saveUnsentPipelineCancel(
  executionId: string,
): Promise<void> {
  const file = fileOf(executionId);
  await fs.mkdir(unsentDir(), { recursive: true });
  await writeFileAtomically(file, 'cancel', {
    encoding: 'utf8',
    durable: true,
  });
}

export async function removeUnsentPipelineCancel(
  executionId: string,
): Promise<void> {
  await fs.rm(fileOf(executionId), { force: true });
}

export async function listUnsentPipelineCancels(): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(unsentDir());
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter((name) => {
    try {
      validateId(name, 'executionId');
      return true;
    } catch {
      return false;
    }
  });
}
