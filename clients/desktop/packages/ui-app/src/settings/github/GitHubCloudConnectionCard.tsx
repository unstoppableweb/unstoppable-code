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

// ---------------------------------------------------------------------------
// The GitHub card of the Git page (REG-3020; reframed by CAN-7162; rows
// since the Settings redesign, 2026-11-23; on Connections until it moved).
//
// Rows of one settings group: "GitHub account" (the linked account, which
// review approvals need, with its link actions), "GitHub app" (the install
// cloud projects need, shown only while it still needs installing or
// finishing, or an account is blocked on GitHub), then AI review approvals
// while the connection is active. This computer's own GitHub sign-in is not
// here: desktop shows it as a section of its own above this one
// (`GitSettingsSlots`), since it is a different connection.
//
// It serves two things: the linked GitHub account, which review approvals
// need, and the App install, which cloud projects need. It reads as the
// linked account first, with the install as the cloud projects step, and
// says "link", not "connect" (local `gh`/git sign-in isn't this).
//
// A pure view of the page's one controller (`useGitHubCloudConnection`): it
// owns no request, no generation and no navigation. Every message it shows
// about a failure is the controller's fixed local copy, never text from a
// response. Its actions are:
//
// - Link GitHub / Link again: `connect({ intent: 'identity' })` (no install
//   step); Install GitHub app / Install on another account:
//   `connect({ intent: 'install' })`; Check again: `verify()`; Unlink: a
//   SettingsConfirmDialog, closed only once `disconnect()` resolves true.
// - Link again also leads beside a stored ACTIVE or NEEDS_INSTALL state when
//   the last action answered `github-cloud-needs-reauth` (not persisted):
//   the error asks to sign in again, so the button must be there.
// - Linked without the App (NEEDS_INSTALL, nothing blocked) has no primary
//   action: the install stays available but isn't the emphasized step.
// - A target awaiting Core ("Finishing setup") offers Check again, never an
//   invitation to reinstall: the installation is fine, adoption is pending.
// - Busy buttons stay in the tab order (`aria-disabled`, not `disabled`) so a
//   focused button keeps focus and its changed label is announced.
//
// The status line, account rows, notices and action buttons are shared with
// the reusable Connect step: see `github-cloud-view-parts.tsx`.
// ---------------------------------------------------------------------------

const PERSONAL_OWNER: ReviewApprovalOwner = { kind: 'personal' };

const UNLINK_MESSAGE =
  "Your reviews won't approve pull requests and cloud projects can't use your repositories until you link it again. Logging in with GitHub isn't affected. Worktrees already running in the cloud keep working.";

interface RowActionsProps {
  readonly controller: GitHubCloudConnectionController;
  readonly connection: GitHubCloudConnectionDto;
  /** Wraps an action so the card can settle focus once it finishes. */
  readonly press: SettleFocus;
  readonly onDisconnect: () => void;
}

/**
 * The linked account's actions: Link GitHub or Link again while it needs a
 * sign-in, Install on another account once the app is ready, and Unlink.
 * Each is keyed by its own identity: React would otherwise reuse the DOM
 * button of a vanished action for the next one, leaving focus on a control
 * with a different meaning.
 */
function AccountActions({
  controller,
  connection,
  press,
  onDisconnect,
}: RowActionsProps): JSX.Element {
  const reconnect = asksToReconnect(controller);
  // Settings rows draw every action as a secondary capsule, like the
  // Account page's Link GitHub; the row's status line says what's next.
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
  // Only where the state has no Link of its own.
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

/**
 * The app install's actions while it is not done: Install GitHub app (or
 * Install on another account once one account is in), and Check again.
 * Check again leads when an installed account is blocked on GitHub or setup
 * is finishing; one order whatever leads, so a focused button is never
 * reordered by the result of its own press.
 */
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

/**
 * The app row shows while the install is the next step or not finished:
 * linked without the app, an account blocked on GitHub, setup finishing, or
 * a status that went stale. A ready connection with nothing blocked hides
 * it. One usable account makes the connection ready, so a blocked account
 * beside it is checked on its own: its steps and Check again show here.
 */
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

/** A status line as one sentence or two, for a row's subtitle. */
function statusSentence(status: StatusLine): string {
  return status.detail
    ? `${status.title}. ${status.detail}`
    : `${status.title}.`;
}

interface DisconnectDialogProps {
  readonly controller: GitHubCloudConnectionController;
  /** The failure of the Disconnect this dialog started, if any. */
  readonly error: GitHubCloudControllerError | null;
  readonly onClose: () => void;
  readonly restoreFocusRef: RefObject<HTMLElement | null>;
}

/**
 * Confirms Unlink. It closes only once `disconnect()` resolves true; a
 * failure keeps it open with the error inside, still actionable.
 */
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
          {/* Fixed local copy from the controller, never server text. */}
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
  /** The page's one controller; the card never mounts its own. */
  readonly controller: GitHubCloudConnectionController;
}

/**
 * The linked account's subtitle (its state, or the running process) and its
 * dot (forms.md: a connection row shows its state as a dot after its name),
 * from one switch so the words and the dot never disagree. Neither shows
 * before the first read, so the dot never flashes a wrong state.
 */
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
      // The section's description says what the link is for, and this
      // computer's own sign-in is a section of its own above it.
      return { status: 'Not linked.', tone: 'signed-out' };
    case 'NEEDS_REAUTH':
      return {
        // The red dot always has words beside it.
        status: status === null ? 'Link GitHub again.' : statusSentence(status),
        tone: 'failed',
      };
    case 'NEEDS_INSTALL':
    // The account is linked; the app install it still needs is the GitHub
    // app row's own state, with its own words under it.
    case 'ACTIVE':
      return {
        status: connection.githubLogin ? <>Linked as {login}.</> : 'Linked.',
        tone: 'connected',
      };
  }
}

/** The app install's subtitle while its row shows. */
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

/**
 * The card's own rows, each a direct row of the group: the linked account,
 * the app install while it is not done, and AI review approvals once the
 * connection is active.
 */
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
  // The first read: nothing to describe yet, so the row shows samples.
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
            {/* A polite live region, mounted from the first render so the
                first state it describes is announced as a change. */}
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
        {/* Inside the row, so the dialog is never a row of the group. */}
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
