// Authenticated verification sidecar for pipeline definition replay receipts
// (workflow assistant history plan, phase 01h2). Sealed under the workflow
// metadata DEK so older builds rewriting `pipeline-definition-replays.json`
// cannot strip checksums or promotion pins, and plaintext edits cannot forge
// them.

import { access, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  PipelineDefinitionReplayKeyRef,
  PipelineDefinitionReplaySidecar,
  PipelineDefinitionReplaySidecarEntry,
  PipelineDefinitionReplaySidecarSnapshot,
  PipelineDefinitionReplaySidecarState,
  PipelineDefinitionWriteOperation,
} from '@canopy/core-runtime/node/pipeline';
import { writeStoreFileDurably } from '../lib/durable-store-write';
import { isErrnoException, isRecord } from '../lib/type-guards';
import {
  getWorkflowSealedStorage,
  type WorkflowSealedStorage,
} from '../pipeline-editor/workflow-sealed-storage';

export const PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME =
  'pipeline-definition-replay-sidecar-v1.cwfenc';

const SIDECAR_VERSION = 1;
const SIDECAR_AAD = Object.freeze({
  purpose: 'pipeline-definition-replay-sidecar',
  fileName: PIPELINE_DEFINITION_REPLAY_SIDECAR_FILENAME,
});
const DIGEST = /^[a-f0-9]{64}$/;

export class PipelineReplaySidecarInvalidError extends Error {
  override readonly name = 'PipelineReplaySidecarInvalidError';
  constructor(message = 'Pipeline definition replay sidecar is invalid.') {
    super(message);
  }
}

function parseOperation(value: unknown): PipelineDefinitionWriteOperation {
  switch (value) {
    case 'core.pipeline.definition.upsert':
    case 'core.pipeline.definition.delete':
    case 'core.pipeline.definition.duplicate':
    case 'core.pipeline.definition.setEnabled':
    case 'core.pipeline.definition.import':
    case 'core.pipeline.definition.remote.set':
    case 'core.pipeline.definition.remote.clear':
      return value;
    default:
      throw new PipelineReplaySidecarInvalidError();
  }
}

function parseDigest(value: unknown): string {
  if (typeof value !== 'string' || !DIGEST.test(value))
    throw new PipelineReplaySidecarInvalidError();
  return value;
}

function parseId(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512)
    throw new PipelineReplaySidecarInvalidError();
  return value;
}

function parseReceiptKind(value: unknown): 'definition' | 'enablement' {
  if (value !== 'definition' && value !== 'enablement')
    throw new PipelineReplaySidecarInvalidError();
  return value;
}

function parseRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new PipelineReplaySidecarInvalidError();
  return value;
}

function parseOptionalRemoteVersion(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 256)
    throw new PipelineReplaySidecarInvalidError();
  return value;
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new PipelineReplaySidecarInvalidError();
  return value;
}

function parseCommitToken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128)
    throw new PipelineReplaySidecarInvalidError();
  return value;
}

function parseEntries(value: unknown): PipelineDefinitionReplaySidecarEntry[] {
  if (!Array.isArray(value)) throw new PipelineReplaySidecarInvalidError();
  const seen = new Set<string>();
  const entries: PipelineDefinitionReplaySidecarEntry[] = [];
  for (const item of value) {
    if (!isRecord(item)) throw new PipelineReplaySidecarInvalidError();
    const operation = parseOperation(item.operation);
    const key = parseDigest(item.key);
    const dedupKey = `${operation}\0${key}`;
    if (seen.has(dedupKey)) throw new PipelineReplaySidecarInvalidError();
    seen.add(dedupKey);
    const receiptKind = parseReceiptKind(item.receiptKind);
    const enabled = parseOptionalBoolean(item.enabled);
    if (receiptKind === 'enablement' && enabled === undefined)
      throw new PipelineReplaySidecarInvalidError();
    const sourceDefinitionId =
      item.sourceDefinitionId === undefined
        ? undefined
        : parseId(item.sourceDefinitionId);
    const remoteVersion = parseOptionalRemoteVersion(item.remoteVersion);
    const pinnedUntilPromoted = parseOptionalBoolean(item.pinnedUntilPromoted);
    entries.push({
      operation,
      key,
      fingerprint: parseDigest(item.fingerprint),
      receiptKind,
      definitionId: parseId(item.definitionId),
      revision: parseRevision(item.revision),
      checksum: parseId(item.checksum),
      ...(enabled === undefined ? {} : { enabled }),
      ...(sourceDefinitionId === undefined ? {} : { sourceDefinitionId }),
      ...(remoteVersion === undefined ? {} : { remoteVersion }),
      ...(pinnedUntilPromoted === true ? { pinnedUntilPromoted: true } : {}),
    });
  }
  return entries;
}

