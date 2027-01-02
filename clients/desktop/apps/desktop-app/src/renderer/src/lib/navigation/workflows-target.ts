import type { NavigationPage } from '@canopy/desktop-shared/types';
import type { WorkflowsTabId } from '@canopy/ui-shared/lib';
import type {
  WorkflowRunKind,
  WorkflowTriggerKind,
} from '@canopy/ui-app/workflows';

export type LegacyWorkflowsPage = 'automations' | 'pipelines' | 'watchers';

export interface WorkflowsPresetFilters {
  readonly libraryTriggers?: readonly WorkflowTriggerKind[];
  readonly runKind?: WorkflowRunKind;
}

export interface WorkflowsTarget {
  readonly tab: WorkflowsTabId;
  readonly presetFilters?: WorkflowsPresetFilters;
}

export interface ResolveWorkflowsTargetOptions {
  readonly legacyCalendarPreference?: boolean;
}

export const LEGACY_AUTOMATIONS_TRIGGERS: readonly WorkflowTriggerKind[] = [
  'schedule',
  'once',
];

export const LEGACY_PIPELINES_TRIGGERS: readonly WorkflowTriggerKind[] = [
  'manual',
  'plan-approved',
  'task-ready',
  'workflow',
];

export function isWorkflowsTabId(page: NavigationPage): page is WorkflowsTabId {
  return (
    page === 'workflows' ||
    page === 'workflows-schedule' ||
    page === 'workflows-library'
  );
}

export function isLegacyWorkflowsPage(
  page: NavigationPage,
): page is LegacyWorkflowsPage {
  return page === 'automations' || page === 'pipelines' || page === 'watchers';
}

export function resolveWorkflowsTarget(
  page: NavigationPage,
  options: ResolveWorkflowsTargetOptions = {},
): WorkflowsTarget | null {
  switch (page) {
    case 'workflows':
    case 'workflows-schedule':
    case 'workflows-library':
      return { tab: page };
    case 'automations':
      if (options.legacyCalendarPreference === true) {
        return { tab: 'workflows-schedule' };
      }
      return {
        tab: 'workflows-library',
        presetFilters: { libraryTriggers: LEGACY_AUTOMATIONS_TRIGGERS },
      };
    case 'pipelines':
      return {
        tab: 'workflows-library',
        presetFilters: { libraryTriggers: LEGACY_PIPELINES_TRIGGERS },
      };
    case 'watchers':
      return { tab: 'workflows', presetFilters: { runKind: 'watcher' } };
    default:
      return null;
  }
}

export const LEGACY_AUTOMATIONS_VIEW_MODE_KEY = 'canopy.automations.viewMode';

export function peekLegacyCalendarPreference(
  storage: Pick<Storage, 'getItem'> | undefined,
): boolean {
  if (storage === undefined) return false;
  try {
    return storage.getItem(LEGACY_AUTOMATIONS_VIEW_MODE_KEY) === 'calendar';
  } catch {
    return false;
  }
}

export function consumeLegacyCalendarPreference(
  storage: Pick<Storage, 'getItem' | 'removeItem'> | undefined,
): boolean {
  if (storage === undefined) return false;
  try {
    const value = storage.getItem(LEGACY_AUTOMATIONS_VIEW_MODE_KEY);
    if (value === null) return false;
    storage.removeItem(LEGACY_AUTOMATIONS_VIEW_MODE_KEY);
    return value === 'calendar';
  } catch {
    return false;
  }
}
