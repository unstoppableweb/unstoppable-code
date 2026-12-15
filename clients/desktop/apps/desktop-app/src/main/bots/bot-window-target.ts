import {
  APP_ADVISOR_WORKTREE_ID,
  type AppAdvisorBotContextProject,
  type AppAdvisorWindowLayout,
  type AppAdvisorWindowOpenRequest,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { validateId } from '../lib/validation';

/**
 * Fields of a Bot window open request that name only the default Bot's
 * archives, archive requests or prompts. A custom Bot request carrying any of them is refused,
 * so a selection never lands in the wrong Bot. `openSettings` is not one: it
 * opens the settings of the Bot the request names (CAN-7405). Neither are
 * `chatId` and `workEntryId` (with `delegationId` and `userMessageId`): they
 * name a chat or Task in the workspace of the Bot the request names, the
 * default Bot's when it names none (CAN-8614). Nor is `newWorkEntry`: the
 * Bot page shows the named Bot first and makes the new Task in that Bot's
 * own workspace, whose create main checks again (CAN-8682). Nor is
 * `archivedOverview` without Empty trash: it opens the overview of the Bot
 * the request names (CAN-9797).
 */
const DEFAULT_BOT_REQUEST_FIELDS = [
  'archivedContainer',
  'archiveWorkEntryId',
  'quickPrompt',
] as const satisfies readonly (keyof AppAdvisorWindowOpenRequest)[];

export interface BotWindowTargetDeps {
  /** Refuses an unknown, archived or deleted custom Bot, or Bots off. */
  readonly assertBotAvailable: (projectId: string) => Promise<unknown>;
  /** Makes sure the custom Bot's Primary chat exists before it opens. */
  readonly ensurePrimary: (botId: BotId) => Promise<void>;
  /** The saved project's display name, or `null` when it is not saved. */
  readonly readSavedProjectName: (projectId: string) => Promise<string | null>;
}

/**
 * The workspace whose chats and Tasks an open request's `chatId` and
 * `workEntryId` name: the custom Bot's own, or the default Bot's (CAN-8614).
 */
export function botWindowSelectionProjectId(
  target: BotWindowTarget | null,
): string {
  return projectIdForBotId(target?.botId ?? APP_ADVISOR_BOT_ID);
}

/** The Bot a request shows, and its composer project chip when it has one. */
export interface BotWindowTarget {
  readonly botId: BotId;
  readonly contextProject?: AppAdvisorBotContextProject;
}

/**
 * The Bot an open request asks the one Bot renderer to show (BOTS-09), or
 * `null` when it names none. Throws for a malformed Bot ID, for a custom Bot
 * that is not available (fail closed), for a custom Bot beside a field that
 * names only the default Bot, and for a context project without a custom Bot or
 * that names a Bot. A context project that is not saved is dropped: the Bot
 * still opens, without the chip. A request that opens settings names the
 * Bot whose settings open, so it takes no context project and needs no
 * Primary chat.
 */
export async function admitBotWindowTarget(
  request: AppAdvisorWindowOpenRequest | undefined,
  deps: BotWindowTargetDeps,
): Promise<BotWindowTarget | null> {
  const botId: unknown = request?.botId;
  const contextProjectId: unknown = request?.contextProjectId;
  if (botId === undefined) {
    if (contextProjectId !== undefined)
      throw new Error('A context project needs a custom Bot.');
    return null;
  }
  if (typeof botId !== 'string' || !isBotId(botId))
    throw new Error('Unknown Bot.');
  if (botId === APP_ADVISOR_BOT_ID) {
    if (contextProjectId !== undefined)
      throw new Error('A context project needs a custom Bot.');
    return { botId };
  }
  if (
    DEFAULT_BOT_REQUEST_FIELDS.some((field) => request?.[field] !== undefined)
  )
    throw new Error('A custom Bot opens only its own chats.');
  // A custom Bot's own Archived and deleted overview, alone: Empty trash
  // stays the default Bot's (CAN-9797).
  const overview = request?.archivedOverview;
  if (
    overview !== undefined &&
    (overview.openEmptyTrashConfirmation !== undefined ||
      overview.requestId !== undefined ||
      request?.chatId !== undefined ||
      request?.workEntryId !== undefined ||
      request?.newWorkEntry !== undefined ||
      request?.openSettings !== undefined)
  )
    throw new Error('A custom Bot opens its archive overview alone.');
  const opensSettings = request?.openSettings === true;
  // Settings keep the Bot the window shows, so they cannot also open one of
  // this Bot's chats or Tasks, or a new one.
  if (
    opensSettings &&
    (request?.chatId !== undefined ||
      request?.workEntryId !== undefined ||
      request?.newWorkEntry !== undefined)
  )
    throw new Error('Settings open without a chat.');
  if (contextProjectId !== undefined) {
    if (opensSettings)
      throw new Error('A context project opens a Bot chat, not its settings.');
    if (typeof contextProjectId !== 'string')
      throw new Error('Invalid contextProjectId.');
    validateId(contextProjectId, 'contextProjectId');
    if (isBotProjectId(contextProjectId))
      throw new Error('A context project must be a project, not a Bot.');
  }
  await deps.assertBotAvailable(projectIdForBotId(botId));
  if (opensSettings) return { botId };
  await deps.ensurePrimary(botId);
  if (contextProjectId === undefined) return { botId };
  const name = await deps.readSavedProjectName(contextProjectId);
  return name === null
    ? { botId }
    : { botId, contextProject: { projectId: contextProjectId, name } };
}

/**
 * How an open request's new Task reaches the Bot renderer: on a custom Bot's
 * `select_bot` (`'select'`), so the renderer makes it in that Bot's workspace
 * instead of showing the Orchestrator first; as a bare `new_entry` for the
 * default Bot (`'command'`); or not at all (CAN-8682).
 */
export function botWindowNewEntryPlacement(
  request: AppAdvisorWindowOpenRequest | undefined,
  target: BotWindowTarget | null,
): 'select' | 'command' | null {
  if (request?.newWorkEntry !== true) return null;
  return botWindowSelectionProjectId(target) === APP_ADVISOR_PROJECT_ID
    ? 'command'
    : 'select';
}

/** The Task (Work Entry) whose live tabs or archive hold a chat. */
export interface BotWindowChatOwner {
  readonly entryId: string | null;
  readonly archivedInEntryId: string | null;
}

export interface BotWindowChatDeps {
  readonly resolveWorkEntryForChat: (
    projectId: string,
    chatId: string,
  ) => Promise<BotWindowChatOwner>;
  /** The chats one scope's live tabs hold, file tabs left out. */
  readonly readLiveChatIds: (
    projectId: string,
    scopeId: string,
  ) => Promise<readonly string[]>;
  /** The chats one scope's archive holds. */
  readonly readArchivedChatIds: (
    projectId: string,
    scopeId: string,
  ) => Promise<readonly string[]>;
  /**
   * CAN-9022: whether the Orchestrator's Primary scope is shown (Bots on),
   * where its automations' tabs sit beside the Primary. Absent reads as off.
   */
  readonly orchestratorPrimaryScope?: () => boolean;
}

/**
 * Finds the chat an open request names in `projectId`, the workspace of the
 * Bot it names (see {@link botWindowSelectionProjectId}). Resolves to whether
 * the chat is archived, which only the full window shows. Throws for a chat
 * that is not that Bot's, so a window never opens another Bot's chat.
 */
export async function resolveBotWindowChat(
  projectId: string,
  chatId: string,
  deps: BotWindowChatDeps,
): Promise<{ readonly archived: boolean }> {
  const owner = await deps.resolveWorkEntryForChat(projectId, chatId);
  if (owner.entryId !== null) return { archived: false };
  if (owner.archivedInEntryId !== null) return { archived: true };
  const customBot = projectId !== APP_ADVISOR_PROJECT_ID;
  if (customBot || deps.orchestratorPrimaryScope?.() === true) {
    // A Bot's Primary scope is never a Task: it holds the Bot's current
    // Primary and the earlier Primary sessions a handoff left there, the
    // tabs beside it (an automation's own among them, CAN-9022), and its
    // archive the chats closed there (CAN-8614).
    if (
      (await deps.readLiveChatIds(projectId, BOT_PRIMARY_SCOPE_ID)).includes(
        chatId,
      )
    )
      return { archived: false };
    if (
      (
        await deps.readArchivedChatIds(projectId, BOT_PRIMARY_SCOPE_ID)
      ).includes(chatId)
    )
      return { archived: true };
    if (customBot) throw new Error(`Unknown Bot chat ${chatId}.`);
  }
  // Pre-entry archives exist only for the default Bot.
  const legacy = await deps.readArchivedChatIds(
    APP_ADVISOR_PROJECT_ID,
    APP_ADVISOR_WORKTREE_ID,
  );
  if (legacy.includes(chatId)) return { archived: true };
  throw new Error(`Unknown App Advisor chat ${chatId}.`);
}

/**
 * Whether the one Bot renderer shows a custom Bot once an open request
 * applies (CAN-9934): the Bot the request names; else, when no command it
 * sends moves the renderer to the default Bot (`leavesShownBot`, see
 * `appAdvisorWindowCommandKeepsShownBot`), the custom Bot the renderer last
 * reported showing in its window UI state (`reportedBotId`).
 */
export function showsCustomBotAfterRequest(
  target: BotWindowTarget | null,
  {
    leavesShownBot,
    reportedBotId,
  }: {
    readonly leavesShownBot: boolean;
    readonly reportedBotId: string | null | undefined;
  },
): boolean {
  if (target !== null) return target.botId !== APP_ADVISOR_BOT_ID;
  return (
    !leavesShownBot &&
    reportedBotId !== null &&
    reportedBotId !== undefined &&
    reportedBotId !== APP_ADVISOR_BOT_ID
  );
}

/**
 * The layout an open request leaves the one Bot renderer in, from the layout
 * it asks for (`requested`, after the archive rule of
 * `appAdvisorRequestedLayout`). This is the one place that keeps a custom Bot
 * out of the legacy views: the floating panel lists only the Orchestrator's
 * chats (CAN-8614), and the separate (full) window is the old Task layout the
 * Bots view never shows (CAN-9934). So every request for a custom Bot opens
 * the docked page, whatever layout it asks for or shows now (main falls back
 * to the full window only without a main window). The Orchestrator's
 * requests keep what they ask for. `customBot`: see
 * `showsCustomBotAfterRequest`.
 */
export function botWindowLayout(
  requested: AppAdvisorWindowLayout | undefined,
  customBot: boolean,
): AppAdvisorWindowLayout | undefined {
  return customBot ? 'docked' : requested;
}
