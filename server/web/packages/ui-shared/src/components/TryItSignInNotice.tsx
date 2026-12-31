'use client';

import type { JSX, MouseEvent, ReactNode } from 'react';
import type { TryItSignInGateState } from '@canopy/protocol/try-it/continuation';
import { Notice, NoticeButton } from '../primitives/Notice';
import { Button } from '../primitives/Button';

export interface TryItSignInAction {
  href?: string;
  onActivate?: (activation: { newTab: boolean }) => void;
}

export interface TryItSetupAction {
  requiresSignIn: boolean;
  route: 'embedded' | 'external';
  onActivate: () => void;
  onActivateExternal?: () => void;
  onCancel?: () => void;
}

export interface TryItSignInNoticeProps {
  state: TryItSignInGateState;
  capabilityName: string;
  promptSaved?: boolean;
  retry?: 'authentication' | 'continuation' | 'setup';
  errorMessage?: string;
  continuation?: 'send' | 'select';
  needsCredits?: boolean;
  signIn?: TryItSignInAction;
  createAccount?: TryItSignInAction;
  onRetryContinuation?: () => void;
  setup?: TryItSetupAction;
  disabled?: boolean;
  testId?: string;
}

function AuthControl({
  action,
  variant,
  disabled,
  testId,
  children,
}: {
  action: TryItSignInAction;
  variant: 'primary' | 'secondary';
  disabled: boolean;
  testId: string;
  children: ReactNode;
}): JSX.Element {
  if (action.href === undefined) {
    return (
      <NoticeButton
        variant={variant}
        disabled={disabled}
        onClick={() => action.onActivate?.({ newTab: false })}
        data-testid={testId}
      >
        {children}
      </NoticeButton>
    );
  }
  if (disabled) {
    return (
      <Button
        href=""
        disabled
        variant={variant}
        size="sm"
        disabledAppearance="dimmed"
        className="max-w-full whitespace-nowrap"
        data-testid={testId}
      >
        {children}
      </Button>
    );
  }
  const activate = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (event.button === 0 || event.button === 1)
      action.onActivate?.({
        newTab:
          event.button === 1 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey,
      });
  };
  return (
    <Button
      href={action.href}
      rel="noopener"
      variant={variant}
      size="sm"
      className="max-w-full whitespace-nowrap"
      target={undefined}
      onClick={activate}
      onAuxClick={activate}
      data-testid={testId}
    >
      {children}
    </Button>
  );
}

function SetupActions({
  setup,
  label,
  disabled,
  testId,
  primaryTestId,
}: {
  setup: TryItSetupAction;
  label: string;
  disabled: boolean;
  testId: string;
  primaryTestId: string;
}): JSX.Element {
  const external =
    setup.requiresSignIn &&
    setup.route === 'embedded' &&
    setup.onActivateExternal !== undefined
      ? setup.onActivateExternal
      : undefined;
  return (
    <>
      {external && (
        <NoticeButton
          variant="secondary"
          disabled={disabled}
          onClick={external}
          data-testid={`${testId}-authorize-external`}
        >
          Open in default browser
        </NoticeButton>
      )}
      <NoticeButton
        variant="primary"
        disabled={disabled}
        onClick={setup.onActivate}
        data-testid={primaryTestId}
      >
        {label}
      </NoticeButton>
    </>
  );
}

