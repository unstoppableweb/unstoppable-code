import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import type {
  CoreIntegrationIssueTrackerIssueReadParams,
  CoreIntegrationIssueTrackerIssueReadResult,
  CoreIntegrationIssueTrackerKeyPrefixesListParams,
  CoreIntegrationIssueTrackerKeyPrefixesListResult,
  IssueTrackerInEffect,
} from '@canopy/protocol/canopy-core';
import { isDesktopEgressGuarded } from '../local-only/egress-policy';
import {
  runIssueTrackerPeerOperation,
  withTrackerChoice,
} from './daemon-linear-issue-search-route';

const ISSUE_READ_QUERY = 'core.integration.issueTracker.issue.read';
const IN_EFFECT_QUERY = 'core.integration.issueTracker.inEffect.get';
const KEY_PREFIXES_QUERY = 'core.integration.issueTracker.keyPrefixes.list';

const DAEMON_ISSUE_TRACKER_READ_DEADLINE_MS = 45_000;
const DAEMON_ISSUE_TRACKER_IN_EFFECT_DEADLINE_MS = 5_000;

export function withEgressGuard<T extends object>(
  params: T,
): T & { readonly requireGuardedEgress?: boolean } {
  return isDesktopEgressGuarded()
    ? { ...params, requireGuardedEgress: true }
    : params;
}

export function readIssueTrackerIssueOnDaemon(
  params: CoreIntegrationIssueTrackerIssueReadParams,
): Promise<CoreIntegrationIssueTrackerIssueReadResult> {
  return runIssueTrackerPeerOperation(
    ISSUE_READ_QUERY,
    DAEMON_ISSUE_TRACKER_READ_DEADLINE_MS,
    (client, options) => client.query(ISSUE_READ_QUERY, params, options),
  );
}

export function listIssueTrackerKeyPrefixesOnDaemon({
  trackerChoiceOffered = false,
  ...params
}: CoreIntegrationIssueTrackerKeyPrefixesListParams): Promise<CoreIntegrationIssueTrackerKeyPrefixesListResult> {
  return runIssueTrackerPeerOperation(
    KEY_PREFIXES_QUERY,
    DAEMON_ISSUE_TRACKER_READ_DEADLINE_MS,
    (client, options) =>
      withTrackerChoice(trackerChoiceOffered, (choice) =>
        client.query(KEY_PREFIXES_QUERY, { ...params, ...choice }, options),
      ),
  );
}

async function queryIssueTrackerInEffect(
  projectId: string,
  choiceOffered: boolean,
): Promise<IssueTrackerInEffect> {
  const { inEffect } = await runIssueTrackerPeerOperation(
    IN_EFFECT_QUERY,
    DAEMON_ISSUE_TRACKER_IN_EFFECT_DEADLINE_MS,
    (client, options) =>
      withTrackerChoice(choiceOffered, (choice) =>
        client.query(IN_EFFECT_QUERY, { projectId, ...choice }, options),
      ),
  );
  return inEffect;
}

export async function readProjectIssueTrackerInEffect(
  projectId: string,
  choiceOffered: boolean,
): Promise<IssueTrackerInEffect | null> {
  try {
    return await queryIssueTrackerInEffect(projectId, choiceOffered);
  } catch (error) {
    reportMainAppError(error, { source: 'issue-tracker-in-effect' });
  }
  try {
    return await queryIssueTrackerInEffect(projectId, choiceOffered);
  } catch (error) {
    reportMainAppError(error, { source: 'issue-tracker-in-effect' });
    return null;
  }
}