function parseOptionalKeyRefs(
  value: unknown,
): PipelineDefinitionReplayKeyRef[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new PipelineReplaySidecarInvalidError();
  return value.map((item: unknown): PipelineDefinitionReplayKeyRef => {
    if (!isRecord(item)) throw new PipelineReplaySidecarInvalidError();
    return {
      operation: parseOperation(item.operation),
      key: parseDigest(item.key),
    };
  });
}

function parseSnapshot(
  value: unknown,
  requireCommitToken: boolean,
): PipelineDefinitionReplaySidecarSnapshot {
  if (!isRecord(value)) throw new PipelineReplaySidecarInvalidError();
  const commitToken =
    value.commitToken === undefined
      ? requireCommitToken
        ? parseCommitToken(value.commitToken)
        : undefined
      : parseCommitToken(value.commitToken);
  const previouslyExpired = parseOptionalKeyRefs(value.previouslyExpired);
  const previouslyPresent = parseOptionalKeyRefs(value.previouslyPresent);
  const previouslySameIdentity = parseOptionalKeyRefs(
    value.previouslySameIdentity,
  );
  return {
    ...(commitToken === undefined ? {} : { commitToken }),
    entries: parseEntries(value.entries),
    ...(previouslyExpired === undefined ? {} : { previouslyExpired }),
    ...(previouslyPresent === undefined ? {} : { previouslyPresent }),
    ...(previouslySameIdentity === undefined ? {} : { previouslySameIdentity }),
  };
}

function parseSidecarState(text: string): PipelineDefinitionReplaySidecarState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PipelineReplaySidecarInvalidError();
  }
  if (!isRecord(parsed) || parsed.version !== SIDECAR_VERSION)
    throw new PipelineReplaySidecarInvalidError();
  if (parsed.committed !== undefined) {
    const committed = parseSnapshot(parsed.committed, false);
    const pending =
      parsed.pending === undefined
        ? undefined
        : parseSnapshot(parsed.pending, true);
    return {
      committed,
      ...(pending === undefined ? {} : { pending }),
    };
  }
  if (Array.isArray(parsed.entries) && parsed.pending === undefined) {
    return {
      committed: {
        entries: parseEntries(parsed.entries),
      },
    };
  }
  throw new PipelineReplaySidecarInvalidError();
}

export interface CreatePipelineDefinitionReplaySidecarOptions {
  readonly filePath: () => string;
  readonly sealedStorage?: () => WorkflowSealedStorage;
  readonly writeFile?: (targetPath: string, data: Uint8Array) => Promise<void>;
}

/**
 * Persists authenticated replay verification metadata in an AES-256-GCM
 * envelope (`pipeline-definition-replay-sidecar-v1.cwfenc`) under the
 * workflow metadata DEK. Missing files load as empty without initializing OS
 * secure storage; corrupt, tampered, or undecryptable files fail closed.
 */
export function createPipelineDefinitionReplaySidecar(
  options: CreatePipelineDefinitionReplaySidecarOptions,
): PipelineDefinitionReplaySidecar {
  const storage = (): WorkflowSealedStorage =>
    options.sealedStorage
      ? options.sealedStorage()
      : getWorkflowSealedStorage();
  const writeFile =
    options.writeFile ??
    ((targetPath: string, data: Uint8Array): Promise<void> =>
      writeStoreFileDurably(targetPath, data, { mode: 0o600 }));

  return {
    async prepareWrite(): Promise<void> {
      await storage().seal('metadata', SIDECAR_AAD, '');
    },

    async load(): Promise<PipelineDefinitionReplaySidecarState> {
      const targetPath = options.filePath();
      let envelope: Buffer;
      try {
        envelope = await readFile(targetPath);
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT')
          return { committed: { entries: [] } };
        throw error;
      }
      const plaintext = await storage().open('metadata', SIDECAR_AAD, envelope);
      return parseSidecarState(plaintext.toString('utf8'));
    },

    async save(state: PipelineDefinitionReplaySidecarState): Promise<void> {
      const targetPath = options.filePath();
      if (
        state.committed.entries.length === 0 &&
        state.committed.commitToken === undefined &&
        state.pending === undefined
      ) {
        try {
          await access(targetPath);
        } catch (error) {
          if (isErrnoException(error) && error.code === 'ENOENT') return;
          throw error;
        }
      }
      const payload = JSON.stringify({
        version: SIDECAR_VERSION,
        committed: state.committed,
        ...(state.pending === undefined ? {} : { pending: state.pending }),
      });
      const sealed = await storage().seal('metadata', SIDECAR_AAD, payload);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, sealed);
    },
  };
}
