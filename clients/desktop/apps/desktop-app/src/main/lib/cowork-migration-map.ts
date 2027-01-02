import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pruneDamagedCopies } from '@canopy/execution-engine/node/lib/damaged-copies';
import {
  createDirectoryDurably,
  writeFileAtomically,
  type AdmittedWriterTarget,
} from './atomic-file';
import {
  COWORK_MIGRATION_MAP_DAMAGED_PREFIX,
  createCoworkMigrationMapDamagedPath,
  createCoworkMigrationMapLastGoodPath,
  isCoworkMigrationMapDamagedFileName,
} from './cowork-migration-map-file-paths';
import { logMainProcessWarn } from './main-process-logging';
import { getCoworkMigrationMapFilePath } from './paths';
import { reportStartupStepFailure } from './startup-step';
import { isErrnoException, isRecord } from './type-guards';
import {
  COWORK_HOME_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';

export interface CoworkMigrationMapFile {
  version: 1;
  idMap: Record<string, string>;
}

const MAP_VERSION = 1;

const MAP_WRITER: AdmittedWriterTarget = {
  namespace: 'cowork_migration_map',
  writer: 'electron_main',
  module: 'main/lib/cowork-migration-map',
};

let cachedIdMap: Record<string, string> = {};

function normalizeIdMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }
  const idMap: Record<string, string> = {};
  for (const [legacyId, workspaceId] of Object.entries(value)) {
    if (typeof workspaceId === 'string') {
      idMap[legacyId] = workspaceId;
    }
  }
  return idMap;
}

type MapFile =
  | { kind: 'missing' }
  | { kind: 'ready'; idMap: Record<string, string>; bytes: Buffer }
  | { kind: 'damaged'; bytes: Buffer }
  | { kind: 'newer'; bytes: Buffer };

type ReadyMapFile = Extract<MapFile, { kind: 'ready' }>;

function parseMap(bytes: Buffer): MapFile {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { kind: 'damaged', bytes };
  }
  if (!isRecord(value)) return { kind: 'damaged', bytes };
  if (value.version !== MAP_VERSION) {
    const newer =
      typeof value.version === 'number' &&
      Number.isInteger(value.version) &&
      value.version > MAP_VERSION;
    return newer ? { kind: 'newer', bytes } : { kind: 'damaged', bytes };
  }
  if (!isRecord(value.idMap)) return { kind: 'damaged', bytes };
  return { kind: 'ready', idMap: normalizeIdMap(value.idMap), bytes };
}

async function readMapFile(filePath: string): Promise<MapFile> {
  try {
    return parseMap(await readFile(filePath));
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { kind: 'missing' };
    }
    throw error;
  }
}

function writeMapFile(filePath: string, content: Buffer): Promise<void> {
  return writeFileAtomically(filePath, content, {
    durable: true,
    admittedWriter: MAP_WRITER,
  });
}

let mapQueue: Promise<void> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = mapQueue.then(task);
  mapQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const confirmedLastGood = new Map<string, Buffer>();

function bestEffortFailed(action: string, error: unknown): void {
  logMainProcessWarn(`[cowork-migration-map] Failed to ${action}`, {
    error: error instanceof Error ? error.message : String(error),
  });
  reportStartupStepFailure('migration.cowork_map_recovery', error);
}

async function readLastGood(
  filePath: string,
): Promise<ReadyMapFile | undefined> {
  try {
    const lastGood = await readMapFile(
      createCoworkMigrationMapLastGoodPath(filePath),
    );
    return lastGood.kind === 'ready' ? lastGood : undefined;
  } catch (error) {
    bestEffortFailed('read the last-good copy', error);
    return undefined;
  }
}

async function refreshLastGood(filePath: string, bytes: Buffer): Promise<void> {
  if (confirmedLastGood.get(filePath)?.equals(bytes)) return;
  try {
    const lastGoodPath = createCoworkMigrationMapLastGoodPath(filePath);
    const lastGood = await readMapFile(lastGoodPath).catch((): MapFile => ({
      kind: 'missing',
    }));
    if (lastGood.kind !== 'ready' || !lastGood.bytes.equals(bytes)) {
      await writeMapFile(lastGoodPath, bytes);
    }
    confirmedLastGood.set(filePath, bytes);
  } catch (error) {
    bestEffortFailed('refresh the last-good copy', error);
  }
}

async function keepDamagedCopy(filePath: string, bytes: Buffer): Promise<void> {
  try {
    const folder = dirname(filePath);
    for (const name of await readdir(folder)) {
      if (!isCoworkMigrationMapDamagedFileName(name)) continue;
      const existing = await readFile(join(folder, name)).catch(() => null);
      if (existing?.equals(bytes)) return;
    }
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    await writeFileAtomically(
      createCoworkMigrationMapDamagedPath(filePath, stamp),
      bytes,
      { durable: true, overwrite: false, admittedWriter: MAP_WRITER },
    );
    await pruneDamagedCopies({
      directory: folder,
      prefix: COWORK_MIGRATION_MAP_DAMAGED_PREFIX,
      suffix: '.json',
      uniqueTail: true,
    });
  } catch (error) {
    bestEffortFailed('keep a copy of the unreadable id-map', error);
  }
}

