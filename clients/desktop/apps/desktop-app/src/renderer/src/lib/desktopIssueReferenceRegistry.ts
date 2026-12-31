import { useMemo } from 'react';
import {
  LINEAR_PREVIEW_CACHE_LIMITS,
  useLinearPreviewStore,
} from '@canopy/app-state';
import {
  createStoreIssueTracker,
  issueTrackerRegistry,
  LINEAR_REFERENCE_TRACKER,
  useTrackerCatalogs,
  type IssueReferenceRegistry,
  type IssueReferenceTracker,
} from '@canopy/ui-app';
import {
  createJiraIssueTracker,
  type JiraLinkSite,
} from '@canopy/protocol/canopy-core';
import {
  JIRA_ISSUE_KEY_TOKEN,
  type IssueTrackerChoice,
} from '@canopy/protocol/reference-previews';
import { JiraIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useJiraEnabled, useJiraSites } from './offeredIssueTrackers';
import {
  useIsProjectIssueTrackerUnknown,
  useProjectIssueTracker,
} from './projectIssueTracker';

function useProjectIssueTrackerChoice(
  projectId: string | null,
): IssueTrackerChoice | null {
  const project = useProjectIssueTracker(projectId)?.providerId ?? null;
  const unknown = useIsProjectIssueTrackerUnknown(projectId);
  return useMemo(
    (): IssueTrackerChoice | null =>
      unknown ? null : { project, organization: null },
    [project, unknown],
  );
}

function jiraReferenceTracker(
  sites: readonly JiraLinkSite[],
): IssueReferenceTracker {
  return createStoreIssueTracker({
    descriptor: createJiraIssueTracker(sites),
    keyToken: JIRA_ISSUE_KEY_TOKEN,
    Icon: JiraIcon,
    freshMs: LINEAR_PREVIEW_CACHE_LIMITS.freshMs,
    perProject: true,
    useStore: useLinearPreviewStore,
  });
}

export function desktopIssueReferenceRegistry(
  jiraSites: readonly JiraLinkSite[] | null,
): IssueReferenceRegistry {
  const jira = jiraReferenceTracker(jiraSites ?? []);
  const known = [LINEAR_REFERENCE_TRACKER, jira];
  return {
    ...issueTrackerRegistry(
      jiraSites === null ? [LINEAR_REFERENCE_TRACKER] : known,
      useProjectIssueTrackerChoice,
    ),
    useCatalogs: (isEnabled, projectId) =>
      useTrackerCatalogs(
        known,
        (id) => (id !== jira.id || jiraSites !== null) && isEnabled(id),
        projectId,
      ),
  };
}

export function useDesktopIssueReferenceRegistry(): IssueReferenceRegistry {
  const enabled = useJiraEnabled();
  const { sites } = useJiraSites();
  return useMemo(
    () => desktopIssueReferenceRegistry(enabled ? sites : null),
    [enabled, sites],
  );
}
