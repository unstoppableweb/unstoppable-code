import {
  memo,
  useState,
  useEffect,
  useCallback,
  useContext,
  type JSX,
} from 'react';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  isRecoverableAuthFailureClass,
  isValidAuthDependencyFailure,
  type AuthDependencyClass,
  type AuthDependencyFailure,
  type AuthFailureClass,
  type AuthSettingsTarget,
} from '@canopy/protocol/auth-recovery';
import { useClaudeCodeMcpSignIn } from '@canopy/ui-app/capability';
import { Button, CopyButton, Notice } from '@canopy/ui-shared/components';
import { CheckIcon, WarningIcon } from '@canopy/ui-shared/icons/AppIcons';
import type {
  AuthTerminalProvider,
  SettingsSection,
} from '@canopy/desktop-shared/types';
import { useAuthRecoveryResume } from '@/hooks/useAuthRecoveryResume';
import { AuthLoginModal } from '@/components/settings/AuthLoginModal';
import { settleGitHubLogin } from '@/lib/githubConnection';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  useMcpAuthRecovery,
  type McpAuthRecoveryTarget,
} from '@/hooks/useMcpAuthRecovery';
import {
  openGitHubSettings,
  openLinearSettings,
} from '@/lib/navigation/settings-destinations';
import {
  ChatMarkdownFileTargetContext,
  type ChatMarkdownFileTarget,
} from './chat-markdown-file-target';

interface AuthRecoveryCopy {
  before: string;
  after: string;
}

const PROVIDER_SIGNED_OUT_COPY: AuthRecoveryCopy = {
  before: '',
  after: ' is signed out. Reconnect it, then send your message again.',
};
const SIGNED_OUT_COPY: AuthRecoveryCopy = {
  before: '',
  after: ' is signed out. Reconnect it to keep going.',
};

const FAILURE_COPY: Record<AuthFailureClass, AuthRecoveryCopy> = {
  unauthenticated: SIGNED_OUT_COPY,
  expired: SIGNED_OUT_COPY,
  revoked: SIGNED_OUT_COPY,
  reauthorization_required: SIGNED_OUT_COPY,
  insufficient_scope: {
    before: '',
    after:
      " refused this request. Its connection lacks a permission, and reconnecting won't add it.",
  },
  quota_exceeded: { before: '', after: ' reached its usage limit.' },
  provider_outage: { before: '', after: " isn't responding." },
  network_error: {
    before: "Couldn't reach ",
    after: '. Check your connection.',
  },
  misconfigured: { before: '', after: " isn't set up yet." },
  unsupported_auth_method: {
    before: '',
    after: " uses a login method this app doesn't support.",
  },
};

const CONFIGURATION_FAILURE_CLASSES: readonly AuthFailureClass[] = [
  'insufficient_scope',
  'misconfigured',
  'unsupported_auth_method',
];

export type AuthSettingsDestination =
  | { kind: 'mcp-servers' }
  | { kind: 'integration'; integration: 'github' | 'linear' }
  | { kind: 'settings'; section: SettingsSection };

export type AuthRecoveryActionIntent = 'connect' | 'settings';

export type AuthRecoveryAction =
  | {
      kind: 'mcp-oauth';
      intent: 'connect';
      label: string;
      target: McpAuthRecoveryTarget;
    }
  | {
      kind: 'claude-mcp-login';
      intent: 'connect';
      label: string;
      serverName: string;
    }
  | {
      kind: 'provider-login';
      intent: 'connect';
      label: string;
      provider: AuthTerminalProvider;
    }
  | {
      kind: 'open-settings';
      intent: AuthRecoveryActionIntent;
      label: string;
      destination: AuthSettingsDestination;
    };

export interface AuthRecoveryCardProps {
  failures: readonly AuthDependencyFailure[];
  originChatTabId?: string;
  sourceMessageId?: string;
}

function failureCopy(failure: AuthDependencyFailure): AuthRecoveryCopy {
  const copy = FAILURE_COPY[failure.failureClass];
  return copy === SIGNED_OUT_COPY && failure.dependencyClass === 'provider'
    ? PROVIDER_SIGNED_OUT_COPY
    : copy;
}

