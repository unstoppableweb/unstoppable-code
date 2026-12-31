import {
  DEFAULT_ACTIVITY_SECTION_ORDER,
  isCodeOnlyActivitySection,
  type ActivityWorkspaceType,
} from '@canopy/app-state';
import { isCloudRepositoryWorkspaceType } from './cloud-repository-workspace-type';

export const CLOUD_REPOSITORY_ACTIVITY_SECTION_IDS: readonly string[] = [
  ...DEFAULT_ACTIVITY_SECTION_ORDER.filter(
    (sectionId) =>
      sectionId === 'scripts' || !isCodeOnlyActivitySection(sectionId),
  ),
  'attachments',
];

export interface CloudRepositorySectionOptions {
  readonly changedFiles: boolean;
  readonly pullRequests?: boolean;
}

const sectionIdsByReaders = new Map<string, readonly string[]>();

function withReaders(readers: readonly string[]): readonly string[] {
  if (readers.length === 0) return CLOUD_REPOSITORY_ACTIVITY_SECTION_IDS;
  const key = readers.join(',');
  const cached = sectionIdsByReaders.get(key);
  if (cached !== undefined) return cached;
  const ids = [
    ...DEFAULT_ACTIVITY_SECTION_ORDER.filter(
      (sectionId) =>
        readers.includes(sectionId) ||
        CLOUD_REPOSITORY_ACTIVITY_SECTION_IDS.includes(sectionId),
    ),
    ...CLOUD_REPOSITORY_ACTIVITY_SECTION_IDS.filter(
      (sectionId) =>
        !DEFAULT_ACTIVITY_SECTION_ORDER.some((known) => known === sectionId),
    ),
  ];
  sectionIdsByReaders.set(key, ids);
  return ids;
}

export function cloudRepositoryActivitySectionIds(
  options: CloudRepositorySectionOptions,
): readonly string[] {
  return withReaders([
    ...(options.changedFiles ? ['changed-files'] : []),
    ...(options.pullRequests === true ? ['pull-request'] : []),
  ]);
}

export function cloudActivitySectionIdsFor(
  workspaceType: ActivityWorkspaceType | undefined,
  options: CloudRepositorySectionOptions = { changedFiles: false },
): readonly string[] | undefined {
  return isCloudRepositoryWorkspaceType(workspaceType)
    ? cloudRepositoryActivitySectionIds(options)
    : undefined;
}
