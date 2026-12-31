'use client';

import {
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ErrorBanner,
  ProviderRowLabel,
  ProviderStatusDot,
  type ProviderStatusDotTone,
  SettingsRowsGroup,
  SettingsRowsRow,
} from '@canopy/ui-shared/components';
import {
  SettingsConfirmDialog,
  useSettingsBrand,
  useSettingsPrivacy,
} from '../host';
import type {
  GitHubCloudConnectIntent,
  GitHubCloudConnectionDto,
} from '@canopy/protocol/settings/account-github';
import type { ReviewApprovalOwner } from '@canopy/protocol/settings/github-review-approvals';
import type {
  GitHubCloudConnectionController,
  GitHubCloudControllerError,
} from './use-github-cloud-connection';
import { CodeReviewApprovalsSection } from './code-review-approvals-section';
import {
  GitHubAccountActionsLoading,
  GitHubAccountStatusLoading,
} from './github-account-skeleton';
import {
  ActionButton,
  asksToReconnect,
  CheckAgainAction,
  ConnectAction,
  describeStatus,
  ErrorView,
  isBlockedOnGitHub,
  NoticeView,
  TargetList,
  useSettleFocus,
  type SettleFocus,
  type StatusLine,
} from './github-cloud-view-parts';

const PERSONAL_OWNER: ReviewApprovalOwner = { kind: 'personal' };

const UNLINK_MESSAGE =
  "Your reviews won't approve pull requests and cloud projects can't use your repositories until you link it again. Logging in with GitHub isn't affected. Worktrees already running in the cloud keep working.";

interface RowActionsProps {
  readonly controller: GitHubCloudConnectionController;
  readonly connection: GitHubCloudConnectionDto;
  readonly press: SettleFocus;
  readonly onDisconnect: () => void;
}

function AccountActions({
  controller,
  connection,
  press,
  onDisconnect,
}: RowActionsProps): JSX.Element {
  const reconnect = asksToReconnect(controller);
  const connectAction = (
    testId: string,
    label: string,
    intent: GitHubCloudConnectIntent,
  ): JSX.Element => (
    <ConnectAction
      key={testId}
      controller={controller}
      press={press}
      testId={testId}
      label={label}
      intent={intent}
      primary={false}
    />
  );
  const disconnect = (
    <ActionButton
      key="github-cloud-disconnect"
      testId="github-cloud-disconnect"
      label="Unlink"
      primary={false}
      busy={false}
      blocked={controller.busy === 'disconnect'}
      onPress={onDisconnect}
    />
  );
  const reconnectAction = reconnect
    ? [connectAction('github-cloud-connect', 'Link again', 'identity')]
    : [];

  let actions: readonly JSX.Element[];
  switch (connection.state) {
    case 'DISCONNECTED':
      actions = [
        connectAction('github-cloud-connect', 'Link GitHub', 'identity'),
      ];
      break;
    case 'NEEDS_REAUTH':
      actions = [
        connectAction('github-cloud-connect', 'Link again', 'identity'),
        disconnect,
      ];
      break;
    case 'NEEDS_INSTALL':
      actions = [...reconnectAction, disconnect];
      break;
    case 'ACTIVE':
      actions = [
        ...reconnectAction,
        ...(showsAppRow(connection, controller.stale)
          ? []
          : [
              connectAction(
                'github-cloud-add-account',
                'Install on another account',
                'install',
              ),
            ]),
        disconnect,
      ];
      break;
  }
  return (
    <div data-testid="github-cloud-actions" className="flex items-center gap-2">
      {actions}
    </div>
  );
}

function AppActions({
  controller,
  connection,
  press,
}: Omit<RowActionsProps, 'onDisconnect'>): JSX.Element {
  const installing = connection.state === 'NEEDS_INSTALL';
  return (
    <div
      data-testid="github-cloud-app-actions"
      className="flex items-center gap-2"
    >
      <ConnectAction
        key={installing ? 'github-cloud-install' : 'github-cloud-add-account'}
        controller={controller}
        press={press}
        testId={
          installing ? 'github-cloud-install' : 'github-cloud-add-account'
        }
        label={installing ? 'Install GitHub app' : 'Install on another account'}
        intent="install"
        primary={false}
      />
      <CheckAgainAction
        key="github-cloud-check-again"
        controller={controller}
        press={press}
        primary={false}
      />
    </div>
  );
}

function showsAppRow(
  connection: GitHubCloudConnectionDto,
  stale: boolean,
): boolean {
  switch (connection.state) {
    case 'DISCONNECTED':
    case 'NEEDS_REAUTH':
      return false;
    case 'NEEDS_INSTALL':
      return true;
    case 'ACTIVE':
      return (
        !connection.readyForProjects || stale || isBlockedOnGitHub(connection)
      );
  }
}

function statusSentence(status: StatusLine): string {
  return status.detail
    ? `${status.title}. ${status.detail}`
    : `${status.title}.`;
}

interface DisconnectDialogProps {
  readonly controller: GitHubCloudConnectionController;
  readonly error: GitHubCloudControllerError | null;
  readonly onClose: () => void;
  readonly restoreFocusRef: RefObject<HTMLElement | null>;
}

