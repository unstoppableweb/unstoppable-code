import { create } from 'zustand';
import { setReferenceEnrichmentModes } from '@canopy/app-state';
import {
  DEFAULT_GITHUB_CHAT_ENRICHMENT_MODE,
  DEFAULT_ISSUE_TRACKER_CHAT_ENRICHMENT_MODE,
  DEFAULT_LINEAR_CHAT_ENRICHMENT_MODE,
} from '@canopy/desktop-shared/constants/preferences';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  isReferenceEnrichmentMode,
  type ReferenceEnrichmentMode,
  type ReferenceEnrichmentModes,
} from '@canopy/protocol/reference-previews';
import { subscribePreferencesUpdated } from './preferences-events';

interface ChatEnrichmentModes extends ReferenceEnrichmentModes {
  readonly issueTrackers: Readonly<Record<string, ReferenceEnrichmentMode>>;
  readonly otherIssueTrackers: ReferenceEnrichmentMode;
}

const OFF: ChatEnrichmentModes = {
  linear: 'off',
  github: 'off',
  issueTrackers: {},
  otherIssueTrackers: 'off',
};
export const useChatEnrichmentModes = create<ChatEnrichmentModes>(() => OFF);
let initialization: Promise<void> | null = null;
let revision = 0;
let unsubscribeSynced: (() => void) | null = null;
let unsubscribeLocal: (() => void) | null = null;

function normalizeMode(
  value: unknown,
  fallback: ReferenceEnrichmentMode,
): ReferenceEnrichmentMode {
  return value === 'replace' || value === 'hover' || value === 'off'
    ? value
    : fallback;
}

function issueTrackerModes(
  saved: PreferencesData['issueTrackerChatEnrichmentModes'],
): Readonly<Record<string, ReferenceEnrichmentMode>> {
  const modes: Record<string, ReferenceEnrichmentMode> = {};
  for (const [providerId, mode] of Object.entries(saved ?? {})) {
    if (isReferenceEnrichmentMode(mode)) modes[providerId] = mode;
  }
  return modes;
}

function sameModes(
  left: Readonly<Record<string, ReferenceEnrichmentMode>>,
  right: Readonly<Record<string, ReferenceEnrichmentMode>>,
): boolean {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key] === right[key])
  );
}

function applyPreferences(preferences: PreferencesData): void {
  revision += 1;
  const modes: ChatEnrichmentModes = {
    linear: normalizeMode(
      preferences.linearChatEnrichmentMode,
      DEFAULT_LINEAR_CHAT_ENRICHMENT_MODE,
    ),
    github: normalizeMode(
      preferences.githubChatEnrichmentMode,
      DEFAULT_GITHUB_CHAT_ENRICHMENT_MODE,
    ),
    issueTrackers: issueTrackerModes(
      preferences.issueTrackerChatEnrichmentModes,
    ),
    otherIssueTrackers: DEFAULT_ISSUE_TRACKER_CHAT_ENRICHMENT_MODE,
  };
  setReferenceEnrichmentModes(modes);
  const current = useChatEnrichmentModes.getState();
  if (
    current.linear !== modes.linear ||
    current.github !== modes.github ||
    current.otherIssueTrackers !== modes.otherIssueTrackers ||
    !sameModes(current.issueTrackers, modes.issueTrackers)
  ) {
    useChatEnrichmentModes.setState(modes);
  }
}

export function initializeChatEnrichmentModes(): Promise<void> {
  if (initialization !== null) return initialization;
  setReferenceEnrichmentModes(OFF);
  const before = revision;
  unsubscribeSynced = window.api.onPreferencesSynced(applyPreferences);
  unsubscribeLocal = subscribePreferencesUpdated(applyPreferences);
  initialization = (async (): Promise<void> => {
    try {
      const preferences = await window.api.loadPreferences();
      if (revision === before) applyPreferences(preferences);
    } catch {}
  })();
  return initialization;
}

export function disposeChatEnrichmentModes(): void {
  revision += 1;
  unsubscribeSynced?.();
  unsubscribeLocal?.();
  unsubscribeSynced = null;
  unsubscribeLocal = null;
  initialization = null;
  setReferenceEnrichmentModes(OFF);
  useChatEnrichmentModes.setState(OFF);
}
