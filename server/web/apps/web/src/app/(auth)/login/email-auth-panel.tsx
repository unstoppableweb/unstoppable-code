'use client';

import { reportWebAppError } from '@/lib/web-app-error';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Button,
  ErrorBanner,
  FieldButton,
  FormField,
  OneTimeCodeInput,
  TextInput,
} from '@canopy/ui-shared/components';
import { EyeIcon, EyeOffIcon } from '@canopy/ui-shared/icons/AppIcons';
import { authClient } from '@/lib/auth-client';
import { clearPendingSignOut } from '@/lib/web-signin/sign-out';
import {
  buildAuthCompleteUrl,
  PASSWORD_MIN_LENGTH,
  LOG_IN_LABEL,
  type SocialProviderId,
} from '@/lib/account-api-contracts';
import { stashTwoFactorCallback } from '@/lib/auth-redirect';
import { navigateToHref } from '@/lib/browser-navigation';
import {
  clearPendingEmailAuth,
  EMAIL_AUTH_GENERIC_ERROR,
  EMAIL_CODE_LENGTH,
  emailAuthErrorCopy,
  isDeliveryFailure,
  needsNewCode,
  parseRetryAfter,
  readPendingEmailAuth,
  RESEND_COOLDOWN_SECONDS,
  writePendingEmailAuth,
  type EmailAuthFailure,
  type EmailAuthStep,
  type PendingEmailFlow,
} from './email-auth-state';

const PASSWORD_HINT = `Use at least ${PASSWORD_MIN_LENGTH} characters.`;

const SIGNUP_NEXT_STEP =
  'If this address needs verification, check your email for a 6-digit code.';

const UNVERIFIED_NEXT_STEP =
  "Your email isn't verified yet. Check your email for a 6-digit code.";

const RESEND_NOTICE =
  'If a new code was due, we emailed it. It can take a minute to arrive.';

const VERIFIED_NOTICE = 'Your email is verified. Log in to continue.';

const RESET_DONE_NOTICE = 'Your password is reset. Log in to continue.';

function resetSentNotice(email: string): string {
  return `If an account exists for ${email}, we sent a 6-digit code.`;
}

type SignInOutcome =
  | { readonly kind: 'navigating' }
  | { readonly kind: 'verification-required' }
  | { readonly kind: 'failed'; readonly failure: EmailAuthFailure };

interface AuthCallError {
  readonly status: number;
  readonly code?: string;
}

function isTwoFactorRedirectResponse(
  value: unknown,
): value is { twoFactorRedirect: true } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'twoFactorRedirect' in value &&
    value.twoFactorRedirect === true
  );
}

/** Reads `Retry-After` from a failed Better Auth call without its body text. */
function retryAfterCapture(): {
  readonly fetchOptions: { onError: (context: { response: Response }) => void };
  readonly failure: (error: AuthCallError) => EmailAuthFailure;
} {
  let retryAfterSeconds: number | undefined;
  return {
    fetchOptions: {
      onError: (context): void => {
        retryAfterSeconds = parseRetryAfter(context.response.headers);
      },
    },
    failure: (error): EmailAuthFailure => ({
      status: error.status,
      ...(error.code !== undefined ? { code: error.code } : {}),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    }),
  };
}

const NETWORK_FAILURE: EmailAuthFailure = {};

interface PasswordFieldProps {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly autoComplete: 'current-password' | 'new-password';
  readonly visible: boolean;
  readonly onToggleVisible: () => void;
  readonly disabled: boolean;
  readonly description?: string;
  readonly testId: string;
}

