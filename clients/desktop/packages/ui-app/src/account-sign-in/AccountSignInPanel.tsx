import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  AccountSignInStepRequest,
  DesktopSignInErrorCode,
  DesktopSignInOptions,
  DesktopSignInProviderId,
} from '@canopy/protocol/canopy-server/desktop-sign-in';
import { PASSWORD_MIN_LENGTH } from '@canopy/protocol/settings/account';
import {
  AuthProviderButton,
  Button,
  Divider,
  FieldButton,
  Inline,
  FormField,
  Notice,
  OneTimeCodeInput,
  Stack,
  TextInput,
} from '@canopy/ui-shared/components';
import { EyeIcon, EyeOffIcon } from '@canopy/ui-shared/icons/AppIcons';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';
import {
  ACCOUNT_SIGN_IN_LOG_IN,
  ACCOUNT_SIGN_IN_NO_METHOD_BODY,
  ACCOUNT_SIGN_IN_NO_METHOD_TITLE,
  ACCOUNT_SIGN_IN_PASSWORD_HINT,
  ACCOUNT_SIGN_IN_RESEND_NOTICE,
  ACCOUNT_SIGN_IN_RESET_DONE_NOTICE,
  ACCOUNT_SIGN_IN_SIGNUP_NEXT,
  ACCOUNT_SIGN_IN_TWO_FACTOR_HINT,
  ACCOUNT_SIGN_IN_UNVERIFIED_NEXT,
  ACCOUNT_SIGN_IN_VERIFIED_NOTICE,
  accountSignInErrorCopy,
} from './account-sign-in-copy';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

/** Marks the reset notice, whose address renders in its own blocked span. */
const RESET_SENT_NOTICE = 'reset-sent';

const EMAIL_CODE_LENGTH = 6;

/** Each step's one-line intro, as the web login steps open (no eyebrow). */
function StepIntro({ children }: { children: ReactNode }): JSX.Element {
  return <p className="text-s font-medium fg-primary">{children}</p>;
}

/**
 * How one host step ended, as the account screen needs it. The host owns
 * what a sign-in does (storing the credential, announcing it, closing the
 * surface); the screen only moves between its own steps.
 */
export type AccountSignInStepOutcome =
  | { readonly outcome: 'signed_in' }
  | { readonly outcome: 'two_factor_required' }
  | { readonly outcome: 'verification_required' }
  | { readonly outcome: 'ok' }
  | {
      readonly outcome: 'refused';
      readonly error: DesktopSignInErrorCode;
      readonly retryAfterSeconds?: number;
    }
  /** A failure outside the server's vocabulary, already worded by the host. */
  | { readonly outcome: 'failed'; readonly message: string }
  /** Cancelled or replaced; shows nothing. */
  | { readonly outcome: 'cancelled' };

/** The host adapter (CAN-10018). Transport differences stay behind it. */
export interface AccountSignInHost {
  readonly runStep: (
    request: AccountSignInStepRequest,
  ) => Promise<AccountSignInStepOutcome>;
  /** Ends a browser wait or a pending second factor. */
  readonly cancel: () => Promise<void>;
}

export interface AccountSignInPanelProps {
  readonly options: DesktopSignInOptions;
  readonly host: AccountSignInHost;
  /** Blocks every control, for a host that cannot store a credential. */
  readonly disabled?: boolean;
  /**
   * The host still has a step in flight (for example a cancelled one that
   * has not settled yet), so a new step would be refused; controls wait.
   */
  readonly hostBusy?: boolean;
  /** Reports a step in flight, so a host dialog stays open meanwhile. */
  readonly onPendingChange?: (pending: boolean) => void;
  /**
   * Reports which step shows, so a host keeps its own lead line and other
   * ways in (an API key) on the method list only.
   */
  readonly onStepChange?: (step: AccountSignInStepKind) => void;
  /** Focus target for a host dialog's initial focus. */
  readonly firstControlRef?: RefObject<HTMLButtonElement | null>;
  /** Focus target when the server offers no provider button (email only). */
  readonly emailFieldRef?: RefObject<HTMLInputElement | null>;
}

