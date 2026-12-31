import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { tabHoldsEgress } from '@canopy/core-runtime/node/chat/state/services/turn-bot-origins';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerAgentTurnScope,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { watcherHoldsEgress } from '@canopy/protocol/bots/bot-triggers';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { DaemonTurnStarterReader } from './agent-claude-bot-tools';
import { raiseBotOwnerRequest } from './bots-monitors-proposals';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import {
  AGENT_START_REVOKED,
  agentStartUnconfirmed,
  type DeviceBotRefusal,
} from './chat-turn-remote-pairing';
import {
  outsideAgentInputs,
  type createDaemonTurnStartedByReader,
} from './chat-turn-starter';

const ASK_LIMIT_MS = 5_000;
const ACTION = 'owner.bots.outsideAgentTurn';

const REVOKED: DeviceBotRefusal = {
  reason: 'pairing_revoked',
  shown: AGENT_START_REVOKED,
};

type Answer = Extract<
  WorkerPipelineOwnerResult,
  { readonly kind: 'bots.outsideAgentTurn' }
>;
type StartedByReader = ReturnType<typeof createDaemonTurnStartedByReader>;

export interface DaemonOutsideAgents {
  readonly startRefusal: (
    scope: WorkerAgentTurnScope,
    messageId: string,
    connectionId: string,
    resumed?: true,
  ) => Promise<DeviceBotRefusal | undefined>;
  readonly runsAsTyped: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly starter: (read: DaemonTurnStarterReader) => DaemonTurnStarterReader;
  readonly startedBy: (read: StartedByReader) => StartedByReader;
}

type Limits = 'none' | 'held';
type Tab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];
type Repository = Pick<ChatStateV2Repository, 'getState' | 'consumeTranscript'>;

const EGRESS_MEMORY_MAX = 256;

function createEgressReader(): (
  repository: Pick<Repository, 'consumeTranscript'>,
  chat: { readonly projectId: string; readonly worktreeId: string },
  tab: Tab,
) => Promise<boolean> {
  const seen = new Map<string, 'held' | { readonly clearTo: string }>();
  return async (repository, chat, tab) => {
    if (tabHoldsEgress(tab)) return true;
    const key = JSON.stringify([
      chat.projectId,
      chat.worktreeId,
      tab.id,
      tab.createdAt,
    ]);
    const known = seen.get(key);
    if (known === 'held') return true;
    if (known && tab.messages.findIndex(({ id }) => id === known.clearTo) > 0)
      return false;
    const found = await repository.consumeTranscript(
      chat,
      tab.id,
      false,
      async (messages) => {
        let last: string | undefined;
        for await (const { id, watcherFired } of messages) {
          if (watcherHoldsEgress(watcherFired)) return 'held';
          last = id;
        }
        return last === undefined ? undefined : { clearTo: last };
      },
    );
    seen.delete(key);
    if (found) seen.set(key, found);
    const [oldest] = seen.keys();
    if (seen.size > EGRESS_MEMORY_MAX && oldest !== undefined)
      seen.delete(oldest);
    return found === 'held';
  };
}

