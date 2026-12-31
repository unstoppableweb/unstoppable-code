'use client';

import { useState, type FormEvent, type JSX } from 'react';
import { toDataURL } from 'qrcode';
import {
  DetailMoreMenu,
  Button,
  DialogModal,
  Disclosure,
  ErrorBanner,
  FormField,
  Surface,
  TextInput,
} from '@canopy/ui-shared/components';
import { RefreshIcon } from '@canopy/ui-shared/icons/AppIcons';
import { isOkResponse } from '@canopy/protocol/settings/account';
import { SettingsImage, useSettingsClient, useSettingsPrivacy } from '../host';
import { withPrivacyClass } from './privacy-class';
import { TwoFactorRow } from './sign-in-rows';

const INVALID_CODE_ERROR = 'Invalid verification code.';
const ENABLE_FAILED_ERROR = "Couldn't enable two-factor authentication.";
const DISABLE_FAILED_ERROR = "Couldn't disable two-factor authentication.";
const REGENERATE_FAILED_ERROR = "Couldn't regenerate backup codes.";
const COPY_FAILED_ERROR = "Couldn't copy backup codes.";

const ROW_ERROR_CLASS = 'flex flex-col gap-3 pl-8';

const STEP_FORM_ID = 'account-two-factor-step-form';

const STEP_TITLE: Readonly<Record<Exclude<View, 'idle'>, string>> = {
  enablePassword: 'Turn on two-factor authentication',
  verify: 'Set up your authenticator app',
  backupCodes: 'Save your backup codes',
  disableConfirm: 'Turn off two-factor authentication?',
  regeneratePassword: 'Regenerate backup codes',
};

type View =
  | 'idle'
  | 'enablePassword'
  | 'verify'
  | 'backupCodes'
  | 'disableConfirm'
  | 'regeneratePassword';

interface TwoFactorSetupPanelProps {
  twoFactorEnabled: boolean;
  hasCredential: boolean;
  brandDisplayName: string;
  onChanged: () => void;
}

