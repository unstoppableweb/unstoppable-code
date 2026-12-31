'use client';

import { useMemo, type JSX } from 'react';
import type { McpServersSectionItem } from '@canopy/ui-app';
import {
  McpSignInStrip,
  mcpServerNameList,
  mcpSignInSummary,
} from '@canopy/ui-app/capability';
import { Notice, NoticeButton } from '@canopy/ui-shared';
import { mcpAutoStartClaimed } from '@/lib/remote-control/mcp-sign-in-page-state';
import { McpConnectFailureText } from './chat/AccountMcpConnection';
import {
  coworkMcpRowExtraRenderer,
  coworkMcpRowNavigation,
} from './activity/CoworkMcpServersSection';
import {
  useCoworkMcpAutoStart,
  useCoworkMcpServers,
  type CoworkMcpSelections,
} from './activity/use-cowork-mcp-servers';
import {
  coworkMcpStartNeedsEndpoint,
  useCoworkMcpSignInSteps,
} from './activity/use-cowork-mcp-sign-in-steps';
import type { AccountMcpBlockedPopupPlan } from './chat/AccountMcpConnection';

export interface NewTaskMcpSignInProps {
  readonly enabled: boolean;
  readonly scope?: string;
  readonly workspaceId?: string;
  readonly selections: CoworkMcpSelections;
  readonly blockedPopupReturn?: () => AccountMcpBlockedPopupPlan | null;
}

export function NewTaskMcpSignIn({
  enabled,
  scope,
  workspaceId,
  selections,
  blockedPopupReturn,
}: NewTaskMcpSignInProps): JSX.Element | null {
  const selectsAny =
    selections.pluginRefs.length > 0 ||
    (selections.mcpServerRefs?.length ?? 0) > 0;
  const model = useCoworkMcpServers({
    enabled: enabled && selectsAny,
    ...(scope === undefined ? {} : { scope }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    selections,
    ...(blockedPopupReturn === undefined ? {} : { blockedPopupReturn }),
  });
  useCoworkMcpAutoStart(model, enabled && selectsAny);
  const steps = useCoworkMcpSignInSteps(model, { inlineCredentials: true });
  const servers = useMemo(
    () =>
      model.chatServers
        .filter(
          (server) =>
            server.target.connectionRequiresAuth !== false ||
            (server.connecting !== true && mcpAutoStartClaimed(server.key)),
        )
        .map((server) =>
          server.connectDisabled === true &&
          coworkMcpStartNeedsEndpoint(model, server)
            ? { ...server, connectDisabled: server.toggling === true }
            : server,
        ),
    [model],
  );
  const summary = useMemo(() => {
    const noSignIn = new Set(
      model.chatServers
        .filter((server) => server.target.connectionRequiresAuth === false)
        .map((server) => server.key),
    );
    return (pending: readonly McpServersSectionItem[]): string =>
      newTaskMcpSummary(pending, noSignIn);
  }, [model.chatServers]);
  return (
    <>
      <McpSignInStrip
        selectionKey={JSON.stringify(selections)}
        onRetryInventory={(): void => {
          void model.refresh();
        }}
        servers={servers}
        connectingKey={model.connectingKey}
        loading={enabled && selectsAny && model.loading}
        getRowNavigation={(server) => {
          const item = servers.find((entry) => entry.key === server.key);
          return item && coworkMcpRowNavigation(item);
        }}
        getRowSettings={(server) => {
          const item = servers.find((entry) => entry.key === server.key);
          return item && coworkMcpRowNavigation(item, true);
        }}
        onConnect={(server): void => {
          const item = servers.find((entry) => entry.key === server.key);
          if (item !== undefined) steps.begin(item, 'turn_on');
        }}
        onCancelSignIn={(server): void => model.cancelAuthorization(server.key)}
        renderRowExtra={coworkMcpRowExtraRenderer(model)}
        summary={summary}
        {...(model.chatCallbackError === null && model.error === null
          ? {}
          : {
              notice: (
                <>
                  {model.error !== null && (
                    <Notice
                      errorSource="new-task-mcp-sign-in"
                      role="status"
                      intent="destructive"
                      actions={
                        <NoticeButton
                          onClick={(): void => {
                            void model.refresh();
                          }}
                        >
                          Try again
                        </NoticeButton>
                      }
                    >
                      Couldn’t load login details
                    </Notice>
                  )}
                  {model.chatCallbackError !== null && (
                    <div className="px-1 pb-1">
                      <Notice
                        errorSource="mcp-sign-in-strip-callback-error"
                        intent="destructive"
                        role="status"
                        data-testid="mcp-sign-in-strip-callback-error"
                      >
                        <McpConnectFailureText
                          failure={model.chatCallbackError}
                        />
                      </Notice>
                    </div>
                  )}
                </>
              ),
            })}
      />
      {steps.element}
    </>
  );
}

export function newTaskMcpSummary(
  pending: readonly McpServersSectionItem[],
  noSignIn: ReadonlySet<string>,
): string {
  const signIn = pending.filter((server) => !noSignIn.has(server.key));
  if (signIn.length > 0)
    return mcpSignInSummary(signIn.map((server) => server.displayName));
  const names = pending.map((server) => server.displayName);
  return `${mcpServerNameList(names)} ${names.length === 1 ? 'isn’t' : 'aren’t'} enabled`;
}