export function authRecoveryMessage(failure: AuthDependencyFailure): string {
  const copy = failureCopy(failure);
  return `${copy.before}${failure.displayName}${copy.after}`;
}

function destinationForTarget(
  target: AuthSettingsTarget,
): AuthSettingsDestination {
  switch (target.page) {
    case 'mcp-servers':
      return { kind: 'mcp-servers' };
    case 'integrations':
      return { kind: 'integration', integration: target.integration };
    case 'provider-accounts':
      return { kind: 'settings', section: target.provider };
    default: {
      const unhandled: never = target;
      void unhandled;
      return { kind: 'settings', section: 'canopy' };
    }
  }
}

const LINEAR_INTEGRATION_DEPENDENCY_ID = 'integration:linear';

function destinationForDependencyClass(
  dependencyClass: AuthDependencyClass,
  dependencyId: string,
): AuthSettingsDestination {
  switch (dependencyClass) {
    case 'mcp':
      return { kind: 'mcp-servers' };
    case 'provider':
      return { kind: 'settings', section: 'harnesses' };
    case 'integration':
      return {
        kind: 'integration',
        integration:
          dependencyId === LINEAR_INTEGRATION_DEPENDENCY_ID
            ? 'linear'
            : 'github',
      };
    default: {
      const unhandled: never = dependencyClass;
      void unhandled;
      return { kind: 'settings', section: 'canopy' };
    }
  }
}

export function resolveAuthRecoveryAction(
  failure: AuthDependencyFailure,
): AuthRecoveryAction | null {
  if (!isValidAuthDependencyFailure(failure)) {
    return null;
  }
  const name = failure.displayName;
  const recovery = failure.recovery;
  switch (recovery.kind) {
    case 'mcp_oauth':
      return {
        kind: 'mcp-oauth',
        intent: 'connect',
        label: `Reconnect ${name}`,
        target: { serverId: recovery.serverId, configId: recovery.configId },
      };
    case 'claude_mcp':
      return {
        kind: 'claude-mcp-login',
        intent: 'connect',
        label: 'Log in',
        serverName: recovery.serverName,
      };
    case 'provider_terminal':
      return {
        kind: 'provider-login',
        intent: 'connect',
        label: `Reconnect ${name}`,
        provider: recovery.provider,
      };
    case 'github_login':
      return {
        kind: 'provider-login',
        intent: 'connect',
        label: `Reconnect ${name}`,
        provider: 'github',
      };
    case 'linear_login':
      return {
        kind: 'open-settings',
        intent: 'connect',
        label: `Connect ${name}`,
        destination: { kind: 'integration', integration: 'linear' },
      };
    case 'settings_deeplink':
      return isRecoverableAuthFailureClass(failure.failureClass)
        ? {
            kind: 'open-settings',
            intent: 'connect',
            label: `Connect ${name}`,
            destination: destinationForTarget(recovery.target),
          }
        : {
            kind: 'open-settings',
            intent: 'settings',
            label: `Open ${name} settings`,
            destination: destinationForTarget(recovery.target),
          };
    case 'none':
      return CONFIGURATION_FAILURE_CLASSES.includes(failure.failureClass)
        ? {
            kind: 'open-settings',
            intent: 'settings',
            label: `Open ${name} settings`,
            destination: destinationForDependencyClass(
              failure.dependencyClass,
              failure.dependencyId,
            ),
          }
        : null;
    default: {
      const unhandled: never = recovery;
      void unhandled;
      return null;
    }
  }
}

function openAuthSettings(destination: AuthSettingsDestination): void {
  const navigation = useNavigationStore.getState();
  if (destination.kind === 'mcp-servers') {
    navigation.openPluginsTab('mcp');
    return;
  }
  if (destination.kind === 'integration') {
    if (destination.integration === 'linear') openLinearSettings();
    else openGitHubSettings();
    return;
  }
  navigation.openSettings(destination.section);
}

function ctaTestId(
  failure: AuthDependencyFailure,
  action: AuthRecoveryAction,
): string {
  if (action.intent === 'settings') {
    return 'auth-recovery-settings-cta';
  }
  if (action.kind === 'provider-login') {
    return `chat-connection-cta-${action.provider}`;
  }
  return `chat-connection-cta-${failure.dependencyClass}`;
}

