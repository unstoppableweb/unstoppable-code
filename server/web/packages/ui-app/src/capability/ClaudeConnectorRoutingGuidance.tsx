'use client';

import type { JSX } from 'react';
import { Button, Notice, NoticeButton } from '@canopy/ui-shared/components';

export type ClaudeConnectorSettingsRoute = 'account-proxy' | 'ai-credits';

const SIGN_IN_TURNS_OFF_CONNECTORS =
  'Claude Code turns off claude.ai connectors when it uses another login.';

const ROUTE_COPY = {
  'account-proxy':
    "Claude chats through the account proxy can't use claude.ai connectors.",
  'ai-credits': `Claude chats on AI Credits use a different login. ${SIGN_IN_TURNS_OFF_CONNECTORS} Choose Wait to avoid switching to AI Credits automatically.`,
} satisfies Record<ClaudeConnectorSettingsRoute, string>;

const DEFAULT_COPY = `A connector linked to your Claude account may not be available in a chat. ${SIGN_IN_TURNS_OFF_CONNECTORS}`;

export function ClaudeConnectorRoutingGuidance({
  appName,
  route,
  onManageConnections,
  appearance = 'notice',
}: {
  appName: string;
  route?: ClaudeConnectorSettingsRoute;
  onManageConnections?: () => void;
  appearance?: 'notice' | 'inline';
}): JSX.Element {
  if (appearance === 'inline') {
    return (
      <p
        className="text-caption text-pretty fg-secondary"
        data-testid="claude-connector-routing-guidance"
      >
        {route ? ROUTE_COPY[route] : DEFAULT_COPY}
        {onManageConnections ? (
          <>
            {' '}
            <Button
              variant="link"
              data-testid="claude-connector-manage-connections"
              onClick={onManageConnections}
            >
              Manage connections
            </Button>
          </>
        ) : null}
      </p>
    );
  }
  return (
    <Notice
      title="Claude account connectors"
      role="none"
      shape={route ? 'settings' : undefined}
      data-testid="claude-connector-routing-guidance"
      actions={
        onManageConnections ? (
          <NoticeButton
            data-testid="claude-connector-manage-connections"
            onClick={onManageConnections}
          >
            Manage connections
          </NoticeButton>
        ) : undefined
      }
    >
      {route ? ROUTE_COPY[route] : DEFAULT_COPY}
      {onManageConnections
        ? ` For supported apps, use a separate connection in ${appName}.`
        : null}
    </Notice>
  );
}
