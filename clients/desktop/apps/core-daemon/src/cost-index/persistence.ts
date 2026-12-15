import {
  mkdir,
  readFile,
  readdir,
  rm,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  damagedCopiesOf,
  pruneDamagedCopies,
} from '@canopy/execution-engine/node/lib/damaged-copies';
import { writeFileAtomically } from '@canopy/execution-engine/node/lib/atomic-file';
import type {
  CostChatFile,
  CostIndexCheckpoint,
  CostSummaryFile,
  CostUnattachedFile,
} from '@canopy/desktop-shared/lib/cost-read/types';
import {
  isCostChatFile,
  isCostSummaryFile,
  isCostUnattachedFile,
  migrateCheckpoint,
} from '@canopy/desktop-shared/lib/cost-read/persisted-validators';
import type { NewerCheckpointState } from '@canopy/desktop-shared/lib/cost-read/persisted-validators';
export { isCostUnattachedFile } from '@canopy/desktop-shared/lib/cost-read/persisted-validators';

export interface PersistedRead<T> {
  readonly value: T | null;
  readonly corrupt: boolean;
}

let temporaryFileSequence = 0;
let corruptFileSequence = 0;

export async function readJsonFile<T>(
  filePath: string,
  validate: (value: unknown) => value is T,
): Promise<PersistedRead<T>> {
  let source: string;
  try {
    source = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) return { value: null, corrupt: false };
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    await preserveCorruptFile(filePath);
    return { value: null, corrupt: true };
  }
  if (!validate(value)) {
    await preserveCorruptFile(filePath);
    return { value: null, corrupt: true };
  }
  return { value, corrupt: false };
}

export interface CheckpointRead extends PersistedRead<CostIndexCheckpoint> {
  /** Set when a later release wrote the file; its original is kept aside. */
  readonly newer?: {
    readonly version: number;
    readonly preserved: NewerCheckpointState;
  };
}

/**
 * A checkpoint from an earlier file version is upgraded in memory; the next
 * end-of-pass write stores it. One from a later version is not corrupt: its
 * bytes are kept aside once as `<name>.v<version>-<ms>` before this release
 * replaces it.
 */
export async function readCheckpointFile(
  filePath: string,
): Promise<CheckpointRead> {
  let source: Buffer;
  try {
    source = await readFile(filePath);
  } catch (error) {
    if (isMissingFile(error)) return { value: null, corrupt: false };
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(source.toString('utf8'));
  } catch {
    await preserveCorruptFile(filePath);
    return { value: null, corrupt: true };
  }
  const migration = migrateCheckpoint(raw);
  switch (migration.kind) {
    case 'current':
    case 'migrated':
      return { value: migration.value, corrupt: false };
    case 'newer':
      await preserveFileOnce(filePath, `.v${migration.version}-`, source);
      return {
        value: null,
        corrupt: false,
        newer: { version: migration.version, preserved: migration.preserved },
      };
    case 'corrupt':
      await preserveCorruptFile(filePath);
      return { value: null, corrupt: true };
  }
}

export async function readSummaryFile(
  directory: string,
): Promise<PersistedRead<CostSummaryFile>> {
  return readJsonFile(path.join(directory, 'summary.json'), isCostSummaryFile);
}

export async function readChatFile(
  directory: string,
  chatId: string,
): Promise<PersistedRead<CostChatFile>> {
  const result = await readJsonFile(
    chatFilePath(directory, chatId),
    isCostChatFile,
  );
  if (result.value !== null && result.value.chatId !== chatId) {
    await preserveCorruptFile(chatFilePath(directory, chatId));
    return { value: null, corrupt: true };
  }
  return result;
}

