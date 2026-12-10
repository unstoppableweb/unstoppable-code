'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
} from 'react';
import {
  Button,
  DelayedLoadingPlaceholder,
  DialogModal,
  EmptyStateRow,
  ErrorBanner,
  FormField,
  SettingsRowsGroup,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  CREDENTIAL_PROVIDER_ID,
  LAST_AUTH_SOURCE_ERROR,
  PASSWORD_COMPROMISED_CODE,
  PASSWORD_COMPROMISED_ERROR,
  PASSWORD_MIN_LENGTH,
  SOCIAL_PROVIDER_IDS,
  authSourceLabel,
  isAuthSourcesResponse,
  type AuthSource,
  type AuthSourcesResponse,
  type SocialProviderId,
} from '@canopy/protocol/settings/account';
import { useSettingsClient, useSettingsNavigation } from '../host';
import { TwoFactorSetupPanel } from './two-factor-setup-panel';
import {
  useSettingsErrorCopy,
  type KnownSettingsError,
  type SettingsFailure,
} from '../errors';
import type {
  AccountPageDataLoad,
  AccountSignInData,
} from './account-page-data';
import {
  SignInRowsSkeleton,
  SignInSectionFrame,
} from './account-page-skeleton';
import { SignInMethodRow, passwordSubtitle } from './sign-in-rows';

const SECURITY_ERROR_SCOPE = 'settings.account.security';
const PASSWORD_SAVED = 'Password saved.';
/** Password failures with their own copy on both set and change. */
const PASSWORD_KNOWN_ERRORS = [
  { serverCode: PASSWORD_COMPROMISED_CODE, copy: PASSWORD_COMPROMISED_ERROR },
  {
    serverCode: 'PASSWORD_TOO_SHORT',
    copy: `Use at least ${PASSWORD_MIN_LENGTH} characters.`,
  },
  {
    serverCode: 'INVALID_PASSWORD',
    copy: "That current password isn't right.",
  },
] as const;

/** Failures of removing a sign-in method that have their own copy. */
const REMOVE_AUTH_SOURCE_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    // The route refuses to remove the account's last sign-in method.
    status: 400,
    copy: LAST_AUTH_SOURCE_ERROR,
  },
];

/** Content under a row that names a thing, aligned with its title. */
export const SIGN_IN_ROW_DETAIL_CLASS = 'flex flex-col gap-3 pl-8';

type Status = 'loading' | 'ready' | 'error';

/** Human-friendly linked-on date; falls back to the raw value when unparseable. */
export function formatLinkedDate(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return value;
  return new Date(ms).toLocaleDateString();
}

/**
 * A linked method's list key: its provider and account, since one provider
 * can have several accounts linked. A React key only, never rendered.
 */
function authSourceKey(source: AuthSource): string {
  return `${source.providerId}:${source.accountId}`;
}

export interface SecurityPanelProps {
  brandDisplayName: string;
  emailPasswordAuthEnabled: boolean;
  /**
   * The social providers this host can link (CAN-7959). Absent means all of
   * them. It limits the link action only: a linked provider that isn't
   * listed stays shown and can still be unlinked. The rows keep the
   * providers' own order whatever order this lists them in.
   */
  linkableProviders?: readonly SocialProviderId[];
}

/**
 * The Account page's Sign-in section: one row for each way to sign in
 * (Password, Google, GitHub, then any other linked method), Two-factor
 * authentication and API keys. Google and GitHub show Link while no such
 * account is linked and the host can link one; once linked, every linked
 * account has its own row with Remove, since one provider can have several.
 * The Password row shows only where email and password sign-in is on. Every
 * flow (the password form, two-factor setup, a new key) opens under its own
 * row.
 *
 * It owns the auth-sources read behind the method rows and the credential
 * and two-factor state. A failed read leaves API keys, which load on their
 * own, in place.
 */
export function SecurityPanel(props: SecurityPanelProps): JSX.Element {
  return <SignInPanel settings={props} />;
}

/**
 * {@link SecurityPanel}, also while the route's sign-in settings are still
 * being read (`settings` is `null`): the auth-sources read starts at once,
 * and one skeleton stays until both have answered.
 */