export type AccountSignInStepKind = Step['kind'];

type Step =
  | { kind: 'signin' }
  | { kind: 'signup' }
  | { kind: 'verify' }
  | { kind: 'forgot' }
  | { kind: 'reset' }
  | { kind: 'browser'; provider: DesktopSignInProviderId }
  | { kind: 'two-factor' };

function PasswordField({
  label,
  description,
  value,
  onChange,
  autoComplete,
  visible,
  onToggleVisible,
  disabled,
  testId,
}: {
  label: string;
  description?: string;
  value: string;
  onChange: (next: string) => void;
  autoComplete: 'current-password' | 'new-password';
  visible: boolean;
  onToggleVisible: () => void;
  disabled: boolean;
  testId: string;
}): JSX.Element {
  return (
    <FormField label={label} description={description}>
      {(control) => (
        <TextInput
          {...control}
          data-testid={testId}
          type={visible ? 'text' : 'password'}
          required
          autoComplete={autoComplete}
          minLength={
            autoComplete === 'new-password' ? PASSWORD_MIN_LENGTH : undefined
          }
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
          trailing={
            <FieldButton
              tone="ghost"
              aria-pressed={visible}
              aria-label="Show password"
              tooltip={visible ? 'Hide password' : 'Show password'}
              icon={visible ? <EyeOffIcon /> : <EyeIcon />}
              disabled={disabled}
              onClick={onToggleVisible}
              data-testid={`${testId}-toggle`}
            />
          }
        />
      )}
    </FormField>
  );
}

function StepFooter({ children }: { children: ReactNode }): JSX.Element {
  return <p className="text-s text-center fg-secondary">{children}</p>;
}

/**
 * The in-app account screen (CAN-10018): every sign-in method the connected
 * server offers, plus the Canopy-owned email steps and the second factor, in
 * one surface for every entry point. Identity providers run in the system
 * browser; nothing here embeds them.
 *
 * Passwords and codes live only in this component's state and are cleared
 * when the step that needed them ends.
 */
