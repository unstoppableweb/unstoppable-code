'use client';

import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';
import type {
  ConsentActionState,
  ConsentRequestErrorReason,
} from './consent-types';

type ErrorCopy = { title: string; message: string };

const REQUEST_ERROR_COPY: Record<ConsentRequestErrorReason, ErrorCopy> = {
  invalid_client: {
    title: "Can't connect this agent",
    message:
      "The app asking to connect isn't recognized. Check the agent's setup and try again.",
  },
  invalid_redirect_uri: {
    title: "This agent can't receive the result",
    message:
      "The address the agent asked to return to isn't one it registered. Check its setup and try again.",
  },
  invalid_request: {
    title: 'This request is incomplete',
    message:
      'The request from the agent is incomplete. Start connecting again from the agent.',
  },
};

export function ConsentErrorState({
  reason,
}: {
  reason: ConsentRequestErrorReason;
}): JSX.Element {
  const copy = REQUEST_ERROR_COPY[reason];
  return (
    <div data-testid={`consent-error-${reason}`}>
      <Notice
        errorSource="consent-state-title"
        intent="destructive"
        title={copy.title}
      >
        {copy.message}
      </Notice>
    </div>
  );
}

export function ConsentUnavailableState(): JSX.Element {
  return (
    <div data-testid="consent-unavailable">
      <Notice
        intent="attention"
        title="Too many connection requests right now."
      >
        Try again in a minute.
      </Notice>
    </div>
  );
}

export function ConsentActionFeedback({
  state,
  overLimit = false,
  maxTools = 80,
}: {
  state: ConsentActionState;
  overLimit?: boolean;
  maxTools?: number;
}): JSX.Element | null {
  if (state.status === 'idle') return null;
  if (state.status === 'request_error') {
    return <ConsentErrorState reason={state.reason} />;
  }
  if (state.status === 'unavailable') return <ConsentUnavailableState />;

  const message =
    state.status === 'expired'
      ? 'This request expired. Start connecting again from your agent.'
      : state.status === 'invalid_policy'
        ? overLimit
          ? `This connection would enable more than ${maxTools} tools. Turn off some tools and try again.`
          : "This access can't be granted. Turn off some tools and try again."
        : "Couldn't connect. Try again.";

  return (
    <div data-testid="consent-action-error">
      <Notice errorSource="consent-action-feedback" intent="destructive">
        {message}
      </Notice>
    </div>
  );
}