function SignInPanel({
  settings,
}: {
  readonly settings: SecurityPanelProps | null;
}): JSX.Element {
  const emailPasswordAuthEnabled = settings?.emailPasswordAuthEnabled ?? false;
  const linkableProviders = settings?.linkableProviders ?? SOCIAL_PROVIDER_IDS;
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(SECURITY_ERROR_SCOPE);
  const [status, setStatus] = useState<Status>('loading');
  const [data, setData] = useState<AuthSourcesResponse | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);

  // Counts the reads: only the newest one's answer is used. Every change
  // here reads again once it is saved, so a read that started before the
  // change cannot put a removed method back.
  const readRef = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const read = ++readRef.current;
    try {
      setError(null);
      const body: unknown = await client.read(
        'account.security.authSources',
        {},
      );
      if (read !== readRef.current) return;
      if (!isAuthSourcesResponse(body)) {
        throw new Error('Invalid auth sources response');
      }
      setData(body);
      setStatus('ready');
    } catch (err: unknown) {
      if (read !== readRef.current) return;
      setStatus('error');
      setError(errorCopy.loadFailure(err));
    }
  }, [client, errorCopy]);

  const retry = (): void => {
    // Back to the loading placeholder while the read runs again.
    setStatus('loading');
    setError(null);
    void refresh();
  };

  useEffect(() => {
    // Defer the initial load out of the synchronous effect body so the fetch's
    // setState does not trigger a cascading render (mirrors ApiKeysPanel).
    const timeoutId = window.setTimeout(() => {
      void refresh();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
    };
  }, [refresh]);

  const sources = (data?.sources ?? []).filter(
    (source) =>
      emailPasswordAuthEnabled || source.providerId !== CREDENTIAL_PROVIDER_ID,
  );
  const credential =
    sources.find((s) => s.providerId === CREDENTIAL_PROVIDER_ID) ?? null;
  const isSocial = (providerId: string): boolean =>
    SOCIAL_PROVIDER_IDS.some((provider) => provider === providerId);
  const otherSources = sources.filter(
    (source) =>
      source.providerId !== CREDENTIAL_PROVIDER_ID &&
      !isSocial(source.providerId),
  );
  const onChanged = (): void => void refresh();
  const socialRows = SOCIAL_PROVIDER_IDS.flatMap((provider) => {
    // One provider can have several accounts linked: each has its own row,
    // so each can be removed, whether or not the host can still link it.
    const linked = sources.filter((source) => source.providerId === provider);
    if (linked.length > 0) {
      return linked.map((source) => (
        <AuthSourceRow
          key={authSourceKey(source)}
          source={source}
          onRemoved={onChanged}
        />
      ));
    }
    return linkableProviders.includes(provider)
      ? [<SocialProviderRow key={provider} provider={provider} />]
      : [];
  });
  // Nothing linked and nothing this host can add: a self-hosted install with
  // email and password off and no provider set up.
  const noSignInMethods =
    !emailPasswordAuthEnabled &&
    socialRows.length === 0 &&
    otherSources.length === 0;

  return (
    <SignInSectionFrame>
      {status === 'loading' || (status === 'ready' && settings === null) ? (
        <DelayedLoadingPlaceholder>
          <SignInRowsSkeleton
            emailPasswordAuthEnabled={settings?.emailPasswordAuthEnabled}
            linkableProviders={settings?.linkableProviders}
          />
        </DelayedLoadingPlaceholder>
      ) : null}

      <ErrorBanner
        errorSource="security-panel"
        className=""
        error={status === 'error' ? error?.copy : null}
        details={error?.details}
        onRetry={retry}
      />

      {status === 'ready' && data && settings !== null ? (
        <SettingsRowsGroup dataTestId="account-sign-in-rows">
          {emailPasswordAuthEnabled ? (
            <PasswordSection source={credential} onChanged={onChanged} />
          ) : null}
          {socialRows}
          {otherSources.map((source) => (
            <AuthSourceRow
              key={authSourceKey(source)}
              source={source}
              onRemoved={onChanged}
            />
          ))}
          {noSignInMethods ? (
            <EmptyStateRow
              title="No login methods found."
              testId="account-sign-in-empty"
            />
          ) : null}
          <TwoFactorSetupPanel
            twoFactorEnabled={data.user.twoFactorEnabled}
            hasCredential={credential !== null}
            brandDisplayName={settings.brandDisplayName}
            onChanged={onChanged}
          />
        </SettingsRowsGroup>
      ) : null}
    </SignInSectionFrame>
  );
}

/**
 * The Sign-in section for a route that reads its data itself (`/account`):
 * one skeleton while that read and the section's own read of the login
 * methods run, the load failure with Try again, then the section.
 */
