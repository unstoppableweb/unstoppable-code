import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const COWORK_MIGRATION_MAP_FILE = 'cowork-migration-map.json';
const MAP_VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): unknown {
  return isRecord(error) && 'code' in error ? error.code : undefined;
}

export interface CoworkProjectMatcher {
  /** Refreshes the cached id-map when the file's mtime/size changed. */
  refresh(): Promise<void>;
  /** Whether a monitor's project matches a chat-scope project (including legacy cowork ids). */
  sameProject(monitorProjectId: string, scopeProjectId: string): boolean;
}

/**
 * Stat-cached read-only view of `<dataRoot>/cowork-migration-map.json` so
 * `core-daemon` Bot monitors can match legacy cowork project IDs to their
 * migrated workspace IDs without importing Electron main's map module.
 */
export function createCoworkProjectMatcher(
  dataRoot: string,
): CoworkProjectMatcher {
  const filePath = join(dataRoot, COWORK_MIGRATION_MAP_FILE);
  let idMap: Record<string, string> = {};
  let lastMtimeMs: number | null = null;
  let lastSize: number | null = null;

  return {
    async refresh(): Promise<void> {
      try {
        const info = await stat(filePath);
        if (lastMtimeMs === info.mtimeMs && lastSize === info.size) return;
        const raw = await readFile(filePath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        if (
          isRecord(parsed) &&
          parsed.version === MAP_VERSION &&
          isRecord(parsed.idMap)
        ) {
          const next: Record<string, string> = {};
          for (const [legacyId, workspaceId] of Object.entries(parsed.idMap)) {
            if (typeof workspaceId === 'string') next[legacyId] = workspaceId;
          }
          idMap = next;
          lastMtimeMs = info.mtimeMs;
          lastSize = info.size;
        }
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          idMap = {};
          lastMtimeMs = null;
          lastSize = null;
        }
      }
    },
    sameProject(monitorProjectId: string, scopeProjectId: string): boolean {
      if (monitorProjectId === scopeProjectId) return true;
      const mapped = idMap[monitorProjectId];
      return mapped !== undefined && mapped === scopeProjectId;
    },
  };
}
