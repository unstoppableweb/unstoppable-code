import {
  APP_ADVISOR_WORKTREE_ID,
  BOT_FIRST_PROMPT_MAX_LENGTH,
  type AppAdvisorBotContextProject,
  type AppAdvisorWindowCommand,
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

const DEFAULT_BOT_REQUEST_FIELDS = [
  'archivedContainer',
  'archiveWorkEntryId',
  'quickPrompt',
] as const satisfies readonly (keyof AppAdvisorWindowOpenRequest)[];

const FIRST_PROMPT_REQUEST_FIELDS: ReadonlySet<string> = new Set([
  'botId',
  'chatId',
  'layout',
  'focus',
  'focusComposer',
  'background',
  'firstPrompt',
  'promptOwner',
  'firstPromptUserMessageId',
] satisfies (keyof AppAdvisorWindowOpenRequest)[]);

export interface BotWindowTargetDeps {
  readonly assertBotAvailable: (projectId: string) => Promise<unknown>;
  readonly ensurePrimary: (botId: BotId) => Promise<void>;
  readonly readSavedProjectName: (projectId: string) => Promise<string | null>;
  readonly readPrimaryChatId: (botId: BotId) => Promise<string | null>;
  readonly firstPromptHeld: (
    botId: BotId,
    chatId: string,
    userMessageId: string,
  ) => Promise<boolean>;
}

export interface BotWindowFirstPrompt {
  readonly promptOwner?: number;
  readonly chatId: string;
  readonly text: string;
  readonly userMessageId: string;
}

export function botWindowSelectionProjectId(
  target: BotWindowTarget | null,
): string {
  return projectIdForBotId(target?.botId ?? APP_ADVISOR_BOT_ID);
}

export interface BotWindowTarget {
  readonly botId: BotId;
  readonly contextProject?: AppAdvisorBotContextProject;
  readonly firstPrompt?: BotWindowFirstPrompt;
}

function firstPromptRequest(
  request: AppAdvisorWindowOpenRequest | undefined,
  pairedSender: boolean,
): Omit<BotWindowFirstPrompt, 'chatId'> | null {
  const text: unknown = request?.firstPrompt;
  const userMessageId: unknown = request?.firstPromptUserMessageId;
  if (text === undefined) {
    if (userMessageId !== undefined)
      throw new Error('A first prompt message ID needs a first prompt.');
    return null;
  }
  if (
    request === undefined ||
    Object.entries(request).some(
      ([field, value]) =>
        value !== undefined && !FIRST_PROMPT_REQUEST_FIELDS.has(field),
    )
  )
    throw new Error('A first prompt opens only its Bot.');
  if (typeof text !== 'string' || text.trim().length === 0)
    throw new Error('A first prompt needs text.');
  if (text.length > BOT_FIRST_PROMPT_MAX_LENGTH)
    throw new Error('This first prompt is too long.');
  if (typeof userMessageId !== 'string')
    throw new Error('A first prompt needs its message ID.');
  validateId(userMessageId, 'firstPromptUserMessageId');
  const promptOwner = request.promptOwner;
  if (promptOwner === undefined && pairedSender)
    return { text: text.trim(), userMessageId };
  if (
    typeof promptOwner !== 'number' ||
    !Number.isSafeInteger(promptOwner) ||
    promptOwner < 0
  )
    throw new Error('A first prompt needs its owner.');
  return { text: text.trim(), userMessageId, promptOwner };
}

export async function admitBotWindowTarget(
  request: AppAdvisorWindowOpenRequest | undefined,
  deps: BotWindowTargetDeps,
  pairedSender = false,
): Promise<BotWindowTarget | null> {
  const botId: unknown = request?.botId;
  const contextProjectId: unknown = request?.contextProjectId;
  const firstPrompt = firstPromptRequest(request, pairedSender);
  if (botId === undefined) {
    if (contextProjectId !== undefined)
      throw new Error('A context project needs a custom Bot.');
    if (firstPrompt !== null)
      throw new Error('A first prompt needs a custom Bot.');
    return null;
  }
  if (typeof botId !== 'string' || !isBotId(botId))
    throw new Error('Unknown Bot.');
  if (botId === APP_ADVISOR_BOT_ID) {
    if (contextProjectId !== undefined)
      throw new Error('A context project needs a custom Bot.');
    if (firstPrompt !== null)
      throw new Error('A first prompt needs a custom Bot.');
    return { botId };
  }
  if (
    DEFAULT_BOT_REQUEST_FIELDS.some((field) => request?.[field] !== undefined)
  )
    throw new Error('A custom Bot opens only its own chats.');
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
  if (firstPrompt !== null)
    return admitFirstPrompt(botId, request?.chatId, firstPrompt, deps);
  if (contextProjectId === undefined) return { botId };
  const name = await deps.readSavedProjectName(contextProjectId);
  return name === null
    ? { botId }
    : { botId, contextProject: { projectId: contextProjectId, name } };
}

async function admitFirstPrompt(
  botId: BotId,
  requestChatId: string | undefined,
  prompt: Omit<BotWindowFirstPrompt, 'chatId'>,
  deps: BotWindowTargetDeps,
): Promise<BotWindowTarget> {
  const chatId = await deps.readPrimaryChatId(botId);
  if (chatId === null || (requestChatId ?? chatId) !== chatId)
    throw new Error("A first prompt goes to the Bot's Primary chat.");
  let held: boolean;
  try {
    held = await deps.firstPromptHeld(botId, chatId, prompt.userMessageId);
  } catch {
    throw new Error("Couldn't check this Bot's chat.");
  }
  return held ? { botId } : { botId, firstPrompt: { chatId, ...prompt } };
}

export function takeBotFirstPrompt(
  target: BotWindowTarget | null,
  claims: BotFirstPromptClaims,
): Extract<AppAdvisorWindowCommand, { type: 'send_bot_first_prompt' }> | null {
  const prompt = target?.firstPrompt;
  if (target === null || prompt === undefined) return null;
  if (!claims.claim(prompt.userMessageId)) return null;
  return {
    type: 'send_bot_first_prompt',
    ...(prompt.promptOwner !== undefined && {
      promptOwner: prompt.promptOwner,
    }),
    botId: target.botId,
    chatId: prompt.chatId,
    text: prompt.text,
    userMessageId: prompt.userMessageId,
  };
}

export interface BotFirstPromptClaims {
  readonly claim: (userMessageId: string) => boolean;
}

export function createBotFirstPromptClaims(limit = 256): BotFirstPromptClaims {
  const claimed = new Set<string>();
  return {
    claim: (userMessageId) => {
      if (claimed.has(userMessageId)) return false;
      claimed.add(userMessageId);
      if (claimed.size > limit) {
        const oldest = claimed.values().next();
        if (oldest.done !== true) claimed.delete(oldest.value);
      }
      return true;
    },
  };
}

export function botWindowNewEntryPlacement(
  request: AppAdvisorWindowOpenRequest | undefined,
  target: BotWindowTarget | null,
): 'select' | 'command' | null {
  if (request?.newWorkEntry !== true) return null;
  return botWindowSelectionProjectId(target) === APP_ADVISOR_PROJECT_ID
    ? 'command'
    : 'select';
}

export interface BotWindowChatOwner {
  readonly entryId: string | null;
  readonly archivedInEntryId: string | null;
}

export interface BotWindowChatDeps {
  readonly resolveWorkEntryForChat: (
    projectId: string,
    chatId: string,
  ) => Promise<BotWindowChatOwner>;
  readonly readLiveChatIds: (
    projectId: string,
    scopeId: string,
  ) => Promise<readonly string[]>;
  readonly readArchivedChatIds: (
    projectId: string,
    scopeId: string,
  ) => Promise<readonly string[]>;
  readonly orchestratorPrimaryScope?: () => boolean;
}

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
  const legacy = await deps.readArchivedChatIds(
    APP_ADVISOR_PROJECT_ID,
    APP_ADVISOR_WORKTREE_ID,
  );
  if (legacy.includes(chatId)) return { archived: true };
  throw new Error(`Unknown App Advisor chat ${chatId}.`);
}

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

export function botWindowLayout(
  requested: AppAdvisorWindowLayout | undefined,
  customBot: boolean,
): AppAdvisorWindowLayout | undefined {
  return customBot ? 'docked' : requested;
}
