import { isCopilotModel } from '@canopy/execution-engine/lib/copilot-models';
import { isCursorModel } from '@canopy/execution-engine/lib/cursor-models';
import { isOpenCodeModel } from '@canopy/execution-engine/lib/opencode-models';
import { isAntigravityModel } from '@canopy/protocol/models';
import {
  SENT_BY_APP_FIELDS,
  TOOLS_ON_GAPS,
  toolsOnTurnReason,
  type ToolsOnGaps,
  type ToolsOnMainReason,
  type ToolsOnTurn,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import type {
  ChatSendMessageRequest,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import {
  hasLostGatewayRoute,
  isRemovedGatewayOnlyModel,
  needsGatewayRoute,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import {
  isAgentModel,
  isOllamaModel,
} from '@canopy/execution-engine/model-catalog';
import { parseAgentRouteModelId } from '@canopy/execution-engine/types/agent-models';
import {
  COWORK_HOME_WORKTREE_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import { isCoworkWorkspace } from '../lib/workspace-registry';

export const PICKED_ROUTE: unique symbol = Symbol.for(
  'canopy.pickedChatSendRoute',
);
export type PickedRoute = 'main' | 'daemon';

export const SENT_BY_DEVICE: unique symbol = Symbol.for('canopy.sentByDevice');

export const SENT_UNATTENDED: unique symbol = Symbol.for(
  'canopy.sentUnattended',
);

export interface UnattendedSendFacts {
  readonly pluginSelections?: ChatTabPluginSelections;
  readonly packageOverlay?: unknown;
  readonly sharedConnectionWrites?: Readonly<Record<string, string[]>>;
  readonly wholeChat?: true;
  readonly provenSchedule?: true;
  readonly leavesOutServers?: true;
  readonly starterUnread?: true;
  readonly resumes?: true;
}

export interface SendSender {
  readonly sentBy:
    | 'person'
    | 'other_device'
    | 'resume'
    | 'wake_up'
    | 'agent'
    | 'hook'
    | 'automation'
    | 'app';
  readonly resumes?: string;
}

export const SENT_AS: unique symbol = Symbol.for('canopy.sentAs');

export const STATES_PAYER: unique symbol = Symbol.for('canopy.statesPayer');

export const GIVEN_NO_SECRETS: unique symbol = Symbol.for(
  'canopy.givenNoSecrets',
);

export const OFFERED_SEED: unique symbol = Symbol.for('canopy.offeredSeed');

export interface OfferedSeed {
  readonly [OFFERED_SEED]?: string;
}

export const STALE_HARNESS: unique symbol = Symbol.for('canopy.staleHarness');

export const DEFAULT_MOVED = Symbol('default-moved');

export const MAY_MISS_PICKS: unique symbol = Symbol.for('canopy.mayMissPicks');

export interface OfferedMove {
  readonly [STALE_HARNESS]?: string;
}

export function withoutStaleHarness<
  Stored extends {
    readonly providerType?: string;
    readonly executionHarness?: string;
    readonly model?: string;
  },
>(
  stored: Stored,
  send: OfferedMove & { readonly providerType?: string },
): Stored {
  const stale = send[STALE_HARNESS];
  if (
    stale === undefined ||
    stored.executionHarness !== stale ||
    stored.model !== undefined ||
    stored.providerType === stale ||
    (send.providerType !== undefined &&
      stored.providerType !== send.providerType)
  )
    return stored;
  return { ...stored, executionHarness: undefined };
}

export interface ChatSendRouteFacts {
  readonly deferredToolsAllowed?: boolean | null;
  readonly model?: string | null;
  readonly planMode?: boolean | null;
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly [PICKED_ROUTE]?: PickedRoute;
  readonly [SENT_BY_DEVICE]?: true;
  readonly [SENT_AS]?: SendSender;
  readonly [SENT_UNATTENDED]?: UnattendedSendFacts;
  readonly [STATES_PAYER]?: true;
  readonly [GIVEN_NO_SECRETS]?: true;
  readonly [MAY_MISS_PICKS]?: true;
  readonly [DEFAULT_MOVED]?: true;
}

export const runsLocalModel = (model: string | null | undefined): boolean =>
  isOllamaModel(model) && !needsGatewayRoute(model);

export function isMainOnlyChatModel(model: string): boolean {
  const moved = parseAgentRouteModelId(model);
  return moved
    ? hasLostGatewayRoute(moved.baseModel)
    : !isAgentModel(model) && hasLostGatewayRoute(model);
}

export function coreDaemonMayRunModel(
  model: string,
  statesPayer: boolean,
): boolean {
  const mayBeListedByThen = statesPayer && !isRemovedGatewayOnlyModel(model);
  return mayBeListedByThen || !isMainOnlyChatModel(model);
}

export function matchesTurnModel(
  agent: string | undefined,
  model: string,
): boolean {
  if (agent === 'cursor') return isCursorModel(model);
  if (agent === 'copilot') return isCopilotModel(model);
  if (agent === 'opencode') return isOpenCodeModel(model);
  if (agent === 'antigravity') return isAntigravityModel(model);
  return true;
}

export function isModelOfAnotherAgent(
  agent: string | undefined,
  model: string | null | undefined,
): boolean {
  if (!model || isAgentModel(model) || parseAgentRouteModelId(model))
    return false;
  if (agent === 'copilot') return !isCopilotModel(model);
  return (
    !matchesTurnModel(agent, model) &&
    !(
      agent === 'opencode' &&
      (needsGatewayRoute(model) || resolveGatewayModelEntry(model))
    )
  );
}

export function hasOwnDispatcher({
  projectId,
  worktreeId,
}: Pick<ChatSendRouteFacts, 'projectId' | 'worktreeId'>): boolean {
  return (
    (projectId !== undefined && isBotProjectId(projectId)) ||
    projectId === PIPELINE_EDITOR_PROJECT_ID ||
    worktreeId === PIPELINE_EDITOR_WORKTREE_ID
  );
}

export function isMainOnlyChat({
  projectId,
  worktreeId,
  [PICKED_ROUTE]: picked,
}: Pick<
  ChatSendRouteFacts,
  'projectId' | 'worktreeId' | typeof PICKED_ROUTE
>): boolean {
  return (
    worktreeId === COWORK_HOME_WORKTREE_ID ||
    (projectId !== undefined &&
      picked !== 'daemon' &&
      isCoworkWorkspace(projectId))
  );
}

const NOT_TYPED =
  SENT_BY_APP_FIELDS satisfies readonly (keyof ChatSendMessageRequest)[];

export type ChatSenderFacts = Partial<
  Pick<
    ChatSendMessageRequest,
    (typeof NOT_TYPED)[number] | 'initiationSource' | 'hiddenContext'
  >
>;

export function isPersonsMessage(send: ChatSenderFacts): boolean {
  return (
    (send.initiationSource ?? 'user') === 'user' &&
    send.hiddenContext?.kind !== 'canopy-watcher-event' &&
    NOT_TYPED.every((field) => send[field] === undefined)
  );
}

export function senderOf(
  send: ChatSenderFacts &
    Pick<
      ChatSendRouteFacts,
      typeof SENT_BY_DEVICE | typeof SENT_UNATTENDED | typeof SENT_AS
    > & { readonly remoteInput?: boolean },
): SendSender {
  const known = send[SENT_AS];
  if (known) return known;
  if (send.autoResume || send.resumesInterruptedTurn) {
    const resumes = send.autoResume?.resumesUserMessageId;
    return { sentBy: 'resume', ...(resumes && { resumes }) };
  }
  if (
    send.watcherFired ||
    send.watcherDeliveryId ||
    send.hiddenContext?.kind === 'canopy-watcher-event'
  )
    return { sentBy: 'wake_up' };
  if (send.agentSent || send.managedDelegationDeliveryId)
    return { sentBy: 'agent' };
  if (send.initiationSource === 'hook') return { sentBy: 'hook' };
  if (send[SENT_UNATTENDED] || send.initiationSource === 'automation')
    return { sentBy: 'automation' };
  if (!isPersonsMessage(send)) return { sentBy: 'app' };
  return {
    sentBy:
      send.remoteInput === true || send[SENT_BY_DEVICE] === true
        ? 'other_device'
        : 'person',
  };
}

export function isBotHandOff(send: ChatSenderFacts): boolean {
  return (
    send.initiationSource === 'app_advisor' &&
    isPersonsMessage({ ...send, initiationSource: 'user' })
  );
}

export type ToolsOnChat = Pick<
  ToolsOnTurn,
  'agent' | 'planMode' | 'owesHistory' | 'unread'
>;

export type ToolsOnSend = ChatSendRouteFacts &
  ChatSenderFacts & {
    readonly remoteInput?: boolean;
    readonly interfaceMode?: string;
    readonly thinkingLevel?: string;
  };

export function toolsOnMainReason(
  send: ToolsOnSend,
  chat: ToolsOnChat,
  gaps: Readonly<Record<string, ToolsOnGaps>> = TOOLS_ON_GAPS,
): ToolsOnMainReason | undefined {
  if (hasOwnDispatcher(send) || isMainOnlyChat(send)) return 'other_chat_kind';
  const coworkAgent =
    isAgentModel(send.model) &&
    send.projectId &&
    isCoworkWorkspace(send.projectId);
  return toolsOnTurnReason(
    {
      ...chat,
      personsMessage: isPersonsMessage(send),
      pairedDevice: send.remoteInput === true || send[SENT_BY_DEVICE] === true,
      modelOnlyInApp: Boolean(
        send.model &&
        (!coreDaemonMayRunModel(send.model, send[STATES_PAYER] === true) ||
          (!coworkAgent && !matchesTurnModel(chat.agent, send.model))),
      ),
      modelOfAnotherAgent: isModelOfAnotherAgent(chat.agent, send.model),
      thinkingLevel: send.thinkingLevel,
    },
    gaps,
  );
}

export function modelPicksRoute(send: ChatSendRouteFacts): boolean {
  return send.deferredToolsAllowed === false && !hasOwnDispatcher(send);
}

export function staysInMain(send: ChatSendRouteFacts): boolean {
  return (
    modelPicksRoute(send) &&
    (send[PICKED_ROUTE] === undefined
      ? isMainOnlyChat(send)
      : send[PICKED_ROUTE] === 'main')
  );
}
