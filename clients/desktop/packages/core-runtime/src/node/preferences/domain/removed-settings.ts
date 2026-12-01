import type {
  ChatEnrichmentMode,
  InAppNotificationPreferences,
  OsNotificationPreferences,
  PreferencesData,
} from '@canopy/protocol/preferences';
import type { DomainPreferencesData } from '../domain-preferences';
import { DEFAULT_PREFERENCES } from './defaults';
import { preferencesNormalizationEnvironment } from './normalization-environment';

/**
 * Settings the Settings redesign removed (2026-11-23). Each one now behaves
 * the default way for everyone: a value saved while the setting existed is
 * reset here, on every load and write, so nobody keeps a choice they can no
 * longer see or change (the product decision for every removed row). The
 * keys stay in `PreferencesData` because their readers still read them.
 *
 * - Settings › General: Mode (Code / Work), Linear and GitHub link previews.
 * - Settings › Appearance: Scrollbars, Worktree diff stats, Dollar-sign math.
 * - Settings › Notifications: Banner placement, Skip system notifications
 *   while focused, per-kind sounds.
 * - Settings › Git: Append or Replace for commit and pull request
 *   instructions, the three generators' plugin pickers, the rebase
 *   resolution model, and the global script timeout (scripts set their own).
 * - Settings › Advanced: Retry transient errors (chats and workflows), the
 *   memory guard's thresholds and idle-timeout bypass, the Code Graph
 *   generation timeout.
 * - Settings › Models: the Orchestrator's workflow thinking level.
 *
 * Two kinds of saved value are kept, because resetting them would send a
 * person's content somewhere they had chosen not to send it: link previews
 * turned off stay off, and a local (Ollama) rebase resolution model stays.
 *
 * This resets the ones in the domain document. Scrollbars and Worktree diff
 * stats are this client's own (CAN-4472), so desktop-shared's
 * `normalizeClientLocalPreferences` holds those two at their defaults, and no
 * domain save writes them.
 */
export function resetRemovedDomainSettings(
  prefs: DomainPreferencesData,
): DomainPreferencesData {
  return {
    ...prefs,
    navigationMode: DEFAULT_PREFERENCES.navigationMode,
    linearChatEnrichmentMode: offOrDefault(
      prefs.linearChatEnrichmentMode,
      DEFAULT_PREFERENCES.linearChatEnrichmentMode,
    ),
    githubChatEnrichmentMode: offOrDefault(
      prefs.githubChatEnrichmentMode,
      DEFAULT_PREFERENCES.githubChatEnrichmentMode,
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
    bypassCodexAppServerIdleTimeoutUnderCriticalPressure:
      DEFAULT_PREFERENCES.bypassCodexAppServerIdleTimeoutUnderCriticalPressure,
    memoryPressureWarningThresholdBytes:
      DEFAULT_PREFERENCES.memoryPressureWarningThresholdBytes,
    memoryPressureCriticalThresholdBytes:
      DEFAULT_PREFERENCES.memoryPressureCriticalThresholdBytes,
    codeGraph: withDefaultCodeGraphTimeout(prefs),
    pipelineAdvisorThinkingLevel:
      DEFAULT_PREFERENCES.pipelineAdvisorThinkingLevel,
  };
}

/**
 * A link preview mode a person turned off stays off: the default looks issue
 * and pull request references up at Linear and GitHub, and resetting it would
 * start those lookups again for someone who opted out and can no longer see
 * the setting. Every other saved mode takes the default.
 */
function offOrDefault(
  saved: ChatEnrichmentMode | undefined,
  fallback: ChatEnrichmentMode | undefined,
): ChatEnrichmentMode | undefined {
  return saved === 'off' ? saved : fallback;
}

/**
 * The rebase resolution model follows the default model, except a saved local
 * (Ollama) one, which stays with its thinking level: resetting it would send
 * conflicted code to whichever provider the default model runs on.
 */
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

/** Code Graph keeps its mode and projects with the default timeout. */
function withDefaultCodeGraphTimeout(
  prefs: Pick<PreferencesData, 'codeGraph'>,
): PreferencesData['codeGraph'] {
  const defaults = DEFAULT_PREFERENCES.codeGraph;
  if (prefs.codeGraph === undefined || defaults === undefined) {
    return prefs.codeGraph;
  }
  return {
    ...prefs.codeGraph,
    generationTimeoutMinutes: defaults.generationTimeoutMinutes,
  };
}

/** In-app notifications in the default corner (bottom right). */
function withoutChosenPlacement(
  value: InAppNotificationPreferences,
): InAppNotificationPreferences {
  return { enabled: value.enabled, categories: value.categories };
}

/** System notifications skip a focused window and use one sound. */
function withDefaultFocusAndSounds(
  value: OsNotificationPreferences,
): OsNotificationPreferences {
  return {
    ...value,
    skipWhenFocused: DEFAULT_PREFERENCES.osNotifications.skipWhenFocused,
    categorySounds: DEFAULT_PREFERENCES.osNotifications.categorySounds,
  };
}