function dedupeFailures(
  failures: readonly AuthDependencyFailure[],
): AuthDependencyFailure[] {
  const seen = new Set<string>();
  const rows: AuthDependencyFailure[] = [];
  for (const failure of failures) {
    if (seen.has(failure.dependencyId)) continue;
    seen.add(failure.dependencyId);
    rows.push(failure);
  }
  return rows;
}

interface AuthRecoveryRowProps {
  failure: AuthDependencyFailure;
  onConnectionState: (id: string, connected: boolean) => void;
}

interface ClaudeMcpRecoveryRowProps extends AuthRecoveryRowProps {
  serverName: string;
  chatTarget: ChatMarkdownFileTarget | null;
  cardId: string;
}

function ClaudeMcpRecoveryRow({
  failure,
  serverName,
  chatTarget,
  cardId,
  onConnectionState,
}: ClaudeMcpRecoveryRowProps): JSX.Element {
  const signIn = useClaudeCodeMcpSignIn({
    serverName,
    onSignIn: async (signInId) =>
      (
        await window.mcpServers.signInClaudeCodeServer({
          signInId,
          serverName,
          ...(chatTarget && {
            worktree: {
              workspaceId: chatTarget.projectId,
              worktreeId: chatTarget.worktreeId,
            },
          }),
        })
      ).status,
    onCancelSignIn: (signInId) =>
      window.mcpServers.cancelClaudeCodeSignIn(signInId),
    keepAs: JSON.stringify([
      chatTarget?.projectId,
      chatTarget?.worktreeId,
      cardId,
      serverName,
    ]),
  });
  const connected = signIn.signedIn;
  useEffect(() => {
    onConnectionState(failure.dependencyId, connected);
  }, [failure.dependencyId, connected, onConnectionState]);
  return (
    <div
      data-testid="auth-recovery-row"
      data-dependency-class={failure.dependencyClass}
      data-dependency-id={failure.dependencyId}
      data-failure-class={failure.failureClass}
      data-recovery-kind={failure.recovery.kind}
      className="flex flex-col gap-2"
    >
      <div className="flex items-center gap-3">
        {connected ? (
          <CheckIcon
            size={14}
            aria-hidden="true"
            className="shrink-0 fg-success"
          />
        ) : (
          <WarningIcon
            size={14}
            aria-hidden="true"
            className="shrink-0 fg-warning"
          />
        )}
        <span className="min-w-0 flex-1 break-words">
          <strong className="font-medium">{failure.displayName}</strong>
          {connected ? ' is connected.' : ' needs login.'}
        </span>
        {connected ? null : (
          <Button
            size="compact"
            data-testid="chat-connection-cta-claude-mcp"
            loading={signIn.pending}
            onClick={signIn.start}
          >
            {signIn.pending ? 'Finish in your browser…' : 'Log in'}
          </Button>
        )}
        {signIn.pending ? (
          <Button
            size="compact"
            data-testid="auth-recovery-claude-mcp-cancel"
            onClick={signIn.cancel}
          >
            Cancel
          </Button>
        ) : null}
      </div>
      {signIn.failure !== null ? (
        <p
          data-testid="auth-recovery-failure-detail"
          className="min-w-0 break-words fg-secondary"
        >
          {signIn.failure}
        </p>
      ) : null}
    </div>
  );
}