export async function readScopeFiles(directory: string): Promise<{
  readonly summary: PersistedRead<CostSummaryFile>;
  readonly chats: readonly CostChatFile[];
  readonly unattached: PersistedRead<CostUnattachedFile>;
  readonly corrupt: boolean;
}> {
  const summary = await readSummaryFile(directory);
  const unattached = await readJsonFile(
    path.join(directory, 'unattached.json'),
    isCostUnattachedFile,
  );
  let corrupt = summary.corrupt || unattached.corrupt;
  let filenames: string[] = [];
  try {
    filenames = await readdir(path.join(directory, 'chats'));
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  const chats: CostChatFile[] = [];
  for (const filename of filenames.sort()) {
    if (!filename.endsWith('.json')) continue;
    const filePath = path.join(directory, 'chats', filename);
    const result = await readJsonFile(filePath, isCostChatFile);
    if (result.corrupt) corrupt = true;
    if (result.value !== null) chats.push(result.value);
  }
  return { summary, chats, unattached, corrupt };
}

export async function writeChatFile(
  directory: string,
  value: CostChatFile,
): Promise<void> {
  await writeJsonAtomically(chatFilePath(directory, value.chatId), value);
}

export async function writeUnattachedFile(
  directory: string,
  value: CostUnattachedFile,
): Promise<void> {
  await writeJsonAtomically(path.join(directory, 'unattached.json'), value);
}

export async function writeSummaryFile(
  directory: string,
  value: CostSummaryFile,
): Promise<void> {
  await writeJsonAtomically(path.join(directory, 'summary.json'), value);
}

/** The cursors say which audit lines are already in the scope files. */
export async function writeCheckpointFile(
  filePath: string,
  value: CostIndexCheckpoint,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFileAtomically(filePath, `${JSON.stringify(value)}\n`, {
    encoding: 'utf8',
    durable: true,
  });
}

export async function writeJsonAtomically(
  filePath: string,
  value: unknown,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp-${process.pid}-${++temporaryFileSequence}`;
  const contents = `${JSON.stringify(value)}\n`;
  try {
    await writeFile(temporaryPath, contents, 'utf8');
    await rename(temporaryPath, filePath);
  } catch (error) {
    try {
      await unlink(temporaryPath);
    } catch {
      // Preserve the original write error; an absent temporary file is normal.
    }
    throw error;
  }
}

export async function moveDirectoryAside(directory: string): Promise<boolean> {
  try {
    // Incarnation-mismatched state is identity-bound private data, not a
    // recoverable corrupt copy. Never leave it in a sibling of the cost root.
    await rm(directory, { recursive: true, force: false });
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function chatFilePath(directory: string, chatId: string): string {
  const encodedId = Buffer.from(chatId, 'utf8').toString('base64url');
  return path.join(directory, 'chats', `${encodedId}.json`);
}

async function preserveCorruptFile(filePath: string): Promise<void> {
  let contents: Buffer;
  try {
    contents = await readFile(filePath);
  } catch (error) {
    if (isMissingFile(error)) return;
    throw error;
  }
  await preserveFileOnce(filePath, '.corrupt-', contents);
}

const preservationsInFlight = new Map<string, Promise<void>>();

/**
 * Keep `contents` beside `filePath` as `<name><marker><suffix>`, unless a copy
 * with the same marker and bytes is already there. A file read again and
 * again (a retained summary is never rebuilt) is kept once, and only the
 * newest five copies per marker are kept.
 */
async function preserveFileOnce(
  filePath: string,
  marker: string,
  contents: Buffer,
): Promise<void> {
  const key = `${filePath}\0${marker}`;
  for (;;) {
    const inFlight = preservationsInFlight.get(key);
    if (inFlight === undefined) break;
    await inFlight.catch(() => undefined);
  }
  const task = (async (): Promise<void> => {
    if (await hasPreservedCopy(filePath, marker, contents)) return;
    const corrupt = marker === '.corrupt-';
    const suffix = corrupt
      ? `${Date.now()}-${++corruptFileSequence}`
      : `${Date.now()}`;
    await writeFile(`${filePath}${marker}${suffix}`, contents, { flag: 'wx' });
    await pruneDamagedCopies(
      damagedCopiesOf(filePath, marker, { uniqueTail: corrupt }),
    );
  })();
  preservationsInFlight.set(key, task);
  try {
    await task;
  } finally {
    if (preservationsInFlight.get(key) === task)
      preservationsInFlight.delete(key);
  }
}

async function hasPreservedCopy(
  filePath: string,
  marker: string,
  contents: Buffer,
): Promise<boolean> {
  const directory = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}${marker}`;
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    try {
      if (contents.equals(await readFile(path.join(directory, name))))
        return true;
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }
  return false;
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}
