import { randomUUID } from 'node:crypto';
import type { CoreAgentDeferredToolsModuleOptions } from '@canopy/core-runtime/node/agent/deferred-tools/module';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { withSelectionRefOwner } from '@canopy/protocol/plugins';
import { installedItemKey } from '@canopy/protocol/installed-items';
import type { SkippedPick } from '@canopy/protocol/skipped-picks';
import { buildNativeHistoryReplayPrompt } from '@canopy/core-runtime/node/agent/native-history-replay';
import { keepsNoProviderSession } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE,
  mergeChatPluginSelections,
} from './chat-repository-port';
import {
  DaemonAgentTurnRefusedError,
  type TurnContinuation,
  type TurnContinuations,
} from './agent-host-in-process';
import type {
  DeferredToolsPlainMcpServerRef,
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import {
  AgentTurnUnpreparedError,
  type DaemonTurnCapabilities,
  type DaemonTurnPicks,
} from './agent-turn-capabilities';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';

export const DAEMON_CODEX_OUTSIDE_EVENT_HELD =
  "The Bots that started this work couldn't be read, so this model can't run it. Nothing ran. To continue, choose a Claude model, or set this chat to Full access.";
export const DAEMON_BOT_LEFT_AUTOPILOT =
  "Couldn't confirm that this Bot is still on Autopilot, so its turn stopped. With this model a Bot runs only on Autopilot. To continue, choose a Claude model, or open this Bot's settings and check that Bot mode is Autopilot, then send “Continue”.";

export const DAEMON_BOT_LOAD_UNCONFIRMED =
  "Couldn't confirm who started this Bot's work or read the Bot's settings, so its turn stopped and no tools were turned on. Send “Continue” to try again.";

export const DAEMON_TOOLS_NOT_TURNED_ON =
  "The requested tools couldn't be turned on, so the turn stopped. Nothing was changed. Send “Continue” to go on.";

export const MCP_SERVERS_UNCHECKED =
  "The MCP servers couldn't be checked. Try again in a new message.";

const REASONS_TOLD = 5;

export const toolsNotTurnedOnPrompt = (reasons: readonly string[]): string =>
  `The requested tools couldn't be turned on, and this chat's tools are unchanged. ${reasons.slice(0, REASONS_TOLD).join(' ')} Continue the current task without them, and tell the person why if they need them.`;

export const mcpServerKey = ({
  serverId,
  configId,
}: {
  readonly serverId: string;
  readonly configId: string;
}): string => installedItemKey({ kind: 'mcp-config', serverId, configId });

export function assertServersNotSkipped(
  added: readonly Parameters<typeof mcpServerKey>[0][],
  skipped: readonly SkippedPick[],
): void {
  const keys = new Set(added.map(mcpServerKey));
  const unusable = skipped.filter(({ key }) => keys.has(key));
  if (unusable.length > 0)
    throw new AgentTurnUnpreparedError(unusable.map(({ reason }) => reason));
}

export function withLostTools(
  prompt: string,
  before: readonly SkippedPick[],
  after: readonly SkippedPick[],
): string {
  const known = new Set(before.map(({ key }) => key));
  const lost = after.filter(({ key }) => !known.has(key));
  if (lost.length === 0) return prompt;
  const reasons = lost.slice(0, REASONS_TOLD).map(({ reason }) => reason);
  return `${prompt}
<system_instruction>This chat can no longer use some tools it had. ${reasons.join(' ')} Continue without them, and tell the person which ones and why.</system_instruction>`;
}

const REPLAY_MAX_BYTES = 900_000;
const FRAMES_SAVED_MS = 10_000;
const NO_PICKS: DaemonTurnPicks = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

const keyOf = ({
  workspaceId,
  worktreeId,
  chatId,
}: WorkerAgentTurnScope): string =>
  JSON.stringify([workspaceId, worktreeId, chatId]);

export interface DaemonTurnToolReloads extends TurnContinuations {
  readonly ownReload: NonNullable<
    CoreAgentDeferredToolsModuleOptions['ownReload']
  >;
  delivered(requestId: string): boolean;
  resultTaken(scope: WorkerAgentTurnScope, toolUseId: string): boolean;
}

const ASKS_BEFORE_EACH_TOOL: ReadonlySet<string> = new Set([
  'claude',
  'copilot',
  'opencode',
]);

export function createDaemonTurnToolReloads(options: {
  readonly repository: () =>
    | Pick<ChatStateV2Repository, 'getState' | 'transactWith'>
    | undefined;
  readonly capabilities: () =>
    | (Pick<DaemonTurnCapabilities, 'prepare' | 'runsMcpServers'> &
        Partial<Pick<DaemonTurnCapabilities, 'skipped'>>)
    | undefined;
  readonly framesSaved: (limit: Promise<unknown>) => Promise<boolean>;
  readonly serverRefusals?: (
    refs: readonly DeferredToolsPlainMcpServerRef[],
    signal: AbortSignal,
  ) => Promise<readonly string[]>;
  readonly botGoesOn?: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly botLoadsTools?: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
}): DaemonTurnToolReloads {
  const running = new Map<
    string,
    {
      readonly params: WorkerAgentTurnRunParams;
      readonly asked: (continuation: TurnContinuation) => void;
      pending: boolean;
      delivery?: {
        readonly requestId: string;
        readonly toolUseId: string;
        readonly done: () => void;
      };
    }
  >();
  const open = (): Pick<ChatStateV2Repository, 'getState' | 'transactWith'> => {
    const repository = options.repository();
    if (!repository) throw new Error('The chat host is not composed.');
    return repository;
  };
  const inChat = <T>(
    { workspaceId: projectId, worktreeId }: WorkerAgentTurnScope,
    run: (scope: {
      readonly projectId: string;
      readonly worktreeId: string;
    }) => T,
  ): T => {
    const scope = { projectId, worktreeId };
    return runWorkflowScopeHostWork([scope], () => run(scope));
  };
  const storedPicks = async (
    scope: WorkerAgentTurnScope,
  ): Promise<DaemonTurnPicks | undefined> => {
    const state = await inChat(scope, (chat) =>
      open().getState(chat, { chatIds: [scope.chatId] }),
    );
    const tab = state.tabsFile.tabs.find(({ id }) => id === scope.chatId);
    if (!tab) throw new Error('The chat was not found.');
    return tab.pluginSelections;
  };
  const confirmBotTurn = async ({
    scope,
    turnId,
    providerId,
  }: WorkerAgentTurnRunParams): Promise<void> => {
    if (!isBotProjectId(scope.workspaceId)) return;
    if (!ASKS_BEFORE_EACH_TOOL.has(providerId)) {
      if ((await options.botGoesOn?.(scope, turnId)) !== true)
        throw new DaemonAgentTurnRefusedError(DAEMON_BOT_LEFT_AUTOPILOT);
    } else if ((await options.botLoadsTools?.(scope, turnId)) !== true)
      throw new DaemonAgentTurnRefusedError(DAEMON_BOT_LOAD_UNCONFIRMED);
  };
  const assertServersUsable = async (
    refs: readonly DeferredToolsPlainMcpServerRef[],
    signal: AbortSignal,
  ): Promise<void> => {
    if (refs.length === 0 || !options.serverRefusals) return;
    const reasons = await options
      .serverRefusals(refs, signal)
      .catch((error: unknown) => {
        throw new AgentTurnUnpreparedError([MCP_SERVERS_UNCHECKED], error);
      });
    if (reasons.length > 0) throw new AgentTurnUnpreparedError(reasons);
  };
  const promptOf = async (
    { scope, turnId }: WorkerAgentTurnRunParams,
    sessionId: string | null,
    next: string,
  ): Promise<string[]> => {
    if (sessionId !== null) return [next];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FRAMES_SAVED_MS);
    });
    const saved = await options
      .framesSaved(limit)
      .finally(() => clearTimeout(timer));
    if (!saved) throw new Error('The turn so far was not saved in time.');
    const state = await inChat(scope, (chat) =>
      open().getState(chat, { chatIds: [scope.chatId], fullTranscript: true }),
    );
    const replay = buildNativeHistoryReplayPrompt(
      state.tabsFile.tabs.find(({ id }) => id === scope.chatId)?.messages ?? [],
      turnId,
      { throughTurn: true, maxBytes: REPLAY_MAX_BYTES },
    );
    return [...(replay ? [replay] : []), next];
  };
  return {
    watch: (params, asked) => {
      const key = keyOf(params.scope);
      const entry: NonNullable<ReturnType<typeof running.get>> = {
        params,
        asked,
        pending: false,
      };
      running.set(key, entry);
      return (): void => {
        if (running.get(key) === entry) running.delete(key);
      };
    },
    delivered: (requestId) => {
      const delivery = [...running.values()].find(
        (entry) => entry.delivery?.requestId === requestId,
      )?.delivery;
      delivery?.done();
      return delivery !== undefined;
    },
    resultTaken: (scope, toolUseId) => {
      const delivery = running.get(keyOf(scope))?.delivery;
      if (delivery?.toolUseId !== toolUseId) return false;
      delivery.done();
      return true;
    },
    ownReload: ({ recipient, toolCallId, additions, chosen }) => {
      const scope: WorkerAgentTurnScope = {
        workspaceId: recipient.workspaceId,
        worktreeId: recipient.worktreeId,
        chatId: recipient.chatId,
      };
      const entry = running.get(keyOf(scope));
      if (!entry) return undefined;
      if (entry.pending)
        return Promise.resolve({
          accepted: false,
          reason: 'reload_in_progress',
        });
      if (
        additions.mcpServerRefs.length > 0 &&
        options.capabilities()?.runsMcpServers?.(entry.params) !== true
      )
        return Promise.resolve({ accepted: false, reason: 'unavailable' });
      entry.pending = true;
      const requestId = randomUUID();
      entry.asked({
        toolUseId: toolCallId,
        onDelivered: (done) => {
          entry.delivery = { requestId, toolUseId: toolCallId, done };
        },
        prepare: async (params, sessionId, signal) => {
          const { launch } = params;
          const capabilities = options.capabilities();
          if (!launch || !capabilities)
            throw new Error('The turn cannot go on here.');
          const confirmBot = (): Promise<void> => confirmBotTurn(params);
          const defaults: DaemonTurnPicks = chosen
            ? {
                ...chosen,
                mcpServerRefs: (chosen.mcpServerRefs ?? []).map(
                  ({ owner, ...ref }) =>
                    withSelectionRefOwner(
                      ref,
                      owner?.type === 'organization' ? owner : undefined,
                    ),
                ),
              }
            : NO_PICKS;
          const picksOver = (
            stored: DaemonTurnPicks | undefined,
          ): DaemonTurnPicks =>
            mergeChatPluginSelections(stored ?? defaults, {
              collectionIds: [],
              skillRefs: [...additions.skillRefs],
              pluginRefs: [...additions.pluginRefs],
              mcpServerRefs: [...additions.mcpServerRefs],
            });
          await confirmBot();
          const picks = picksOver(await storedPicks(scope));
          const skipped = (): readonly SkippedPick[] =>
            capabilities.skipped?.(params.turnRunId) ?? [];
          const skippedBefore = skipped();
          let refused: readonly string[] | undefined;
          try {
            await assertServersUsable(additions.mcpServerRefs, signal);
            await inChat(scope, () =>
              capabilities.prepare(params, signal, picks),
            );
            assertServersNotSkipped(additions.mcpServerRefs, skipped());
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof AgentTurnUnpreparedError))
              throw new DaemonAgentTurnRefusedError(DAEMON_TOOLS_NOT_TURNED_ON);
            refused = error.reasons;
            await inChat(scope, () => capabilities.prepare(params, signal));
          }
          signal.throwIfAborted();
          await confirmBot();
          signal.throwIfAborted();
          if (!refused)
            await inChat(scope, (chat) =>
              open().transactWith(
                chat,
                (current) => {
                  const tab = current.tabsFile.tabs.find(
                    ({ id }) => id === scope.chatId,
                  );
                  if (!tab) throw new Error('The chat was not found.');
                  return [
                    {
                      type: 'tab.metadata_patched',
                      tabId: scope.chatId,
                      patch: {
                        pluginSelections: picksOver(tab.pluginSelections),
                      },
                    },
                  ];
                },
                { source: 'automation', chatIds: [scope.chatId] },
              ),
            );
          const resumed = keepsNoProviderSession(scope) ? null : sessionId;
          const prompt = await promptOf(
            params,
            resumed,
            withLostTools(
              refused
                ? toolsNotTurnedOnPrompt(refused)
                : DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE,
              skippedBefore,
              skipped(),
            ),
          );
          signal.throwIfAborted();
          return {
            ...params,
            launch: {
              ...launch,
              session: {
                providerSessionId: resumed,
                reconstructionSeedId: null,
                fork: null,
              },
              prompt: {
                ...launch.prompt,
                blocks: prompt.map((text) => ({ type: 'text' as const, text })),
              },
            },
          };
        },
      });
      return Promise.resolve({ accepted: true, requestId });
    },
  };
}