export function AccountSignInSection({
  signIn,
}: {
  readonly signIn: AccountPageDataLoad<AccountSignInData>;
}): JSX.Element {
  if (signIn.status === 'error') {
    return (
      <SignInSectionFrame>
        <ErrorBanner
          errorSource="account-sign-in-section"
          className=""
          error={signIn.error.copy}
          details={signIn.error.details}
          onRetry={signIn.retry}
        />
      </SignInSectionFrame>
    );
  }
  return (
    <SignInPanel
      settings={
        signIn.status === 'ready'
          ? {
              brandDisplayName: signIn.data.brandDisplayName,
              emailPasswordAuthEnabled: signIn.data.emailPasswordAuthEnabled,
              linkableProviders: signIn.data.linkableProviders,
            }
          : null
      }
    />
  );
}

/** Removing one linked method: the inline confirmation and its failure. */
interface UnlinkState {
  readonly confirming: boolean;
  readonly removing: boolean;
  readonly error: SettingsFailure | null;
  readonly ask: () => void;
  readonly cancel: () => void;
  readonly remove: () => void;
}

function useUnlink(
  source: AuthSource | null,
  onRemoved: () => void,
): UnlinkState {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(SECURITY_ERROR_SCOPE);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);

  const remove = async (): Promise<void> => {
    if (source === null) return;
    setRemoving(true);
    setError(null);
    try {
      await client.write('account.security.unlinkAuthSource', {
        providerId: source.providerId,
        accountId: source.accountId,
      });
    } catch (err: unknown) {
      setError(
        errorCopy.actionFailure(err, {
          action: 'remove this login method',
          known: REMOVE_AUTH_SOURCE_KNOWN_ERRORS,
        }),
      );
      setRemoving(false);
      return;
    }
    setRemoving(false);
    setConfirming(false);
    onRemoved();
  };

  return {
    confirming,
    removing,
    error,
    ask: () => {
      setError(null);
      setConfirming(true);
    },
    cancel: () => {
      setError(null);
      setConfirming(false);
    },
    remove: () => void remove(),
  };
}

/** The confirm pair that replaces Remove while a removal is being asked. */
function UnlinkConfirm({
  unlink,
}: {
  readonly unlink: UnlinkState;
}): JSX.Element {
  return (
    <>
      <Button
        size="compact"
        variant="destructive"
        onClick={unlink.remove}
        loading={unlink.removing}
        loadingLabel="Removing…"
        loadingSpinnerOnly
      >
        Remove
      </Button>
      <Button
        size="compact"
        variant="secondary"
        onClick={unlink.cancel}
        disabled={unlink.removing}
      >
        Cancel
      </Button>
    </>
  );
}

function UnlinkError({
  unlink,
}: {
  readonly unlink: UnlinkState;
}): JSX.Element | null {
  if (unlink.error === null) return null;
  return (
    <div className={SIGN_IN_ROW_DETAIL_CLASS}>
      <ErrorBanner
        errorSource="auth-source-row"
        className=""
        error={unlink.error.copy}
        details={unlink.error.details}
      />
    </div>
  );
}

/** A linked method's state line. */
function linkedSubtitle(source: AuthSource, unlink: UnlinkState): string {
  if (unlink.confirming) return 'Remove this login method?';
  const linked = `Linked ${formatLinkedDate(source.linkedAt)}.`;
  return source.canUnlink
    ? linked
    : `${linked} Add another way to log in before you remove it.`;
}

interface AuthSourceRowProps {
  source: AuthSource;
  onRemoved: () => void;
}

/**
 * A linked sign-in method other than a password: its mark, name and when it
 * was linked, with Remove (asked inline) while another method remains.
 */
export function AuthSourceRow({
  source,
  onRemoved,
}: AuthSourceRowProps): JSX.Element {
  const unlink = useUnlink(source, onRemoved);
  return (
    <SignInMethodRow
      providerId={source.providerId}
      title={source.label}
      subtitle={linkedSubtitle(source, unlink)}
      dataTestId={`account-sign-in-${source.providerId}`}
      control={
        !source.canUnlink ? undefined : unlink.confirming ? (
          <UnlinkConfirm unlink={unlink} />
        ) : (
          <Button
            size="compact"
            variant="ghost"
            onClick={unlink.ask}
            data-testid={`account-sign-in-remove-${source.providerId}`}
          >
            Remove
          </Button>
        )
      }
    >
      <UnlinkError unlink={unlink} />
    </SignInMethodRow>
  );
}

/**
 * Google or GitHub while the account has no such sign-in: the row that links
 * one. Once linked, each account has its own {@link AuthSourceRow}.
 */
