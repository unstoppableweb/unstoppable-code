// How the Bot renderer starts (BOTS-09, CAN-7405).
//
// Main's open requests reach this renderer as window commands, which run one
// at a time in delivery order. Main holds the commands of a window that has
// not started yet and sends them when the renderer reports ready, before it
// answers that call. The Bot the window shows when no command selected one is
// the default Bot, shown only after those held commands ran: the first new
// Bot starts this renderer with its `select_bot`, and showing the default Bot
// at start would create the Orchestrator's first entry and chat although the
// person opened the new Bot.
import type { BotsClient } from '@canopy/app-core';
import {
  appAdvisorWindowCommandKeepsShownBot,
  type AppAdvisorWindowCommand,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useBotComposerContextStore } from '@/stores/bots/botComposerContextStore';
import { admitSelectedCustomBot } from '@/stores/chat/bot-write-admission';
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

/**
 * Waits before each new try of a first prompt that a new Bot window refused
 * before dispatch, about 30 s in all. Its first seconds refuse a send to a
 * fresh Primary while the scope hydrates and the account lane settles
 * (CAN-3637). A refusal before dispatch sent nothing, so a try with the same
 * message ID can't send twice.
 */
const FIRST_PROMPT_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000];

/**
 * Sends a custom Bot's first prompt into its Primary chat as the person's
 * message, through the same send a quick prompt uses (CAN-10624). The Bot
 * shows on its Primary first, also when a newer open replaced this one's
 * selection before the window started. Nothing is sent when this window's
 * write guard no longer admits the Bot; main checks the send again.
 */
async function sendBotFirstPrompt(
  command: SendBotFirstPromptCommand,
  bots: Pick<BotsClient, 'list'> | undefined,
): Promise<void> {
  const projectId = projectIdForBotId(command.botId);
  if (!(await admitSelectedCustomBot(projectId, bots)))
    throw new Error("This Bot can't take a first prompt now.");
  await useStandaloneChatStore
    .getState()
    .initializeScoped(projectId, { openPrimary: true });
  const target = {
    projectId,
    worktreeId: BOT_PRIMARY_SCOPE_ID,
    chatId: command.chatId,
  };
  if (await trySendFirstPrompt(command, target)) return;
  // Later tries run off this window's command queue, so a Bot the person
  // opens meanwhile doesn't wait behind them.
  void retryFirstPrompt(command, target).catch((error: unknown) => {
    reportClientAppError(error);
  });
}

/** One try; false when the window refused it before dispatch. */
async function trySendFirstPrompt(
  command: SendBotFirstPromptCommand,
  target: { projectId: string; worktreeId: string; chatId: string },
): Promise<boolean> {
  let refused = false;
  await useChatStore
    .getState()
    .sendMessage(command.text, undefined, target, undefined, {
      userMessageId: command.userMessageId,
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

/**
 * Selects the Bot main admitted. This window re-reads the registry first so
 * its own write guard admits the Bot before the scope loads, and stays put
 * when it does not (fail closed). A custom Bot opens on its Primary scope,
 * on the chat tab it last showed there (CAN-10887), also when it is already
 * shown on a Task, unless the command names one of its chats or Tasks
 * (CAN-8614). Resolves to whether the Bot shows.
 */
async function selectBot(
  command: SelectBotCommand,
  bots: Pick<BotsClient, 'list'> | undefined,
): Promise<boolean> {
  const projectId = projectIdForBotId(command.botId);
  if (
    projectId !== APP_ADVISOR_PROJECT_ID &&
    !(await admitSelectedCustomBot(projectId, bots))
  )
    return false;
  await useStandaloneChatStore
    .getState()
    .initializeScoped(projectId, { openPrimary: command.select === undefined });
  // Opened from a pinned project row: the composer offers that project as a
  // removable chip for the next message.
  if (command.contextProject !== undefined) {
    useBotComposerContextStore
      .getState()
      .set(projectId, command.contextProject);
  }
  return true;
}

/**
 * Shows the Bot a command runs on before it runs: the Bot already shown for
 * a command that keeps it (the default Bot when none is shown yet), and the
 * default Bot for every other command. `initializeScoped` is idempotent, so
 * commands queued while the window starts still run once, in order.
 */
async function showCommandBot(command: AppAdvisorWindowCommand): Promise<void> {
  const standalone = useStandaloneChatStore.getState();
  await standalone.initializeScoped(
    appAdvisorWindowCommandKeepsShownBot(command)
      ? (standalone.scopedWorkspaceId ?? APP_ADVISOR_PROJECT_ID)
      : APP_ADVISOR_PROJECT_ID,
  );
}

/** Shows the default Bot unless a command already selected a Bot. */
async function showDefaultBotIfUnselected(): Promise<void> {
  const standalone = useStandaloneChatStore.getState();
  if (standalone.scopedWorkspaceId !== null) return;
  // A failed bootstrap leaves the loading gate up; the next command that
  // names a Bot retries it.
  await standalone.initializeScoped(APP_ADVISOR_PROJECT_ID);
}

/**
 * Subscribes this renderer to main's window commands, reports it ready and
 * shows the default Bot when nothing selected another. `handleCommand` runs
 * every command other than `select_bot` and `send_bot_first_prompt`, once the
 * Bot it runs on shows, and the chat or Task a `select_bot` names, on that
 * Bot.
 * Returns the unsubscribe.
 */
export function startBotRendererCommands(
  handleCommand: (command: AppAdvisorWindowCommand) => Promise<void>,
  bots: Pick<BotsClient, 'list'> | undefined,
): () => void {
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();
  // A failed command is recorded and does not stop the ones after it.
  const enqueue = (task: () => Promise<void>): void => {
    queue = queue.then(task).catch((error: unknown) => {
      reportClientAppError(error);
    });
  };
  const off = window.api.appAdvisor.onWindowCommand((command) => {
    enqueue(async () => {
      if (command.type === 'select_bot') {
        // The Bot's own chat or Task opens through the same selection the
        // default Bot's use, on the Bot just shown (CAN-8614).
        if ((await selectBot(command, bots)) && command.select !== undefined)
          await handleCommand(command.select);
        return;
      }
      if (command.type === 'send_bot_first_prompt') {
        await sendBotFirstPrompt(command, bots);
        return;
      }
      await showCommandBot(command);
      await handleCommand(command);
    });
  });
  void window.api.appAdvisor
    .markWindowRendererReady()
    .then((state) => {
      useAppAdvisorStore.getState().syncWindowState(state);
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
    })
    .then(() => {
      // Main sent its held commands before answering, so they are queued
      // ahead of this.
      if (!stopped) enqueue(showDefaultBotIfUnselected);
    });
  return (): void => {
    stopped = true;
    off();
  };
}
