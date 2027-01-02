'use client';

import type { ClaudeCodeMcpServer } from '@canopy/protocol/mcp-servers';
import { McpServerLogo, type McpServerLogoProps } from '@canopy/ui-shared';
import {
  Button,
  DetailEntityType,
  DetailFact,
  DetailFactList,
  Heading,
  Notice,
} from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { ComponentType, JSX, ReactNode } from 'react';
import {
  CLAUDE_CODE_MCP_SOURCE,
  type ClaudeCodeMcpSignInFailure,
} from './mcpConnectionCopy';
import { useClaudeCodeMcpSignIn } from './useClaudeCodeMcpSignIn';

const STATUS_LABEL: Record<ClaudeCodeMcpServer['status'], string> = {
  connected: 'Connected',
  needs_login: 'Needs login',
  failed: "Couldn't connect",
};

const NEXT_STEP: Record<ClaudeCodeMcpServer['status'], string | null> = {
  connected: null,
  needs_login: null,
  failed:
    'Make sure the server is running and its address in Claude Code is right, then check again.',
};

const PAIRED_LOGIN_NEXT_STEP =
  'Log in to it on the paired computer, then check again.';

const NOT_FOUND_NEXT_STEP =
  'It may have been removed. Add it again in Claude Code, then check again.';

export interface ClaudeCodeMcpDetailProps {
  readonly name: string;
  readonly serverName: string;
  readonly server: ClaudeCodeMcpServer | undefined;
  readonly checking: boolean;
  readonly onPairedComputer?: boolean;
  readonly curatedKey?: string;
  readonly logoUrl?: string;
  readonly onSignIn: (
    signInId: string,
  ) => Promise<'signed_in' | 'cancelled' | ClaudeCodeMcpSignInFailure>;
  readonly onCancelSignIn: (signInId: string) => Promise<void>;
  readonly onRecheck: () => void;
  readonly otherVersions?: ReactNode;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
}

export function ClaudeCodeMcpDetail({
  name,
  serverName,
  server,
  checking,
  onPairedComputer = false,
  curatedKey,
  logoUrl,
  onSignIn,
  onCancelSignIn,
  onRecheck,
  otherVersions,
  McpServerLogoComponent = McpServerLogo,
}: ClaudeCodeMcpDetailProps): JSX.Element {
  const signIn = useClaudeCodeMcpSignIn({
    serverName,
    onSignIn,
    onCancelSignIn,
    onSettled: onRecheck,
  });

  const needsLogin = server?.status === 'needs_login';
  const nextStep =
    needsLogin && onPairedComputer
      ? PAIRED_LOGIN_NEXT_STEP
      : server
        ? NEXT_STEP[server.status]
        : NOT_FOUND_NEXT_STEP;

  return (
    <div
      className="flex flex-col gap-4 px-4 pb-4"
      data-testid="claude-code-mcp-detail"
    >
      <div className="flex items-start gap-3">
        <McpServerLogoComponent
          curatedKey={curatedKey}
          logoUrl={logoUrl}
          name={name}
          size={40}
          fallback="monogram"
          fit="contain"
        />
        <Heading level={3} variant="section">
          <span className="inline-flex flex-wrap items-baseline gap-x-2">
            <span className={REPLAY_MASK_CLASS}>{name}</span>
            <DetailEntityType />
          </span>
        </Heading>
      </div>
      {server && (
        <p className="max-w-2xl text-s fg-secondary">
          Claude Code has this server in its own settings, so Claude chats on{' '}
          {onPairedComputer ? 'the paired computer' : 'this computer'} can use
          it. Change or remove it in Claude Code.
        </p>
      )}
      <DetailFactList>
        <DetailFact label="Source">{CLAUDE_CODE_MCP_SOURCE}</DetailFact>
        {server?.host && (
          <DetailFact label="Address">
            <span className={REPLAY_MASK_CLASS}>{server.host}</span>
          </DetailFact>
        )}
        <DetailFact label="Status">
          <span data-testid="claude-code-mcp-status">
            {server ? STATUS_LABEL[server.status] : 'Not found in Claude Code'}
          </span>
        </DetailFact>
        {otherVersions}
      </DetailFactList>
      {nextStep !== null && !checking && (
        <p
          className="max-w-2xl text-s fg-secondary"
          data-testid="claude-code-mcp-next-step"
        >
          {nextStep}
        </p>
      )}
      {signIn.failure !== null && (
        <Notice
          intent="destructive"
          errorSource="claude-code-mcp-sign-in"
          data-testid="claude-code-mcp-sign-in-error"
        >
          {signIn.failure}
        </Notice>
      )}
      <div className="flex items-center gap-2">
        {needsLogin && !onPairedComputer && (
          <Button
            type="button"
            variant="primary"
            loading={signIn.pending}
            data-testid="claude-code-mcp-sign-in"
            onClick={signIn.start}
          >
            {signIn.pending ? 'Finish in your browser…' : 'Log in'}
          </Button>
        )}
        {signIn.pending ? (
          <Button
            type="button"
            data-testid="claude-code-mcp-sign-in-cancel"
            onClick={signIn.cancel}
          >
            Cancel
          </Button>
        ) : (
          <Button
            type="button"
            loading={checking}
            data-testid="claude-code-mcp-recheck"
            onClick={onRecheck}
          >
            {checking ? 'Checking…' : 'Check again'}
          </Button>
        )}
      </div>
    </div>
  );
}
