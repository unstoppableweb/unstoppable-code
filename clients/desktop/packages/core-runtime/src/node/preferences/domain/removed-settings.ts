import type {
  ChatEnrichmentMode,
  InAppNotificationPreferences,
  OsNotificationPreferences,
  PreferencesData,
} from '@canopy/protocol/preferences';
import type {
  DomainPreferencesData,
  StoredDomainPreferences,
} from '../domain-preferences';
import { DEFAULT_PREFERENCES } from './defaults';
import { isRecord } from './field-normalizers';
import { preferencesNormalizationEnvironment } from './normalization-environment';

export function savedPipelineAdvisorOptOut(
  input: unknown,
): Pick<
  StoredDomainPreferences,
  'pipelineAdvisorEnabled' | 'pipelineAdvisorAutomaticRuns'
> {
  if (!isRecord(input)) return {};
  return {
    ...(input.pipelineAdvisorEnabled === false && {
      pipelineAdvisorEnabled: false,
    }),
    ...(input.pipelineAdvisorAutomaticRuns === 'failed' && {
      pipelineAdvisorAutomaticRuns: 'failed',
    }),
  };
}

export function resetRemovedDomainSettings(
  prefs: DomainPreferencesData,
  stored?: object,
): DomainPreferencesData {
  return {
    ...prefs,
    ...savedPipelineAdvisorOptOut(stored),
    navigationMode: DEFAULT_PREFERENCES.navigationMode,
    linearChatEnrichmentMode: offOrDefault(
      prefs.linearChatEnrichmentMode,
      DEFAULT_PREFERENCES.linearChatEnrichmentMode,
    ),
    githubChatEnrichmentMode: offOrDefault(
      prefs.githubChatEnrichmentMode,
      DEFAULT_PREFERENCES.githubChatEnrichmentMode,
    ),
    issueTrackerChatEnrichmentModes: onlyOff(
      prefs.issueTrackerChatEnrichmentModes,
    ),
    singleDollarMath: DEFAULT_PREFERENCES.singleDollarMath,
    inAppNotifications: withoutChosenPlacement(prefs.inAppNotifications),
    osNotifications: withDefaultFocusAndSounds(prefs.osNotifications),
    prInstructionMode: DEFAULT_PREFERENCES.prInstructionMode,
    commitInstructionMode: DEFAULT_PREFERENCES.commitInstructionMode,
    branchNamingPluginSelections:
      DEFAULT_PREFERENCES.branchNamingPluginSelections,
    commitGenerationPluginSelections:
      DEFAULT_PREFERENCES.commitGenerationPluginSelections,
    prGenerationPluginSelections:
      DEFAULT_PREFERENCES.prGenerationPluginSelections,
    ...localOrDefaultRebaseResolutionModel(prefs),
    scriptTimeoutMinutes: DEFAULT_PREFERENCES.scriptTimeoutMinutes,
    autoRetryTransientErrorsChats:
      DEFAULT_PREFERENCES.autoRetryTransientErrorsChats,
    autoRetryTransientErrorsPipelines:
      DEFAULT_PREFERENCES.autoRetryTransientErrorsPipelines,
  };
}

function offOrDefault(
  saved: ChatEnrichmentMode | undefined,
  fallback: ChatEnrichmentMode | undefined,
): ChatEnrichmentMode | undefined {
  return saved === 'off' ? saved : fallback;
}

function onlyOff(
  saved: PreferencesData['issueTrackerChatEnrichmentModes'],
): PreferencesData['issueTrackerChatEnrichmentModes'] {
  if (saved === undefined) {
    return DEFAULT_PREFERENCES.issueTrackerChatEnrichmentModes;
  }
  return Object.fromEntries(
    Object.entries(saved).filter(([, mode]) => mode === 'off'),
  );
}

function localOrDefaultRebaseResolutionModel(
  prefs: Pick<
    PreferencesData,
    'agentRebaseResolutionModel' | 'agentRebaseResolutionThinkingLevel'
  >,
): Pick<
  PreferencesData,
  'agentRebaseResolutionModel' | 'agentRebaseResolutionThinkingLevel'
> {
  const saved = prefs.agentRebaseResolutionModel;
  if (
    saved !== null &&
    preferencesNormalizationEnvironment().isOllamaModel(saved)
  ) {
    return {
      agentRebaseResolutionModel: saved,
      agentRebaseResolutionThinkingLevel:
        prefs.agentRebaseResolutionThinkingLevel,
    };
  }
  return {
    agentRebaseResolutionModel: DEFAULT_PREFERENCES.agentRebaseResolutionModel,
    agentRebaseResolutionThinkingLevel:
      DEFAULT_PREFERENCES.agentRebaseResolutionThinkingLevel,
  };
}

function withoutChosenPlacement(
  value: InAppNotificationPreferences,
): InAppNotificationPreferences {
  return { enabled: value.enabled, categories: value.categories };
}

function withDefaultFocusAndSounds(
  value: OsNotificationPreferences,
): OsNotificationPreferences {
  return {
    ...value,
    skipWhenFocused: DEFAULT_PREFERENCES.osNotifications.skipWhenFocused,
    categorySounds: DEFAULT_PREFERENCES.osNotifications.categorySounds,
  };
}
