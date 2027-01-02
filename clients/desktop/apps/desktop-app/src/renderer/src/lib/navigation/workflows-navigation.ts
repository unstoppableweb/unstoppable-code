import { useNavigationStore } from '@/stores/navigationStore';

export {
  consumeLegacyCalendarPreference,
  isLegacyWorkflowsPage,
  isWorkflowsTabId,
  LEGACY_AUTOMATIONS_TRIGGERS,
  LEGACY_AUTOMATIONS_VIEW_MODE_KEY,
  LEGACY_PIPELINES_TRIGGERS,
  resolveWorkflowsTarget,
  type LegacyWorkflowsPage,
  type ResolveWorkflowsTargetOptions,
  type WorkflowsPresetFilters,
  type WorkflowsTarget,
} from './workflows-target';

export type LegacyAutomationsTab = 'scheduled' | 'watchers' | 'shared';

export const AUTOMATIONS_OPEN_TAB_EVENT = 'canopy:automations-open-tab';

export function isLegacyAutomationsTab(
  value: unknown,
): value is LegacyAutomationsTab {
  return value === 'scheduled' || value === 'watchers' || value === 'shared';
}

export function openLegacyAutomationsTab(tab: LegacyAutomationsTab): void {
  const navigation = useNavigationStore.getState();
  if (tab === 'shared') {
    navigation.openPluginsNavigation({
      kind: 'marketplace-browse',
      query: '',
      tab: 'workflow',
      focusSection: 'shared-by-me',
    });
    return;
  }
  navigation.navigate(tab === 'watchers' ? 'watchers' : 'automations');
}
