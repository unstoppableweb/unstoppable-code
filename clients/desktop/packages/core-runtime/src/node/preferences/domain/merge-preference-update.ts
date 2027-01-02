import {
  mergeGitHubStarPromptRecords,
  mergePlanModeHintRecords,
  normalizeGitHubStarPromptRecord,
  normalizePlanModeHintRecord,
} from '@canopy/protocol/onboarding';
import { hasInvalidDefaultBotMode } from '@canopy/protocol/bots/bot-mode';
import {
  compareReleaseVersions,
  parseReleaseVersion,
} from '@canopy/protocol/release-notes';
import {
  hasAcceptedLegalConsent,
  type PreferencesData,
  type PreferencesModelStatus,
} from '@canopy/protocol/preferences';
import type { PreferencesLoadError as PreferencesLoadErrorDetails } from '../codec';
import {
  parseSuggestionsState,
  SUGGESTION_IDS,
} from '@canopy/protocol/suggestions';
import { DEFAULT_PREFERENCES } from './defaults';
import { savedPipelineAdvisorOptOut } from './removed-settings';
import { nextTerminalSettingsRevision } from './terminal-settings';
import {
  isLocalModelChoice,
  normalizeDefaultProvider,
  normalizePersistableModelSelection,
} from './model-normalizers';
import { normalizeOptInTimestamp } from './record-normalizers';
import {
  normalizeOrgSharingNoticesSeen,
  normalizeDomainPreferences,
} from './normalize-preferences';
import type { DomainPreferencesData } from '../domain-preferences';
import { preferencesNormalizationEnvironment } from './normalization-environment';
import { taskModelChoicesAfterPatch } from './task-model-choices';

export interface PreferenceMergeContext {
  readonly loadError: PreferencesLoadErrorDetails | null;
  migrationTimestamp(): string;
}

const USER_SELECTED_MODEL_FLAGS = {
  summaryModel: 'summaryModelSetByUser',
  localMemoryModel: 'localMemoryModelSetByUser',
} as const satisfies Partial<
  Record<keyof PreferencesData, keyof PreferencesData>
>;

const MODEL_SELECTION_PREFERENCE_KEYS = [
  'summaryModel',
  'handoffSummaryModel',
  'worktreeSummaryModel',
  'planDiagramModel',
  'codeReviewModel',
  'prGenerationModel',
  'commitGenerationModel',
  'branchNamingModel',
  'appAdvisorModel',
  'cronGenerationModel',
  'ifCommandGenerationModel',
  'splitPrPlannerModel',
  'agentRebaseResolutionModel',
  'localMemoryModel',
] as const satisfies readonly (keyof PreferencesData)[];

function changedModelStatus(sent: unknown): PreferencesModelStatus {
  const model = normalizePersistableModelSelection(sent);
  return model === null
    ? 'unavailable'
    : preferencesNormalizationEnvironment().status(model);
}

function keepsUnavailableLocalChoice(sent: unknown): boolean {
  return isLocalModelChoice(sent) && changedModelStatus(sent) === 'unavailable';
}

