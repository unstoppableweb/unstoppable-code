import {
  CLIENT_LOCAL_PREFERENCE_KEYS,
  type ClientLocalPreferenceKey,
  type ClientLocalPreferences,
  type DomainPreferencesData,
  type PreferencesCodec,
  type StoredDomainPreferences,
} from '@canopy/core-runtime/node/preferences';
import {
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from '../../constants/preferences';
import {
  MAX_TERMINAL_DRAWER_HEIGHT,
  MIN_TERMINAL_DRAWER_HEIGHT,
  type PreferencesData,
} from '../../types';
import { clampUiScale } from '../../lib/ui-scale';
import {
  normalizeSidebarActivityCollapsed,
  normalizeSidebarBotOrder,
  normalizeSidebarPinnedChatOrder,
  normalizeSidebarSectionLayout,
} from '@canopy/protocol/sidebar';
import { DEFAULT_CLIENT_LOCAL_PREFERENCES } from './defaults';
import {
  isColorMode,
  isSidebarAppearance,
  isThemeName,
} from './field-normalizers';
import {
  clampNumber,
  normalizeFiniteNumber,
  normalizeLayoutPreferences,
} from './model-normalizers';
import {
  normalizeAppAdvisorDialogBounds,
  normalizeWindowBounds,
} from './record-normalizers';

export {
  storedClientLocalValues,
  type ClientLocalPreferences,
  type DomainPreferencesData,
  type StoredDomainPreferences,
} from '@canopy/core-runtime/node/preferences';

const CHECKED_CLIENT_LOCAL_KEYS =
  CLIENT_LOCAL_PREFERENCE_KEYS satisfies readonly (keyof PreferencesData)[];

const DEFAULT = DEFAULT_CLIENT_LOCAL_PREFERENCES;

export function normalizeClientLocalPreferences(
  data: Partial<PreferencesData> | Record<string, unknown> | undefined,
): ClientLocalPreferences {
  const layout = normalizeLayoutPreferences(data);
  const workflowEditChatWidthPercent = data?.workflowEditChatWidthPercent;
  const sidebarActivityCollapsed = normalizeSidebarActivityCollapsed(
    data?.sidebarActivityCollapsed,
  );
  const sidebarSectionLayout = normalizeSidebarSectionLayout(
    data?.sidebarSectionLayout,
  );
  const sidebarPinnedChatOrder = normalizeSidebarPinnedChatOrder(
    data?.sidebarPinnedChatOrder,
  );
  const sidebarBotOrder = normalizeSidebarBotOrder(data?.sidebarBotOrder);
  return {
    windowBounds: normalizeWindowBounds(data?.windowBounds),
    windowMaximized:
      typeof data?.windowMaximized === 'boolean'
        ? data.windowMaximized
        : DEFAULT.windowMaximized,
    windowFullScreen:
      typeof data?.windowFullScreen === 'boolean'
        ? data.windowFullScreen
        : DEFAULT.windowFullScreen,
    appAdvisorDialogBounds: normalizeAppAdvisorDialogBounds(
      data?.appAdvisorDialogBounds,
    ),
    theme: isThemeName(data?.theme) ? data.theme : DEFAULT.theme,
    colorMode: isColorMode(data?.colorMode)
      ? data.colorMode
      : DEFAULT.colorMode,
    sidebarAppearance: isSidebarAppearance(data?.sidebarAppearance)
      ? data.sidebarAppearance
      : DEFAULT.sidebarAppearance,
    worktreeDiffStatsStyle: DEFAULT.worktreeDiffStatsStyle,
    scrollbarBehavior: DEFAULT.scrollbarBehavior,
    uiScale: clampUiScale(
      typeof data?.uiScale === 'number' ? data.uiScale : undefined,
    ),
    sidebarWidth: clampNumber(
      normalizeFiniteNumber(data?.sidebarWidth, DEFAULT.sidebarWidth),
      SIDEBAR_MIN_WIDTH,
      SIDEBAR_MAX_WIDTH,
    ),
    sidebarCollapsed:
      typeof data?.sidebarCollapsed === 'boolean'
        ? data.sidebarCollapsed
        : DEFAULT.sidebarCollapsed,
    sidebarCodeSectionCollapsed:
      typeof data?.sidebarCodeSectionCollapsed === 'boolean'
        ? data.sidebarCodeSectionCollapsed
        : DEFAULT.sidebarCodeSectionCollapsed,
    sidebarCoworkSectionCollapsed:
      typeof data?.sidebarCoworkSectionCollapsed === 'boolean'
        ? data.sidebarCoworkSectionCollapsed
        : DEFAULT.sidebarCoworkSectionCollapsed,
    sidebarOrchestratorCollapsed:
      typeof data?.sidebarOrchestratorCollapsed === 'boolean'
        ? data.sidebarOrchestratorCollapsed
        : DEFAULT.sidebarOrchestratorCollapsed,
    ...(sidebarActivityCollapsed === null ? {} : { sidebarActivityCollapsed }),
    ...(typeof data?.appAdvisorNavCollapsed === 'boolean'
      ? { appAdvisorNavCollapsed: data.appAdvisorNavCollapsed }
      : {}),
    ...(sidebarSectionLayout === null ? {} : { sidebarSectionLayout }),
    ...(sidebarPinnedChatOrder === null ? {} : { sidebarPinnedChatOrder }),
    ...(sidebarBotOrder.length === 0
      ? {}
      : { sidebarBotOrder: [...sidebarBotOrder] }),
    worktreePanelPercent: layout.worktreePanelPercent,
    kanbanWorktreePanelPercent: layout.kanbanWorktreePanelPercent,
    activityPanelExpanded:
      typeof data?.activityPanelExpanded === 'boolean'
        ? data.activityPanelExpanded
        : DEFAULT.activityPanelExpanded,
    kanbanActivityPanelExpanded:
      typeof data?.kanbanActivityPanelExpanded === 'boolean'
        ? data.kanbanActivityPanelExpanded
        : DEFAULT.kanbanActivityPanelExpanded,
    activityPanelWidthPercent: layout.activityPanelWidthPercent,
    kanbanActivityPanelWidthPercent: layout.kanbanActivityPanelWidthPercent,
    kanbanChatPanelVisible:
      typeof data?.kanbanChatPanelVisible === 'boolean'
        ? data.kanbanChatPanelVisible
        : DEFAULT.kanbanChatPanelVisible,
    pipelineChatPanelVisible:
      typeof data?.pipelineChatPanelVisible === 'boolean'
        ? data.pipelineChatPanelVisible
        : DEFAULT.pipelineChatPanelVisible,
    pipelineChatPanelWidthPercent: clampNumber(
      normalizeFiniteNumber(
        data?.pipelineChatPanelWidthPercent,
        DEFAULT.pipelineChatPanelWidthPercent ?? 30,
      ),
      20,
      65,
    ),
    ...(typeof workflowEditChatWidthPercent === 'number' &&
    Number.isFinite(workflowEditChatWidthPercent)
      ? {
          workflowEditChatWidthPercent: clampNumber(
            workflowEditChatWidthPercent,
            20,
            65,
          ),
        }
      : {}),
    terminalDrawerCollapsed:
      typeof data?.terminalDrawerCollapsed === 'boolean'
        ? data.terminalDrawerCollapsed
        : DEFAULT.terminalDrawerCollapsed,
    terminalDrawerHeight:
      typeof data?.terminalDrawerHeight === 'number' &&
      Number.isFinite(data.terminalDrawerHeight)
        ? Math.min(
            MAX_TERMINAL_DRAWER_HEIGHT,
            Math.max(
              MIN_TERMINAL_DRAWER_HEIGHT,
              Math.round(data.terminalDrawerHeight),
            ),
          )
        : DEFAULT.terminalDrawerHeight,
  };
}

export const CLIENT_LOCAL_PREFERENCES_CODEC: PreferencesCodec<ClientLocalPreferences> =
  {
    defaults: DEFAULT_CLIENT_LOCAL_PREFERENCES,
    normalize: (payload) => normalizeClientLocalPreferences(payload),
    project: (value) => normalizeClientLocalPreferences(value),
    inspect: () => null,
    merge: (existing, patch) =>
      normalizeClientLocalPreferences({ ...existing, ...patch }),
  };

function omitClientLocalPreferences(
  value: StoredDomainPreferences,
): DomainPreferencesData {
  const domain: StoredDomainPreferences = { ...value };
  for (const key of CHECKED_CLIENT_LOCAL_KEYS) delete domain[key];
  delete domain.pipelineAdvisorEnabled;
  delete domain.pipelineAdvisorAutomaticRuns;
  return domain;
}

export function mergeClientLocalPreferences(
  domain: StoredDomainPreferences,
  clientLocal: ClientLocalPreferences,
): PreferencesData {
  return { ...omitClientLocalPreferences(domain), ...clientLocal };
}

function copyKey<K extends ClientLocalPreferenceKey>(
  from: Partial<PreferencesData>,
  to: Partial<ClientLocalPreferences>,
  key: K,
): void {
  to[key] = from[key];
}

export function splitPreferencesPatch(patch: Partial<PreferencesData>): {
  domain: Partial<DomainPreferencesData>;
  clientLocal: Partial<ClientLocalPreferences>;
} {
  const domain: Partial<PreferencesData> = { ...patch };
  const clientLocal: Partial<ClientLocalPreferences> = {};
  for (const key of CHECKED_CLIENT_LOCAL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(domain, key)) continue;
    copyKey(domain, clientLocal, key);
    delete domain[key];
  }
  return { domain, clientLocal };
}
