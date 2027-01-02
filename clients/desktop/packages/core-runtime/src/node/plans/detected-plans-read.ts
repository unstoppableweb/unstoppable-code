import { readFile } from 'node:fs/promises';
import { isRecord } from '../w5/commit-log/is-record';

export type DetectedPlanStatus = 'detected' | 'dismissed' | 'imported';

export interface DetectedPlanEntry {
  id: string;
  sourceRepoId: string;
  sourceFilePath: string;
  status: DetectedPlanStatus;
  bannerSeen: boolean;
  detectedInChatId: string;
  detectedAt: string;
  importedPlanId?: string;
}

export interface DetectedPlansFile {
  version: 1;
  entries: DetectedPlanEntry[];
}

export type DetectedPlansPathResolver = (
  projectId: string,
  worktreeId: string,
) => string;

const installedPathResolvers: {
  readonly resolver: DetectedPlansPathResolver;
}[] = [];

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
    return [];
  }
}
