import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  ChatProjectData,
  StandaloneProjectFile,
  StandaloneProjectPreset,
} from '@canopy/desktop-shared/types';
import {
  DEFAULT_CHAT_PROJECT_ID,
  DEFAULT_CHAT_PROJECT_NAME,
} from '@canopy/desktop-shared/types';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import { getChatProjectProjectFilePath } from './paths';
import { isRecord } from './type-guards';
import { readStandaloneProjectMetadataFields } from './standalone-project-metadata';

function isPreset(value: unknown): value is StandaloneProjectPreset {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    isRecord(value.pluginSelections)
  );
}

function sanitizePresets(
  value: unknown,
): StandaloneProjectPreset[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const presets = value.filter(isPreset);
  return presets.length > 0 ? presets : [];
}

export function buildDefaultStandaloneProjectFile(
  project: Pick<ChatProjectData, 'id' | 'name' | 'createdAt'>,
): StandaloneProjectFile {
  return {
    version: 1,
    id: project.id,
    name:
      project.id === DEFAULT_CHAT_PROJECT_ID
        ? DEFAULT_CHAT_PROJECT_NAME
        : project.name.trim() || 'Untitled Project',
    createdAt: project.createdAt,
    settings: {
      archiveRetentionDays: 7,
    },
  };
}

export async function readStandaloneProjectFile(
  projectId: string,
): Promise<StandaloneProjectFile | null> {
  const filePath = getChatProjectProjectFilePath(projectId);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1) {
      return null;
    }

    const settings = isRecord(parsed.settings) ? parsed.settings : {};

    return {
      version: 1,
      id: typeof parsed.id === 'string' ? parsed.id : projectId,
      name:
        typeof parsed.name === 'string' && parsed.name.trim()
          ? parsed.name.trim()
          : 'Untitled Project',
      createdAt:
        typeof parsed.createdAt === 'string' && parsed.createdAt
          ? parsed.createdAt
          : new Date().toISOString(),
      ...readStandaloneProjectMetadataFields(parsed),
      ...(sanitizePresets(parsed.presets) !== undefined
        ? { presets: sanitizePresets(parsed.presets) }
        : {}),
      settings: {
        ...(settings.archiveRetentionDays === null ||
        (typeof settings.archiveRetentionDays === 'number' &&
          Number.isInteger(settings.archiveRetentionDays) &&
          settings.archiveRetentionDays >= 0 &&
          settings.archiveRetentionDays <= MAX_ARCHIVE_RETENTION_DAYS)
          ? { archiveRetentionDays: settings.archiveRetentionDays }
          : {}),
      },
    };
  } catch {
    return null;
  }
}

export async function saveStandaloneProjectFile(
  projectId: string,
  project: StandaloneProjectFile,
): Promise<void> {
  const filePath = getChatProjectProjectFilePath(projectId);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(project, null, 2), 'utf8');
}