export function createDaemonOutsideAgents(ports: {
  readonly owner: () =>
    | Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>
    | undefined;
  readonly getRepository: () => Repository | undefined;
  readonly botModes: () => 'on' | 'off' | 'unknown';
  readonly delegateSent?: (scope: WorkerAgentTurnScope, id: string) => boolean;
  readonly deviceProjects?: (
    deviceId: string,
  ) => Promise<readonly string[] | undefined>;
}): DaemonOutsideAgents {
  const holdsEgress = createEgressReader();
  const ask = async (
    { workspaceId: projectId, worktreeId, chatId }: WorkerAgentTurnScope,
    messageId: string,
    connectionId: string,
    limits?: Limits,
  ): Promise<Answer | undefined> => {
    const owner = ports.owner();
    if (
      !owner?.broker.servesOwner(
        ACTION,
        WORKER_PIPELINE_OWNER_SERVED_REVISIONS[ACTION],
      )
    )
      return undefined;
    const answer = await raiseBotOwnerRequest(
      owner,
      {
        action: ACTION,
        chat: { projectId, worktreeId, chatId },
        messageId,
        connectionId,
        ...(limits && { limits }),
      },
      ASK_LIMIT_MS,
    );
    return answer.kind === 'bots.outsideAgentTurn' ? answer : undefined;
  };

  const devices = new Map<string, string>();
  const mayUseProject = async (
    { workspaceId }: WorkerAgentTurnScope,
    deviceId: string,
  ): Promise<boolean> => {
    const projects = await ports.deviceProjects?.(deviceId);
    return !projects || projects.includes(workspaceId);
  };

  const refusalNow = async (
    scope: WorkerAgentTurnScope,
    messageId: string,
    connectionId: string,
    limits?: Limits,
  ): Promise<DeviceBotRefusal | undefined> => {
    try {
      const answer = await ask(scope, messageId, connectionId, limits);
      if (answer?.access === 'removed') return REVOKED;
      if (answer?.access !== 'allowed' || answer.deviceId === undefined)
        return agentStartUnconfirmed();
      devices.set(connectionId, answer.deviceId);
      return (await mayUseProject(scope, answer.deviceId))
        ? undefined
        : REVOKED;
    } catch {
      return agentStartUnconfirmed();
    }
  };

  const startRefusal: DaemonOutsideAgents['startRefusal'] = (
    scope,
    messageId,
    connectionId,
    resumed,
  ) => refusalNow(scope, messageId, connectionId, resumed && 'held');

  const runsAsTyped: DaemonOutsideAgents['runsAsTyped'] = async (
    scope,
    messageId,
  ) => {
    const { workspaceId: projectId, worktreeId, chatId } = scope;
    if (isBotProjectId(projectId)) return false;
    const chat = { projectId, worktreeId };
    try {
      const repository = ports.getRepository();
      if (!repository) return false;
      const state = await runWorkflowScopeHostWork([chat], () =>
        repository.getState(chat, { chatIds: [chatId] }),
      );
      const tab = state.tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab) return false;
      const inputs = outsideAgentInputs(
        tab,
        messageId,
        (id) => ports.delegateSent?.(scope, id) === true,
      );
      if (inputs.length === 0) return false;
      const limited =
        ports.botModes() !== 'off' ||
        (await runWorkflowScopeHostWork([chat], () =>
          holdsEgress(repository, chat, tab),
        ).catch(() => true));
      const refusals = (
        limits: Limits,
      ): Promise<(DeviceBotRefusal | undefined)[]> =>
        Promise.all(
          inputs.map(({ id, connectionId }) =>
            refusalNow(scope, id, connectionId, limits),
          ),
        );
      const [only, ...more] = inputs;
      const device = devices.get(only?.connectionId ?? '');
      const vouched =
        more.length === 0 &&
        device !== undefined &&
        (await mayUseProject(scope, device).catch(() => false));
      if (limited || !vouched) {
        const refused = await refusals('held');
        if (limited || refused.some((each) => each !== undefined)) return false;
      }
      const refused = await refusals('none');
      if (refused.every((each) => each === undefined)) return true;
      await refusals('held');
      return false;
    } catch {
      return false;
    }
  };

  return {
    startRefusal,
    runsAsTyped,
    starter: (read) => async (scope, messageId) => {
      const starter = await read(scope, messageId);
      return starter === 'unknown' && (await runsAsTyped(scope, messageId))
        ? 'outside_agent'
        : starter;
    },
    startedBy: (read) => async (scope, messageId) => {
      const by = await read(scope, messageId);
      return by === 'other' && (await runsAsTyped(scope, messageId))
        ? 'outside_agent'
        : by;
    },
  };
}
