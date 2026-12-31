import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { SecureStorageNotice } from './SecureStorageNotice';
import { unknownSecureStorageFailure } from '@/lib/secureStorageNotice';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  AuthTerminalProvider,
  GitHubPermission,
  GitHubPermissionsStatus,
  PermissionState,
} from '@canopy/desktop-shared/types';
import {
  invalidateGitHubCliStatusCache,
  useGitHubCliStatus,
} from '@/hooks/useGitHubCliStatus';
import {
  invalidateGitHubPermissionsCache,
  useGitHubPermissions,
} from '@/hooks/useGitHubPermissions';
import { notifyGitHubConnectionChanged } from '@/lib/integrationConnectionEvents';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import {
  Stack,
  Button,
  FieldButton,
  FormField,
  Notice,
  ProviderRowLabel,
  ProviderStatusDot,
  type ProviderStatusDotTone,
  SettingsMarkLabel,
  SettingsSelect,
  type SettingsSelectOption,
  Dot,
  type DotTone,
  ErrorBanner,
  StatusLabel,
  TextInput,
  Heading,
} from '@canopy/ui-shared/components';
import { QuietSecondaryButtons } from '@canopy/ui-shared/primitives/Button';
import { ClaudeLogo, CodexLogo } from '@canopy/ui-shared/icons';
import {
  EyeIcon,
  EyeOffIcon,
  GitHubIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { brandText } from '@/lib/brand';
import { AuthLoginModal } from '@/components/settings/AuthLoginModal';
import { ProviderCarryoverNote } from '@/components/settings/ProviderCarryoverNote';
import { useDesktopProviderSignIn } from './useDesktopProviderSignIn';
import {
  SettingsRow,
  SettingsSegmentedControl,
  SettingsSubRow,
  SettingsTextField,
} from '@/components/settings/SettingsLayout';

const TOKEN_SAVE_DEBOUNCE_MS = 600;

let gitHubPatWriteQueue: Promise<void> = Promise.resolve();

type GitHubAuthMode = 'pat' | 'oauth';

export type AuthProviderId = 'github' | 'codex' | 'claude';

export type ProviderAuthPanelLayout = 'panel' | 'row' | 'card';

interface ProviderAuthPanelProps {
  provider: AuthProviderId;
  onStatusChange?: (authenticated: boolean) => void;
  compact?: boolean;
  layout?: ProviderAuthPanelLayout;
}

export function ProviderAuthPanel({
  provider,
  onStatusChange,
  compact = false,
  layout = 'panel',
}: ProviderAuthPanelProps): JSX.Element {
  if (provider === 'github') {
    return (
      <GitHubAuthPanel
        onStatusChange={onStatusChange}
        compact={compact}
        layout={layout}
      />
    );
  }
  if (provider === 'codex') {
    return (
      <TerminalProviderAuthPanel
        provider="codex"
        onStatusChange={onStatusChange}
        compact={compact}
      />
    );
  }
  return (
    <TerminalProviderAuthPanel
      provider="claude"
      onStatusChange={onStatusChange}
      compact={compact}
    />
  );
}

function StatusDot({ ok }: { ok: boolean }): JSX.Element {
  return <ProviderStatusDot tone={ok ? 'connected' : 'failed'} />;
}

function TokenVisibilityButton({
  visible,
  onToggle,
}: {
  visible: boolean;
  onToggle: () => void;
}): JSX.Element {
  return (
    <Button
      size="compact"
      variant="ghost"
      iconOnly
      aria-label={visible ? 'Hide token' : 'Show token'}
      onClick={onToggle}
    >
      {visible ? (
        <EyeOffIcon size={16} aria-hidden />
      ) : (
        <EyeIcon size={16} aria-hidden />
      )}
    </Button>
  );
}

interface TerminalProviderAuthPanelProps {
  provider: 'claude' | 'codex';
  onStatusChange?: (authenticated: boolean) => void;
  compact?: boolean;
}

function providerDisplayName(provider: AuthTerminalProvider): string {
  return provider === 'claude' ? 'Claude' : 'Codex';
}

function TerminalProviderAuthPanel({
  provider,
  onStatusChange,
  compact = false,
}: TerminalProviderAuthPanelProps): JSX.Element {
  const {
    status,
    detail: detailText,
    refreshKey,
    openSignIn,
    signInModal: loginModal,
  } = useDesktopProviderSignIn(provider);

  const name = providerDisplayName(provider);
  const loadingText = `Checking ${name} authentication status…`;
  const authenticatedText = `${name} is authenticated and ready.`;
  const unauthenticatedText = `${name} is not authenticated.`;
  const accountLabelPrefix = 'Signed in as';

  const authenticated = status?.authenticated === true;

  useEffect(() => {
    onStatusChange?.(authenticated);
  }, [authenticated, onStatusChange]);

  const loginLabel = status?.authenticated ? 'Change account' : 'Log in';
  const logo =
    provider === 'claude' ? (
      <ClaudeLogo className="h-4 w-4 shrink-0 fg-primary" aria-hidden />
    ) : (
      <CodexLogo className="h-4 w-4 shrink-0 fg-primary" aria-hidden />
    );
  const statusDot = status ? <StatusDot ok={status.authenticated} /> : null;

  const containerSpacing = compact
    ? 'flex flex-col gap-3'
    : 'flex flex-col gap-4 pt-8 first:pt-0';

  return (
    <div className={containerSpacing} data-testid={`auth-panel-${provider}`}>
      <div className="flex items-center gap-2">
        {logo}
        <Heading level={2} variant="section">
          {name}
        </Heading>
        {statusDot}
        <Button
          onClick={openSignIn}
          disabled={status === null}
          data-testid={`auth-panel-${provider}-connect`}
          size="compact"
          variant="secondary"
          className="ml-auto"
        >
          {loginLabel}
        </Button>
      </div>

      {!status && <p className="text-s fg-secondary">{loadingText}</p>}

      {status?.authenticated && (
        <Stack gap="tight">
          <p className="text-s fg-secondary">{authenticatedText}</p>
          {status.accountLabel && (
            <p className="text-s fg-secondary">
              {accountLabelPrefix}{' '}
              <span
                className={`font-medium fg-primary ${POSTHOG_REPLAY_BLOCK_CLASS}`}
              >
                {status.accountLabel}
              </span>
            </p>
          )}
          {detailText && <p className="text-xs fg-secondary">{detailText}</p>}
          <ProviderCarryoverNote
            provider={provider}
            enabled={authenticated}
            refreshKey={refreshKey}
          />
        </Stack>
      )}

      {status && !status.authenticated && (
        <p className="text-s">
          <StatusLabel>{status.error || unauthenticatedText}</StatusLabel>
        </p>
      )}

      {loginModal}
    </div>
  );
}

interface GitHubAuthPanelProps {
  onStatusChange?: (authenticated: boolean) => void;
  compact?: boolean;
  layout: ProviderAuthPanelLayout;
}

const GITHUB_SIGN_IN_METHOD_OPTIONS: readonly SettingsSelectOption<GitHubAuthMode>[] =
  [
    { value: 'oauth', label: 'CLI managed' },
    { value: 'pat', label: 'Personal access token' },
  ];

function isGitHubAuthMode(value: string): value is GitHubAuthMode {
  return value === 'oauth' || value === 'pat';
}

function missingRequiredPermissions(
  permissions: GitHubPermissionsStatus | null,
): readonly GitHubPermission[] {
  if (permissions === null || !permissions.tokenAvailable) return [];
  return permissions.permissions.filter(
    (permission) =>
      permission.required &&
      permission.state !== 'granted' &&
      permission.state !== 'unknown',
  );
}

function GitHubAuthPanel({
  onStatusChange,
  compact = false,
  layout,
}: GitHubAuthPanelProps): JSX.Element {
  const [ghRefreshKey, setGhRefreshKey] = useState(0);
  const [loginOpen, setLoginOpen] = useState(false);
  const patInputId = useId();

  const ghStatus = useGitHubCliStatus(ghRefreshKey);
  const loading = ghStatus === null;
  const methodSelectId = useId();

  const [patValue, setPatValue] = useState('');
  const [savedPatValue, setSavedPatValue] = useState('');
  const [patStorageFailure, setPatStorageFailure] =
    useState<SecureStorageFailure | null>(null);
  const [patError, setPatError] = useState<string | null>(null);
  const [patSaving, setPatSaving] = useState(false);
  const patReadFailedRef = useRef(false);
  const [patLoaded, setPatLoaded] = useState(false);
  const [patVisible, setPatVisible] = useState(false);
  const [permissionsKey, setPermissionsKey] = useState(0);
  const patSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestPatRef = useRef(patValue);
  const patEditRevisionRef = useRef(0);
  const patReadRequestRef = useRef(0);
  const patSaveRequestRef = useRef(0);
  const [ghMode, setGhMode] = useState<GitHubAuthMode | null>(null);
  const switchedFromPatToOauthRef = useRef(false);
  const [pendingClearPat, setPendingClearPat] = useState(false);

  const permissions = useGitHubPermissions(ghMode, permissionsKey);

  const patAuthenticated =
    patLoaded &&
    !patError &&
    !patSaving &&
    savedPatValue.length > 0 &&
    savedPatValue === patValue;
  const oauthAuthenticated = ghStatus?.authenticated === true;
  const authenticated =
    ghMode === 'pat' ? patAuthenticated : oauthAuthenticated;

  useEffect(() => {
    onStatusChange?.(authenticated);
  }, [authenticated, onStatusChange]);

  const handleCloseLoginModal = useCallback((): void => {
    setLoginOpen(false);
    void window.api
      .refreshGitHubCredentials()
      .then(() => {
        notifyGitHubConnectionChanged();
      })
      .catch(() => {})
      .finally(() => {
        invalidateGitHubCliStatusCache();
        setGhRefreshKey((k) => k + 1);
        invalidateGitHubPermissionsCache();
        setPermissionsKey((k) => k + 1);
      });
  }, []);

  const loadPatCredential = useCallback(async (): Promise<void> => {
    const editRevision = patEditRevisionRef.current;
    const request = ++patReadRequestRef.current;
    try {
      const token = await gitHubPatWriteQueue.then(() =>
        window.api.loadGitHubPat(),
      );
      if (
        request !== patReadRequestRef.current ||
        editRevision !== patEditRevisionRef.current
      )
        return;
      if (typeof token !== 'string') {
        patReadFailedRef.current = true;
        setPatStorageFailure(
          token.secureStorageFailure ?? unknownSecureStorageFailure('read'),
        );
        setPatError(token.error);
        return;
      }
      const recoveredRead = patReadFailedRef.current;
      patReadFailedRef.current = false;
      setPatStorageFailure(null);
      setPatError(null);
      setPatValue(token);
      setSavedPatValue(token);
      if (recoveredRead) {
        invalidateGitHubPermissionsCache();
        setPermissionsKey((key) => key + 1);
        notifyGitHubConnectionChanged();
      }
    } catch {
      if (
        request !== patReadRequestRef.current ||
        editRevision !== patEditRevisionRef.current
      )
        return;
      patReadFailedRef.current = true;
      setPatStorageFailure(unknownSecureStorageFailure('read'));
      setPatError('Couldn’t read your saved GitHub token. Try again.');
    } finally {
      setPatLoaded(true);
    }
  }, []);

  useEffect(() => {
    void loadPatCredential();
  }, [loadPatCredential]);

  const commitPatCredential = useCallback(
    async (token: string): Promise<void> => {
      const editRevision = patEditRevisionRef.current;
      const request = ++patSaveRequestRef.current;
      const isCurrent = (): boolean =>
        request === patSaveRequestRef.current &&
        editRevision === patEditRevisionRef.current &&
        latestPatRef.current === token;
      setPatSaving(true);
      patReadFailedRef.current = false;
      try {
        const save = gitHubPatWriteQueue.then(() =>
          window.api.saveGitHubPat(token),
        );
        gitHubPatWriteQueue = save.then(
          () => undefined,
          () => undefined,
        );
        const result = await save;
        if (result.success) {
          invalidateGitHubPermissionsCache();
          setPermissionsKey((key) => key + 1);
          notifyGitHubConnectionChanged();
        }
        if (!isCurrent()) return;
        if (!result.success) {
          setPatStorageFailure(
            result.secureStorageFailure ?? unknownSecureStorageFailure('write'),
          );
          setPatError(result.error);
          return;
        }
        setPatStorageFailure(null);
        setPatError(null);
        setSavedPatValue(token);
      } catch {
        if (isCurrent()) {
          setPatStorageFailure(unknownSecureStorageFailure('write'));
          setPatError('Couldn’t save your GitHub token. Try again.');
        }
      } finally {
        if (isCurrent()) setPatSaving(false);
      }
    },
    [],
  );

  const schedulePatSave = useCallback(
    (token: string): void => {
      if (patSaveTimer.current) clearTimeout(patSaveTimer.current);
      patSaveTimer.current = setTimeout(() => {
        patSaveTimer.current = null;
        void commitPatCredential(token);
      }, TOKEN_SAVE_DEBOUNCE_MS);
    },
    [commitPatCredential],
  );

  useEffect(() => {
    latestPatRef.current = patValue;
  }, [patValue]);

  useEffect(() => {
    if (patLoaded && ghMode === null) {
      setGhMode(patValue.length > 0 ? 'pat' : 'oauth');
    }
  }, [patLoaded, patValue, ghMode]);

  useEffect(() => {
    if (
      ghMode === 'oauth' &&
      switchedFromPatToOauthRef.current &&
      ghStatus?.authenticated &&
      latestPatRef.current.length > 0
    ) {
      setPendingClearPat(true);
    }
  }, [ghMode, ghStatus]);

  const handleGhModeChange = useCallback(
    (next: GitHubAuthMode): void => {
      if (next === ghMode) return;
      if (next === 'oauth' && latestPatRef.current.length > 0) {
        switchedFromPatToOauthRef.current = true;
      } else if (next === 'pat') {
        switchedFromPatToOauthRef.current = false;
        setPendingClearPat(false);
      }
      setGhMode(next);
      invalidateGitHubPermissionsCache();
      setPermissionsKey((k) => k + 1);
    },
    [ghMode],
  );

  const pendingClearPatRef = useRef(pendingClearPat);
  useEffect(() => {
    pendingClearPatRef.current = pendingClearPat;
  }, [pendingClearPat]);

  useEffect(() => {
    return (): void => {
      const tokenToFlush = patSaveTimer.current ? latestPatRef.current : null;
      if (patSaveTimer.current) {
        clearTimeout(patSaveTimer.current);
        patSaveTimer.current = null;
      }
      const clearPat = pendingClearPatRef.current;
      if (clearPat) {
        pendingClearPatRef.current = false;
        switchedFromPatToOauthRef.current = false;
        setPendingClearPat(false);
      }
      if (tokenToFlush !== null || clearPat) {
        const queued = gitHubPatWriteQueue.then(async () => {
          try {
            const result = await window.api.saveGitHubPat(
              clearPat ? '' : (tokenToFlush ?? ''),
            );
            if (result.success) notifyGitHubConnectionChanged();
          } finally {
            if (
              tokenToFlush !== null &&
              patSaveTimer.current === null &&
              latestPatRef.current === tokenToFlush
            )
              setPatSaving(false);
          }
        });
        gitHubPatWriteQueue = queued.catch(() => undefined);
      }
    };
  }, []);

  function handlePatChange(e: ChangeEvent<HTMLInputElement>): void {
    const next = e.target.value;
    patEditRevisionRef.current += 1;
    patReadFailedRef.current = false;
    latestPatRef.current = next;
    setPatSaving(true);
    setPatValue(next);
    schedulePatSave(next);
  }

  const row = layout === 'row';
  const githubIcon = (
    <GitHubIcon size="md" className="shrink-0 fg-primary" aria-hidden />
  );
  const statusDot =
    ghMode === 'pat' ? (
      <StatusDot ok={patAuthenticated} />
    ) : !loading && ghStatus && ghMode === 'oauth' ? (
      <StatusDot ok={ghStatus.authenticated} />
    ) : null;

  const connectButton =
    !loading && ghMode === 'oauth' && !ghStatus?.envOverride ? (
      <QuietSecondaryButtons value={false}>
        <Button
          onClick={(): void => setLoginOpen(true)}
          data-testid="auth-panel-github-connect"
          size="compact"
          variant="secondary"
          className={layout === 'panel' ? 'ml-auto' : undefined}
        >
          {ghStatus?.authenticated ? 'Change account' : 'Log in'}
        </Button>
      </QuietSecondaryButtons>
    ) : null;

  const modeControl = (
    <SettingsSegmentedControl
      label="GitHub login method"
      value={ghMode}
      disabled={ghMode === null}
      onChange={handleGhModeChange}
      options={[
        { value: 'oauth', label: 'CLI managed' },
        { value: 'pat', label: 'Personal access token' },
      ]}
    />
  );

  const showEnvOverride =
    ghMode === 'oauth' && !loading && ghStatus?.envOverride === true;
  const envOverrideNotice = showEnvOverride ? (
    <Notice
      intent="attention"
      data-testid="provider-auth-env-override-warning"
      title={
        <>
          <code className="font-mono">
            {ghStatus?.envOverrideName ?? 'GITHUB_TOKEN'}
          </code>{' '}
          is providing the GitHub token.
        </>
      }
    >
      {brandText.appName} uses it for GitHub access, so CLI login can&apos;t be
      changed here. Unset it in your shell to manage login from{' '}
      {brandText.appName}.
    </Notice>
  ) : null;

  const pendingClearNote =
    ghMode === 'oauth' && pendingClearPat ? (
      <p className="text-xs fg-secondary">
        Stored PAT will be removed when you leave Settings.
      </p>
    ) : null;

  const loginModal = loginOpen ? (
    <AuthLoginModal provider="github" onClose={handleCloseLoginModal} />
  ) : null;

  if (layout === 'card') {
    const username = ghStatus?.username ? (
      <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{ghStatus.username}</span>
    ) : null;
    let subtitle: ReactNode;
    let tone: ProviderStatusDotTone | null;
    if (ghMode === 'pat') {
      subtitle = patAuthenticated
        ? 'Signed in with a personal access token.'
        : 'Paste a personal access token to log in.';
      tone = !patLoaded
        ? null
        : patError
          ? 'failed'
          : patSaving
            ? 'pending'
            : patAuthenticated
              ? 'connected'
              : 'signed-out';
    } else if (ghMode === null || loading) {
      subtitle = 'Checking the GitHub CLI…';
      tone = null;
    } else if (ghStatus.envOverride) {
      subtitle = username ? (
        <>
          Signed in as {username} with{' '}
          {ghStatus.envOverrideName ?? 'GITHUB_TOKEN'}.
        </>
      ) : (
        `Signed in with ${ghStatus.envOverrideName ?? 'GITHUB_TOKEN'}.`
      );
      tone = 'connected';
    } else if (ghStatus.authenticated) {
      subtitle = username ? (
        <>Signed in as {username} with the GitHub CLI.</>
      ) : (
        'Signed in with the GitHub CLI.'
      );
      tone = 'connected';
    } else {
      subtitle = (
        <StatusLabel>
          {ghStatus.error || 'Not signed in to the GitHub CLI.'}
        </StatusLabel>
      );
      tone = ghStatus.error ? 'failed' : 'signed-out';
    }
    const missing = missingRequiredPermissions(permissions);
    return (
      <>
        <SettingsRow
          dataTestId="auth-panel-github"
          label={
            <SettingsMarkLabel
              mark={
                <GitHubIcon
                  size="md"
                  className="shrink-0 fg-primary"
                  aria-hidden
                />
              }
              title="GitHub"
              status={
                tone ? (
                  <ProviderStatusDot
                    tone={tone}
                    data-testid="auth-panel-github-status-dot"
                  />
                ) : undefined
              }
              subtitle={subtitle}
            />
          }
          control={connectButton}
        >
          {envOverrideNotice}
          {missing.length > 0 ? (
            <Notice
              intent="attention"
              data-testid="settings-github-permissions-missing"
              title={`GitHub is missing ${missing.length === 1 ? 'a permission' : 'permissions'} agents need`}
            >
              {missing.map((permission) => permission.label).join(', ')}.{' '}
              {ghMode === 'pat'
                ? 'Give your token these permissions, then paste it again.'
                : 'Log in again and approve them.'}
            </Notice>
          ) : null}
          {loginModal}
        </SettingsRow>
        <SettingsRow
          label="Login method"
          htmlFor={methodSelectId}
          dataTestId="auth-panel-github-method"
          control={
            <SettingsSelect
              id={methodSelectId}
              width="fit"
              options={GITHUB_SIGN_IN_METHOD_OPTIONS}
              value={ghMode}
              placeholder="CLI managed"
              disabled={ghMode === null}
              onValueChange={(next): void => {
                if (isGitHubAuthMode(next)) handleGhModeChange(next);
              }}
              data-testid="auth-panel-github-method-select"
            />
          }
        >
          {pendingClearNote}
        </SettingsRow>
        {ghMode === 'pat' && (
          <SettingsRow
            label="Personal access token"
            htmlFor={patInputId}
            dataTestId="auth-panel-github-pat"
            control={
              <>
                <SettingsTextField
                  id={patInputId}
                  width="wide"
                  type={patVisible ? 'text' : 'password'}
                  value={patValue}
                  onChange={handlePatChange}
                  disabled={!patLoaded}
                  placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
                  data-testid="auth-panel-github-pat-input"
                />
                <TokenVisibilityButton
                  visible={patVisible}
                  onToggle={(): void => setPatVisible((prev) => !prev)}
                />
              </>
            }
          >
            <SecureStorageNotice
              failure={patStorageFailure}
              retrying={patSaving}
              onRetry={(): void => {
                if (patReadFailedRef.current) void loadPatCredential();
                else void commitPatCredential(latestPatRef.current);
              }}
            />
            {patError && !patStorageFailure && (
              <Notice intent="attention">{patError}</Notice>
            )}
          </SettingsRow>
        )}
        {ghMode !== 'pat' && (patStorageFailure || patError) ? (
          <SettingsRow label="Personal access token">
            <SecureStorageNotice
              failure={patStorageFailure}
              retrying={patSaving}
              onRetry={(): void => {
                if (patReadFailedRef.current) void loadPatCredential();
                else void commitPatCredential(latestPatRef.current);
              }}
            />
            {patError && !patStorageFailure && (
              <Notice intent="attention">{patError}</Notice>
            )}
          </SettingsRow>
        ) : null}
      </>
    );
  }

  if (row) {
    const signedInAsUsername: ReactNode = ghStatus?.username ? (
      <>
        Signed in as{' '}
        <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{ghStatus.username}</span>
      </>
    ) : null;
    let statusLine: ReactNode;
    if (ghMode === 'pat') {
      statusLine = patAuthenticated
        ? 'Using your personal access token'
        : 'Paste a personal access token to connect';
    } else if (ghMode === null || loading) {
      statusLine = 'Checking GitHub CLI status…';
    } else if (ghStatus.envOverride) {
      statusLine =
        signedInAsUsername ??
        `Using ${ghStatus.envOverrideName ?? 'GITHUB_TOKEN'}`;
    } else if (ghStatus.authenticated) {
      statusLine = signedInAsUsername ?? 'Signed in with the GitHub CLI';
    } else {
      statusLine = (
        <StatusLabel>
          {ghStatus.error || 'GitHub CLI is not authenticated.'}
        </StatusLabel>
      );
    }
    return (
      <SettingsRow
        dataTestId="auth-panel-github"
        label={
          <ProviderRowLabel
            icon={githubIcon}
            name="GitHub"
            status={statusDot}
          />
        }
        description={statusLine}
        control={connectButton}
      >
        <SettingsSubRow label="Login method" control={modeControl} />
        {envOverrideNotice}
        {pendingClearNote}
        <SecureStorageNotice
          failure={patStorageFailure}
          retrying={patSaving}
          onRetry={(): void => {
            if (patReadFailedRef.current) void loadPatCredential();
            else void commitPatCredential(latestPatRef.current);
          }}
        />
        {patError && !patStorageFailure && (
          <Notice intent="attention">{patError}</Notice>
        )}
        {ghMode === 'pat' && (
          <SettingsSubRow
            label="Personal access token"
            htmlFor={patInputId}
            control={
              <>
                <SettingsTextField
                  id={patInputId}
                  width="wide"
                  type={patVisible ? 'text' : 'password'}
                  value={patValue}
                  onChange={handlePatChange}
                  disabled={!patLoaded}
                  placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
                  data-testid="auth-panel-github-pat-input"
                />
                <TokenVisibilityButton
                  visible={patVisible}
                  onToggle={(): void => setPatVisible((prev) => !prev)}
                />
              </>
            }
          />
        )}
        {ghMode !== null && (
          <GitHubPermissionsSection permissions={permissions} layout="row" />
        )}
        {loginModal}
      </SettingsRow>
    );
  }

  const containerSpacing = compact
    ? 'flex flex-col gap-3'
    : 'flex flex-col gap-4 pt-8';

  return (
    <div className={containerSpacing} data-testid="auth-panel-github">
      <SecureStorageNotice
        failure={patStorageFailure}
        retrying={patSaving}
        onRetry={(): void => {
          if (patReadFailedRef.current) void loadPatCredential();
          else void commitPatCredential(latestPatRef.current);
        }}
      />
      {patError && !patStorageFailure && (
        <Notice intent="attention">{patError}</Notice>
      )}
      <div className="flex items-center gap-2">
        {githubIcon}
        <Heading level={2} variant="section">
          GitHub
        </Heading>
        {statusDot}
        {connectButton}
      </div>

      {modeControl}

      {ghMode === 'oauth' && (
        <Stack gap="item">
          {loading && (
            <p className="text-s fg-secondary">
              Checking GitHub CLI status&hellip;
            </p>
          )}

          {showEnvOverride && ghStatus?.username && (
            <p className="text-s fg-secondary">
              Signed in as{' '}
              <span
                className={`font-medium fg-primary ${POSTHOG_REPLAY_BLOCK_CLASS}`}
              >
                {ghStatus.username}
              </span>
            </p>
          )}
          {envOverrideNotice}

          {!loading && ghStatus?.authenticated && !ghStatus.envOverride && (
            <Stack gap="tight">
              <p className="text-s fg-secondary">
                GitHub CLI is authenticated and ready.
              </p>
              {ghStatus.username && (
                <p className="text-s fg-secondary">
                  Signed in as{' '}
                  <span
                    className={`font-medium fg-primary ${POSTHOG_REPLAY_BLOCK_CLASS}`}
                  >
                    {ghStatus.username}
                  </span>
                </p>
              )}
            </Stack>
          )}

          {!loading &&
            ghStatus &&
            !ghStatus.authenticated &&
            !ghStatus.envOverride && (
              <p className="text-s">
                <StatusLabel>
                  {ghStatus.error || 'GitHub CLI is not authenticated.'}
                </StatusLabel>
              </p>
            )}

          {pendingClearNote}
        </Stack>
      )}

      {ghMode === 'pat' && (
        <FormField id={patInputId} label="Personal access token">
          {(control) => (
            <TextInput
              {...control}
              type={patVisible ? 'text' : 'password'}
              mono
              value={patValue}
              onChange={handlePatChange}
              disabled={!patLoaded}
              placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
              data-testid="auth-panel-github-pat-input"
              trailing={
                <FieldButton
                  tone="ghost"
                  data-settings-control="field"
                  onClick={(): void => setPatVisible((prev) => !prev)}
                  aria-label={patVisible ? 'Hide token' : 'Show token'}
                  icon={
                    patVisible ? (
                      <EyeOffIcon size={16} aria-hidden />
                    ) : (
                      <EyeIcon size={16} aria-hidden />
                    )
                  }
                />
              }
            />
          )}
        </FormField>
      )}

      {ghMode !== null && (
        <GitHubPermissionsSection permissions={permissions} layout="panel" />
      )}

      {loginModal}
    </div>
  );
}

interface GitHubPermissionsSectionProps {
  permissions: GitHubPermissionsStatus | null;
  layout: ProviderAuthPanelLayout;
}

function GitHubPermissionsSection({
  permissions,
  layout,
}: GitHubPermissionsSectionProps): JSX.Element {
  let message: ReactNode = null;
  if (permissions === null) {
    message = 'Checking GitHub permissions…';
  } else if (!permissions.tokenAvailable) {
    message =
      permissions.error ??
      'Add a personal access token or log in with the GitHub CLI to see permissions.';
  } else if (permissions.tokenType === 'fine-grained') {
    message = (
      <>
        Fine-grained token detected, so scopes can&apos;t be read remotely. Make
        sure it has <span className="font-medium">Contents</span>,{' '}
        <span className="font-medium">Pull requests</span>, and{' '}
        <span className="font-medium">Checks</span> read and write access for
        the repositories you use.
      </>
    );
  }

  const details =
    permissions && permissions.tokenAvailable ? (
      <>
        <ErrorBanner
          errorSource="git-hub-permissions-section"
          className=""
          error={githubPermissionsErrorCopy(permissions.error)}
        />
        <ul
          className="flex flex-col gap-2"
          data-testid="settings-github-permissions-list"
        >
          {permissions.permissions.map((permission) => (
            <PermissionRow key={permission.scope} permission={permission} />
          ))}
        </ul>
      </>
    ) : null;

  if (layout === 'row') {
    return (
      <SettingsSubRow label="Permissions" description={message}>
        {details}
      </SettingsSubRow>
    );
  }

  return (
    <div className="flex flex-col pt-2 gap-2">
      <div className="text-s fg-secondary">Permissions</div>
      {message && <p className="text-xs fg-secondary">{message}</p>}
      {details}
    </div>
  );
}

function githubPermissionsErrorCopy(error: string | null): string | null {
  if (!error) return null;
  if (error.startsWith('Unable to verify GitHub permissions')) {
    return "Couldn't check GitHub permissions. Try again later.";
  }
  return error;
}

function permissionDotTone(state: PermissionState, required: boolean): DotTone {
  if (state === 'granted') return 'success';
  if (state === 'unknown') return 'filter';
  return required ? 'danger' : 'attention';
}

function permissionStatusLabel(
  state: PermissionState,
  required: boolean,
): string {
  if (state === 'granted') return 'Granted';
  if (state === 'unknown') return 'Unknown';
  return required ? 'Missing' : 'Not granted';
}

interface PermissionRowProps {
  permission: GitHubPermission;
}

function PermissionRow({ permission }: PermissionRowProps): JSX.Element {
  return (
    <li className="flex items-start gap-2.5">
      <span className="flex h-5 w-2 shrink-0 items-center" aria-hidden="true">
        <Dot
          size="large"
          tone={permissionDotTone(permission.state, permission.required)}
        />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <code className="font-mono text-xs font-medium fg-primary">
            {permission.label}
          </code>
          <span className="text-xs fg-tertiary">
            {permission.required ? 'Required' : 'Optional'}
          </span>
          <span className="ml-auto text-xs fg-secondary">
            {permissionStatusLabel(permission.state, permission.required)}
          </span>
        </div>
        <p className="text-xs fg-secondary">{permission.description}</p>
      </div>
    </li>
  );
}