export function TwoFactorSetupPanel({
  twoFactorEnabled,
  hasCredential,
  brandDisplayName,
  onChanged,
}: TwoFactorSetupPanelProps): JSX.Element {
  const client = useSettingsClient();
  const { blockClassName } = useSettingsPrivacy();
  const [view, setView] = useState<View>('idle');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [totpUri, setTotpUri] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [backupCodesCopied, setBackupCodesCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resetTransient = (): void => {
    setPassword('');
    setCode('');
    setError(null);
  };

  const returnToIdle = (): void => {
    setView('idle');
    setTotpUri(null);
    setQrDataUrl(null);
    setBackupCodes(null);
    setBackupCodesCopied(false);
    resetTransient();
  };

  const runEnable = async (withPassword: string | undefined): Promise<void> => {
    setError(null);
    setSubmitting(true);
    try {
      const { totpURI, backupCodes: codes } = await client.write(
        'account.security.twoFactor.enable',
        withPassword
          ? { password: withPassword, issuer: brandDisplayName }
          : { issuer: brandDisplayName },
      );
      const dataUrl = await toDataURL(totpURI);
      setTotpUri(totpURI);
      setQrDataUrl(dataUrl);
      setBackupCodes(codes);
      setBackupCodesCopied(false);
      setCode('');
      setPassword('');
      setView('verify');
    } catch {
      setError(ENABLE_FAILED_ERROR);
    } finally {
      setSubmitting(false);
    }
  };

  const handleEnableClick = (): void => {
    resetTransient();
    if (hasCredential) {
      setView('enablePassword');
      return;
    }
    void runEnable(undefined);
  };

  const handleEnablePasswordSubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (submitting) return;
    void runEnable(password);
  };

  const handleVerifySubmit = async (
    e: FormEvent<HTMLFormElement>,
  ): Promise<void> => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      const data: unknown = await client.write(
        'account.security.twoFactor.verify',
        { code },
      );
      if (!isOkResponse(data)) {
        setError(INVALID_CODE_ERROR);
        setSubmitting(false);
        return;
      }
      onChanged();
      setTotpUri(null);
      setQrDataUrl(null);
      setCode('');
      setView('backupCodes');
    } catch {
      setError(INVALID_CODE_ERROR);
      setSubmitting(false);
    } finally {
      setSubmitting(false);
    }
  };

  const runDisable = async (
    withPassword: string | undefined,
  ): Promise<void> => {
    setError(null);
    setSubmitting(true);
    try {
      await client.write(
        'account.security.twoFactor.disable',
        withPassword ? { password: withPassword } : {},
      );
      await client
        .write('account.security.twoFactor.clearSession', {})
        .catch(() => null);
      onChanged();
      returnToIdle();
    } catch {
      setError(DISABLE_FAILED_ERROR);
      setSubmitting(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDisableConfirm = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    if (submitting) return;
    void runDisable(hasCredential ? password : undefined);
  };

  const runRegenerate = async (
    withPassword: string | undefined,
  ): Promise<void> => {
    setError(null);
    setSubmitting(true);
    try {
      const result = await client.write(
        'account.security.twoFactor.backupCodes',
        withPassword ? { password: withPassword } : {},
      );
      setBackupCodes(result.backupCodes);
      setBackupCodesCopied(false);
      setPassword('');
      setView('backupCodes');
    } catch {
      setError(REGENERATE_FAILED_ERROR);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegenerateClick = (): void => {
    resetTransient();
    if (hasCredential) {
      setView('regeneratePassword');
      return;
    }
    void runRegenerate(undefined);
  };

  const handleRegeneratePasswordSubmit = (
    e: FormEvent<HTMLFormElement>,
  ): void => {
    e.preventDefault();
    if (submitting) return;
    void runRegenerate(password);
  };

  const handleCopyBackupCodes = async (): Promise<void> => {
    if (!backupCodes) return;
    setError(null);
    try {
      await navigator.clipboard.writeText(backupCodes.join('\n'));
      setBackupCodesCopied(true);
    } catch {
      setBackupCodesCopied(false);
      setError(COPY_FAILED_ERROR);
    }
  };

  const idle = view === 'idle';
  return (
    <TwoFactorRow
      enabled={twoFactorEnabled}
      control={
        !idle ? undefined : twoFactorEnabled ? (
          <>
            <Button
              size="compact"
              variant="ghost"
              onClick={() => {
                resetTransient();
                setView('disableConfirm');
              }}
              data-testid="account-two-factor-disable"
            >
              Disable
            </Button>
            <DetailMoreMenu
              name="Two-factor authentication"
              variant="ghost"
              placement="bottom-right"
              triggerTestId="account-two-factor-more"
              menuTestId="account-two-factor-menu"
              items={[
                {
                  id: 'backup-codes',
                  label: 'Regenerate backup codes',
                  icon: <RefreshIcon size={16} aria-hidden />,
                  testId: 'account-two-factor-backup-codes',
                  onSelect: handleRegenerateClick,
                },
              ]}
            />
          </>
        ) : (
          <Button
            size="compact"
            variant="ghost"
            onClick={handleEnableClick}
            loading={submitting}
            loadingLabel="Enabling…"
            loadingSpinnerOnly
            data-testid="account-two-factor-enable"
          >
            Enable 2FA
          </Button>
        )
      }
    >
      {error !== null && idle ? (
        <div className={ROW_ERROR_CLASS}>
          <ErrorBanner
            errorSource="two-factor-setup-panel"
            className=""
            error={error}
          />
        </div>
      ) : null}
      {view === 'idle' ? null : (
        <DialogModal
          title={STEP_TITLE[view]}
          maxWidth="sm"
          onClose={() => {
            if (!submitting && view !== 'backupCodes') returnToIdle();
          }}
          closeOnBackdrop={!submitting && view !== 'backupCodes'}
          closeButtonDisabled={submitting}
          showCloseButton={view !== 'backupCodes'}
          dataTestId="account-two-factor-dialog"
          footer={
            view === 'backupCodes' ? (
              <>
                <Button
                  size="compact"
                  onClick={() => void handleCopyBackupCodes()}
                >
                  {backupCodesCopied ? 'Copied' : 'Copy'}
                </Button>
                <Button size="compact" variant="primary" onClick={returnToIdle}>
                  Done
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="compact"
                  onClick={returnToIdle}
                  disabled={submitting}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  form={STEP_FORM_ID}
                  size="compact"
                  variant={
                    view === 'disableConfirm' ? 'destructive' : 'primary'
                  }
                  disabled={view === 'verify' && code.trim().length === 0}
                  loading={submitting}
                  loadingLabel={
                    view === 'enablePassword'
                      ? 'Enabling…'
                      : view === 'verify'
                        ? 'Verifying…'
                        : view === 'disableConfirm'
                          ? 'Disabling…'
                          : 'Generating…'
                  }
                  loadingSpinnerOnly
                >
                  {view === 'enablePassword'
                    ? 'Enable 2FA'
                    : view === 'verify'
                      ? 'Verify and finish'
                      : view === 'disableConfirm'
                        ? 'Disable 2FA'
                        : 'Regenerate backup codes'}
                </Button>
              </>
            )
          }
        >
          <div className="flex flex-col gap-4">
            {view === 'enablePassword' && (
              <form id={STEP_FORM_ID} onSubmit={handleEnablePasswordSubmit}>
                <FormField label="Password">
                  {(control) => (
                    <TextInput
                      {...control}
                      density="settings"
                      type="password"
                      required
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      disabled={submitting}
                    />
                  )}
                </FormField>
              </form>
            )}

            {view === 'verify' && qrDataUrl && (
              <>
                <div
                  className={withPrivacyClass(
                    'flex flex-col gap-2',
                    blockClassName,
                  )}
                  data-testid="two-factor-qr-block"
                >
                  <p className="text-s fg-secondary">
                    Scan this QR code with your authenticator app, then enter
                    the code it shows.
                  </p>
                  <SettingsImage
                    src={qrDataUrl}
                    alt="Two-factor authentication QR code"
                    width={176}
                    height={176}
                    unoptimized
                    className="rounded-md border bg-white p-2"
                  />
                  {totpUri && (
                    <Disclosure
                      label="Setup key"
                      dataTestId="two-factor-setup-key"
                    >
                      <Surface
                        variant="subtle"
                        corner="8"
                        className="overflow-hidden"
                      >
                        <code
                          className={withPrivacyClass(
                            'block overflow-x-auto px-3 py-2 font-mono text-xs fg-primary',
                            blockClassName,
                          )}
                        >
                          {totpUri}
                        </code>
                      </Surface>
                    </Disclosure>
                  )}
                </div>
                <form
                  id={STEP_FORM_ID}
                  onSubmit={(e) => void handleVerifySubmit(e)}
                >
                  <FormField label="Authentication code">
                    {(control) => (
                      <TextInput
                        {...control}
                        density="settings"
                        mono
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        required
                        value={code}
                        onChange={(e) => setCode(e.target.value)}
                        disabled={submitting}
                      />
                    )}
                  </FormField>
                </form>
              </>
            )}

            {view === 'backupCodes' && backupCodes && (
              <>
                <p className="text-s fg-secondary">
                  These codes are shown once. Store them somewhere safe.
                </p>
                <Surface variant="subtle" corner="8" padding="compact">
                  <ul
                    className={withPrivacyClass(
                      'grid grid-cols-2 gap-2',
                      blockClassName,
                    )}
                  >
                    {backupCodes.map((backupCode) => (
                      <li
                        key={backupCode}
                        className="font-mono text-s fg-primary"
                      >
                        {backupCode}
                      </li>
                    ))}
                  </ul>
                </Surface>
              </>
            )}

            {view === 'disableConfirm' && (
              <form id={STEP_FORM_ID} onSubmit={handleDisableConfirm}>
                {hasCredential ? (
                  <FormField label="Password">
                    {(control) => (
                      <TextInput
                        {...control}
                        density="settings"
                        type="password"
                        required
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        disabled={submitting}
                      />
                    )}
                  </FormField>
                ) : (
                  <p className="text-s fg-secondary">
                    Logging in will no longer ask for a code.
                  </p>
                )}
              </form>
            )}

            {view === 'regeneratePassword' && (
              <form id={STEP_FORM_ID} onSubmit={handleRegeneratePasswordSubmit}>
                <FormField label="Password">
                  {(control) => (
                    <TextInput
                      {...control}
                      density="settings"
                      type="password"
                      required
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      disabled={submitting}
                    />
                  )}
                </FormField>
              </form>
            )}

            {error !== null ? (
              <ErrorBanner
                errorSource="two-factor-setup-panel"
                className=""
                error={error}
              />
            ) : null}
          </div>
        </DialogModal>
      )}
    </TwoFactorRow>
  );
}
