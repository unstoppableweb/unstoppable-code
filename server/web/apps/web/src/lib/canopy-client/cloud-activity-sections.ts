import {
  DEFAULT_ACTIVITY_SECTION_ORDER,
  isCodeOnlyActivitySection,
  type ActivityWorkspaceType,
} from '@canopy/app-state';
import { isCloudRepositoryWorkspaceType } from './cloud-repository-workspace-type';

/**
 * The activity sections a cloud repository worktree implements: the
 * repo-independent built-ins and the chat's attachments, which its composer
 * uploads like any cloud chat, and its frozen setup scripts. Changed files
 * (REG-3024) and pull requests (REG-3025) join only when their reader is
 * enabled ({@link cloudRepositoryActivitySectionIds}); plans and hooks need
 * readers this release does not have, and project workspace files have no
 * workspace sandbox behind them (D9).
 *
 * Its own module, free of the cloud client's dependencies, because the
 * sidebar's data layer asks the same question the adapter answers
 * (`CanopyCapabilities.activitySectionIds`) without holding a client.
 */
export const CLOUD_REPOSITORY_ACTIVITY_SECTION_IDS: readonly string[] = [
  ...DEFAULT_ACTIVITY_SECTION_ORDER.filter(
    (sectionId) =>
      sectionId === 'scripts' || !isCodeOnlyActivitySection(sectionId),
  ),
  'attachments',
];

/**
 * Which code-only readers a cloud repository worktree has enabled. Each one
 * becomes true only when its whole read path is implemented and its rollout
 * gate is open, so a section is never advertised before it can answer.
 */
export interface CloudRepositorySectionOptions {
  /** `git/changes` and `git/diff` back the Changed files section. */
  readonly changedFiles: boolean;
  /** `pr/refresh` backs the Pull requests section (REG-3025). */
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

/**
 * The sections a cloud repository worktree implements with these readers
 * enabled. One stable array per answer, so hosts can compare by identity.
 */
export function cloudRepositoryActivitySectionIds(
  options: CloudRepositorySectionOptions,
): readonly string[] {
  return withReaders([
    ...(options.changedFiles ? ['changed-files'] : []),
    ...(options.pullRequests === true ? ['pull-request'] : []),
  ]);
}

/**
 * The `activitySectionIds` the cloud client reports for a project of this
 * type, or `undefined` when it reports none (Cowork keeps what its type
 * shows). The adapter derives a project's capabilities from its type, never
 * from a row's branch.
 */
export function cloudActivitySectionIdsFor(
  workspaceType: ActivityWorkspaceType | undefined,
  options: CloudRepositorySectionOptions = { changedFiles: false },
): readonly string[] | undefined {
  return isCloudRepositoryWorkspaceType(workspaceType)
    ? cloudRepositoryActivitySectionIds(options)
    : undefined;
}
