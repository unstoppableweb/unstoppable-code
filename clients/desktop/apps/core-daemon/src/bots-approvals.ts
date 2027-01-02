import { appAdvisorHomeDir } from '@canopy/core-runtime/node/app-advisor';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { ChatSecretPresenceScope } from '@canopy/core-runtime/node/agent/secrets';
import {
  hidingSettingsValues,
  type DaemonChatTurnApprovalPort,
} from './agent-claude-turn-approval-port';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import { WORKER_PIPELINE_OWNER_SERVED_REVISIONS } from '@canopy/protocol/canopy-core';
import { BOT_DAEMON_TOOL_RULES } from '@canopy/protocol/bots/daemon-bot-tools';
import type { DaemonBotToolCheck } from './agent-claude-bot-tools';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreBotsApprovalsModule,
  type BotAppToolGate,
} from '@canopy/core-runtime/node/bots/approvals-module';
import type { BotToolSources } from '@canopy/core-runtime/node/bots/tool-check';
import { syncBotDirectory } from '@canopy/core-runtime/node/bots/registry-store';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { raiseBotOwnerRequest, requestBot } from './bots-monitors-proposals';
import type { DaemonBotsCoreBundle } from './bots';

const BOT_APPROVAL_OWNER_DEADLINE_MS = 30_000;

export function createDaemonBotsApprovalsModule(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly bindBotTools?: (
    check: DaemonBotToolCheck,
    ownTools: BotAppToolGate,
    readFacts: BotToolSources['readFacts'],
  ) => void;
  readonly hiding?: (
    chat: ChatSecretPresenceScope,
    cwd: string,
  ) => DaemonSecretHiding;
  readonly settingsValues?: DaemonChatTurnApprovalPort['settingsValues'];
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  >;
}): RuntimeModule {
  const { owner, hiding } = options;
  const homeOf = (botId: BotId): string =>
    botId === APP_ADVISOR_BOT_ID
      ? appAdvisorHomeDir(options.dataRoot)
      : options.botsBundle.core.home.customBotHomeDir(botId);
  const readFacts: BotToolSources['readFacts'] = async (chat, turn) => {
    const action = 'owner.bots.toolFacts';
    if (
      !owner?.broker.servesOwner(
        action,
        WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action],
      ) ||
      !owner.broker.servesOwner(
        'owner.bots.approvalsChanged',
        WORKER_PIPELINE_OWNER_SERVED_REVISIONS['owner.bots.approvalsChanged'],
      )
    )
      throw new Error('Bot tool facts are unavailable.');
    const answer = await raiseBotOwnerRequest(
      owner,
      { action, chat, ...(turn && { turn }) },
      20_000,
    );
    if (answer.kind !== 'bots.toolFacts')
      throw new Error('Unexpected Bot tool facts.');
    return answer.facts;
  };
  const composed = createCoreBotsApprovalsModule({
    dataRoot: options.dataRoot,
    isEnabled: options.botsBundle.gate.isEnabled,
    refreshEnabled: options.botsBundle.gate.refresh,
    brand: options.brand,
    syncDirectory: (directoryPath) =>
      syncBotDirectory(directoryPath, options.os),
    appToolRules: new Map(Object.entries(BOT_DAEMON_TOOL_RULES)),
    botTools: {
      cwd: homeOf,
      approvalsChanged: (chat) => {
        void requestBot(
          options,
          { action: 'owner.bots.approvalsChanged', chat },
          10_000,
        ).catch(() => undefined);
      },
      readFacts,
      ...(hiding && {
        hideStored: async (
          chat,
          call,
          signal = new AbortController().signal,
        ): Promise<ReturnType<DaemonSecretHiding>> => {
          const botId = botIdForProjectId(chat.projectId);
          if (botId === null) return undefined;
          const hide = await hidingSettingsValues(
            options,
            chat,
            signal,
            hiding(chat, homeOf(botId)),
          );
          return hide?.(call);
        },
      }),
    },
    deliverWatcherMessage: async (message) => {
      const answer = await raiseBotOwnerRequest(
        owner,
        { action: 'owner.bots.deliverWatcherMessage', message },
        BOT_APPROVAL_OWNER_DEADLINE_MS,
      );
      if (answer.kind !== 'bots.deliverWatcherMessage') {
        throw new Error(
          'Unexpected owner response for owner.bots.deliverWatcherMessage.',
        );
      }
      return answer.outcome;
    },
  });

  options.bindBotTools?.(composed.checkTool, composed.appTools, readFacts);
  let stopped = false;
  let unsubscribe: (() => void) | null = null;
  if (owner) {
    const flush = (): void => {
      void options.botsBundle.gate
        .refresh()
        .catch(() => false)
        .then((enabled) => {
          if (!stopped && enabled) void composed.notices.flush();
        });
    };
    unsubscribe = owner.onOwnerChange((subscribed) => {
      if (subscribed && !stopped) flush();
    });
    if (owner.ownerSubscribed()) flush();
  }

  return {
    ...composed.module,
    services: [
      ...(composed.module.services ?? []),
      {
        name: 'core.bots.approvals.ownerSubscription',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
            unsubscribe?.();
            unsubscribe = null;
          },
        },
      },
    ],
  };
}