export function TryItSignInNotice({
  state,
  capabilityName,
  promptSaved = false,
  retry = 'authentication',
  errorMessage,
  continuation = 'send',
  needsCredits = false,
  signIn,
  createAccount,
  onRetryContinuation,
  setup,
  disabled = false,
  testId = 'try-it-sign-in-notice',
}: TryItSignInNoticeProps): JSX.Element | null {
  if (state === 'hidden') return null;
  const common = { 'data-testid': testId, 'data-state': state };
  const selectOnly = continuation === 'select';

  if (state === 'sign-in') {
    const actions =
      signIn || createAccount ? (
        <>
          {createAccount && (
            <AuthControl
              action={createAccount}
              variant="secondary"
              disabled={disabled}
              testId={`${testId}-create-account`}
            >
              Create an account
            </AuthControl>
          )}
          {signIn && (
            <AuthControl
              action={signIn}
              variant="primary"
              disabled={disabled}
              testId={`${testId}-sign-in`}
            >
              Log in to continue
            </AuthControl>
          )}
        </>
      ) : undefined;
    const creditsBody = `${capabilityName} needs an account and AI Credits.`;
    return promptSaved ? (
      <Notice
        {...common}
        title={`Log in to use ${capabilityName}`}
        actions={actions}
      >
        {needsCredits
          ? creditsBody
          : selectOnly
            ? 'Your prompt stays in the composer. Send it after you log in.'
            : 'Your prompt is saved so you can continue after login.'}
      </Notice>
    ) : (
      <Notice {...common} actions={actions}>
        {needsCredits ? creditsBody : <>Log in to use {capabilityName}.</>}
      </Notice>
    );
  }

  if (state === 'signing-in') {
    return <Notice {...common}>Logging in…</Notice>;
  }

  if (state === 'continuing') {
    return (
      <Notice {...common}>
        {selectOnly
          ? `Setting up ${capabilityName}…`
          : 'Continuing your prompt…'}
      </Notice>
    );
  }

  if (state === 'authorizing') {
    return (
      <Notice
        {...common}
        actions={
          setup?.onCancel ? (
            <NoticeButton
              variant="secondary"
              onClick={setup.onCancel}
              data-testid={`${testId}-cancel`}
            >
              Cancel
            </NoticeButton>
          ) : undefined
        }
      >
        {setup?.requiresSignIn === false
          ? `Connecting ${capabilityName}…`
          : `Waiting for ${capabilityName} login…`}
      </Notice>
    );
  }

  if (state === 'setup-required' && setup) {
    const verb = setup.requiresSignIn ? 'Authorize' : 'Connect';
    return (
      <Notice
        {...common}
        title={`${verb} ${capabilityName}`}
        actions={
          <SetupActions
            setup={setup}
            label={verb}
            disabled={disabled}
            testId={testId}
            primaryTestId={`${testId}-authorize`}
          />
        }
      >
        {selectOnly
          ? setup.requiresSignIn
            ? `Authorize ${capabilityName}, then send your prompt.`
            : `Connect ${capabilityName}, then send your prompt.`
          : setup.requiresSignIn
            ? `Your prompt is saved and continues after you authorize ${capabilityName}.`
            : `Your prompt is saved and continues after ${capabilityName} connects.`}
      </Notice>
    );
  }

  if (state === 'setup-required') {
    return (
      <Notice {...common} intent="attention" title="You're signed in">
        {capabilityName} still needs setup before this prompt can run.
      </Notice>
    );
  }

  if (retry === 'setup') {
    return (
      <Notice
        {...common}
        data-retry="setup"
        intent="attention"
        title={
          setup?.requiresSignIn === false
            ? "Connection didn't finish"
            : "Authorization didn't finish"
        }
        actions={
          setup ? (
            <SetupActions
              setup={setup}
              label="Try again"
              disabled={disabled}
              testId={testId}
              primaryTestId={`${testId}-retry`}
            />
          ) : undefined
        }
      >
        {errorMessage ?? `${capabilityName} still needs setup.`}
      </Notice>
    );
  }

  if (retry === 'continuation') {
    return (
      <Notice
        {...common}
        data-retry="continuation"
        intent="attention"
        title={
          selectOnly
            ? `Couldn't set up ${capabilityName}`
            : "Your prompt couldn't continue"
        }
        actions={
          onRetryContinuation ? (
            <NoticeButton
              variant="primary"
              disabled={disabled}
              onClick={onRetryContinuation}
              data-testid={`${testId}-retry`}
            >
              Try again
            </NoticeButton>
          ) : undefined
        }
      >
        {errorMessage ??
          (selectOnly ? 'Your prompt is still in the composer.' : null)}
      </Notice>
    );
  }

  return (
    <Notice
      {...common}
      data-retry="authentication"
      intent="attention"
      title="Login didn't finish"
      actions={
        signIn ? (
          <AuthControl
            action={signIn}
            variant="primary"
            disabled={disabled}
            testId={`${testId}-retry`}
          >
            Try again
          </AuthControl>
        ) : undefined
      }
    >
      {capabilityName} still needs an account.
    </Notice>
  );
}
