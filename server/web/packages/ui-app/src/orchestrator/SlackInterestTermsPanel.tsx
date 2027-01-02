'use client';

import { useState, type JSX } from 'react';
import type { SlackInterestTermsControls } from '@canopy/app-state';
import type {
  SlackInterestAgent,
  SlackInterestListedTerm,
  SlackInterestTermOrigin,
} from '@canopy/protocol/remote-control/slack-interest-terms';
import {
  Chip,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Notice,
  SettingsRowsSection,
  Stack,
  Tooltip,
} from '@canopy/ui-shared/components';
import {
  AgentIcon,
  FolderIcon,
  GitPullRequestIcon,
  LinearIcon,
  MessageIcon,
  NoteIcon,
  RepoIcon,
  type AppIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { useOptionalCanopyClient } from '@canopy/app-state';
import { DEFAULT_BOT_SETTINGS_COPY } from '../bots/bots-copy';
import { useSlackConnectionSlot } from './slack-connection-slot';

const ORIGIN_GLYPHS: Record<SlackInterestTermOrigin, AppIcon> = {
  project: FolderIcon,
  repo: RepoIcon,
  pullRequest: GitPullRequestIcon,
  issue: LinearIcon,
  botName: AgentIcon,
  botDescription: NoteIcon,
};

export const ORCHESTRATOR_SLACK_AGENT: SlackInterestAgent = {
  kind: 'orchestrator',
};

export const SLACK_INTEREST_COPY = {
  tab: 'Slack',
  intro: 'Your agent gets notified about Slack posts that mention these terms.',
  notListeningIntro:
    'Once Slack is on, your agent gets notified about posts that mention its terms.',
  sectionTitle: 'Terms',
  emptyTitle: 'No terms yet',
  emptyOrchestrator:
    'Terms come from your projects, open pull requests and the Linear issues assigned to you.',
  emptyBot: "Terms come from this Bot's name and description.",
  loadFailed: "Couldn't load Slack terms.",
  unreadable:
    "Couldn't read the terms you removed on this computer, so nothing is shared with Slack until it can.",
  remove: 'Remove',
  removeTerm: (text: string): string => `Remove ${text}`,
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
  readonly readOnly?: boolean;
  readonly agent: SlackInterestAgent;
  readonly controls: SlackInterestTermsControls;
  readonly testIdPrefix: string;
}

export function SlackInterestTermsPanel({
  agent,
  controls,
  readOnly = false,
  testIdPrefix,
}: SlackInterestTermsPanelProps): JSX.Element | null {
  const prefix = `${testIdPrefix}-slack`;
  const { view } = controls;
  const connectionSlot = useSlackConnectionSlot();
  const botsOn = useOptionalCanopyClient()?.capabilities.bots === true;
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
  return (
    <Stack gap="section" data-testid={`${prefix}-panel`}>
      {!readOnly &&
        connectionSlot?.({
          listening: view.status === 'terms',
          onChanged: controls.retry,
          testIdPrefix,
        })}
      <p className="text-s text-pretty fg-secondary">
        {view.status === 'terms'
          ? SLACK_INTEREST_COPY.intro
          : SLACK_INTEREST_COPY.notListeningIntro}
      </p>
      {agent.kind === 'orchestrator' && botsOn ? (
        <p
          className="text-s text-pretty fg-secondary"
          data-testid={`${prefix}-answers-unnamed`}
        >
          {DEFAULT_BOT_SETTINGS_COPY.answersSlack}
        </p>
      ) : null}
      {view.status === 'terms' ? (
        <SlackInterestTerms
          agent={agent}
          controls={controls}
          terms={view.terms}
          readOnly={readOnly}
          prefix={prefix}
        />
      ) : null}
    </Stack>
  );
}

function SlackInterestTerms({
  agent,
  controls,
  terms,
  readOnly,
  prefix,
}: {
  readonly agent: SlackInterestAgent;
  readonly controls: SlackInterestTermsControls;
  readonly readOnly: boolean;
  readonly terms: readonly SlackInterestListedTerm[];
  readonly prefix: string;
}): JSX.Element {
  const [confirming, setConfirming] = useState<string | null>(null);
  const removeFailure =
    controls.removeFailure === null
      ? null
      : controls.removeFailure === 'refused'
        ? SLACK_INTEREST_COPY.removeRefused
        : SLACK_INTEREST_COPY.removeFailed;
  return (
    <>
      {removeFailure === null ? null : (
        <Notice
          intent="attention"
          announcement="assertive"
          data-testid={`${prefix}-remove-failure`}
        >
          {removeFailure}
        </Notice>
      )}
      {terms.length === 0 ? (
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
          <ul className="flex flex-wrap gap-1.5">
            {terms.map((term) => (
              <li
                key={`${term.origin}:${term.text}`}
                className={`flex min-w-0 max-w-full ${REPLAY_MASK_CLASS} ${AUTOCAPTURE_IGNORE_CLASS}`}
                data-testid={`${prefix}-term`}
                data-origin={term.origin}
              >
                <Tooltip
                  label={
                    <>
                      <span className={REPLAY_MASK_CLASS}>{term.text}</span>
                      {` · ${SLACK_INTEREST_COPY.origins[term.origin]}`}
                    </>
                  }
                  className="max-w-full"
                  showOnTouch
                >
                  <Chip
                    icon={ORIGIN_GLYPHS[term.origin]}
                    onRemove={
                      readOnly
                        ? undefined
                        : (): void => setConfirming(term.text)
                    }
                    removeLabel={SLACK_INTEREST_COPY.removeTerm(term.text)}
                    removeTestId={`${prefix}-remove`}
                    disabled={controls.removing !== null}
                  >
                    {term.text}
                    <span className="sr-only">
                      {`, ${SLACK_INTEREST_COPY.origins[term.origin]}`}
                    </span>
                  </Chip>
                </Tooltip>
              </li>
            ))}
          </ul>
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
    </>
  );
}