function SocialProviderRow({
  provider,
}: {
  readonly provider: SocialProviderId;
}): JSX.Element {
  const navigation = useSettingsNavigation();
  const label = authSourceLabel(provider);
  return (
    <SignInMethodRow
      providerId={provider}
      title={label}
      dataTestId={`account-sign-in-${provider}`}
      control={
        <Button
          size="compact"
          variant="ghost"
          // The host owns the provider round trip. On web the OAuth callback
          // returns to `/account`; the unchanged session token + valid
          // completion cookie let the protected gate pass without
          // re-prompting.
          onClick={() => navigation.openOAuth(provider)}
          data-testid={`account-sign-in-link-${provider}`}
        >
          Link {label}
        </Button>
      }
    />
  );
}

interface PasswordSectionProps {
  /** The linked email-and-password method, or `null` when none is set. */
  source: AuthSource | null;
  onChanged: () => void;
}

/** The password dialog's form, so its footer's Save submits it. */
const PASSWORD_FORM_ID = 'account-password-form';

/**
 * The Password row: Change password (or Set password for an account that
 * signs in only with a provider), with the form under the row. While the form
 * is open, a password another method can stand in for can also be removed.
 *
 * `setPassword` is server-only, so the set flow goes through Canopy's
 * `/api/account/password` route (`account.security.setPassword`); the change
 * flow is Better Auth's `changePassword` (`account.security.changePassword`).
 */
export function PasswordSection({
  source,
  onChanged,
}: PasswordSectionProps): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(SECURITY_ERROR_SCOPE);
  const hasCredential = source !== null;
  const [open, setOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [saved, setSaved] = useState(false);
  const unlink = useUnlink(source, () => {
    setOpen(false);
    onChanged();
  });

  const close = (): void => {
    setOpen(false);
    setCurrentPassword('');
    setNewPassword('');
    setError(null);
    unlink.cancel();
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    setSaved(false);
    try {
      if (hasCredential) {
        await client.write('account.security.changePassword', {
          currentPassword,
          newPassword,
        });
      } else {
        await client.write('account.security.setPassword', { newPassword });
      }
      setSaved(true);
      close();
      onChanged();
    } catch (err: unknown) {
      setError(
        errorCopy.actionFailure(err, {
          action: 'save the password',
          known: PASSWORD_KNOWN_ERRORS,
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const subtitle = unlink.confirming
    ? 'Remove password login?'
    : saved
      ? PASSWORD_SAVED
      : passwordSubtitle(hasCredential);

  return (
    <SignInMethodRow
      providerId={CREDENTIAL_PROVIDER_ID}
      title="Password"
      subtitle={<span role="status">{subtitle}</span>}
      dataTestId="account-sign-in-password"
      control={
        unlink.confirming ? (
          <UnlinkConfirm unlink={unlink} />
        ) : (
          <Button
            size="compact"
            variant="ghost"
            onClick={() => {
              setOpen(true);
              setSaved(false);
            }}
            data-testid="account-password-button"
          >
            {hasCredential ? 'Change password' : 'Set password'}
          </Button>
        )
      }
    >
      {open && !unlink.confirming ? (
        <DialogModal
          title={hasCredential ? 'Change password' : 'Set password'}
          maxWidth="sm"
          onClose={() => {
            if (!submitting) close();
          }}
          dataTestId="account-password-dialog"
          footer={
            <>
              {source?.canUnlink ? (
                <Button
                  size="compact"
                  variant="ghost-destructive"
                  onClick={unlink.ask}
                  disabled={submitting}
                  data-testid="account-sign-in-remove-credential"
                >
                  Remove password
                </Button>
              ) : null}
              <Button size="compact" onClick={close} disabled={submitting}>
                Cancel
              </Button>
              <Button
                type="submit"
                form={PASSWORD_FORM_ID}
                size="compact"
                variant="primary"
                loading={submitting}
                loadingLabel="Saving…"
                loadingSpinnerOnly
              >
                Save password
              </Button>
            </>
          }
        >
          <form
            id={PASSWORD_FORM_ID}
            onSubmit={(e) => void handleSubmit(e)}
            className="flex flex-col gap-4"
          >
            {hasCredential && (
              <FormField label="Current password">
                {(control) => (
                  <TextInput
                    {...control}
                    type="password"
                    required
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    disabled={submitting}
                  />
                )}
              </FormField>
            )}
            <FormField label="New password">
              {(control) => (
                <TextInput
                  {...control}
                  type="password"
                  required
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  disabled={submitting}
                />
              )}
            </FormField>
            <ErrorBanner
              errorSource="password-section"
              className=""
              error={error?.copy}
              details={error?.details}
            />
          </form>
        </DialogModal>
      ) : null}
      <UnlinkError unlink={unlink} />
    </SignInMethodRow>
  );
}
