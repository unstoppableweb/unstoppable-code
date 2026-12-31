import { useEffect } from 'react';
import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type { IssueTrackerSiteConnection } from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  ISSUE_TRACKER_PROVIDERS,
  JIRA_ISSUE_TRACKER,
  jiraReferenceShape,
  parseIssueTrackerLink,
  type IssueTrackerIssueLink,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/issue-trackers';
import type { IssueReferenceShape } from '@canopy/protocol/reference-previews';
import {
  followIssueTrackerSitesInOtherWindows,
  ISSUE_TRACKER_SITES_CHANGED_EVENT,
} from '@/lib/integrationConnectionEvents';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';

export interface JiraSitesState {
  readonly status: 'idle' | 'loaded' | 'failed';
  readonly sites: readonly IssueTrackerSiteConnection[];
}

const NO_SITES: JiraSitesState = { status: 'idle', sites: [] };
const NO_SHAPES: readonly IssueReferenceShape[] = [];
const WITHOUT_JIRA = ISSUE_TRACKER_PROVIDERS.filter(
  ({ id }) => id !== JIRA_ISSUE_TRACKER.id,
);

export const useJiraSitesStore = create<JiraSitesState>(() => NO_SITES);

let latestRead = 0;
let watching = false;
let shapesOf: {
  readonly sites: JiraSitesState['sites'];
  readonly shapes: readonly IssueReferenceShape[];
} | null = null;

export function isJiraOffered(): boolean {
  return useFeatureFlagsStore
    .getState()
    .isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key);
}

export function useJiraEnabled(): boolean {
  return useFeatureFlagsStore((s) =>
    s.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key),
  );
}

export function isIssueTrackerOffered(providerId: string): boolean {
  return providerId !== JIRA_ISSUE_TRACKER.id || isJiraOffered();
}

function trackersWhen(
  jiraEnabled: boolean,
): readonly IssueTrackerProviderDescriptor[] {
  return jiraEnabled ? ISSUE_TRACKER_PROVIDERS : WITHOUT_JIRA;
}

export function offeredIssueTrackers(): readonly IssueTrackerProviderDescriptor[] {
  return trackersWhen(isJiraOffered());
}

export function useOfferedIssueTrackers(): readonly IssueTrackerProviderDescriptor[] {
  return trackersWhen(useJiraEnabled());
}

async function loadJiraSites(): Promise<void> {
  if (!isJiraOffered()) return;
  const read = ++latestRead;
  try {
    const result = await window.api.issueTrackerConnections.list(
      JIRA_ISSUE_TRACKER.id,
    );
    if (read !== latestRead) return;
    if (result.state === 'unavailable')
      useJiraSitesStore.setState({ status: 'failed' });
    else
      useJiraSitesStore.setState({
        status: 'loaded',
        sites: result.state === 'unreadable' ? [] : result.connections,
      });
  } catch (error) {
    reportClientAppError(error);
    if (read === latestRead) useJiraSitesStore.setState({ status: 'failed' });
  }
}

function watchJiraSites(): void {
  if (watching) return;
  watching = true;
  const reload = (): void => void loadJiraSites();
  window.addEventListener(ISSUE_TRACKER_SITES_CHANGED_EVENT, reload);
  followIssueTrackerSitesInOtherWindows();
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
  window.addEventListener('focus', () => {
    if (useJiraSitesStore.getState().status === 'failed') reload();
  });
}

export function ensureJiraSites(): void {
  watchJiraSites();
  if (useJiraSitesStore.getState().status === 'idle') void loadJiraSites();
}

export function useJiraSites(): JiraSitesState {
  const enabled = useJiraEnabled();
  useEffect(() => {
    if (enabled) ensureJiraSites();
  }, [enabled]);
  const known = useJiraSitesStore();
  return enabled ? known : NO_SITES;
}

export function parseOfferedIssueTrackerLink(
  value: string,
): IssueTrackerIssueLink | null {
  return parseIssueTrackerLink(value, {
    isOffered: isIssueTrackerOffered,
    jiraSites: useJiraSitesStore.getState().sites,
  });
}

export function otherIssueTrackerShapes(): readonly IssueReferenceShape[] {
  if (!isJiraOffered()) return NO_SHAPES;
  const { sites } = useJiraSitesStore.getState();
  if (shapesOf?.sites !== sites)
    shapesOf = { sites, shapes: [jiraReferenceShape(sites)] };
  return shapesOf.shapes;
}
