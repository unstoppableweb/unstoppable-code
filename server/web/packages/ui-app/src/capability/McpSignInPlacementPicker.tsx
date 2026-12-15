'use client';

import { useId, type JSX } from 'react';
import { WORKSPACE_LABEL_PLURAL } from '@canopy/protocol';
import {
  ChoiceField,
  Notice,
  NoticeButton,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type {
  McpSignInPlacementChoice as Choice,
  McpSignInPlacementOutcome,
} from './mcp-sign-in-placement';

const PROJECTS_NOUN = WORKSPACE_LABEL_PLURAL.toLowerCase();

/** The scope a new account may go to, while the host can read it. */
export interface McpSignInPlacementScope {
  /** `Personal` or the organization's name. */
  readonly scopeLabel: string;
  /** The account all projects use now, when there is one. */
  readonly holderName: string | null;
}

/** The choice beside a sign-in, with the person's pick. */
export interface McpSignInPlacementOffer extends McpSignInPlacementScope {
  readonly choice: Choice;
  readonly onChoice: (choice: Choice) => void;
}

/**
 * "All projects in <scope>" or "Specific projects" for an account being
 * signed in to (CAN-8552), beside Connect and in Add another account.
 */
export function McpSignInPlacementPicker({
  offer,
  disabled = false,
  testId,
}: {
  readonly offer: McpSignInPlacementOffer;
  readonly disabled?: boolean;
  readonly testId: string;
}): JSX.Element {
  const name = useId();
  const { scopeLabel, holderName, choice, onChoice } = offer;
  return (
    <fieldset
      className="flex flex-col gap-1"
      disabled={disabled}
      data-testid={testId}
    >
      <legend className="text-s fg-secondary">Use this account in</legend>
      <ChoiceField
        kind="radio"
        name={name}
        checked={choice === 'all'}
        onChange={(): void => onChoice('all')}
        label={
          <>
            {`All ${PROJECTS_NOUN} in `}
            <span className={REPLAY_MASK_CLASS}>{scopeLabel}</span>
          </>
        }
        description={
          holderName === null ? (
            `Includes new ${PROJECTS_NOUN}. Scheduled runs keep the accounts they have.`
          ) : (
            <>
              {'Replaces '}
              <span className={REPLAY_MASK_CLASS}>{holderName}</span>
              {` where it was added for all ${PROJECTS_NOUN}. Includes new ${PROJECTS_NOUN}.`}
            </>
          )
        }
        data-testid={`${testId}-all`}
      />
      <ChoiceField
        kind="radio"
        name={name}
        checked={choice === 'specific'}
        onChange={(): void => onChoice('specific')}
        label={`Specific ${PROJECTS_NOUN}`}
        description="Choose them once you've logged in."
        data-testid={`${testId}-specific`}
      />
    </fieldset>
  );
}

function outcomeText(
  outcome: McpSignInPlacementOutcome,
  scope: JSX.Element,
): JSX.Element {
  switch (outcome) {
    case 'placed':
      return (
        <>
          {`Added to all ${PROJECTS_NOUN} in `}
          {scope}.
        </>
      );
    case 'scope-switched':
      return (
        <>
          {'You switched away from '}
          {scope}
          {` while logging in, so this account wasn't added to all ${PROJECTS_NOUN} there. Choose its ${PROJECTS_NOUN} below.`}
        </>
      );
    case 'held':
      return (
        <>
          {`Another account became the one all ${PROJECTS_NOUN} in `}
          {scope}
          {` use while you logged in, so this one wasn't added. Choose its ${PROJECTS_NOUN} below.`}
        </>
      );
    case 'failed':
      return (
        <>
          {`Couldn't add this account to all ${PROJECTS_NOUN} in `}
          {scope}
          {`. Check its ${PROJECTS_NOUN} below.`}
        </>
      );
    case 'expired':
      return (
        <>
          {`Logging in took too long, so this account wasn't added to all ${PROJECTS_NOUN} in `}
          {scope}
          {`. Choose its ${PROJECTS_NOUN} below.`}
        </>
      );
  }
}

/** What a sign-in's "All projects" choice came to, until dismissed. */
export function McpSignInPlacementNotice({
  outcome,
  scopeLabel,
  onDismiss,
}: {
  readonly outcome: McpSignInPlacementOutcome;
  readonly scopeLabel: string;
  readonly onDismiss: () => void;
}): JSX.Element {
  return (
    <Notice
      role="status"
      intent={outcome === 'placed' ? 'neutral' : 'attention'}
      data-testid="mcp-sign-in-placement-notice"
      actions={<NoticeButton onClick={onDismiss}>Dismiss</NoticeButton>}
    >
      {outcomeText(
        outcome,
        <span className={REPLAY_MASK_CLASS}>{scopeLabel}</span>,
      )}
    </Notice>
  );
}
