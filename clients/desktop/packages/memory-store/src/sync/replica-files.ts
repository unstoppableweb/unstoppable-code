import { createHash } from 'node:crypto';
import {
  MemoryReplicaAccountFileSchema,
  MemorySyncOutboxFileSchema,
  MemorySyncStateFileSchema,
  type MemorySyncOutboxFile,
  type MemorySyncStateFile,
} from '@canopy/protocol/memory-sync';
import type { z } from 'zod';
import { rebindReplicaManifest } from '../scope-manifest';
import {
  readMemoryText,
  writeMemoryFileAtomically,
  writeMemoryFileDurably,
} from '@canopy/memory-store/memory-files';
import {
  memoryReplicaAccountFile,
  memorySyncOutboxFile,
  memorySyncStateFile,
} from './replica-layout';

export type MemoryReplicaAccountFile = z.output<
  typeof MemoryReplicaAccountFileSchema
>;
export type MemoryReplicaBinding = MemorySyncStateFile['binding'];

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function readJson(scopeDir: string, path: string): Promise<unknown> {
  try {
    const text = await readMemoryText(path, scopeDir);
    return text === null ? undefined : JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function readMemorySyncState(
  scopeDir: string,
): Promise<MemorySyncStateFile | null | undefined> {
  const raw = await readJson(scopeDir, memorySyncStateFile(scopeDir));
  if (raw === undefined) return undefined;
  const parsed = MemorySyncStateFileSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function writeMemorySyncState(
  scopeDir: string,
  state: MemorySyncStateFile,
): Promise<void> {
  await writeMemoryFileAtomically(
    scopeDir,
    memorySyncStateFile(scopeDir),
    serialize(MemorySyncStateFileSchema.parse(state)),
  );
}

export async function recordMemorySyncConflict(
  scopeDir: string,
  conflict: MemorySyncStateFile['conflicts'][number],
): Promise<void> {
  const state = await readMemorySyncState(scopeDir);
  if (state === undefined || state === null) {
    throw new Error('The memory replica has no readable sync state');
  }
  await writeMemoryFileDurably(
    scopeDir,
    memorySyncStateFile(scopeDir),
    serialize(
      MemorySyncStateFileSchema.parse({
        ...state,
        conflicts: [...state.conflicts, conflict],
      }),
    ),
    { replace: true },
  );
}

export function initialMemorySyncState(
  binding: MemoryReplicaBinding,
  deviceId: string,
): MemorySyncStateFile {
  return {
    version: 1,
    binding,
    deviceId,
    mode: 'syncing',
    cursor: null,
    baseRevision: 0,
    baseDocuments: {},
    localOnlyNoteIds: [],
    pendingCommit: null,
    conflicts: [],
    firstEnable: null,
    lastPulledAt: null,
    lastPushedAt: null,
    lastError: null,
  };
}

export async function readMemorySyncOutbox(
  scopeDir: string,
  binding: MemoryReplicaBinding,
): Promise<MemorySyncOutboxFile | null> {
  const raw = await readJson(scopeDir, memorySyncOutboxFile(scopeDir));
  if (raw === undefined) return { version: 1, binding, ops: [], usage: {} };
  const parsed = MemorySyncOutboxFileSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function writeMemorySyncOutbox(
  scopeDir: string,
  outbox: MemorySyncOutboxFile,
): Promise<void> {
  await writeMemoryFileAtomically(
    scopeDir,
    memorySyncOutboxFile(scopeDir),
    serialize(MemorySyncOutboxFileSchema.parse(outbox)),
  );
}

export async function readMemoryReplicaAccount(
  accountDir: string,
): Promise<MemoryReplicaAccountFile | null | undefined> {
  const raw = await readJson(accountDir, memoryReplicaAccountFile(accountDir));
  if (raw === undefined) return undefined;
  const parsed = MemoryReplicaAccountFileSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function writeMemoryReplicaAccount(
  accountDir: string,
  account: MemoryReplicaAccountFile,
): Promise<void> {
  await writeMemoryFileAtomically(
    accountDir,
    memoryReplicaAccountFile(accountDir),
    serialize(MemoryReplicaAccountFileSchema.parse(account)),
  );
}

export async function rebindMemoryReplicaFiles(
  scopeDir: string,
  binding: MemoryReplicaBinding,
): Promise<void> {
  const state = await readMemorySyncState(scopeDir);
  if (state === undefined || state === null) {
    throw new Error('The memory replica has no readable sync state');
  }
  await rebindReplicaManifest(scopeDir, binding);
  const raw = await readJson(scopeDir, memorySyncOutboxFile(scopeDir));
  if (raw !== undefined) {
    const outbox = MemorySyncOutboxFileSchema.safeParse(raw);
    if (outbox.success) {
      await writeMemorySyncOutbox(scopeDir, { ...outbox.data, binding });
    }
  }
  await writeMemorySyncState(scopeDir, { ...state, binding });
}