export function AccountSignInPanel({
  options,
  host,
  disabled = false,
  hostBusy = false,
  onPendingChange,
  onStepChange,
  firstControlRef,
  emailFieldRef,
}: AccountSignInPanelProps): JSX.Element {
  const [step, setStep] = useState<Step>({ kind: 'signin' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [code, setCode] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const attemptRef = useRef(0);

  const stepRef = useRef<Step>(step);
  stepRef.current = step;
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      // Closing the screen while a second factor waits ends that challenge,
      // so it cannot be finished later from somewhere unexpected.
      if (stepRef.current.kind === 'two-factor') {
        void hostRef.current.cancel();
      }
    };
  }, []);

  const waitingForBrowser = step.kind === 'browser';
  const busy = disabled || hostBusy || submitting || waitingForBrowser;

  useEffect(() => {
    onPendingChange?.(submitting || waitingForBrowser);
  }, [onPendingChange, submitting, waitingForBrowser]);

  // Before paint, so a host never shows its method-list extras on another step.
  useLayoutEffect(() => {
    onStepChange?.(step.kind);
  }, [onStepChange, step.kind]);

  const goTo = (
    next: Step,
    opts: { notice?: string | null; keepPassword?: boolean } = {},
  ): void => {
    setStep(next);
    setError(null);
    setNotice(opts.notice ?? null);
    setCode('');
    setNewPassword('');
    if (!opts.keepPassword) setPassword('');
  };

  /** Runs one host step; ignores the answer if a newer step replaced it. */
  const run = async (
    request: AccountSignInStepRequest,
    onOutcome: (outcome: AccountSignInStepOutcome) => void,
  ): Promise<void> => {
    const attempt = attemptRef.current + 1;
    attemptRef.current = attempt;
    setError(null);
    setSubmitting(true);
    let outcome: AccountSignInStepOutcome;
    try {
      outcome = await host.runStep(request);
    } catch {
      outcome = {
        outcome: 'failed',
        message: 'Something went wrong. Try again.',
      };
    }
    if (!mountedRef.current || attemptRef.current !== attempt) return;
    setSubmitting(false);
    if (outcome.outcome === 'signed_in') {
      // The host closes or replaces this surface; drop secrets meanwhile.
      setPassword('');
      setNewPassword('');
      setCode('');
      return;
    }
    if (outcome.outcome === 'refused') {
      setError(
        accountSignInErrorCopy(outcome.error, outcome.retryAfterSeconds),
      );
    } else if (outcome.outcome === 'failed') {
      setError(outcome.message);
    }
    onOutcome(outcome);
  };

  const signInWithPassword = (address: string, secret: string): void => {
    void run(
      { method: 'email-sign-in', email: address, password: secret },
      (outcome) => {
        if (outcome.outcome === 'two_factor_required') {
          goTo({ kind: 'two-factor' });
        } else if (outcome.outcome === 'verification_required') {
          goTo(
            { kind: 'verify' },
            { notice: ACCOUNT_SIGN_IN_UNVERIFIED_NEXT, keepPassword: true },
          );
        } else if (
          outcome.outcome === 'refused' &&
          outcome.error === 'email_delivery_unavailable'
        ) {
          setStep({ kind: 'verify' });
        }
      },
    );
  };

  const startProvider = (provider: DesktopSignInProviderId): void => {
    if (busy) return;
    const attempt = attemptRef.current + 1;
    attemptRef.current = attempt;
    setError(null);
    setNotice(null);
    setStep({ kind: 'browser', provider });
    void (async (): Promise<void> => {
      let outcome: AccountSignInStepOutcome;
      try {
        outcome = await host.runStep({ method: 'provider', provider });
      } catch {
        outcome = {
          outcome: 'failed',
          message: 'Something went wrong. Try again.',
        };
      }
      if (!mountedRef.current || attemptRef.current !== attempt) return;
      if (outcome.outcome === 'signed_in') return;
      if (outcome.outcome === 'two_factor_required') {
        goTo({ kind: 'two-factor' });
        return;
      }
      setStep({ kind: 'signin' });
      if (outcome.outcome === 'refused') {
        setError(
          accountSignInErrorCopy(outcome.error, outcome.retryAfterSeconds),
        );
      } else if (outcome.outcome === 'failed') {
        setError(outcome.message);
      }
    })();
  };

  const cancelPending = (): void => {
    attemptRef.current += 1;
    setSubmitting(false);
    goTo({ kind: 'signin' }, { keepPassword: false });
    void host.cancel();
  };

  const handleEmailSubmit = (event: FormEvent<HTMLElement>): void => {
    event.preventDefault();
    if (busy) return;
    if (step.kind === 'signup') {
      void run({ method: 'email-sign-up', email, password }, (outcome) => {
        if (
          outcome.outcome === 'verification_required' ||
          outcome.outcome === 'ok' ||
          (outcome.outcome === 'refused' &&
            outcome.error === 'email_delivery_unavailable')
        ) {
          setStep({ kind: 'verify' });
          if (outcome.outcome !== 'refused') {
            setNotice(ACCOUNT_SIGN_IN_SIGNUP_NEXT);
          }
        }
      });
      return;
    }
    signInWithPassword(email, password);
  };

  const verifyCode = (otp: string): void => {
    if (busy) return;
    void run({ method: 'email-verify', email, code: otp }, (outcome) => {
      if (outcome.outcome !== 'ok') {
        if (outcome.outcome === 'refused' && outcome.error === 'code_expired') {
          setCode('');
        }
        return;
      }
      if (password.length === 0) {
        goTo({ kind: 'signin' }, { notice: ACCOUNT_SIGN_IN_VERIFIED_NOTICE });
        return;
      }
      // The address is proven; finish with the password still in memory.
      setNotice(ACCOUNT_SIGN_IN_VERIFIED_NOTICE);
      signInWithPassword(email, password);
    });
  };

  const resendVerification = (): void => {
    if (busy || password.length === 0) return;
    // A password sign-in on an unverified account sends a new code when one
    // is due, as on the web.
    void run({ method: 'email-sign-in', email, password }, (outcome) => {
      if (outcome.outcome === 'verification_required') {
        setNotice(ACCOUNT_SIGN_IN_RESEND_NOTICE);
        setCode('');
      } else if (outcome.outcome === 'two_factor_required') {
        goTo({ kind: 'two-factor' });
      }
    });
  };

  const requestReset = (): void => {
    if (busy) return;
    void run({ method: 'email-request-reset', email }, (outcome) => {
      if (outcome.outcome === 'ok') {
        goTo({ kind: 'reset' }, { notice: RESET_SENT_NOTICE });
      }
    });
  };

  const handleReset = (event: FormEvent<HTMLElement>): void => {
    event.preventDefault();
    if (busy || code.length !== EMAIL_CODE_LENGTH) return;
    const replacement = newPassword;
    void run(
      { method: 'email-reset', email, code, password: replacement },
      (outcome) => {
        if (outcome.outcome !== 'ok') return;
        setNotice(ACCOUNT_SIGN_IN_RESET_DONE_NOTICE);
        setStep({ kind: 'signin' });
        setCode('');
        setNewPassword('');
        signInWithPassword(email, replacement);
      },
    );
  };

  const handleTwoFactor = (event: FormEvent<HTMLElement>): void => {
    event.preventDefault();
    const trimmed = code.trim();
    if (busy || trimmed.length === 0) return;
    void run({ method: 'two-factor', code: trimmed }, (outcome) => {
      if (outcome.outcome === 'refused' && outcome.error !== 'invalid_code') {
        if (outcome.error !== 'rate_limited') {
          // The challenge is gone; start again from the methods.
          const message = accountSignInErrorCopy(
            outcome.error,
            outcome.retryAfterSeconds,
          );
          goTo({ kind: 'signin' });
          setError(message);
        }
        return;
      }
      setCode('');
    });
  };

  const errorBanner = (
    <ErrorBanner
      errorSource="account-sign-in"
      className="w-full"
      error={error}
    />
  );
  // The address is the person's own email, so session replay never records
  // it (docs/desktop-ui-conventions.md#session-replay-privacy).
  const noticeLine = notice ? (
    <p
      className="text-s text-center text-pretty fg-secondary"
      role="status"
      data-testid="account-sign-in-notice"
    >
      {notice === RESET_SENT_NOTICE ? (
        <>
          If an account exists for{' '}
          <span className={REPLAY_BLOCK_CLASS}>{email}</span>, we sent a 6-digit
          code.
        </>
      ) : (
        notice
      )}
    </p>
  ) : null;

  if (step.kind === 'browser') {
    return (
      <Stack
        gap="item"
        align="center"
        className="w-full text-center"
        data-testid="account-sign-in-browser-wait"
        aria-live="polite"
      >
        <p className="text-s fg-primary">Continue in your browser.</p>
        <p className="text-s fg-secondary">
          When you finish there, you&rsquo;ll be logged in here.
        </p>
        <Button
          variant="ghost"
          size="compact"
          onClick={cancelPending}
          data-testid="account-sign-in-cancel"
        >
          Cancel
        </Button>
      </Stack>
    );
  }

  if (step.kind === 'two-factor') {
    return (
      <Stack
        as="form"
        gap="group"
        onSubmit={handleTwoFactor}
        className="w-full"
        data-testid="account-sign-in-two-factor"
      >
        <StepIntro>Verify it&rsquo;s you</StepIntro>
        <FormField
          label="Authentication or backup code"
          description={ACCOUNT_SIGN_IN_TWO_FACTOR_HINT}
        >
          {(control) => (
            <TextInput
              {...control}
              data-testid="account-sign-in-two-factor-code"
              autoFocus
              required
              autoComplete="one-time-code"
              spellCheck={false}
              value={code}
              maxLength={64}
              onChange={(event) => {
                setCode(event.target.value);
                setError(null);
              }}
              disabled={busy}
            />
          )}
        </FormField>
        {errorBanner}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          disabled={busy || code.trim().length === 0}
          data-testid="account-sign-in-two-factor-submit"
        >
          {submitting ? 'Verifying…' : 'Verify'}
        </Button>
        <div className="flex justify-center">
          <Button
            variant="ghost"
            size="compact"
            onClick={cancelPending}
            disabled={submitting}
            data-testid="account-sign-in-cancel"
          >
            Cancel
          </Button>
        </div>
      </Stack>
    );
  }

  const emailField = (
    <FormField label="Email">
      {(control) => (
        <TextInput
          {...control}
          ref={options.providers.length === 0 ? emailFieldRef : undefined}
          data-testid="account-sign-in-email"
          type="email"
          required
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          disabled={busy}
        />
      )}
    </FormField>
  );
  const rememberedPasswordFooter = (
    <StepFooter>
      Remember your password?{' '}
      <Button
        variant="link"
        onClick={() => goTo({ kind: 'signin' })}
        disabled={busy}
      >
        {ACCOUNT_SIGN_IN_LOG_IN}
      </Button>
    </StepFooter>
  );

  if (step.kind === 'verify') {
    return (
      <Stack
        gap="group"
        className="w-full"
        data-testid="account-sign-in-verify"
      >
        <StepIntro>Check your email</StepIntro>
        {noticeLine}
        <p className={`text-s text-center fg-primary ${REPLAY_BLOCK_CLASS}`}>
          {email}
        </p>
        <Stack gap="tight">
          <FormField label="Verification code">
            {(control) => (
              <OneTimeCodeInput
                {...control}
                data-testid="account-sign-in-code"
                autoFocus
                required
                length={EMAIL_CODE_LENGTH}
                value={code}
                onValueChange={(next) => {
                  setCode(next);
                  setError(null);
                }}
                onComplete={verifyCode}
                disabled={busy}
              />
            )}
          </FormField>
          {password.length > 0 && (
            <p className="text-s fg-secondary">
              Didn&rsquo;t get it?{' '}
              <Button
                variant="link"
                onClick={resendVerification}
                disabled={busy}
                data-testid="account-sign-in-resend"
              >
                Resend code
              </Button>
            </p>
          )}
        </Stack>
        {errorBanner}
        <Button
          variant="primary"
          size="lg"
          disabled={busy || code.length !== EMAIL_CODE_LENGTH}
          onClick={() => verifyCode(code)}
          data-testid="account-sign-in-verify-submit"
        >
          {submitting ? 'Verifying…' : 'Verify email'}
        </Button>
        <StepFooter>
          Wrong email?{' '}
          <Button
            variant="link"
            onClick={() => {
              setEmail('');
              goTo({ kind: options.signUpClosed ? 'signin' : 'signup' });
            }}
            disabled={busy}
          >
            Use a different one
          </Button>
        </StepFooter>
      </Stack>
    );
  }

  if (step.kind === 'forgot') {
    return (
      <Stack
        as="form"
        gap="group"
        onSubmit={(event) => {
          event.preventDefault();
          requestReset();
        }}
        className="w-full"
        data-testid="account-sign-in-forgot"
      >
        <StepIntro>Reset your password</StepIntro>
        <p className="text-s text-center text-pretty fg-secondary">
          Enter your email and we&rsquo;ll send a 6-digit code to reset your
          password.
        </p>
        {emailField}
        {errorBanner}
        <Button type="submit" variant="primary" size="lg" disabled={busy}>
          {submitting ? 'Sending code…' : 'Send code'}
        </Button>
        {rememberedPasswordFooter}
      </Stack>
    );
  }

  if (step.kind === 'reset') {
    return (
      <Stack
        as="form"
        gap="group"
        onSubmit={handleReset}
        className="w-full"
        data-testid="account-sign-in-reset"
      >
        <StepIntro>Reset your password</StepIntro>
        {noticeLine}
        <FormField label="Reset code">
          {(control) => (
            <OneTimeCodeInput
              {...control}
              data-testid="account-sign-in-code"
              autoFocus
              required
              length={EMAIL_CODE_LENGTH}
              value={code}
              onValueChange={(next) => {
                setCode(next);
                setError(null);
              }}
              disabled={busy}
            />
          )}
        </FormField>
        <PasswordField
          label="New password"
          description={ACCOUNT_SIGN_IN_PASSWORD_HINT}
          value={newPassword}
          onChange={setNewPassword}
          autoComplete="new-password"
          visible={passwordVisible}
          onToggleVisible={() => setPasswordVisible((shown) => !shown)}
          disabled={busy}
          testId="account-sign-in-new-password"
        />
        {errorBanner}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          disabled={
            busy ||
            code.length !== EMAIL_CODE_LENGTH ||
            newPassword.length === 0
          }
        >
          {submitting ? 'Resetting…' : 'Reset password'}
        </Button>
        {rememberedPasswordFooter}
      </Stack>
    );
  }

  const signingUp = step.kind === 'signup';
  const providers = options.providers;
  const noMethod = providers.length === 0 && !options.emailPassword;
  const [firstProvider, ...otherProviders] = providers;
  return (
    <Stack gap="group" className="w-full" data-testid="account-sign-in">
      {signingUp && <StepIntro>Create your account</StepIntro>}
      {noticeLine}
      {noMethod && (
        <Notice
          intent="attention"
          role="status"
          title={ACCOUNT_SIGN_IN_NO_METHOD_TITLE}
          className="w-full"
          data-testid="account-sign-in-no-method"
        >
          {ACCOUNT_SIGN_IN_NO_METHOD_BODY}
        </Notice>
      )}
      {providers.length > 0 && (
        <Stack
          gap="item"
          className="w-full"
          data-testid="account-sign-in-providers"
        >
          {firstProvider !== undefined && (
            <AuthProviderButton
              provider={firstProvider}
              onClick={() => startProvider(firstProvider)}
              disabled={busy}
              buttonRef={firstControlRef}
            />
          )}
          {otherProviders.map((provider) => (
            <AuthProviderButton
              key={provider}
              provider={provider}
              onClick={() => startProvider(provider)}
              disabled={busy}
            />
          ))}
        </Stack>
      )}
      {!options.emailPassword && errorBanner}
      {options.emailPassword && (
        <>
          {providers.length > 0 && (
            <Inline gap="item" align="center" className="w-full">
              <Divider aria-hidden className="flex-1" />
              <span className="text-xs fg-secondary">Or</span>
              <Divider aria-hidden className="flex-1" />
            </Inline>
          )}
          <Stack
            as="form"
            gap="group"
            onSubmit={handleEmailSubmit}
            className="w-full"
            data-testid="account-sign-in-email-form"
          >
            {emailField}
            <Stack gap="tight">
              <PasswordField
                label="Password"
                description={
                  signingUp ? ACCOUNT_SIGN_IN_PASSWORD_HINT : undefined
                }
                value={password}
                onChange={setPassword}
                autoComplete={signingUp ? 'new-password' : 'current-password'}
                visible={passwordVisible}
                onToggleVisible={() => setPasswordVisible((shown) => !shown)}
                disabled={busy}
                testId="account-sign-in-password"
              />
              {!signingUp && (
                <p className="text-s text-right">
                  <Button
                    variant="link"
                    onClick={() =>
                      goTo({ kind: 'forgot' }, { keepPassword: false })
                    }
                    disabled={busy}
                    data-testid="account-sign-in-forgot-password"
                  >
                    Forgot password?
                  </Button>
                </p>
              )}
            </Stack>
            {errorBanner}
            <Button
              type="submit"
              variant="primary"
              size="lg"
              disabled={busy}
              data-testid="account-sign-in-email-submit"
            >
              {signingUp
                ? submitting
                  ? 'Creating account…'
                  : 'Create account'
                : submitting
                  ? 'Logging in…'
                  : ACCOUNT_SIGN_IN_LOG_IN}
            </Button>
          </Stack>
          {(signingUp || !options.signUpClosed) && (
            <StepFooter>
              {signingUp
                ? 'Already have an account? '
                : 'Don’t have an account? '}
              <Button
                variant="link"
                onClick={() => goTo({ kind: signingUp ? 'signin' : 'signup' })}
                disabled={busy}
                data-testid="account-sign-in-mode-switch"
              >
                {signingUp ? ACCOUNT_SIGN_IN_LOG_IN : 'Sign up'}
              </Button>
            </StepFooter>
          )}
        </>
      )}
    </Stack>
  );
}