function DisconnectDialog({
  controller,
  error: disconnectFailure,
  onClose,
  restoreFocusRef,
}: DisconnectDialogProps): JSX.Element {
  const confirm = async (): Promise<void> => {
    if (await controller.disconnect()) onClose();
  };
  const cancel = (): void => {
    if (controller.error?.source === 'disconnect') controller.clearError();
    onClose();
  };
  return (
    <SettingsConfirmDialog
      title="Unlink GitHub?"
      message={
        <div className="flex flex-col gap-3">
          <p>{UNLINK_MESSAGE}</p>
          <ErrorBanner
            errorSource="github-cloud-disconnect-error"
            className=""
            error={disconnectFailure?.message}
            testId="github-cloud-disconnect-error"
          />
        </div>
      }
      confirmLabel="Unlink"
      busyLabel="Unlinking…"
      busy={controller.busy === 'disconnect'}
      destructive
      onConfirm={() => void confirm()}
      onCancel={cancel}
      dataTestId="github-cloud-disconnect-confirm"
      restoreFocusRef={restoreFocusRef}
    />
  );
}

export interface GitHubCloudConnectionCardProps {
  readonly controller: GitHubCloudConnectionController;
}

function accountView(
  controller: GitHubCloudConnectionController,
  brandName: string,
  login: ReactNode,
): { readonly status: ReactNode; readonly tone: ProviderStatusDotTone | null } {
  const { connection } = controller;
  if (connection === null) return { status: null, tone: null };
  const status = describeStatus(controller, brandName, 'account');
  if (status?.progress === true)
    return { status: statusSentence(status), tone: 'pending' };
  switch (connection.state) {
    case 'DISCONNECTED':
      return { status: 'Not linked.', tone: 'signed-out' };
    case 'NEEDS_REAUTH':
      return {
        status: status === null ? 'Link GitHub again.' : statusSentence(status),
        tone: 'failed',
      };
    case 'NEEDS_INSTALL':
    case 'ACTIVE':
      return {
        status: connection.githubLogin ? <>Linked as {login}.</> : 'Linked.',
        tone: 'connected',
      };
  }
}

function appStatus(
  controller: GitHubCloudConnectionController,
  connection: GitHubCloudConnectionDto,
): string {
  if (isBlockedOnGitHub(connection)) {
    return 'GitHub app needs attention. Follow the steps under each account on GitHub, then check again.';
  }
  if (connection.state === 'NEEDS_INSTALL') return 'GitHub app needed.';
  if (!connection.readyForProjects) {
    return 'Finishing setup. Cloud projects can use these repositories once it finishes.';
  }
  return controller.stale
    ? 'Showing the last known status. Check again.'
    : 'Installed.';
}

export function GitHubCloudConnectionCard({
  controller,
}: GitHubCloudConnectionCardProps): JSX.Element {
  return (
    <section aria-label="GitHub" data-testid="github-cloud-card">
      <SettingsRowsGroup>
        <GitHubCloudRows controller={controller} />
      </SettingsRowsGroup>
    </section>
  );
}

function GitHubCloudRows({
  controller,
}: GitHubCloudConnectionCardProps): JSX.Element {
  const brand = useSettingsBrand();
  const { blockClassName } = useSettingsPrivacy();
  const [confirming, setConfirming] = useState(false);
  const focusRef = useRef<HTMLSpanElement | null>(null);
  const press = useSettleFocus(controller, focusRef);

  const { connection, error } = controller;
  const dialogError =
    confirming && error?.source === 'disconnect' ? error : null;
  const cardError = error === dialogError ? null : error;
  const login = connection?.githubLogin ? (
    <span
      data-testid="github-cloud-identity-login"
      className={blockClassName || undefined}
    >
      {connection.githubLogin}
    </span>
  ) : null;
  const account = accountView(controller, brand.displayName, login);
  const tone = account.tone;
  const appRow =
    connection !== null && showsAppRow(connection, controller.stale);
  const firstRead = connection === null && controller.loading;

  return (
    <>
      <SettingsRowsRow
        dataTestId="github-cloud-account"
        label={
          <ProviderRowLabel
            name={
              <span ref={focusRef} tabIndex={-1}>
                GitHub account
              </span>
            }
            status={
              tone ? (
                <ProviderStatusDot
                  tone={tone}
                  data-testid="github-cloud-status-dot"
                />
              ) : undefined
            }
          />
        }
        description={
          <>
            <span role="status" data-testid="github-cloud-status">
              {account.status}
            </span>
            {firstRead ? <GitHubAccountStatusLoading /> : null}
          </>
        }
        control={
          connection ? (
            <AccountActions
              controller={controller}
              connection={connection}
              press={press}
              onDisconnect={() => setConfirming(true)}
            />
          ) : firstRead ? (
            <GitHubAccountActionsLoading />
          ) : undefined
        }
      >
        <NoticeView controller={controller} press={press} />
        {cardError ? (
          <ErrorView controller={controller} error={cardError} press={press} />
        ) : null}
        {confirming ? (
          <DisconnectDialog
            controller={controller}
            error={dialogError}
            onClose={() => setConfirming(false)}
            restoreFocusRef={focusRef}
          />
        ) : null}
      </SettingsRowsRow>
      {appRow ? (
        <SettingsRowsRow
          dataTestId="github-cloud-app"
          label="GitHub app"
          description={appStatus(controller, connection)}
          control={
            <AppActions
              controller={controller}
              connection={connection}
              press={press}
            />
          }
        >
          {connection.targets.length > 0 ? (
            <TargetList targets={connection.targets} />
          ) : null}
        </SettingsRowsRow>
      ) : null}
      {connection?.state === 'ACTIVE' ? (
        <CodeReviewApprovalsSection owner={PERSONAL_OWNER} layout="rows" />
      ) : null}
    </>
  );
}
