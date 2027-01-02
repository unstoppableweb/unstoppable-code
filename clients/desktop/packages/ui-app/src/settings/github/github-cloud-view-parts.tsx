'use client';

import { useEffect, useRef, type JSX, type RefObject } from 'react';
import {
  Button,
  DelayedLoadingPlaceholder,
  LoadingSpinner,
  Notice,
  NoticeButton,
  Skeleton,
} from '@canopy/ui-shared/components';
import { GitHubIcon } from '@canopy/ui-shared/icons/AppIcons';
import { withPrivacyClass } from '../account/privacy-class';
import { useSettingsPrivacy } from '../host';
import type {
  GitHubCloudConnectIntent,
  GitHubCloudConnectionDto,
  GitHubCloudTargetDto,
  GitHubCloudTargetState,
} from '@canopy/protocol/settings/account-github';
import type {
  GitHubCloudConnectionController,
  GitHubCloudControllerError,
} from './use-github-cloud-connection';

export interface StatusLine {
  readonly title: string;
  readonly detail?: string;
  readonly progress?: boolean;
  readonly positive?: boolean;
}

export type GitHubCloudViewPurpose = 'account' | 'cloud-project';

export type SettleFocus = (action: () => void) => () => void;

export type PrimaryAction = 'connect' | 'install' | 'check' | null;

interface TargetPresentation {
  readonly label: string;
  readonly ink: string;
  readonly hint: (target: GitHubCloudTargetDto) => string | null;
}

export const GITHUB_CLOUD_TARGET_PRESENTATION: Readonly<
  Record<GitHubCloudTargetState, TargetPresentation>
> = {
  ACTIVE: { label: 'Active', ink: 'fg-success', hint: () => null },
  PENDING_ADOPTION: {
    label: 'Finishing setup',
    ink: 'fg-secondary',
    hint: () => "Cloud projects can't use it yet. Check again in a moment.",
  },
  NEEDS_APPROVAL: {
    label: 'Permissions needed',
    ink: 'fg-warning',
    hint: (target) =>
      target.accountType === 'Organization'
        ? "An owner of this organization needs to approve the app's permissions on GitHub, then check again."
        : "Approve the app's permissions on GitHub, then check again.",
  },
  SUSPENDED: {
    label: 'Suspended',
    ink: 'fg-warning',
    hint: () => 'Unsuspend the app on GitHub, then check again.',
  },
  REMOVED: {
    label: 'Removed',
    ink: 'fg-secondary',
    hint: () =>
      'The app is no longer available for this account. Install it again to use its repositories.',
  },
};

export function isBlockedOnGitHub(
  connection: GitHubCloudConnectionDto,
): boolean {
  return connection.targets.some(
    (target) =>
      target.state === 'NEEDS_APPROVAL' || target.state === 'SUSPENDED',
  );
}

export function asksToReconnect(
  controller: GitHubCloudConnectionController,
): boolean {
  return controller.error?.code === 'github-cloud-needs-reauth';
}

function inFlightStatus(
  controller: GitHubCloudConnectionController,
): StatusLine | null {
  if (controller.busy === 'connect' || controller.busy === 'install') {
    return { title: 'Connecting to GitHub…', progress: true };
  }
  if (controller.checking || controller.busy === 'verify') {
    return { title: 'Checking with GitHub…', progress: true };
  }
  return null;
}

export function describeStatus(
  controller: GitHubCloudConnectionController,
  brandName: string,
  purpose: GitHubCloudViewPurpose = 'cloud-project',
): StatusLine | null {
  const { connection } = controller;
  if (connection === null) return null;
  const running = inFlightStatus(controller);
  if (running !== null) return running;
  const account = purpose === 'account';
  switch (connection.state) {
    case 'DISCONNECTED':
      return account
        ? {
            title: 'Not linked',
            detail: `Your local GitHub login isn't shared with ${brandName}.`,
          }
        : {
            title: 'Not connected',
            detail: `You'll log in with GitHub, then choose where to install the ${brandName} GitHub app.`,
          };
    case 'NEEDS_REAUTH':
      return {
        title: 'Log in again',
        detail: account
          ? 'GitHub needs you to log in again before review approvals and cloud projects work.'
          : 'GitHub needs you to log in again before cloud projects can use your repositories.',
      };
    case 'NEEDS_INSTALL':
      if (isBlockedOnGitHub(connection)) {
        return {
          title: 'GitHub app needs attention',
          detail:
            "The app is installed but can't be used yet. Follow the steps under each account on GitHub, then check again.",
        };
      }
      return account
        ? {
            title: 'Linked',
            positive: true,
            detail: `To use your repositories in cloud projects, install the ${brandName} GitHub app.`,
          }
        : {
            title: 'GitHub app needed',
            detail: `Install the ${brandName} GitHub app on the account or organization that owns your repositories, then check again.`,
          };
    case 'ACTIVE':
      return connection.readyForProjects
        ? account
          ? { title: 'Linked', positive: true }
          : { title: 'Connected' }
        : {
            title: 'Finishing setup',
            detail: account
              ? 'GitHub is linked. Cloud projects can use these repositories once setup finishes. Check again in a moment.'
              : 'GitHub is connected. Cloud projects can use these repositories once setup finishes. Check again in a moment.',
          };
  }
}