const AuthRecoveryRow = memo(function AuthRecoveryRow({
  failure,
  onConnectionState,
}: AuthRecoveryRowProps): JSX.Element {
  const [loginOpen, setLoginOpen] = useState(false);
  const action = resolveAuthRecoveryAction(failure);
  const mcpTarget = action?.kind === 'mcp-oauth' ? action.target : null;
  const recovery = useMcpAuthRecovery(mcpTarget);
  const copy = failureCopy(failure);

  const connected = mcpTarget !== null && recovery.status === 'connected';
  useEffect(() => {
    onConnectionState(failure.dependencyId, connected);
  }, [failure.dependencyId, connected, onConnectionState]);
  const busy =
    recovery.status === 'starting' ||
    recovery.status === 'awaiting-browser' ||
    recovery.status === 'verifying';

  const actionLabel = ((): string | null => {
    if (!action) return null;
    if (action.kind !== 'mcp-oauth') return action.label;
    switch (recovery.status) {
      case 'starting':
        return 'Connecting…';
      case 'awaiting-browser':
        return 'Waiting for browser…';
      case 'verifying':
        return 'Verifying…';
      case 'connected':
        return null;
      case 'failed':
        return 'Try again';
      case 'idle':
        return action.label;
      default: {
        const unhandled: never = recovery.status;
        void unhandled;
        return action.label;
      }
    }
  })();

  const onAction = (): void => {
    if (!action) return;
    switch (action.kind) {
      case 'mcp-oauth':
        recovery.start();
        return;
      case 'provider-login':
        setLoginOpen(true);
        return;
      case 'claude-mcp-login':
        return;
      case 'open-settings':
        openAuthSettings(action.destination);
        return;
      default: {
        const unhandled: never = action;
        void unhandled;
      }
    }
  };

  return (
    <div
      data-testid="auth-recovery-row"
      data-dependency-class={failure.dependencyClass}
      data-dependency-id={failure.dependencyId}
      data-failure-class={failure.failureClass}
      data-recovery-kind={failure.recovery.kind}
      className="flex flex-col gap-2"
    >
      <div className="flex items-center gap-3">
        {connected ? (
          <CheckIcon
            size={14}
            aria-hidden="true"
            className="shrink-0 fg-success"
          />
        ) : (
          <WarningIcon
            size={14}
            aria-hidden="true"
            className="shrink-0 fg-warning"
          />
        )}
        <span className="min-w-0 flex-1 break-words">
          {connected ? (
            <>
              <strong className="font-medium">{failure.displayName}</strong>
              {' is connected.'}
            </>
          ) : (
            <>
              {copy.before}
              <strong className="font-medium">{failure.displayName}</strong>
              {copy.after}
            </>
          )}
        </span>
        {actionLabel !== null && action ? (
          <Button
            size="compact"
            data-testid={ctaTestId(failure, action)}
            disabled={busy}
            onClick={onAction}
          >
            {actionLabel}
          </Button>
        ) : null}
      </div>
      {failure.detail && !connected ? (
        <p
          data-testid="auth-recovery-detail"
          className="min-w-0 break-words fg-secondary"
        >
          {failure.detail}
        </p>
      ) : null}
      {(recovery.status === 'awaiting-browser' ||
        (recovery.status === 'failed' && recovery.timedOut)) &&
      recovery.authorizationUrl !== null ? (
        <div className="flex items-center gap-2">
          <span className="shrink-0 fg-secondary">
            Finish logging in, then leave this open:
          </span>
          <Button
            variant="link"
            data-testid="auth-recovery-authorization-url"
            onClick={(): void => {
              void window.api.browser.openExternal({
                url: recovery.authorizationUrl ?? '',
              });
            }}
            className="min-w-0 flex-1"
          >
            <span className="block truncate text-left">
              {recovery.authorizationUrl}
            </span>
          </Button>
          <CopyButton
            value={recovery.authorizationUrl}
            dataTestId="auth-recovery-copy-url"
            ariaLabel="Copy login link"
            title="Copy login link"
          />
        </div>
      ) : null}
      {recovery.status === 'failed' ? (
        <p
          data-testid="auth-recovery-failure-detail"
          className="min-w-0 break-words fg-secondary"
        >
          {recovery.timedOut
            ? 'Still not connected. Switch to your browser to finish logging in, then try again.'
            : `Couldn't reconnect ${failure.displayName}.`}
        </p>
      ) : null}
      {loginOpen && action?.kind === 'provider-login' ? (
        <AuthLoginModal
          provider={action.provider}
          onClose={(): void => {
            setLoginOpen(false);
            if (action.provider === 'github') void settleGitHubLogin();
          }}
        />
      ) : null}
    </div>
  );
});

