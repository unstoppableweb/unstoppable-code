import { sentByPerson } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CoreChatTurnLaunchIntentSchema,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';
import type { DaemonCodexOpenedThread } from './agent-host-in-process';
import {
  readDaemonChatCodexLeftWork,
  type DaemonChatCodexLeftWork,
} from './chat-codex-background-work';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import { normalizePluginSelections } from './chat-repository-port';
import {
  codexOpeningDigest,
  type DaemonCodexOpeningReader,
} from './chat-codex-opening';
import { isAgentModelId } from './chat-turn-agents';
import {
  daemonWantedSettings,
  withPackagePick,
  type DaemonSessionReuseChat,
} from './chat-turn-session-reuse';
import {
  heldSessionRules,
  intentOfResume,
  interruptedByResume,
  strictestHeldRules,
  type HeldByResume,
} from './chat-turn-held-approval';
import { startedOnlyByOthers } from './chat-turn-starter';

type ChatTab = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number];

export function codexTurnSettings(
  intent: unknown,
  tab: ChatTab,
): string | null {
  const read = CoreChatTurnLaunchIntentSchema.safeParse(intent).data;
  if (!read) return null;
  const { route, model, thinkingLevel, ...wanted } = daemonWantedSettings(
    read,
    tab,
    { account: undefined, noFallback: false },
  );
  const paysAsUsual =
    route === 'native_subscription' ||
    (route === undefined && tab.aiCreditsRouting === undefined);
  if (!paysAsUsual || (model !== null && isAgentModelId(model))) return null;
  return JSON.stringify([
    model,
    thinkingLevel !== null,
    read.model.speed ?? 'standard',
    read.model.contextWindow,
    wanted.cwdRootId,
    wanted.fullAccess,
    wanted.planMode,
    wanted.proposalRequired,
    wanted.deferredToolsAllowed,
    wanted.pluginIds,
    wanted.workContext,
    wanted.startFresh,
  ]);
}

export function codexWorkSettings(
  intent: unknown,
  tab: ChatTab,
  opening: string | undefined,
): string | null {
  const settings = codexTurnSettings(intent, tab);
  return settings === null || opening === undefined
    ? null
    : JSON.stringify([settings, opening]);
}

function asLaunched(
  tab: ChatTab,
  {
    automationGrants,
    agentSessionRules = [],
  }: Pick<
    ChatTurnLaunchAttemptRecord,
    'automationGrants' | 'agentSessionRules'
  >,
): ChatTab {
  const { pluginSelections, packageOverlay } = automationGrants ?? {};
  return withPackagePick(
    {
      ...tab,
      sessionApprovalRules: [
        ...(tab.sessionApprovalRules ?? []),
        ...agentSessionRules,
      ],
      ...(pluginSelections !== undefined && {
        pluginSelections: normalizePluginSelections(pluginSelections),
      }),
    },
    packageOverlay,
  );
}

export function createDaemonCodexLeftWorkReader(
  getRepository: () =>
    | (Pick<ChatStateV2Repository, 'getState'> &
        Partial<Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>>)
    | undefined,
): (
  params: WorkerAgentTurnRunParams,
  opened: DaemonCodexOpenedThread,
) => Promise<DaemonChatCodexLeftWork> {
  return async ({ scope: turnScope, turnId: messageId, launch }, opened) => {
    const { workspaceId, worktreeId, chatId } = turnScope;
    const scope = { projectId: workspaceId, worktreeId };
    return runWorkflowScopeHostWork([scope], async () => {
      const repository = getRepository();
      const state = await repository?.getState(scope, { chatIds: [chatId] });
      const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab || tab.kind === 'file')
        return { byPerson: true, settings: null };
      const launches = new ChatTurnLaunchAttemptsView(
        await repository?.getTurnLaunchAttempts?.(scope),
        0,
      );
      return {
        byPerson: !startedOnlyByOthers(tab, messageId, launches),
        settings: codexWorkSettings(
          launches.forMessage(chatId, messageId)?.intent,
          {
            ...tab,
            deferredToolsAllowed:
              launch?.capabilities.deferredToolsAllowed === true,
          },
          launch && codexOpeningDigest(launch, opened),
        ),
      };
    });
  };
}