interface ActionButtonProps {
  readonly testId: string;
  readonly label: string;
  readonly busyLabel?: string;
  readonly primary: boolean;
  readonly busy: boolean;
  readonly blocked: boolean;
  readonly onPress: () => void;
  readonly className?: string;
}

export function ActionButton({
  testId,
  label,
  busyLabel,
  primary,
  busy,
  blocked,
  onPress,
  className,
}: ActionButtonProps): JSX.Element {
  const inactive = busy || blocked;
  return (
    <Button
      variant={primary ? 'primary' : 'secondary'}
      size="compact"
      data-testid={testId}
      aria-disabled={inactive ? true : undefined}
      aria-busy={busy ? true : undefined}
      className={className}
      onClick={() => {
        if (!inactive) onPress();
      }}
    >
      {busy ? (busyLabel ?? label) : label}
    </Button>
  );
}

interface ControllerActionProps {
  readonly controller: GitHubCloudConnectionController;
  readonly press: SettleFocus;
  readonly primary: boolean;
}

interface ConnectActionProps extends ControllerActionProps {
  readonly testId: string;
  readonly label: string;
  readonly intent: GitHubCloudConnectIntent;
}

export function ConnectAction({
  controller,
  press,
  primary,
  testId,
  label,
  intent,
}: ConnectActionProps): JSX.Element {
  const connecting =
    controller.busy === 'connect' || controller.busy === 'install';
  const blocked = controller.busy !== null || controller.checking;
  return (
    <ActionButton
      testId={testId}
      label={label}
      busyLabel="Connecting…"
      primary={primary}
      busy={connecting}
      blocked={blocked}
      onPress={press(() => void controller.connect({ intent }))}
    />
  );
}

export function CheckAgainAction({
  controller,
  press,
  primary,
}: ControllerActionProps): JSX.Element {
  const verifying = controller.busy === 'verify' || controller.checking;
  const blocked = controller.busy !== null || controller.checking;
  return (
    <ActionButton
      testId="github-cloud-check-again"
      label="Check again"
      busyLabel="Checking…"
      primary={primary}
      busy={verifying}
      blocked={blocked}
      onPress={press(() => void controller.verify())}
    />
  );
}

function TargetRow({ target }: { target: GitHubCloudTargetDto }): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const presentation = GITHUB_CLOUD_TARGET_PRESENTATION[target.state];
  const hint = presentation.hint(target);
  const kind =
    target.accountType === 'Organization' ? 'Organization' : 'Personal account';
  const selection =
    target.repositorySelection === 'all'
      ? 'all repositories'
      : 'selected repositories';
  return (
    <li
      data-testid="github-cloud-target"
      data-target-state={target.state}
      className="grid gap-x-4 gap-y-0.5 py-3 sm:grid-cols-[minmax(0,1fr)_auto]"
    >
      <p
        data-testid="github-cloud-target-login"
        title={target.accountLogin}
        className={withPrivacyClass(
          'min-w-0 truncate text-s font-medium fg-primary',
          blockClassName,
        )}
      >
        {target.accountLogin}
      </p>
      <p
        data-testid="github-cloud-target-state"
        className={`text-s font-medium ${presentation.ink}`}
      >
        {presentation.label}
      </p>
      <p className="text-s fg-tertiary">{`${kind}, ${selection}`}</p>
      {hint ? <p className="text-s fg-tertiary sm:col-span-2">{hint}</p> : null}
    </li>
  );
}

export function TargetList({
  targets,
}: {
  targets: readonly GitHubCloudTargetDto[];
}): JSX.Element {
  return (
    <ul
      data-testid="github-cloud-targets"
      aria-label="GitHub accounts and organizations"
      className="flex flex-col divide-y"
    >
      {targets.map((target) => (
        <TargetRow key={target.id} target={target} />
      ))}
    </ul>
  );
}

