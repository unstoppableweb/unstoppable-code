import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomically } from './atomic-file';
import { getInstallationGenerationFilePath } from './paths';

interface InstallationGeneration {
  version: 1;
  generation: number;
  deviceId?: string;
}
let queue: Promise<unknown> = Promise.resolve();

const MAX_INSTALLATION_GENERATION = 2147483647;
const GENERATION_EPOCH_MS = Date.UTC(2026, 0, 1);

function freshGeneration(): number {
  const seconds = Math.floor((Date.now() - GENERATION_EPOCH_MS) / 1000);
  return Math.min(MAX_INSTALLATION_GENERATION, Math.max(1, seconds));
}

async function updateGeneration(
  deviceId: string | undefined,
  bump: boolean,
  minimum = 0,
): Promise<number> {
  const file = getInstallationGenerationFilePath();
  let current: InstallationGeneration = { version: 1, generation: 0 };
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (
      typeof value !== 'object' ||
      value === null ||
      !('version' in value) ||
      value.version !== 1 ||
      !('generation' in value) ||
      typeof value.generation !== 'number' ||
      !Number.isSafeInteger(value.generation) ||
      value.generation < 0 ||
      value.generation > MAX_INSTALLATION_GENERATION
    ) {
      throw new Error('Invalid installation generation');
    }
    current = {
      version: 1,
      generation: value.generation,
      deviceId:
        'deviceId' in value && typeof value.deviceId === 'string'
          ? value.deviceId
          : undefined,
    };
  } catch (error) {
    const missing =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT';
    if (!missing) {
      if (typeof error === 'object' && error !== null && 'code' in error)
        throw error;
      current = { version: 1, generation: freshGeneration() };
    }
  }
  if (
    bump ||
    (deviceId !== undefined &&
      current.deviceId !== undefined &&
      deviceId !== current.deviceId)
  )
    current.generation += 1;
  current.generation = Math.max(current.generation, minimum);
  if (
    !Number.isSafeInteger(current.generation) ||
    current.generation > MAX_INSTALLATION_GENERATION
  )
    throw new Error('Installation generation exhausted');
  if (deviceId !== undefined) current.deviceId = deviceId;
  await mkdir(dirname(file), { recursive: true });
  await writeFileAtomically(file, JSON.stringify(current), { mode: 0o600 });
  return current.generation;
}
function enqueue(
  deviceId: string | undefined,
  bump: boolean,
  minimum = 0,
): Promise<number> {
  const result = queue.then(() => updateGeneration(deviceId, bump, minimum));
  queue = result.catch((): void => {});
  return result;
}
export function readInstallationGeneration(deviceId: string): Promise<number> {
  return enqueue(deviceId, false);
}
export function bumpInstallationGeneration(minimum = 0): Promise<number> {
  return enqueue(undefined, true, minimum);
}
