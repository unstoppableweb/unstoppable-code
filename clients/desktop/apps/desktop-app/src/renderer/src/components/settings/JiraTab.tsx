import { useState, type JSX } from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import {
  JIRA_ISSUE_TRACKER,
  type IssueTrackerSiteConnection,
} from '@canopy/protocol/canopy-core';
import {
  IssueTrackerConnectDialog,
  issueTrackerConnectProblem,
  issueTrackerSiteName,
  IssueTrackerSitesView,
  type IssueTrackerConnectDraft,
  type IssueTrackerConnectProblem,
} from '@canopy/ui-app/issue-trackers';
import {
  ConfirmDialog,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import { useIssueTrackerSites } from '@/hooks/useIssueTrackerSites';
import { brandText } from '@/lib/brand';
import {
  inlineFailure,
  inlineFailureReason,
  inlineFailureText,
  type InlineFailure,
} from '@/lib/inline-app-error';
import { notifyIssueTrackerSitesChanged } from '@/lib/integrationConnectionEvents';
import { IssueTrackerAgentAccessSection } from './issue-tracker/IssueTrackerAgentAccessSection';
import { ATLASSIAN_MCP_SERVER } from './issue-tracker/issue-tracker-agent-access';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';

const API_TOKENS_URL =
  'https://id.atlassian.com/manage-profile/security/api-tokens';

type ConnectTarget =
  | { readonly kind: 'new' }
  | {
      readonly kind: 'reconnect';
      readonly connection: IssueTrackerSiteConnection;
    };

function failureOf(
  appError: AppError | undefined,
  copy: string,
): InlineFailure {
  return appError ? inlineFailure(appError, copy) : { error: copy };
}

function JiraConnectDialog({
  target,
  onClose,
}: {
  readonly target: ConnectTarget;
  readonly onClose: () => void;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<IssueTrackerConnectProblem | null>(
    null,
  );

  const connect = async (draft: IssueTrackerConnectDraft): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await window.api.issueTrackerConnections.connect({
        providerId: JIRA_ISSUE_TRACKER.id,
        ...draft,
      });
      if (result.status === 'connected') {
        notifyIssueTrackerSitesChanged();
        onClose();
        return;
      }
      setProblem(
        issueTrackerConnectProblem(JIRA_ISSUE_TRACKER.label, result.reason),
      );
    } catch (error) {
      const failure = failureOf(
        toAppError(resolveClientAppError(error)),
        "Couldn't save this Jira connection. Try again.",
      );
      setProblem({ field: null, message: inlineFailureText(failure) ?? '' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <IssueTrackerConnectDialog
      provider={JIRA_ISSUE_TRACKER}
      reconnecting={
        target.kind === 'reconnect'
          ? {
              site: target.connection.site,
              name: issueTrackerSiteName(target.connection),
              account: target.connection.account,
            }
          : null
      }
      tokenPageUrl={API_TOKENS_URL}
      busy={busy}
      problem={problem}
      onSubmit={(draft) => void connect(draft)}
      onClose={onClose}
    />
  );
}

function JiraDisconnectDialog({
  connection,
  onClose,
}: {
  readonly connection: IssueTrackerSiteConnection | null;
  readonly onClose: () => void;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<InlineFailure | null>(null);

  const disconnect = async (): Promise<void> => {
    setBusy(true);
    setFailure(null);
    try {
      await window.api.issueTrackerConnections.disconnect({
        providerId: JIRA_ISSUE_TRACKER.id,
        site: connection?.site ?? null,
      });
      notifyIssueTrackerSitesChanged();
      onClose();
    } catch (error) {
      setFailure(
        failureOf(
          toAppError(resolveClientAppError(error)),
          connection === null
            ? "Couldn't remove your saved Jira sites. Try again."
            : "Couldn't disconnect this Jira site. Try again.",
        ),
      );
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      destructive
      {...(connection === null
        ? {
            title: 'Remove saved Jira sites?',
            message:
              'Their API tokens are deleted from this computer, and you connect each site again. The tokens still work in Atlassian until you revoke them there.',
            confirmLabel: 'Remove',
            busyLabel: 'Removing…',
          }
        : {
            title: `Disconnect “${issueTrackerSiteName(connection)}”?`,
            message:
              'Its API token is deleted from this computer. The token still works in Atlassian until you revoke it there.',
            confirmLabel: 'Disconnect',
            busyLabel: 'Disconnecting…',
          })}
      busy={busy}
      errorMessage={inlineFailureText(failure)}
      errorDetails={inlineFailureReason(failure)}
      errorSource="settings-jira-disconnect"
      dataTestId="settings-jira-disconnect-confirm"
      onCancel={onClose}
      onConfirm={() => void disconnect()}
    />
  );
}

export function JiraTab(): JSX.Element {
  const { connections, failure, unreadable, loading, reload } =
    useIssueTrackerSites(JIRA_ISSUE_TRACKER.id, JIRA_ISSUE_TRACKER.label);
  const [connecting, setConnecting] = useState<ConnectTarget | null>(null);
  const [disconnecting, setDisconnecting] = useState<{
    readonly connection: IssueTrackerSiteConnection | null;
  } | null>(null);
  const message = inlineFailureText(failure);
  const rowFailure: SettingsRowFailure | null =
    message === null
      ? null
      : {
          message,
          details: inlineFailureReason(failure),
          errorSource: 'settings-jira-connections',
          onRetry: reload,
          retrying: loading,
          testId: 'settings-jira-connections-error',
          ...(unreadable
            ? {
                action: {
                  label: 'Remove saved sites',
                  onSelect: () => setDisconnecting({ connection: null }),
                  testId: 'settings-jira-remove-saved',
                },
              }
            : {}),
        };

  return (
    <SettingsPage title="Jira" dataTestId="settings-tab-jira">
      <SettingsSection
        title={`${brandText.appName} access`}
        description="Uses an Atlassian API token to start work from a Jira issue, and to show issues in chats and workflows. Each site has its own token."
        dataTestId="settings-jira-sites-section"
      >
        <SettingsGroup>
          <IssueTrackerSitesView
            provider={JIRA_ISSUE_TRACKER}
            connections={connections}
            failure={rowFailure}
            onConnect={() => setConnecting({ kind: 'new' })}
            onReconnect={(connection) =>
              setConnecting({ kind: 'reconnect', connection })
            }
            onDisconnect={(connection) => setDisconnecting({ connection })}
          />
        </SettingsGroup>
      </SettingsSection>
      <IssueTrackerAgentAccessSection
        provider={JIRA_ISSUE_TRACKER}
        mcp={ATLASSIAN_MCP_SERVER}
      />
      {connecting === null ? null : (
        <JiraConnectDialog
          target={connecting}
          onClose={() => setConnecting(null)}
        />
      )}
      {disconnecting === null ? null : (
        <JiraDisconnectDialog
          connection={disconnecting.connection}
          onClose={() => setDisconnecting(null)}
        />
      )}
    </SettingsPage>
  );
}
