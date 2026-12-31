import { constants as fsConstants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { CoreWorkspaceRecordsWorkspaceIdSchema } from '@canopy/protocol/canopy-core/core';
import { CanopyOperationError } from '../../runtime/errors';
import { validateId } from '../identifiers';
import { filesystemErrorCode } from './cowork-folder';

/** Read-only lookup of Electron main's cowork id map (`cowork_migration_map`). */
const COWORK_MIGRATION_MAP_FILE = 'cowork-migration.json';
const MAX_COWORK_MAP_BYTES = 4 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const NOFOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;
const NONBLOCK_FLAG = fsConstants.O_NONBLOCK ?? 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function coworkSettingsUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Could not read Cowork workspace settings.',
    retry: { kind: 'never' },
  });
}

async function readBoundedUtf8(
  handle: FileHandle,
  maxBytes: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw coworkSettingsUnavailable();
    }
    chunks.push(chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Read-only lookup of `<dataRoot>/cowork-migration.json`. Missing file or
 * absent key maps to `projectId`. Any link, FIFO, oversized file, damaged
 * JSON, newer version, non-string entry for `projectId`, or invalid mapped ID
 * (including W5 reserved names or lengths) fails closed as `unavailable`
 * (never silently falling back to identity).
 */
export async function readCoworkMigrationWorkspaceId(
  dataRoot: string,
  projectId: string,
): Promise<string> {
  const mapPath = join(dataRoot, COWORK_MIGRATION_MAP_FILE);
  let seen;
  try {
    seen = await lstat(mapPath, { bigint: true });
  } catch (error) {
    if (filesystemErrorCode(error) === 'ENOENT') return projectId;
    throw coworkSettingsUnavailable();
  }
  if (!seen.isFile()) throw coworkSettingsUnavailable();
  let handle: FileHandle;
  try {
    // eslint-disable-next-line admitted-writers/no-unadmitted-write -- O_RDONLY open for read-only cowork_migration_map lookup; remove when cowork-migration.json is retired.
    handle = await open(
      mapPath,
      fsConstants.O_RDONLY | NOFOLLOW_FLAG | NONBLOCK_FLAG,
    );
  } catch {
    throw coworkSettingsUnavailable();
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== seen.dev ||
      opened.ino !== seen.ino ||
      opened.size > BigInt(MAX_COWORK_MAP_BYTES)
    ) {
      throw coworkSettingsUnavailable();
    }
    const raw = await readBoundedUtf8(handle, MAX_COWORK_MAP_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw coworkSettingsUnavailable();
    }
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.idMap)) {
      throw coworkSettingsUnavailable();
    }
    if (!Object.prototype.hasOwnProperty.call(parsed.idMap, projectId)) {
      return projectId;
    }
    const mapped = parsed.idMap[projectId];
    if (typeof mapped !== 'string') {
      throw coworkSettingsUnavailable();
    }
    try {
      validateId(mapped, 'projectId');
    } catch {
      throw coworkSettingsUnavailable();
    }
    if (!CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(mapped).success) {
      throw coworkSettingsUnavailable();
    }
    return mapped;
  } finally {
    await handle.close();
  }
}