export function mergePreferenceUpdate(
  existing: DomainPreferencesData,
  patch: Partial<DomainPreferencesData>,
  context: PreferenceMergeContext,
): DomainPreferencesData {
  if (existing.planModeHint === undefined) {
    throw new Error(
      'Plan mode hint preferences could not be read; preferences were not changed.',
    );
  }
  if (existing.githubStarPrompt === undefined) {
    throw new Error(
      'GitHub star prompt preferences could not be read; preferences were not changed.',
    );
  }
  if (hasInvalidDefaultBotMode(patch)) throw new Error('Invalid Bot mode.');
  const merged = {
    ...existing,
    ...patch,
    ...savedPipelineAdvisorOptOut(existing),
  };
  if (typeof existing.repeatTaskAutomationSuggestionsEnabled === 'boolean') {
    merged.repeatTaskAutomationSuggestionsEnabled =
      existing.repeatTaskAutomationSuggestionsEnabled;
  } else {
    delete merged.repeatTaskAutomationSuggestionsEnabled;
  }
  if ('suggestions' in patch) {
    const incoming = parseSuggestionsState(patch.suggestions);
    if (incoming === null) throw new Error('Invalid suggestions preferences.');
    const now = new Date().toISOString();
    const dismissed = { ...existing.suggestions.dismissed };
    for (const id of SUGGESTION_IDS) {
      if (dismissed[id] === undefined && incoming.dismissed[id] !== undefined)
        dismissed[id] = now;
    }
    const previousAt = existing.suggestions.lastCornerShownAt;
    const incomingAt = incoming.lastCornerShownAt;
    const advances =
      incomingAt !== undefined &&
      (previousAt === undefined ||
        Date.parse(incomingAt) > Date.parse(previousAt));
    const lastCornerShownAt =
      advances &&
      (previousAt === undefined || Date.parse(now) > Date.parse(previousAt))
        ? now
        : previousAt;
    merged.suggestions = {
      enabled: incoming.enabled,
      dismissed,
      ...(lastCornerShownAt === undefined ? {} : { lastCornerShownAt }),
    };
  } else if (
    typeof patch.repeatTaskAutomationSuggestionsEnabled === 'boolean'
  ) {
    merged.suggestions = {
      ...existing.suggestions,
      enabled: patch.repeatTaskAutomationSuggestionsEnabled,
    };
  }
  if ('planModeHint' in patch) {
    if (context.loadError !== null) {
      throw new Error(
        'Preferences could not be read; the plan mode hint was not changed.',
      );
    }
    const incoming = normalizePlanModeHintRecord(patch.planModeHint);
    if (incoming === undefined) {
      throw new Error('Invalid plan mode hint preferences.');
    }
    merged.planModeHint = mergePlanModeHintRecords(
      existing.planModeHint,
      incoming,
    );
  }
  if ('githubStarPrompt' in patch) {
    if (context.loadError !== null) {
      throw new Error(
        'Preferences could not be read; the GitHub star prompt was not changed.',
      );
    }
    const incoming = normalizeGitHubStarPromptRecord(patch.githubStarPrompt);
    if (incoming === undefined) {
      throw new Error('Invalid GitHub star prompt preferences.');
    }
    merged.githubStarPrompt = mergeGitHubStarPromptRecords(
      existing.githubStarPrompt,
      incoming,
    );
  }
  merged.usageAnalyticsDeclinedAtOnboarding =
    existing.usageAnalyticsDeclinedAtOnboarding;
  if ('orgSharingNoticesSeen' in patch) {
    const incoming = normalizeOrgSharingNoticesSeen(
      patch.orgSharingNoticesSeen,
    );
    if (incoming === undefined) {
      throw new Error('Invalid organization sharing notice preferences.');
    }
    merged.orgSharingNoticesSeen = {
      ...existing.orgSharingNoticesSeen,
      ...incoming,
    };
  }
  merged.homeOnboardingSuggestions = existing.homeOnboardingSuggestions;
  const answer =
    existing.osNotificationOfferAnsweredAt ??
    normalizeOptInTimestamp(patch.osNotificationOfferAnsweredAt);
  if (answer !== undefined) {
    merged.osNotificationOfferAnsweredAt = answer;
  } else if (
    existing.osNotifications.enabled ||
    patch.osNotifications?.enabled === true
  ) {
    merged.osNotificationOfferAnsweredAt = context.migrationTimestamp();
  }
  merged.taskModels = taskModelChoicesAfterPatch(existing, patch);
  for (const modelKey of ['summaryModel', 'localMemoryModel'] as const) {
    const flagKey = USER_SELECTED_MODEL_FLAGS[modelKey];
    if (modelKey in patch && !(flagKey in patch)) merged[flagKey] = true;
  }
  const normalized = normalizeDomainPreferences(merged, 'persisted');
  if (
    !hasAcceptedLegalConsent(existing) &&
    hasAcceptedLegalConsent(normalized)
  ) {
    normalized.usageAnalyticsDeclinedAtOnboarding =
      existing.usageData.productAnalytics &&
      !normalized.usageData.productAnalytics;
  }
  if ('releaseHighlightsLastSeenVersion' in patch) {
    const previous = existing.releaseHighlightsLastSeenVersion;
    const recorded = previous === null ? null : parseReleaseVersion(previous);
    const next = normalized.releaseHighlightsLastSeenVersion;
    const requested = next === null ? null : parseReleaseVersion(next);
    if (
      recorded &&
      (!requested || compareReleaseVersions(requested, recorded) <= 0)
    ) {
      normalized.releaseHighlightsLastSeenVersion = previous;
    }
  }
  let available: DomainPreferencesData | undefined;
  const validateChanges = (): DomainPreferencesData =>
    (available ??= normalizeDomainPreferences(merged));

  for (const key of MODEL_SELECTION_PREFERENCE_KEYS) {
    if (
      key in patch &&
      normalizePersistableModelSelection(patch[key]) !== existing[key]
    ) {
      const status = changedModelStatus(patch[key]);
      if (status === 'unknown') continue;
      if (key === 'handoffSummaryModel' && status === 'unavailable') {
        throw new Error(
          'Choose an available conversation handoff model in Settings.',
        );
      }
      if (keepsUnavailableLocalChoice(patch[key])) continue;
      Object.assign(normalized, { [key]: validateChanges()[key] });
      if (key === 'summaryModel' || key === 'localMemoryModel') {
        const flagKey = USER_SELECTED_MODEL_FLAGS[key];
        Object.assign(normalized, { [flagKey]: validateChanges()[flagKey] });
      }
    }
  }

  for (const [key, providerKey] of [
    ['defaultChatModelByProvider', 'defaultChatProvider'],
    ['defaultWorktreeModelByProvider', 'defaultWorktreeProvider'],
  ] as const) {
    if (!(key in patch)) continue;
    for (const provider of [
      'claude',
      'codex',
      'ollama',
      'antigravity',
      'aiCredits',
    ] as const) {
      const selection = patch[key]?.[provider];
      if (
        normalizePersistableModelSelection(selection?.model) !==
          (existing[key][provider]?.model ?? null) &&
        changedModelStatus(selection?.model) !== 'unknown' &&
        !(
          merged[providerKey] === provider &&
          keepsUnavailableLocalChoice(selection?.model)
        )
      ) {
        Object.assign(normalized[key], {
          [provider]: validateChanges()[key][provider],
        });
      }
    }
  }
  normalized.defaultWorktreeProvider = normalizeDefaultProvider(
    merged.defaultWorktreeProvider,
    normalized.defaultWorktreeModelByProvider,
    DEFAULT_PREFERENCES.defaultWorktreeProvider,
  );
  normalized.defaultChatProvider = normalized.defaultWorktreeProvider;
  normalized.defaultChatModelByProvider = structuredClone(
    normalized.defaultWorktreeModelByProvider,
  );
  normalized.terminalSettingsRevision = nextTerminalSettingsRevision(
    existing,
    normalized,
  );
  return normalized;
}
