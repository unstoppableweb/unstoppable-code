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
  /** A cloud project whose composer can change the task's plugins. */
  readonly enabled: boolean;
  /** The composer picker's catalog scope, so a refresh from either lands in both. */
  readonly scope?: string;
  readonly workspaceId?: string;
  /**
   * The draft's plugin selection: its direct MCP servers and the servers its
   * plugins bring (REG-3030).
   */
  readonly selections: CoworkMcpSelections;
  /**
   * Where a sign-in whose popup was blocked returns (the saved draft), or
   * `'stay'` when the draft can't leave the tab.
   */
  readonly blockedPopupReturn?: () => AccountMcpBlockedPopupPlan | null;
}

/**
 * The New Task composer's MCP sign-in strip: the draft's account servers that
 * still need sign-in, selected directly or brought by a plugin, with the
 * Activity rail card's rows, Connect flow and catalog refresh, so a sign-in
 * started here, or by the Plugins picker on add, finishes exactly as it does
 * in a chat. A server that needs no sign-in turns on by itself, and shows
 * only if that fails, with its error and **Enable**. A server with several
 * endpoints asks which one in the sign-in step once Sign in is pressed.
 */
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
  // A server that needs no sign-in turns on by itself (REG-3030): it is left
  // out until its start has run and while one runs, so it shows only when
  // turning it on failed.
  const servers = useMemo(
    () =>
      model.chatServers
        .filter(
          (server) =>
            server.target.connectionRequiresAuth !== false ||
            (server.connecting !== true && mcpAutoStartClaimed(server.key)),
        )
        // The endpoint is chosen in the step Sign in opens, so its absence
        // never disables Sign in.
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
        // A sign-in failure for none of these rows, e.g. an expired flow.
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
                      Couldn’t load sign-in details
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

/**
 * The strip's summary: the servers that need sign-in, or, when only servers
 * that need none are left (their start failed), a neutral line naming them.
 */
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
