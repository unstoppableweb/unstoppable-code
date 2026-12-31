import { readFile } from 'node:fs/promises';
import { isRecord } from '../w5/commit-log/is-record';

export type DetectedPlanStatus = 'detected' | 'dismissed' | 'imported';

export interface DetectedPlanEntry {
  id: string;
  sourceRepoId: string;
  /** Repo-relative POSIX path. With sourceRepoId this is the dedup key. */
  sourceFilePath: string;
  status: DetectedPlanStatus;
  /** Banner acknowledgement, independent of status. */
  bannerSeen: boolean;
  /** Chat tab the detection originated in. */
  detectedInChatId: string;
  detectedAt: string;
  /** Set once imported; links to the created tracked plan. */
  importedPlanId?: string;
}

export interface DetectedPlansFile {
  version: 1;
  entries: DetectedPlanEntry[];
}

/** Where a scope's detected plans are stored; throws for a scope that has none. */
export type DetectedPlansPathResolver = (
  projectId: string,
  worktreeId: string,
) => string;

// Installed resolvers, newest last; the newest is current.
const installedPathResolvers: {
  readonly resolver: DetectedPlansPathResolver;
}[] = [];

/**
 * Points this process's detected-plan reads at the host's storage layout.
 * Electron main installs its own resolver and the daemon its data root's.
 * Uninstalling removes only its own installation, so an older start leaves
 * a newer one in place.
 */
export function installDetectedPlansPathResolver(
  resolver: DetectedPlansPathResolver,
): () => void {
  const installation = { resolver };
  installedPathResolvers.push(installation);
  return () => {
    const index = installedPathResolvers.indexOf(installation);
    if (index >= 0) installedPathResolvers.splice(index, 1);
  };
}

function resolveDetectedPlansFilePath(
  projectId: string,
  worktreeId: string,
): string {
  const current =
    installedPathResolvers[installedPathResolvers.length - 1]?.resolver;
  if (!current) throw new Error('No detected-plans path resolver is installed');
  return current(projectId, worktreeId);
}

function isDetectedPlanStatus(value: unknown): value is DetectedPlanStatus {
  return value === 'detected' || value === 'dismissed' || value === 'imported';
}

export function isDetectedPlanEntry(
  value: unknown,
): value is DetectedPlanEntry {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.id === 'string' &&
    typeof value.sourceRepoId === 'string' &&
    typeof value.sourceFilePath === 'string' &&
    isDetectedPlanStatus(value.status) &&
    typeof value.bannerSeen === 'boolean' &&
    typeof value.detectedInChatId === 'string' &&
    typeof value.detectedAt === 'string' &&
    (value.importedPlanId === undefined ||
      typeof value.importedPlanId === 'string')
  );
}

function isDetectedPlansFile(value: unknown): value is DetectedPlansFile {
  if (!isRecord(value)) {
    return false;
  }

  return (
    value.version === 1 &&
    Array.isArray(value.entries) &&
    value.entries.every((entry) => isDetectedPlanEntry(entry))
  );
}

export function parseDetectedPlansFile(raw: string): DetectedPlansFile {
  const parsed: unknown = JSON.parse(raw);
  if (!isDetectedPlansFile(parsed)) {
    throw new Error('Invalid or unsupported detected-plan state');
  }
  return parsed;
}

export async function readDetectedPlans(
  projectId: string,
  worktreeId: string,
): Promise<DetectedPlanEntry[]> {
  try {
    const raw = await readFile(
      resolveDetectedPlansFilePath(projectId, worktreeId),
      'utf8',
    );
    const file = parseDetectedPlansFile(raw);
    return file.entries;
  } catch {
    // Display fallback must never become the basis for a mutation.
    return [];
  }
}
