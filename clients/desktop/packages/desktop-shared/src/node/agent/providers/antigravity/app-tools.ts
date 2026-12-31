import { randomBytes, randomUUID } from 'node:crypto';
import type { McpServer } from '@agentclientprotocol/sdk';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  isCodeGraphInjectedToolKey,
  isLedgerInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import { CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import type { EffectiveCapabilityGrants } from '@canopy/desktop-shared/node/capabilities/effective-snapshot';
import { cursorCanopyMcpServerNames } from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import type {
  ProviderApprovalSessionHandle,
  ProviderManagedDelegationSession,
} from '@canopy/core-runtime/node/agent/providers/shared';
import { antigravityHostPort } from '@canopy/core-runtime/node/agent/providers/antigravity';
import type { AgentSessionOptions } from '@canopy/core-runtime/node/agent/session';
import { artifactRepublishRuntimeFields } from '@canopy/core-runtime/node/agent/session';
import type { LedgerChatToolsSession } from '@canopy/execution-engine/node/ledger-tools/runtime';

export interface AntigravityAppTools {
  servers: McpServer[];
  instructions: string;
  /** What the route may list after every gate; the session adds its modes. */
  grants: Pick<
    EffectiveCapabilityGrants,
    | 'toolSurface'
    | 'appTools'
    | 'codeGraph'
    | 'feed'
    | 'deferredTools'
    | 'delegation'
  >;
  close: () => void;
}

/**
 * Names of the app-tool MCP servers a Google chat turn delivers. The native
 * tool gate admits only these and selected extension servers, so the turn
 * lists them from this same helper before the runtime opens.
 */
export function antigravityAppToolServerNames(): { main: string; ui: string } {
  return cursorCanopyMcpServerNames();
}

/** The runtime opener allows routed MCP calls; gate the actual host effect here. */
export async function openAntigravityAppTools(input: {
  sessionKey: string;
  options: AgentSessionOptions;
  approval: ProviderApprovalSessionHandle;
  signal: AbortSignal;
  planMode: boolean;
  stopTurn: () => void;
  onAwaitingUser: () => void;
  ownsSessionResources: () => boolean;
  /** The session passed the code graph exposure gate (worktree chats only). */
  codeGraphToolsAdvertised: boolean;
  /** The chat allows deferred Search/Load; a Load restarts the turn. */
  deferredToolsAllowed: boolean;
  /** Feed tools the session opened once; null when its gate refused them. */
  ledgerTools: LedgerChatToolsSession | null;
  delegation?: {
    session: ProviderManagedDelegationSession;
    turnId: string;
    currentTurn: () => string | undefined;
  };
}): Promise<AntigravityAppTools> {
  const { options } = input;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([input.signal, lifetime.signal]);
  signal.throwIfAborted();
  const host = antigravityHostPort();
  const proxy = host.mcp.getMcpHttpProxyService();
  const names = antigravityAppToolServerNames();
  const toolSurface = host.workspace.isCoworkWorkspace(options.projectId)
    ? 'antigravity-acp-standalone'
    : 'antigravity-acp';
  const token = randomBytes(32).toString('base64url');
  let closed = false;
  const available = (): boolean =>
    !closed && !signal.aborted && input.ownsSessionResources();
  const close = (): void => {
    if (closed) return;
    closed = true;
    lifetime.abort();
    signal.removeEventListener('abort', close);
    if (input.ownsSessionResources())
      proxy.unregisterCanopyWorktreeSessionRoute(input.sessionKey);
  };
  const worktree = toolSurface === 'antigravity-acp';
  const delegation = worktree ? input.delegation : undefined;
  // Cowork routes never list Feed or graph tools; the allowlist refuses them.
  const codeGraph = worktree && input.codeGraphToolsAdvertised;
  const ledgerTools = worktree ? input.ledgerTools : null;
  const authorize = async (
    tool: string,
    args: unknown,
    callId: string,
    server: string = names.main,
  ): Promise<boolean> => {
    if (!available()) return false;
    if (
      !(await host.connection.isAntigravityConnectionEnabled()) ||
      !available()
    )
      return false;
    const outcome = await host.mcp.authorizeCursorMcpTool(
      { server, tool, args },
      {
        approval: input.approval,
        cwd: options.cwd,
        toolCallId: callId,
        planMode: input.planMode,
        toolSurface,
        providerLabel: 'Antigravity',
        managedToolNames: delegation?.session.tools.map((entry) => entry.name),
        signal,
      },
    );
    if (outcome.stopTurn) input.stopTurn();
    if (!available() || outcome.decision !== 'allow' || outcome.stopTurn)
      return false;
    return (
      (await host.connection.isAntigravityConnectionEnabled()) && available()
    );
  };
  try {
    await proxy.registerCanopyWorktreeSessionRoute({
      sessionKey: input.sessionKey,
      projectId: options.projectId,
      worktreeId: options.worktreeId,
      chatId: options.chatId,
      // A chat tab's own turns: the Bot mode gate reads them (CAN-10162 C4).
      chatTurn: true,
      // CAN-8019: the automation turn's republish context.
      ...artifactRepublishRuntimeFields(options),
      interfaceTools: options.interfaceTools ?? [],
      cwd: options.cwd,
      repoId: options.selectedRepoId,
      sdkSessionId: options.sdkSessionId ?? input.sessionKey,
      providerType: 'antigravity',
      model: options.model,
      authToken: token,
      createdAt: Date.now(),
      hookHandler: () => undefined,
      turnSignal: signal,
      toolSurface,
      codeGraphToolsAdvertised: codeGraph,
      deferredToolsAllowed: input.deferredToolsAllowed,
      ...(ledgerTools ? { ledgerTools } : {}),
      autoArchiveAvailable: true,
      ...(delegation
        ? {
            managedDelegation: {
              tools: delegation.session.mcpTools,
              invoke: async (
                name,
                args,
                transport,
              ): Promise<{ text: string; isError: boolean }> => {
                const current = (): boolean =>
                  available() && delegation.currentTurn() === delegation.turnId;
                if (
                  !transport?.requestId ||
                  !current() ||
                  !(await authorize(name, args, transport.requestId)) ||
                  !current()
                )
                  return {
                    text: 'The owning Google turn is unavailable or the call was denied.',
                    isError: true,
                  };
                const result = await delegation.session.parent.invokeCursor(
                  name,
                  args,
                  {
                    callId: transport.requestId,
                    turnId: delegation.turnId,
                  },
                );
                return { text: JSON.stringify(result), isError: !result.ok };
              },
            },
          }
        : {}),
      onAwaitingUser: input.onAwaitingUser,
      authorizeToolCall: (key, args, call): Promise<boolean> => {
        const tool = Object.values(CANOPY_INJECTED_TOOL_REGISTRY).find(
          (entry) => entry.canonicalKey === key,
        );
        return tool
          ? authorize(
              tool.displayName,
              args,
              call?.requestId ?? randomUUID(),
              key === 'ask_user_question' ? names.ui : names.main,
            )
          : Promise.resolve(false);
      },
    });
    signal.addEventListener('abort', close, { once: true });
    signal.throwIfAborted();
    return {
      servers: [
        {
          type: 'http',
          name: names.main,
          url: proxy.getCanopyWorktreeMcpUrl(input.sessionKey),
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        },
        {
          type: 'http',
          name: names.ui,
          url: proxy.getCanopyWorktreeUiMcpUrl(input.sessionKey),
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        },
      ],
      grants: {
        toolSurface,
        appTools: CANOPY_INJECTED_TOOL_SURFACE_ALLOWLISTS[toolSurface].filter(
          (key) =>
            (codeGraph || !isCodeGraphInjectedToolKey(key)) &&
            (ledgerTools !== null || !isLedgerInjectedToolKey(key)) &&
            (input.deferredToolsAllowed ||
              (key !== 'search_deferred_tools' &&
                key !== 'load_deferred_tools')),
        ),
        codeGraph,
        feed: ledgerTools !== null,
        deferredTools: input.deferredToolsAllowed,
        delegation: delegation !== undefined,
      },
      instructions: [
        `Use the supplied ${names.main} MCP tools for app operations. SearchActions describes supported actions before DispatchAction. Use ${names.ui} AskUserQuestion when you need a user decision. Tool descriptions define the available scope and required arguments.`,
        ...(codeGraph
          ? host.tools.buildCodeGraphToolPromptLines('antigravity')
          : []),
        ledgerTools?.systemPrompt(),
        ledgerTools && input.planMode
          ? host.tools.buildLedgerPlanModeInstruction('antigravity')
          : undefined,
        input.deferredToolsAllowed
          ? host.tools.buildDeferredToolsGuidance('antigravity')
          : undefined,
        delegation
          ? 'Use the supplied managed delegation tools to run tasks on models reported by ListDelegates. Antigravity child models are not available yet. Parent-selected skills, plugins, commands and MCP servers are not automatically inherited by children. Explicit child Agent selections use their own resolver and permissions.'
          : 'Agent delegation is not enabled for this chat.',
      ]
        .filter(Boolean)
        .join('\n'),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