function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
  visible,
  onToggleVisible,
  disabled,
  description,
  testId,
}: PasswordFieldProps): JSX.Element {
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

/**
 * A secondary action for the field directly above it (forgot password, resend
 * code): help-text size and spacing, right-aligned, so it never competes with
 * the step's submit button.
 */
function FieldAction({
  prompt,
  children,
}: {
  readonly prompt?: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <p className="text-xs text-right text-pretty fg-tertiary">
      {prompt !== undefined && `${prompt} `}
      {children}
    </p>
  );
}

/** A way off this step: one muted sentence under the submit button. */
function StepFooter({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <p className="text-s text-center text-pretty fg-secondary">{children}</p>
  );
}

export interface EmailAuthPanelProps {
  readonly step: EmailAuthStep;
  readonly onStepChange: (step: EmailAuthStep) => void;
  /** Sanitized post-sign-in destination. */
  readonly callbackURL: string;
  /** A provider sign-in is in flight. */
  readonly disabled: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  /** The provider buttons the page offers, named when email auth is off. */
  readonly socialProviders: readonly SocialProviderId[];
  /**
   * The invite this visit carries (`inviteCodeFromCallback`), sent with
   * sign-up so closed sign-up can admit it (CAN-7959). Never logged.
   */
  readonly inviteCode: string | undefined;
  /** Whether to offer sign-up: false when sign-up is closed and no invite. */
  readonly signUpOffered: boolean;
}

/**
 * Email and password steps on `/login`: sign in, sign up, verify the address
 * with a 6-digit code, and reset a password with a code. Verification and
 * reset never create a session; both finish with a normal password sign-in,
 * which routes through `/auth-complete` or the 2FA page like any credential
 * sign-in.
 */
export function EmailAuthPanel({
  step,
  onStepChange,
  callbackURL,
  disabled,
  onBusyChange,
  socialProviders,
  inviteCode,
  signUpOffered,
}: EmailAuthPanelProps): JSX.Element {
  const [email, setEmail] = useState('');
  // Held only in memory, so resend and post-verification sign-in can reuse
  // it; a reload drops it.
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [code, setCode] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  // A restored verification has no password in memory; ask for it before
  // resending.
  const [resendNeedsPassword, setResendNeedsPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [resendAvailableAt, setResendAvailableAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  // Bumped whenever the person leaves a step, so a late response from the
  // step they left cannot move them.
  const attemptRef = useRef(0);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  const busy = submitting || disabled;
  const errorCopy = (failure: EmailAuthFailure): string =>
    emailAuthErrorCopy(failure, socialProviders);
  const resendSeconds = Math.max(
    0,
    Math.ceil((resendAvailableAt - now) / 1000),
  );

  useEffect(() => {
    onBusyChange(submitting);
  }, [onBusyChange, submitting]);

  // Restore a pending verification or reset after a reload. Only the address
  // and the resend time are stored.
  useEffect(() => {
    const pending = readPendingEmailAuth();
    if (pending === null) return;
    // Session storage is read after hydration so the server and first client
    // render match.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setEmail(pending.email);
    setResendNeedsPassword(pending.flow === 'verify');
    setResendAvailableAt(pending.resendAvailableAt);
    setNotice(
      pending.flow === 'verify'
        ? SIGNUP_NEXT_STEP
        : resetSentNotice(pending.email),
    );
    onStepChange(pending.flow);
    // Mount only: later step changes come from the person.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (resendAvailableAt <= Date.now()) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= resendAvailableAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendAvailableAt]);

  // Ignore responses that arrive after the panel unmounts.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptRef.current += 1;
    };
  }, []);

  const startCooldown = useCallback(
    (flow: PendingEmailFlow, address: string, seconds?: number): void => {
      const current = Date.now();
      const availableAt =
        current + Math.max(seconds ?? 0, RESEND_COOLDOWN_SECONDS) * 1000;
      setResendAvailableAt(availableAt);
      setNow(current);
      writePendingEmailAuth({
        email: address,
        flow,
        resendAvailableAt: availableAt,
        savedAt: current,
      });
    },
    [],
  );

  const goTo = (
    next: EmailAuthStep,
    options: { notice?: string | null; keepPassword?: boolean } = {},
  ): void => {
    attemptRef.current += 1;
    setError(null);
    setNotice(options.notice ?? null);
    setCode('');
    setNewPassword('');
    setPasswordVisible(false);
    setResendNeedsPassword(false);
    if (!options.keepPassword) setPassword('');
    if (next === 'signin' || next === 'signup' || next === 'forgot') {
      clearPendingEmailAuth();
    }
    onStepChange(next);
  };

  /**
   * Password sign-in shared by sign-in, resend, and the end of verification
   * and reset. A 2FA account leaves through the 2FA page; everyone else
   * through `/auth-complete`.
   */
  const signInWithPassword = async (
    address: string,
    secret: string,
    isCurrent: () => boolean,
  ): Promise<SignInOutcome> => {
    stashTwoFactorCallback(callbackURL);
    clearPendingSignOut();
    const capture = retryAfterCapture();
    try {
      const { data, error: signInError } = await authClient.signIn.email({
        email: address,
        password: secret,
        callbackURL,
        fetchOptions: capture.fetchOptions,
      });
      if (!isCurrent()) return { kind: 'failed', failure: NETWORK_FAILURE };
      if (signInError) {
        if (signInError.code === 'EMAIL_NOT_VERIFIED') {
          return { kind: 'verification-required' };
        }
        return { kind: 'failed', failure: capture.failure(signInError) };
      }
      clearPendingEmailAuth();
      setPassword('');
      setNewPassword('');
      // The twoFactorClient plugin performs the redirect to `/two-factor`.
      if (!isTwoFactorRedirectResponse(data)) {
        navigateToHref(buildAuthCompleteUrl(callbackURL));
      }
      return { kind: 'navigating' };
    } catch (error) {
      reportWebAppError(error, { surface: 'window' });
      return { kind: 'failed', failure: NETWORK_FAILURE };
    }
  };

  /**
   * Runs one submission. The action returns `'navigating'` when the browser
   * is leaving, so the controls stay busy until it does.
   */
  const run = async (
    action: (isCurrent: () => boolean) => Promise<'navigating' | void>,
  ): Promise<void> => {
    if (busy || submittingRef.current) return;
    submittingRef.current = true;
    const attempt = attemptRef.current;
    setError(null);
    setSubmitting(true);
    let result: 'navigating' | void = undefined;
    try {
      result = await action(() => attemptRef.current === attempt);
    } catch (error) {
      if (mountedRef.current && attemptRef.current === attempt) {
        setError(EMAIL_AUTH_GENERIC_ERROR);
      }
      reportWebAppError(error, { surface: 'window' });
    } finally {
      if (result !== 'navigating') {
        submittingRef.current = false;
        if (mountedRef.current) setSubmitting(false);
      }
    }
  };

  const enterVerification = (address: string, message: string): void => {
    goTo('verify', { notice: message, keepPassword: true });
    startCooldown('verify', address);
  };

  /**
   * The account exists but its code couldn't be sent (CAN-7959). Move to the
   * verify step anyway, so a retry is a resend rather than a second sign-up,
   * with Resend unlocked at once. The pending record makes a reload restore
   * the step; it never holds the password.
   */
  const enterVerificationAfterDeliveryFailure = (address: string): void => {
    goTo('verify', { keepPassword: true });
    const current = Date.now();
    setResendAvailableAt(current);
    setNow(current);
    writePendingEmailAuth({
      email: address,
      flow: 'verify',
      resendAvailableAt: current,
      savedAt: current,
    });
    setError(errorCopy({ code: 'EMAIL_DELIVERY_UNAVAILABLE' }));
  };

  const handleSignIn = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run(async (isCurrent) => {
      const outcome = await signInWithPassword(email, password, isCurrent);
      if (!isCurrent()) return;
      if (outcome.kind === 'verification-required') {
        enterVerification(email, UNVERIFIED_NEXT_STEP);
        return;
      }
      if (outcome.kind === 'navigating') return 'navigating';
      if (isDeliveryFailure(outcome.failure)) {
        enterVerificationAfterDeliveryFailure(email);
        return;
      }
      setError(errorCopy(outcome.failure));
    });
  };

  const handleSignUp = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run(async (isCurrent) => {
      clearPendingSignOut();
      const capture = retryAfterCapture();
      const { error: signUpError } = await authClient.signUp.email({
        // Names stay editable in Account settings; sign-up asks for none.
        name: '',
        email,
        password,
        // Closed sign-up admits only an invite; the server takes the field
        // off the body before Better Auth reads it (sign-up-gate.ts).
        ...(inviteCode !== undefined ? { inviteCode } : {}),
        fetchOptions: capture.fetchOptions,
      });
      if (!isCurrent()) return;
      if (signUpError) {
        const failure = capture.failure(signUpError);
        if (isDeliveryFailure(failure)) {
          enterVerificationAfterDeliveryFailure(email);
          return;
        }
        setError(errorCopy(failure));
        return;
      }
      // New and existing addresses get the same next step.
      enterVerification(email, SIGNUP_NEXT_STEP);
    });
  };

  const verifyCode = (otp: string): void => {
    void run(async (isCurrent) => {
      const capture = retryAfterCapture();
      const { error: verifyError } = await authClient.emailOtp.verifyEmail({
        email,
        otp,
        fetchOptions: capture.fetchOptions,
      });
      if (!isCurrent()) return;
      if (verifyError) {
        const failure = capture.failure(verifyError);
        setError(errorCopy(failure));
        if (needsNewCode(failure)) setCode('');
        return;
      }
      clearPendingEmailAuth();
      if (password.length === 0) {
        goTo('verified', { notice: VERIFIED_NOTICE });
        return;
      }
      const outcome = await signInWithPassword(email, password, isCurrent);
      if (!isCurrent()) return;
      if (outcome.kind === 'navigating') return 'navigating';
      goTo('verified', {
        notice: VERIFIED_NOTICE,
        keepPassword: outcome.kind === 'failed',
      });
      if (outcome.kind === 'failed') {
        setError(errorCopy(outcome.failure));
      }
    });
  };

  const handleVerify = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (code.length === EMAIL_CODE_LENGTH) verifyCode(code);
  };

  // Resend proves the pending account's password: a password sign-in on an
  // unverified account sends a new code when one is due.
  const handleResendVerification = (): void => {
    if (resendSeconds > 0 || password.length === 0) return;
    void run(async (isCurrent) => {
      const outcome = await signInWithPassword(email, password, isCurrent);
      if (!isCurrent()) return;
      if (outcome.kind === 'navigating') return 'navigating';
      if (outcome.kind === 'verification-required') {
        setNotice(RESEND_NOTICE);
        setCode('');
        startCooldown('verify', email);
        return;
      }
      setError(errorCopy(outcome.failure));
      // A failed send starts no cooldown: the server refunded it.
      if (
        outcome.failure.retryAfterSeconds !== undefined &&
        !isDeliveryFailure(outcome.failure)
      ) {
        startCooldown('verify', email, outcome.failure.retryAfterSeconds);
      }
    });
  };

  const requestReset = async (
    isCurrent: () => boolean,
    address: string,
  ): Promise<boolean> => {
    const capture = retryAfterCapture();
    const { error: requestError } =
      await authClient.emailOtp.requestPasswordReset({
        email: address,
        fetchOptions: capture.fetchOptions,
      });
    if (!isCurrent()) return false;
    if (requestError) {
      const failure = capture.failure(requestError);
      setError(errorCopy(failure));
      if (failure.retryAfterSeconds !== undefined) {
        startCooldown('reset', address, failure.retryAfterSeconds);
      }
      return false;
    }
    return true;
  };

  const handleForgot = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void run(async (isCurrent) => {
      if (!(await requestReset(isCurrent, email))) return;
      goTo('reset', { notice: resetSentNotice(email) });
      startCooldown('reset', email);
    });
  };

  const handleResendReset = (): void => {
    if (resendSeconds > 0) return;
    void run(async (isCurrent) => {
      if (!(await requestReset(isCurrent, email))) return;
      setNotice(resetSentNotice(email));
      setCode('');
      startCooldown('reset', email);
    });
  };

  const handleReset = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (code.length !== EMAIL_CODE_LENGTH) return;
    void run(async (isCurrent) => {
      const capture = retryAfterCapture();
      const { error: resetError } = await authClient.emailOtp.resetPassword({
        email,
        otp: code,
        password: newPassword,
        fetchOptions: capture.fetchOptions,
      });
      if (!isCurrent()) return;
      if (resetError) {
        const failure = capture.failure(resetError);
        setError(errorCopy(failure));
        if (needsNewCode(failure)) setCode('');
        return;
      }
      clearPendingEmailAuth();
      const replacement = newPassword;
      const outcome = await signInWithPassword(email, replacement, isCurrent);
      if (!isCurrent()) return;
      if (outcome.kind === 'navigating') return 'navigating';
      goTo('verified', { notice: RESET_DONE_NOTICE });
      if (outcome.kind === 'failed') {
        setError(errorCopy(outcome.failure));
      }
    });
  };

  const errorAlert = (
    <ErrorBanner errorSource="email-auth-panel" className="" error={error} />
  );

  const noticeStatus = notice ? (
    <p
      className="text-s text-center text-pretty fg-secondary"
      role="status"
      data-testid="login-email-notice"
    >
      {notice}
    </p>
  ) : null;

  const emailField = (
    <FormField label="Email">
      {(control) => (
        <TextInput
          {...control}
          data-testid="login-email-input"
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
      <Button onClick={() => goTo('signin')} disabled={busy} variant="link">
        {LOG_IN_LABEL}
      </Button>
    </StepFooter>
  );

  const resendLabel = (label: string): string =>
    resendSeconds > 0 ? `${label} in ${resendSeconds}s` : label;

  if (step === 'verify') {
    return (
      <div className="flex w-full flex-col gap-6">
        {noticeStatus}
        <p
          className="text-s text-center fg-primary"
          data-testid="login-pending-email"
        >
          {email}
        </p>
        <form
          onSubmit={handleVerify}
          className="flex w-full flex-col gap-6"
          data-testid="login-verify-form"
        >
          <div className="flex flex-col gap-1.5">
            <FormField label="Verification code">
              {(control) => (
                <OneTimeCodeInput
                  {...control}
                  data-testid="login-code-input"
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
            <FieldAction prompt="Didn’t get it?">
              <Button
                onClick={handleResendVerification}
                disabled={busy || resendSeconds > 0 || password.length === 0}
                variant="link"
                data-testid="login-resend-code"
              >
                {resendLabel('Resend code')}
              </Button>
            </FieldAction>
          </div>
          {resendNeedsPassword && (
            <PasswordField
              label="Password"
              description="Enter your password to get a new code."
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
              visible={passwordVisible}
              onToggleVisible={() => setPasswordVisible((shown) => !shown)}
              disabled={busy}
              testId="login-resend-password-input"
            />
          )}
          {errorAlert}
          <Button
            type="submit"
            disabled={busy || code.length !== EMAIL_CODE_LENGTH}
            variant="primary"
            size="lg"
            data-testid="login-verify-submit"
          >
            {submitting ? 'Verifying…' : 'Verify email'}
          </Button>
        </form>
        <StepFooter>
          Wrong email?{' '}
          <Button
            onClick={() => {
              setEmail('');
              goTo(signUpOffered ? 'signup' : 'signin');
            }}
            disabled={busy}
            variant="link"
          >
            Use a different one
          </Button>
        </StepFooter>
      </div>
    );
  }

  if (step === 'reset') {
    return (
      <div className="flex w-full flex-col gap-6">
        {noticeStatus}
        <form
          onSubmit={handleReset}
          className="flex w-full flex-col gap-6"
          data-testid="login-reset-form"
        >
          <div className="flex flex-col gap-1.5">
            <FormField label="Reset code">
              {(control) => (
                <OneTimeCodeInput
                  {...control}
                  data-testid="login-code-input"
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
            <FieldAction prompt="Didn’t get it?">
              <Button
                onClick={handleResendReset}
                disabled={busy || resendSeconds > 0}
                variant="link"
                data-testid="login-resend-code"
              >
                {resendLabel('Resend code')}
              </Button>
            </FieldAction>
          </div>
          <PasswordField
            label="New password"
            description={PASSWORD_HINT}
            value={newPassword}
            onChange={setNewPassword}
            autoComplete="new-password"
            visible={passwordVisible}
            onToggleVisible={() => setPasswordVisible((shown) => !shown)}
            disabled={busy}
            testId="login-new-password-input"
          />
          {errorAlert}
          <Button
            type="submit"
            disabled={
              busy ||
              code.length !== EMAIL_CODE_LENGTH ||
              newPassword.length === 0
            }
            variant="primary"
            size="lg"
            data-testid="login-reset-submit"
          >
            {submitting ? 'Resetting…' : 'Reset password'}
          </Button>
        </form>
        {rememberedPasswordFooter}
      </div>
    );
  }

  if (step === 'forgot') {
    return (
      <div className="flex w-full flex-col gap-6">
        <p className="text-s text-center text-pretty fg-secondary">
          Enter your email and we&rsquo;ll send a 6-digit code to reset your
          password.
        </p>
        <form
          onSubmit={handleForgot}
          className="flex w-full flex-col gap-6"
          data-testid="login-forgot-form"
        >
          {emailField}
          {errorAlert}
          <Button
            type="submit"
            disabled={busy}
            variant="primary"
            size="lg"
            data-testid="login-forgot-submit"
          >
            {submitting ? 'Sending code…' : 'Send code'}
          </Button>
        </form>
        {rememberedPasswordFooter}
      </div>
    );
  }

  const signingUp = step === 'signup';
  return (
    <div className="flex w-full flex-col gap-6">
      {noticeStatus}
      <form
        onSubmit={signingUp ? handleSignUp : handleSignIn}
        className="flex w-full flex-col gap-6"
        data-testid="login-email-form"
      >
        {emailField}
        <div className="flex flex-col gap-1.5">
          <PasswordField
            label="Password"
            description={signingUp ? PASSWORD_HINT : undefined}
            value={password}
            onChange={setPassword}
            autoComplete={signingUp ? 'new-password' : 'current-password'}
            visible={passwordVisible}
            onToggleVisible={() => setPasswordVisible((shown) => !shown)}
            disabled={busy}
            testId="login-password-input"
          />
          {!signingUp && (
            <FieldAction>
              <Button
                onClick={() => goTo('forgot')}
                disabled={busy}
                variant="link"
                data-testid="login-forgot-password"
              >
                Forgot password?
              </Button>
            </FieldAction>
          )}
        </div>
        {errorAlert}
        <Button
          type="submit"
          disabled={busy}
          variant="primary"
          size="lg"
          data-testid="login-email-submit"
        >
          {signingUp
            ? submitting
              ? 'Creating account…'
              : 'Create account'
            : submitting
              ? 'Logging in…'
              : LOG_IN_LABEL}
        </Button>
      </form>
      {/* Closed sign-up without an invite offers no way to sign up. */}
      {(signingUp || signUpOffered) && (
        <StepFooter>
          {signingUp ? 'Already have an account? ' : 'Don’t have an account? '}
          <Button
            onClick={() => goTo(signingUp ? 'signin' : 'signup')}
            disabled={busy}
            variant="link"
            data-testid="login-mode-switch"
          >
            {signingUp ? LOG_IN_LABEL : 'Sign up'}
          </Button>
        </StepFooter>
      )}
    </div>
  );
}