interface CodexMessageAsLaunched {
  readonly intent: unknown;
  readonly opening: string | undefined;
}

export async function directCodexMessage(
  message: {
    readonly intent: CoreChatTurnLaunchIntent;
    readonly tab: ChatTab;
    readonly automatic: boolean;
    readonly request: Readonly<Record<string, unknown>>;
    readonly resumed: readonly string[];
    readonly launches: ChatTurnLaunchAttemptsView;
  },
  readOpening: (
    tab: ChatTab,
    intent: unknown,
  ) => Promise<string | undefined> | undefined,
): Promise<CodexMessageAsLaunched | undefined> {
  const { tab, automatic, launches } = message;
  const interrupted = interruptedByResume(
    {
      chatId: tab.id,
      ...(automatic && { automatic }),
      intent: message.intent,
    },
    message.request,
    launches,
  );
  if (interrupted === 'unreadable') return undefined;
  const intent = intentOfResume(message.intent, {
    ...(interrupted && { interrupted }),
  });
  const agentSessionRules = strictestHeldRules(
    message.resumed.map((id) => heldSessionRules(tab, id, launches)),
  );
  return {
    intent,
    opening: await readOpening(
      asLaunched(tab, { ...(agentSessionRules && { agentSessionRules }) }),
      intent,
    ),
  };
}

export const hasPersonsCodexWork = (chat: DaemonSessionReuseChat): boolean =>
  readDaemonChatCodexLeftWork(chat)?.byPerson === true;

export function wouldEndPersonsCodexWork(
  chat: DaemonSessionReuseChat,
  message: {
    readonly intent: unknown;
    readonly tab: ChatTab;
    readonly request: Readonly<Record<string, unknown>>;
    readonly automatic: boolean;
    readonly launches: ChatTurnLaunchAttemptsView | undefined;
    readonly opening: string | undefined;
  },
): boolean {
  const left = readDaemonChatCodexLeftWork(chat);
  if (!left?.byPerson) return false;
  const { request, tab, launches } = message;
  const resumed = readAutoResumeMetadata(
    request.autoResume,
  )?.resumesUserMessageId;
  const fromPerson =
    resumed !== undefined && launches
      ? !startedOnlyByOthers(tab, resumed, launches)
      : !message.automatic && sentByPerson(request);
  return (
    !fromPerson &&
    (isBotProjectId(chat.projectId) ||
      left.settings === null ||
      left.settings !== codexWorkSettings(message.intent, tab, message.opening))
  );
}

export async function queuedRowEndsPersonsCodexWork(
  chat: DaemonSessionReuseChat,
  tab: ChatTab,
  request: object,
  record: ChatTurnLaunchAttemptRecord,
  launches: ChatTurnLaunchAttemptsView | undefined,
  readOpening: DaemonCodexOpeningReader | undefined,
  readHeld?: () => Promise<HeldByResume | undefined>,
): Promise<boolean> {
  const message = {
    intent: record.intent,
    tab,
    request: { ...request },
    automatic: record.automatic === true,
    launches,
  };
  if (!wouldEndPersonsCodexWork(chat, { ...message, opening: undefined }))
    return false;
  const sent = CoreChatTurnLaunchIntentSchema.safeParse(record.intent).data;
  const held = readHeld ? await readHeld().catch(() => undefined) : {};
  if (!sent || !held) return true;
  const intent = intentOfResume(sent, held);
  const launched = asLaunched(tab, {
    ...record,
    ...(held.rules && { agentSessionRules: held.rules }),
  });
  return wouldEndPersonsCodexWork(chat, {
    ...message,
    intent,
    tab: launched,
    opening: await readOpening?.(chat, launched, intent),
  });
}
