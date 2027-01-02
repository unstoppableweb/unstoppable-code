import type { BotsClient } from '@canopy/app-core';
import {
  appAdvisorWindowCommandKeepsShownBot,
  type AppAdvisorWindowCommand,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import {
  desktopBotWorkGate,
  isDesktopBotWorkEnabled,
  whenDesktopBotWorkKnown,
} from '@/lib/bots/bot-work-enabled';
import {
  currentBotWorkRequest,
  isWaitingForBotWork,
  replaceBotWorkRequest,
} from '@/lib/bots/bot-work-request';
import { returnRefusedText } from '@/lib/chatDraftInbox';
import { useBotComposerContextStore } from '@/stores/bots/botComposerContextStore';
import { selectBotWorkDialog } from '@/stores/botWorkPanelStore';
import { admitSelectedCustomBot } from '@/stores/chat/bot-write-admission';
import { newComposerMessageId } from '@/stores/chat/ids';
import { followsLocalSend } from '@/stores/chat/local-refusal';
import { ownsLocalSend } from '@/stores/chat/local-send-owner';
import {
  controlsUnstampedHost,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import { useChatStore } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

type SelectBotCommand = Extract<
  AppAdvisorWindowCommand,
  { type: 'select_bot' }
>;

type SendBotFirstPromptCommand = Extract<
  AppAdvisorWindowCommand,
  { type: 'send_bot_first_prompt' }
>;

const isDraftNow = (command: SendBotFirstPromptCommand): boolean =>
  command.signedInAs !== undefined || !ownsLocalSend(command.promptOwner);

function keepAsDraft({ chatId, text }: SendBotFirstPromptCommand): void {
  returnRefusedText(
    chatId,
    text,
    useWorkspaceContextStore.getState().accountEpoch,
    undefined,
    undefined,
    newComposerMessageId(),
  );
}

let switchingForCommand = false;

function showBotScope(
  ...args: Parameters<
    ReturnType<typeof useStandaloneChatStore.getState>['initializeScoped']
  >
): Promise<void> {
  switchingForCommand = true;
  try {
    return useStandaloneChatStore.getState().initializeScoped(...args);
  } finally {
    switchingForCommand = false;
  }
}

const FIRST_PROMPT_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000];

async function sendBotFirstPrompt(
  command: SendBotFirstPromptCommand,
  bots: Pick<BotsClient, 'list'> | undefined,
): Promise<void> {
  const projectId = projectIdForBotId(command.botId);
  const admitted = await admitSelectedCustomBot(projectId, bots);
  if (!followsLocalSend(command.promptOwner)) return;
  if (!admitted) {
    if (isDraftNow(command)) keepAsDraft(command);
    throw new Error("This Bot can't take a first prompt now.");
  }
  try {
    await showBotScope(projectId, { openPrimary: true });
  } catch (error: unknown) {
    if (followsLocalSend(command.promptOwner) && isDraftNow(command))
      keepAsDraft(command);
    throw error;
  }
  const target = {
    projectId,
    worktreeId: BOT_PRIMARY_SCOPE_ID,
    chatId: command.chatId,
  };
  if (await trySendFirstPrompt(command, target)) return;
  void retryFirstPrompt(command, target).catch((error: unknown) => {
    reportClientAppError(error);
  });
}

async function trySendFirstPrompt(
  command: SendBotFirstPromptCommand,
  target: { projectId: string; worktreeId: string; chatId: string },
): Promise<boolean> {
  if (!followsLocalSend(command.promptOwner)) return true;
  if (isDraftNow(command)) {
    keepAsDraft(command);
    return true;
  }
  let refused = false;
  await useChatStore
    .getState()
    .sendMessage(command.text, undefined, target, undefined, {
      userMessageId: command.userMessageId,
      localAccountEpoch: command.promptOwner,
      personalPrompt: true,
      throwOnDispatchFailure: true,
      onPreDispatchRejected: () => {
        refused = true;
      },
    });
  return !refused;
}

async function retryFirstPrompt(
  command: SendBotFirstPromptCommand,
  target: { projectId: string; worktreeId: string; chatId: string },
): Promise<void> {
  for (const delay of FIRST_PROMPT_RETRY_DELAYS_MS) {
    await new Promise((resolve) => {
      setTimeout(resolve, delay);
    });
    if (await trySendFirstPrompt(command, target)) return;
  }
  throw new Error("This Bot's first prompt couldn't be sent.");
}

async function selectBot(
  command: SelectBotCommand,
  bots: Pick<BotsClient, 'list'> | undefined,
  stillWanted: () => boolean,
): Promise<boolean> {
  const projectId = projectIdForBotId(command.botId);
  if (
    projectId !== APP_ADVISOR_PROJECT_ID &&
    !(await admitSelectedCustomBot(projectId, bots))
  )
    return false;
  if (!stillWanted()) return false;
  await showBotScope(projectId, { openPrimary: command.select === undefined });
  if (command.contextProject !== undefined) {
    useBotComposerContextStore
      .getState()
      .set(projectId, command.contextProject);
  }
  return stillWanted();
}

async function showCommandBot(command: AppAdvisorWindowCommand): Promise<void> {
  await showBotScope(
    appAdvisorWindowCommandKeepsShownBot(command)
      ? (useStandaloneChatStore.getState().scopedWorkspaceId ??
          APP_ADVISOR_PROJECT_ID)
      : APP_ADVISOR_PROJECT_ID,
  );
}

async function showDefaultBotIfUnselected(): Promise<void> {
  if (useStandaloneChatStore.getState().scopedWorkspaceId !== null) return;
  await showBotScope(APP_ADVISOR_PROJECT_ID);
}

function botWorkCommandBot(command: AppAdvisorWindowCommand): string | null {
  return command.type === 'open_bot_work' ||
    (command.type === 'select_bot' && command.forBotWork === true)
    ? command.botId
    : null;
}

export function startBotRendererCommands(
  handleCommand: (command: AppAdvisorWindowCommand) => Promise<void>,
  bots: Pick<BotsClient, 'list'> | undefined,
): () => void {
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (task: () => Promise<void>): void => {
    queue = queue
      .then(() => task())
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
  };
  const offBotChange = useStandaloneChatStore.subscribe((state, previous) => {
    if (
      !switchingForCommand &&
      previous.scopedWorkspaceId !== null &&
      state.scopedWorkspaceId !== previous.scopedWorkspaceId
    )
      replaceBotWorkRequest(null);
  });
  const offCommands = window.api.appAdvisor.onWindowCommand((received) => {
    const workBot = botWorkCommandBot(received);
    if (received.type === 'select_bot' && workBot !== null) {
      if (!isWaitingForBotWork(workBot)) return;
    } else if (received.type === 'open_bot_work') {
      if (
        received.entryPoint !== 'agent_action' ||
        !isWaitingForBotWork(received.botId)
      )
        replaceBotWorkRequest(received.botId);
    } else if (!appAdvisorWindowCommandKeepsShownBot(received)) {
      replaceBotWorkRequest(null);
    }
    if (workBot === null) {
      runCommand(received);
      return;
    }
    const asked = currentBotWorkRequest();
    const wanted = (): boolean =>
      currentBotWorkRequest() === asked && isDesktopBotWorkEnabled();
    if (desktopBotWorkGate() !== 'loading') {
      runCommand(received, wanted);
      return;
    }
    whenDesktopBotWorkKnown()
      .then(() => {
        if (!stopped) runCommand(received, wanted);
      })
      .catch(reportClientAppError);
  });
  function runCommand(
    received: AppAdvisorWindowCommand,
    wanted: () => boolean = () => true,
  ): void {
    enqueue(async () => {
      if (!wanted()) return;
      let command = received;
      if (
        command.type === 'send_bot_first_prompt' ||
        command.type === 'send_quick_prompt'
      ) {
        let context = useWorkspaceContextStore.getState();
        const { signedInAs } = command;
        const unread = (): boolean => {
          const { identityGeneration } = useWorkspaceContextStore.getState();
          return identityGeneration === null
            ? !controlsUnstampedHost()
            : signedInAs !== undefined && identityGeneration < signedInAs;
        };
        while (!stopped && unread()) {
          await context.hydrate();
          if (unread())
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 500);
            });
          context = useWorkspaceContextStore.getState();
        }
        if (stopped) return;
        if (command.promptOwner !== undefined) {
          const { accountEpoch, guestGeneration, identityGeneration } = context;
          if (identityGeneration === command.promptOwner)
            command = { ...command, promptOwner: accountEpoch };
          else if (
            identityGeneration !== null &&
            guestGeneration === command.promptOwner
          )
            command = {
              ...command,
              promptOwner: accountEpoch,
              signedInAs: identityGeneration,
            };
          else return;
        }
      }
      if (command.type === 'select_bot') {
        const selected = await selectBot(command, bots, wanted);
        if (!selected) return;
        if (command.select !== undefined) await handleCommand(command.select);
        else if (!command.forBotWork) selectBotWorkDialog(null);
        return;
      }
      if (command.type === 'send_bot_first_prompt') {
        await sendBotFirstPrompt(command, bots);
        return;
      }
      if (command.type === 'open_bot_work') {
        const { botId } = command;
        if (!isBotId(botId)) return;
        const shown =
          command.pageShown &&
          useStandaloneChatStore.getState().scopedWorkspaceId ===
            projectIdForBotId(botId);
        if (
          shown ||
          (await selectBot({ type: 'select_bot', botId }, bots, wanted))
        )
          await handleCommand(command);
        return;
      }
      await showCommandBot(command).catch((error: unknown) => {
        if (command.type !== 'send_quick_prompt') throw error;
        reportClientAppError(error);
      });
      if (
        command.type === 'send_quick_prompt' &&
        !followsLocalSend(command.promptOwner)
      )
        return;
      await handleCommand(command);
    });
  }
  void window.api.appAdvisor
    .markWindowRendererReady()
    .then((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
    })
    .then(() => {
      if (!stopped) enqueue(showDefaultBotIfUnselected);
    });
  return (): void => {
    stopped = true;
    offBotChange();
    offCommands();
  };
}
