import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import {
  MEMORY_LOCAL_FORMAT_VERSION,
  MEMORY_MANIFEST_FILENAME,
  MemoryManifestFileSchema,
  type MemoryManifestFile,
} from '@canopy/protocol/memory-sync';
import { backfillMemoryScope } from './backfill';
import {
  ensureOwnerOnlyDir,
  isNodeError,
  readMemoryText,
  runWithMemoryWriteAdmission,
  sweepAbandonedMemoryWrites,
  writeMemoryFileAtomically,
  type MemoryWriteAdmission,
  assertMemoryAccessContained,
} from '@canopy/memory-store/memory-files';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const LOCAL_MEMORY_READ_ONLY_MESSAGE = `These memories were saved by a newer version of ${BRAND.displayName}. Update ${BRAND.displayName} to change them.`;

export class LocalMemoryScopeReadOnlyError extends Error {
  constructor() {
    super(LOCAL_MEMORY_READ_ONLY_MESSAGE);
    this.name = 'LocalMemoryScopeReadOnlyError';
  }
}

type ManifestState =
  | { kind: 'legacy'; raw: Record<string, unknown> }
  | { kind: 'current'; manifest: MemoryManifestFile }
  | { kind: 'newer'; raw: Record<string, unknown> };

async function readManifestState(scopeDir: string): Promise<ManifestState> {
  let raw: unknown;
  try {
    const text = await readMemoryText(
      join(scopeDir, MEMORY_MANIFEST_FILENAME),
      scopeDir,
    );
    if (text === null) return { kind: 'legacy', raw: {} };
    raw = JSON.parse(text);
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || error instanceof SyntaxError) {
      return { kind: 'legacy', raw: {} };
    }
    throw error;
  }
  if (!isRecord(raw)) return { kind: 'legacy', raw: {} };
  if (typeof raw.version === 'number' && raw.version > 2) {
    return { kind: 'newer', raw };
  }
  const parsed = MemoryManifestFileSchema.safeParse(raw);
  return parsed.success
    ? { kind: 'current', manifest: parsed.data }
    : { kind: 'legacy', raw };
}

function isWritable(state: ManifestState): boolean {
  if (state.kind === 'current') {
    return state.manifest.minWriterFormat <= MEMORY_LOCAL_FORMAT_VERSION;
  }
  const minWriterFormat = state.raw.minWriterFormat;
  if (state.kind === 'newer') {
    return (
      typeof minWriterFormat === 'number' &&
      minWriterFormat <= MEMORY_LOCAL_FORMAT_VERSION
    );
  }
  return (
    minWriterFormat === undefined ||
    (typeof minWriterFormat === 'number' &&
      minWriterFormat <= MEMORY_LOCAL_FORMAT_VERSION)
  );
}

export async function memoryScopeNeedsBackfill(
  scopeDir: string,
): Promise<boolean> {
  await assertMemoryAccessContained(scopeDir, scopeDir);
  try {
    if (!(await stat(scopeDir)).isDirectory()) return false;
  } catch {
    return false;
  }
  const state = await readManifestState(scopeDir);
  if (!isWritable(state) || state.kind === 'newer') return false;
  return state.kind === 'legacy' || state.manifest.backfilledAt === null;
}