export const AuthRecoveryCard = memo(function AuthRecoveryCard({
  failures,
  originChatTabId,
  sourceMessageId,
}: AuthRecoveryCardProps): JSX.Element | null {
  const chatTarget = useContext(ChatMarkdownFileTargetContext);
  const isPairedScope =
    (chatTarget !== null && isPairedComputerId(chatTarget.projectId)) ||
    (originChatTabId !== undefined && isPairedComputerId(originChatTabId));
  const rows = dedupeFailures(failures);
  const recovery = useAuthRecoveryResume(
    isPairedScope ? undefined : originChatTabId,
    isPairedScope ? undefined : sourceMessageId,
  );
  const [connectedIds, setConnectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const { resume } = recovery;
  const onConnectionState = useCallback(
    (id: string, connected: boolean): void => {
      setConnectedIds((previous) => {
        if (previous.has(id) === connected) return previous;
        const next = new Set(previous);
        if (connected) next.add(id);
        else next.delete(id);
        return next;
      });
    },
    [],
  );
  const ready =
    rows.length > 0 &&
    rows.every(
      (row) =>
        (row.recovery.kind === 'mcp_oauth' ||
          row.recovery.kind === 'claude_mcp') &&
        connectedIds.has(row.dependencyId),
    );
  if (isPairedScope) {
    if (rows.length === 0) return null;
    return (
      <div className="pt-1">
        <Notice
          intent="attention"
          announcement="assertive"
          icon={null}
          data-testid="paired-auth-recovery-notice"
          data-blocker-count={rows.length}
          data-chat-notice=""
          title={
            rows.some((row) => isRecoverableAuthFailureClass(row.failureClass))
              ? 'Log in on the paired computer'
              : 'On the paired computer'
          }
        >
          <div className="flex flex-col gap-1">
            {rows.map((row) => (
              <div
                key={row.dependencyId}
                data-testid="paired-auth-recovery-row"
                className="flex items-center gap-2"
              >
                <WarningIcon
                  size={14}
                  aria-hidden="true"
                  className="shrink-0 fg-warning"
                />
                <span className="min-w-0 flex-1 break-words">
                  {isRecoverableAuthFailureClass(row.failureClass) ? (
                    <>
                      <strong className="font-medium">{row.displayName}</strong>
                      {' needs login on the paired computer.'}
                    </>
                  ) : (
                    <>
                      {failureCopy(row).before}
                      <strong className="font-medium">{row.displayName}</strong>
                      {failureCopy(row).after}
                    </>
                  )}
                </span>
              </div>
            ))}
          </div>
        </Notice>
      </div>
    );
  }
  if (recovery.retired) return null;
  if (rows.length === 0) {
    return null;
  }
  return (
    <div className="pt-1">
      <Notice
        intent="attention"
        announcement="assertive"
        icon={null}
        data-testid="auth-recovery-card"
        data-blocker-count={rows.length}
        data-chat-notice=""
        title={
          rows.length > 1 ? (
            <span data-testid="auth-recovery-checklist-header">
              {`${rows.length} connections need attention before this chat can continue.`}
            </span>
          ) : (
            'A connection needs attention before this chat can continue.'
          )
        }
        detail={recovery.error ? "Couldn't resume." : undefined}
        announceDetail
      >
        <div className="flex flex-col gap-2">
          {rows.map((row) =>
            row.recovery.kind === 'claude_mcp' ? (
              <ClaudeMcpRecoveryRow
                key={row.dependencyId}
                failure={row}
                serverName={row.recovery.serverName}
                chatTarget={chatTarget}
                cardId={sourceMessageId ?? originChatTabId ?? ''}
                onConnectionState={onConnectionState}
              />
            ) : (
              <AuthRecoveryRow
                key={row.dependencyId}
                failure={row}
                onConnectionState={onConnectionState}
              />
            ),
          )}
          {ready && sourceMessageId ? (
            <Button
              size="compact"
              className="self-start"
              data-testid="auth-recovery-resume"
              disabled={!recovery.canResume || recovery.resuming}
              onClick={(): void => {
                void resume();
              }}
            >
              {recovery.resuming ? 'Resuming…' : 'Resume'}
            </Button>
          ) : null}
        </div>
      </Notice>
    </div>
  );
});
