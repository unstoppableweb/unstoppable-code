'use client';

import { useEffect, useState, type JSX } from 'react';
import type { SlackInterestTermsControls } from '@canopy/app-state';
import type {
  SlackInterestAgent,
  SlackInterestTermOrigin,
} from '@canopy/protocol/remote-control/slack-interest-terms';
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Notice,
  SettingsRowsRow,
  SettingsRowsSection,
  Stack,
} from '@canopy/ui-shared/components';
import { MessageIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

/** The Orchestrator's Slack tab lists the terms it contributes. */
export const ORCHESTRATOR_SLACK_AGENT: SlackInterestAgent = {
  kind: 'orchestrator',
};

/** The Slack tab's copy (CAN-9847). */
export const SLACK_INTEREST_COPY = {
  tab: 'Slack',
  // Topic posts are answered by the person's Orchestrator, even when a Bot's
  // terms matched (CAN-9803 review decisions), so this says "your agent".
  intro:
    "Untagged Slack posts that mention these terms can reach your agent. They come from your connected work. A term you remove isn't shared again.",
  sectionTitle: 'Terms',
  emptyTitle: 'No terms yet',
  emptyOrchestrator:
    'Terms come from your projects, open pull requests and the Linear issues assigned to you.',
  emptyBot: "Terms come from this Bot's name and description.",
  loadFailed: "Couldn't load Slack terms.",
  unreadable:
    "Couldn't read the terms you removed on this computer, so nothing is shared with Slack until it can.",
  remove: 'Remove',
  // The web stores terms without their agent, so a removed text is left out
  // for every agent (CAN-9803).
  removeConfirmBody:
    "Slack posts that mention it won't reach your agents through this term. It isn't shared again for any agent, and you can't add it back.",
  removeRefused: "Couldn't save the removal on this computer.",
  removeFailed: "Couldn't remove the term. Try again.",
  origins: {
    project: 'Project',
    repo: 'Repository',
    pullRequest: 'Pull request',
    issue: 'Linear issue',
    botName: 'Bot name',
    botDescription: 'Bot description',
  } satisfies Record<SlackInterestTermOrigin, string>,
} as const;

export interface SlackInterestTermsPanelProps {
  readonly agent: SlackInterestAgent;
  readonly controls: SlackInterestTermsControls;
  readonly testIdPrefix: string;
}

/**
 * An agent's Slack tab (CAN-9847): the terms it contributes to the Slack
 * interest profile of the computer it runs on, each with where it came from,
 * and Remove. Nothing adds a term. Shown only while the host serves the terms
 * and Slack is enabled there; the settings dialog hides the tab otherwise.
 */
export function SlackInterestTermsPanel({
  agent,
  controls,
  testIdPrefix,
}: SlackInterestTermsPanelProps): JSX.Element | null {
  const prefix = `${testIdPrefix}-slack`;
  const [confirming, setConfirming] = useState<string | null>(null);
  const { view } = controls;
  // A confirmation belongs to the list it was asked from.
  useEffect(() => {
    if (view.status !== 'terms') setConfirming(null);
  }, [view.status]);
  if (view.status === 'hidden') return null;
  if (view.status === 'failed' || view.status === 'unreadable')
    return (
      <ErrorState
        space="panel"
        message={
          view.status === 'failed'
            ? SLACK_INTEREST_COPY.loadFailed
            : SLACK_INTEREST_COPY.unreadable
        }
        onRetry={controls.retry}
        retrying={controls.loading}
        testId={`${prefix}-${view.status}`}
        retryTestId={`${prefix}-retry`}
      />
    );
  const removeFailure =
    controls.removeFailure === null
      ? null
      : controls.removeFailure === 'refused'
        ? SLACK_INTEREST_COPY.removeRefused
        : SLACK_INTEREST_COPY.removeFailed;
  return (
    <Stack gap="section" data-testid={`${prefix}-panel`}>
      <p className="text-s text-pretty fg-secondary">
        {SLACK_INTEREST_COPY.intro}
      </p>
      {removeFailure === null ? null : (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid={`${prefix}-remove-failure`}
        >
          {removeFailure}
        </Notice>
      )}
      {view.terms.length === 0 ? (
        <EmptyState
          testId={`${prefix}-empty`}
          art={MessageIcon}
          title={SLACK_INTEREST_COPY.emptyTitle}
          subtitle={
            agent.kind === 'bot'
              ? SLACK_INTEREST_COPY.emptyBot
              : SLACK_INTEREST_COPY.emptyOrchestrator
          }
        />
      ) : (
        <SettingsRowsSection
          title={SLACK_INTEREST_COPY.sectionTitle}
          dataTestId={`${prefix}-terms`}
        >
          {view.terms.map((term) => (
            <SettingsRowsRow
              key={`${term.origin}:${term.text}`}
              label={<span className={REPLAY_MASK_CLASS}>{term.text}</span>}
              description={SLACK_INTEREST_COPY.origins[term.origin]}
              dataTestId={`${prefix}-term`}
              control={
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={(): void => setConfirming(term.text)}
                  disabled={controls.removing !== null}
                  data-testid={`${prefix}-remove`}
                >
                  {SLACK_INTEREST_COPY.remove}
                </Button>
              }
            />
          ))}
        </SettingsRowsSection>
      )}
      {confirming === null ? null : (
        <ConfirmDialog
          title={
            <>
              Remove <span className={REPLAY_MASK_CLASS}>{confirming}</span>?
            </>
          }
          message={SLACK_INTEREST_COPY.removeConfirmBody}
          confirmLabel={SLACK_INTEREST_COPY.remove}
          destructive
          focusCancel
          onConfirm={(): void => {
            controls.remove(confirming);
            setConfirming(null);
          }}
          onCancel={(): void => setConfirming(null)}
          dataTestId={`${prefix}-remove-dialog`}
          confirmTestId={`${prefix}-remove-confirm`}
          cancelTestId={`${prefix}-remove-cancel`}
        />
      )}
    </Stack>
  );
}