export function Identity({
  login,
  labelled = true,
}: {
  login: string;
  labelled?: boolean;
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <div data-testid="github-cloud-identity" className="min-w-0">
      {labelled ? <p className="text-s fg-tertiary">GitHub account</p> : null}
      <p className="flex min-w-0 items-center gap-2 text-s font-medium fg-primary">
        <GitHubIcon size={16} className="shrink-0" />
        <span
          data-testid="github-cloud-identity-login"
          title={login}
          className={withPrivacyClass('min-w-0 truncate', blockClassName)}
        >
          {login}
        </span>
      </p>
    </div>
  );
}

const SAMPLE_STATUS: StatusLine = {
  title: 'Connected',
  detail: 'Cloud projects can use your repositories',
};

export function ConnectionLoadingView({
  controller,
}: {
  controller: GitHubCloudConnectionController;
}): JSX.Element | null {
  if (controller.connection !== null || !controller.loading) return null;
  return (
    <div data-testid="github-cloud-loading" className="flex min-h-16">
      <DelayedLoadingPlaceholder>
        <Skeleton
          loading
          label="Loading GitHub connection"
          testId="github-cloud-loading-skeleton"
        >
          <div className="flex flex-col gap-4">
            <p className="text-s">
              <StatusText status={SAMPLE_STATUS} />
            </p>
            <Identity login="octocat" />
          </div>
        </Skeleton>
      </DelayedLoadingPlaceholder>
    </div>
  );
}

function StatusText({ status }: { status: StatusLine }): JSX.Element {
  return (
    <>
      <span
        className={`font-medium ${status.positive === true ? 'fg-success' : 'fg-primary'}`}
      >
        {status.detail ? `${status.title}.` : status.title}
      </span>
      {status.detail ? (
        <>
          {' '}
          <span className="fg-tertiary">{status.detail}</span>
        </>
      ) : null}
    </>
  );
}

export function StatusView({
  status,
}: {
  status: StatusLine | null;
}): JSX.Element {
  if (status === null) {
    return (
      <p role="status" data-testid="github-cloud-status" className="sr-only" />
    );
  }
  return (
    <p role="status" data-testid="github-cloud-status" className="text-s">
      {status.progress ? (
        <span className="inline-flex pr-2 align-middle">
          <LoadingSpinner decorative quiet />
        </span>
      ) : null}
      <StatusText status={status} />
    </p>
  );
}

export function NoticeView({
  controller,
  press,
}: {
  controller: GitHubCloudConnectionController;
  press: SettleFocus;
}): JSX.Element | null {
  const { connection, notice } = controller;
  if (notice === null) return null;
  const keep = notice.kind === 'unavailable' && connection === null;
  return (
    <Notice
      data-testid="github-cloud-notice"
      data-notice-kind={notice.kind === 'handoff' ? 'handoff' : undefined}
      actions={
        notice.kind === 'handoff' ? (
          <NoticeButton
            variant="secondary"
            data-testid="github-cloud-handoff-check-again"
            onClick={press(controller.reload)}
          >
            Check again
          </NoticeButton>
        ) : undefined
      }
      onDismiss={keep ? undefined : press(controller.dismissNotice)}
    >
      {notice.message}
    </Notice>
  );
}

export function ErrorView({
  controller,
  error: controllerFailure,
  press,
}: {
  controller: GitHubCloudConnectionController;
  error: GitHubCloudControllerError;
  press: SettleFocus;
}): JSX.Element {
  const loadFailed =
    controller.connection === null && controllerFailure.source === 'load';
  const rateLimited = controllerFailure.code === 'github-rate-limited';
  const lastKnown = controller.stale && controllerFailure.source === 'verify';
  return (
    <Notice
      errorSource="github-cloud"
      data-testid={
        rateLimited ? 'github-cloud-rate-limit' : 'github-cloud-error'
      }
      intent={rateLimited ? 'attention' : 'destructive'}
      detail={lastKnown ? 'Showing the last known status.' : undefined}
      actions={
        loadFailed ? (
          <NoticeButton
            variant="secondary"
            data-testid="github-cloud-retry"
            onClick={press(controller.reload)}
          >
            Try again
          </NoticeButton>
        ) : undefined
      }
      onDismiss={loadFailed ? undefined : press(controller.clearError)}
    >
      {controllerFailure.message}
    </Notice>
  );
}

export function useSettleFocus(
  controller: GitHubCloudConnectionController,
  target: RefObject<HTMLElement | null>,
): SettleFocus {
  const armed = useRef(false);
  useEffect(() => {
    if (!armed.current) return;
    if (controller.busy !== null || controller.checking || controller.loading) {
      return;
    }
    armed.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) target.current?.focus();
  });
  return (action) => () => {
    armed.current = true;
    action();
  };
}
