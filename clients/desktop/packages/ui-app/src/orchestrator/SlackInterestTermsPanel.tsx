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
import { useSlackConnectionSlot } from './slack-connection-slot';

/** Each term's muted glyph: where it came from, named in its tooltip. */
const ORIGIN_GLYPHS: Record<SlackInterestTermOrigin, AppIcon> = {
  project: FolderIcon,
  repo: RepoIcon,
  pullRequest: GitPullRequestIcon,
  issue: LinearIcon,
  botName: AgentIcon,
  botDescription: NoteIcon,
};

/** The Orchestrator's Slack tab lists the terms it contributes. */
export const ORCHESTRATOR_SLACK_AGENT: SlackInterestAgent = {
  kind: 'orchestrator',
};

/** The Slack tab's copy (CAN-9847). */
export const SLACK_INTEREST_COPY = {
  tab: 'Slack',
  // Topic posts are answered by the person's Orchestrator, even when a Bot's
  // terms matched (CAN-9803 review decisions), so this says "your agent".
  intro: 'Your agent gets notified about Slack posts that mention these terms.',
  // Slack is offered on the computer but doesn't reach it yet; the row above
  // says what to do (Connect, Turn on or Resume).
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
 * An agent's Slack tab (CAN-9847): whether Slack reaches the computer the
 * agent runs on, with Connect (the host's slot), then the terms it
 * contributes to that computer's Slack interest profile: compact chips that
 * wrap, each with a glyph and tooltip saying where it came from and an "x"
 * that removes it after a confirm (CAN-10305). Nothing adds a term. A
 * custom Bot shows it inside Triggers, the Orchestrator as its own tab. Shown only while the host
 * serves the terms and Slack is offered there; the settings dialog hides the
 * tab otherwise. Until the computer listens for Slack, only the connection.
 */
export function SlackInterestTermsPanel({
  agent,
  controls,
  testIdPrefix,
}: SlackInterestTermsPanelProps): JSX.Element | null {
  const prefix = `${testIdPrefix}-slack`;
  const { view } = controls;
  const connectionSlot = useSlackConnectionSlot();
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
      {connectionSlot?.({
        listening: view.status === 'terms',
        onChanged: controls.retry,
        testIdPrefix,
      })}
      <p className="text-s text-pretty fg-secondary">
        {view.status === 'terms'
          ? SLACK_INTEREST_COPY.intro
          : SLACK_INTEREST_COPY.notListeningIntro}
      </p>
      {view.status === 'terms' ? (
        <SlackInterestTerms
          agent={agent}
          controls={controls}
          terms={view.terms}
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
  prefix,
}: {
  readonly agent: SlackInterestAgent;
  readonly controls: SlackInterestTermsControls;
  readonly terms: readonly SlackInterestListedTerm[];
  readonly prefix: string;
}): JSX.Element {
  // A confirmation belongs to the list it was asked from: this unmounts
  // when the tab stops listing terms.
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
              // Masked, so replay hides the term in the chip and in its
              // x's accessible name alike; a click on the x doesn't send
              // that name to analytics either.
              <li
                key={`${term.origin}:${term.text}`}
                className={`flex min-w-0 max-w-full ${REPLAY_MASK_CLASS} ${AUTOCAPTURE_IGNORE_CLASS}`}
                data-testid={`${prefix}-term`}
                data-origin={term.origin}
              >
                {/* The tooltip holds the whole term, which the chip may cut
                    off, and its origin, on a tap too; screen readers read
                    the origin once, from the chip's hidden text. */}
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
                    onRemove={(): void => setConfirming(term.text)}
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