async function writeManifest(
  scopeDir: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  await writeMemoryFileAtomically(
    scopeDir,
    join(scopeDir, MEMORY_MANIFEST_FILENAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

async function backfillAndWriteManifest(
  scopeDir: string,
  state: Exclude<ManifestState, { kind: 'newer' }>,
  phase: 'full' | 'inbox-only' = 'full',
): Promise<void> {
  const { complete } = await backfillMemoryScope(scopeDir, phase);
  const now = new Date().toISOString();
  const backfilledAt = complete ? now : null;
  const manifest: MemoryManifestFile =
    state.kind === 'current'
      ? { ...state.manifest, backfilledAt }
      : {
          ...state.raw,
          version: 2,
          incarnation: randomUUID(),
          revision: 0,
          minWriterFormat: MEMORY_LOCAL_FORMAT_VERSION,
          createdAt: now,
          backfilledAt,
          binding: null,
          migratedTo: [],
        };
  await writeManifest(scopeDir, manifest);
}

async function admitScopeWrite(scopeDir: string): Promise<ManifestState> {
  await ensureOwnerOnlyDir(scopeDir, { trustedScopeRoot: scopeDir });
  const state = await readManifestState(scopeDir);
  if (!isWritable(state)) throw new LocalMemoryScopeReadOnlyError();
  await sweepAbandonedMemoryWrites(scopeDir);
  return state;
}

export async function prepareMemoryScopeForRebuild(
  scopeDir: string,
): Promise<(hasImportLedger: boolean) => Promise<void>> {
  await admitScopeWrite(scopeDir);
  return async (hasImportLedger) => {
    const state = await readManifestState(scopeDir);
    if (!isWritable(state)) throw new LocalMemoryScopeReadOnlyError();
    if (
      state.kind === 'legacy' ||
      (state.kind === 'current' && state.manifest.backfilledAt === null)
    ) {
      await backfillAndWriteManifest(
        scopeDir,
        state,
        hasImportLedger ? 'inbox-only' : 'full',
      );
    }
    await advanceMemoryScopeRevision(scopeDir);
  };
}

export async function prepareMemoryScopeForWrite(
  scopeDir: string,
  shouldContinue?: MemoryWriteAdmission,
): Promise<void> {
  if (shouldContinue !== undefined) {
    return runWithMemoryWriteAdmission(shouldContinue, () =>
      prepareMemoryScopeForWrite(scopeDir),
    );
  }
  const state = await admitScopeWrite(scopeDir);
  if (state.kind === 'newer') return;
  if (state.kind === 'current' && state.manifest.backfilledAt !== null) return;
  await backfillAndWriteManifest(scopeDir, state);
}

export async function createReplicaManifest(
  scopeDir: string,
  binding: NonNullable<MemoryManifestFile['binding']>,
): Promise<void> {
  await ensureOwnerOnlyDir(scopeDir, { trustedScopeRoot: scopeDir });
  const state = await readManifestState(scopeDir);
  if (state.kind !== 'legacy' || Object.keys(state.raw).length > 0) return;
  const now = new Date().toISOString();
  const manifest: MemoryManifestFile = {
    version: 2,
    incarnation: randomUUID(),
    revision: 0,
    minWriterFormat: MEMORY_LOCAL_FORMAT_VERSION,
    createdAt: now,
    backfilledAt: now,
    binding,
    migratedTo: [],
  };
  await writeManifest(scopeDir, manifest);
}

export async function rebindReplicaManifest(
  scopeDir: string,
  binding: NonNullable<MemoryManifestFile['binding']>,
): Promise<void> {
  const state = await readManifestState(scopeDir);
  if (!isWritable(state) || state.kind === 'legacy') return;
  await writeManifest(
    scopeDir,
    state.kind === 'current'
      ? { ...state.manifest, binding }
      : { ...state.raw, binding },
  );
}

export async function readMemoryScopeRevision(
  scopeDir: string,
): Promise<string> {
  const state = await readManifestState(scopeDir);
  if (state.kind === 'current') {
    return `${state.manifest.incarnation}:${state.manifest.revision}`;
  }
  if (state.kind === 'newer') {
    return `${String(state.raw.incarnation)}:${String(state.raw.revision)}`;
  }
  return `legacy:${randomUUID()}`;
}

export async function advanceMemoryScopeRevision(
  scopeDir: string,
  shouldContinue?: MemoryWriteAdmission,
): Promise<void> {
  if (shouldContinue !== undefined) {
    return runWithMemoryWriteAdmission(shouldContinue, () =>
      advanceMemoryScopeRevision(scopeDir),
    );
  }
  let state = await readManifestState(scopeDir);
  if (state.kind === 'legacy') {
    await prepareMemoryScopeForWrite(scopeDir);
    state = await readManifestState(scopeDir);
  }
  if (state.kind === 'current') {
    await writeManifest(scopeDir, {
      ...state.manifest,
      revision: state.manifest.revision + 1,
    });
    return;
  }
  if (state.kind === 'newer' && typeof state.raw.revision === 'number') {
    await writeManifest(scopeDir, {
      ...state.raw,
      revision: state.raw.revision + 1,
    });
    return;
  }
  throw new LocalMemoryScopeReadOnlyError();
}
