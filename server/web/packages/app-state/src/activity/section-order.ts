import type { CanopyCapabilities } from '@canopy/app-core';

export type ActivitySectionId =
  | 'summary'
  | 'changed-files'
  | 'pull-request'
  | 'background-processes'
  | 'plans'
  | 'pipeline-runs'
  | 'cost'
  | 'scripts'
  | 'hooks'
  | 'terminals'
  | 'todo'
  | 'mcp-servers';

export const DEFAULT_ACTIVITY_SECTION_ORDER: readonly ActivitySectionId[] = [
  'summary',
  'changed-files',
  'pull-request',
  'background-processes',
  'mcp-servers',
  'plans',
  'pipeline-runs',
  'cost',
  'scripts',
  'hooks',
  'terminals',
  'todo',
];

const VALID_SECTION_IDS: ReadonlySet<string> = new Set(
  DEFAULT_ACTIVITY_SECTION_ORDER,
);

export function isActivitySectionId(value: string): value is ActivitySectionId {
  return VALID_SECTION_IDS.has(value);
}

export type ActivityWorkspaceType = 'single-repo' | 'multi-repo' | 'cowork';

export const CODE_ONLY_ACTIVITY_SECTION_IDS: readonly ActivitySectionId[] = [
  'changed-files',
  'pull-request',
  'plans',
  'scripts',
  'hooks',
];

const CODE_ONLY_SECTION_ID_SET: ReadonlySet<string> = new Set(
  CODE_ONLY_ACTIVITY_SECTION_IDS,
);

export function isCodeOnlyActivitySection(sectionId: string): boolean {
  return CODE_ONLY_SECTION_ID_SET.has(sectionId);
}

export function isActivitySectionVisibleForWorkspaceType(
  sectionId: string,
  workspaceType: ActivityWorkspaceType | undefined,
): boolean {
  if (workspaceType !== 'cowork') return true;
  return !isCodeOnlyActivitySection(sectionId);
}

export type ActivitySectionCapabilities = Pick<
  CanopyCapabilities,
  'activitySectionIds' | 'taskSummary'
>;

export function isActivitySectionVisibleForTarget(
  sectionId: string,
  workspaceType: ActivityWorkspaceType | undefined,
  capabilities: ActivitySectionCapabilities,
): boolean {
  if (sectionId === 'summary' && capabilities.taskSummary !== true)
    return false;
  return (
    isActivitySectionVisibleForWorkspaceType(sectionId, workspaceType) &&
    (capabilities.activitySectionIds === undefined ||
      capabilities.activitySectionIds.includes(sectionId))
  );
}

export function visibleActivitySectionIds<Id extends string>(
  sectionIds: readonly Id[],
  workspaceType: ActivityWorkspaceType | undefined,
): Id[] {
  return sectionIds.filter((id) =>
    isActivitySectionVisibleForWorkspaceType(id, workspaceType),
  );
}

export function resolveActivitySectionOrder(
  persisted: readonly string[] | undefined,
): string[] {
  if (!persisted || persisted.length === 0) {
    return [...DEFAULT_ACTIVITY_SECTION_ORDER];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const id of persisted) {
    if (!seen.has(id)) {
      normalized.push(id);
      seen.add(id);
    }
  }
  for (const id of DEFAULT_ACTIVITY_SECTION_ORDER) {
    if (id === 'cost') continue;
    if (!seen.has(id)) {
      normalized.push(id);
      seen.add(id);
    }
  }
  if (!seen.has('cost')) {
    const pipelineRunsIndex = normalized.indexOf('pipeline-runs');
    normalized.splice(
      pipelineRunsIndex < 0 ? normalized.length : pipelineRunsIndex + 1,
      0,
      'cost',
    );
  }
  return normalized;
}

export function mergeVisibleActivitySectionOrder(
  currentOrder: readonly string[],
  visibleOrder: readonly string[],
): string[] {
  const visible = new Set(visibleOrder);
  let visibleIndex = 0;
  return currentOrder.map((id) =>
    visible.has(id) ? (visibleOrder[visibleIndex++] ?? id) : id,
  );
}

export function isActivitySectionInteractive(
  sectionId: ActivitySectionId,
  capabilities: CanopyCapabilities,
): boolean {
  switch (sectionId) {
    case 'summary':
    case 'todo':
    case 'cost':
      return false;
    case 'changed-files':
      return capabilities.fileSystemAccess === 'read-write';
    case 'pipeline-runs':
      return capabilities.pipelines === 'execute';
    case 'pull-request':
    case 'plans':
    case 'scripts':
    case 'hooks':
    case 'background-processes':
    case 'mcp-servers':
      return capabilities.localExecution;
    case 'terminals':
      return capabilities.terminalPty;
    default: {
      sectionId satisfies never;
      return false;
    }
  }
}

export const WORK_ACTIVITY_SECTION_IDS: readonly string[] = [
  'summary',
  'changed-files',
  'pull-request',
  'plans',
  'pipeline-runs',
  'cost',
  'background-processes',
  'todo',
  'attachments',
];

const WORK_SECTION_ID_SET: ReadonlySet<string> = new Set(
  WORK_ACTIVITY_SECTION_IDS,
);

export const COWORK_AMBIENT_ACTIVITY_SECTION_IDS: readonly string[] = [
  'attachments',
];

const COWORK_AMBIENT_SECTION_ID_SET: ReadonlySet<string> = new Set(
  COWORK_AMBIENT_ACTIVITY_SECTION_IDS,
);

export function isWorkActivitySection(
  sectionId: string,
  workspaceType?: string,
): boolean {
  if (
    workspaceType === 'cowork' &&
    COWORK_AMBIENT_SECTION_ID_SET.has(sectionId)
  ) {
    return false;
  }
  return WORK_SECTION_ID_SET.has(sectionId);
}