async function installLastGood(filePath: string, bytes: Buffer): Promise<void> {
  try {
    await writeMapFile(filePath, bytes);
    confirmedLastGood.set(filePath, bytes);
  } catch (error) {
    bestEffortFailed('restore the id-map from its last-good copy', error);
  }
}

async function loadMap(): Promise<Record<string, string>> {
  const filePath = getCoworkMigrationMapFilePath();
  let primary: MapFile;
  try {
    primary = await readMapFile(filePath);
  } catch (error) {
    const lastGood = await readLastGood(filePath);
    if (!lastGood) throw error;
    logMainProcessWarn(
      '[cowork-migration-map] Serving the last-good id-map; the map is unreadable',
    );
    return lastGood.idMap;
  }
  if (primary.kind === 'ready') {
    await refreshLastGood(filePath, primary.bytes);
    return primary.idMap;
  }
  if (primary.kind !== 'missing') {
    reportStartupStepFailure(
      'migration.cowork_map_recovery',
      new Error(`The cowork migration map is ${primary.kind}`),
    );
    await keepDamagedCopy(filePath, primary.bytes);
  }
  const lastGood = await readLastGood(filePath);
  if (!lastGood) return {};
  if (primary.kind !== 'newer') await installLastGood(filePath, lastGood.bytes);
  logMainProcessWarn(
    '[cowork-migration-map] Serving the id-map from its last-good copy',
    { primary: primary.kind },
  );
  return lastGood.idMap;
}

export async function readCoworkMigrationMap(): Promise<CoworkMigrationMapFile> {
  return serialized(async (): Promise<CoworkMigrationMapFile> => ({
    version: MAP_VERSION,
    idMap: await loadMap(),
  }));
}

export async function writeCoworkMigrationMap(
  idMap: Record<string, string>,
): Promise<void> {
  const filePath = getCoworkMigrationMapFilePath();
  const normalized = normalizeIdMap(idMap);
  const content = Buffer.from(
    `${JSON.stringify({ version: MAP_VERSION, idMap: normalized }, null, 2)}\n`,
    'utf8',
  );
  await serialized(async (): Promise<void> => {
    const folder = dirname(filePath);
    await createDirectoryDurably(folder, { dataRoot: folder });
    try {
      await writeMapFile(
        createCoworkMigrationMapLastGoodPath(filePath),
        content,
      );
      confirmedLastGood.set(filePath, content);
    } catch (error) {
      confirmedLastGood.delete(filePath);
      bestEffortFailed('write the last-good copy', error);
    }
    await writeMapFile(filePath, content);
  });
  cachedIdMap = normalized;
}

export async function loadCoworkMigrationMapCache(): Promise<void> {
  const { idMap } = await readCoworkMigrationMap();
  cachedIdMap = idMap;
}

export function getCoworkWorkspaceIdForLegacyChatProject(
  legacyId: string,
): string | null {
  const own = Object.prototype.hasOwnProperty.call(cachedIdMap, legacyId);
  return own ? cachedIdMap[legacyId] : null;
}

export function resolveCoworkWorkspaceId(legacyOrWorkspaceId: string): string {
  return (
    getCoworkWorkspaceIdForLegacyChatProject(legacyOrWorkspaceId) ??
    legacyOrWorkspaceId
  );
}

export function mappedStandaloneCoworkWorkspaceId(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): string | null {
  return scope.projectId === STANDALONE_CHAT_PROJECT_ID
    ? getCoworkWorkspaceIdForLegacyChatProject(scope.worktreeId)
    : null;
}

export function isCoworkWorkspaceIdInMigrationMap(
  workspaceId: string,
): boolean {
  return Object.values(cachedIdMap).includes(workspaceId);
}

export function canonicalDaemonChatScope<
  Scope extends { readonly projectId: string; readonly worktreeId: string },
>(scope: Scope): Scope {
  if (scope.projectId !== STANDALONE_CHAT_PROJECT_ID) return scope;
  return {
    ...scope,
    projectId: mappedStandaloneCoworkWorkspaceId(scope) ?? scope.worktreeId,
    worktreeId: COWORK_HOME_WORKTREE_ID,
  };
}

export function canonicalDaemonRoutedChatScope<
  Scope extends { readonly workspaceId: string; readonly worktreeId: string },
>(scope: Scope): Scope {
  const canonical = canonicalDaemonChatScope({
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
  });
  return canonical.projectId === scope.workspaceId &&
    canonical.worktreeId === scope.worktreeId
    ? scope
    : {
        ...scope,
        workspaceId: canonical.projectId,
        worktreeId: canonical.worktreeId,
      };
}

export const coworkMigrationMapTestExports: {
  resetCache: () => void;
} = {
  resetCache: (): void => {
    cachedIdMap = {};
  },
};
