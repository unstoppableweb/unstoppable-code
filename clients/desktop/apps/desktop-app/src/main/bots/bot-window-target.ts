import type {
  AppAdvisorBotContextProject,
  AppAdvisorWindowOpenRequest,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { validateId } from '../lib/validation';

/**
 * Fields of a Bot window open request that name the default Bot's chats,
 * entries or pages. A custom Bot request carrying any of them is refused, so
 * a selection never lands in the wrong Bot.
 */
const DEFAULT_BOT_REQUEST_FIELDS = [
  'chatId',
  'delegationId',
  'userMessageId',
  'workEntryId',
  'archivedContainer',
  'archivedOverview',
  'newWorkEntry',
  'openSettings',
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

/** The Bot a request shows, and its composer project chip when it has one. */
export interface BotWindowTarget {
  readonly botId: BotId;
  readonly contextProject?: AppAdvisorBotContextProject;
}

/**
 * The Bot an open request asks the one Bot renderer to show (BOTS-09), or
 * `null` when it names none. Throws for a malformed Bot ID, for a custom Bot
 * that is not available (fail closed), for a custom Bot beside a field that
 * names the default Bot, and for a context project without a custom Bot or
 * that names a Bot. A context project that is not saved is dropped: the Bot
 * still opens, without the chip.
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
    throw new Error('A custom Bot opens on its Primary chat only.');
  if (contextProjectId !== undefined) {
    if (typeof contextProjectId !== 'string')
      throw new Error('Invalid contextProjectId.');
    validateId(contextProjectId, 'contextProjectId');
    if (isBotProjectId(contextProjectId))
      throw new Error('A context project must be a project, not a Bot.');
  }
  await deps.assertBotAvailable(projectIdForBotId(botId));
  await deps.ensurePrimary(botId);
  if (contextProjectId === undefined) return { botId };
  const name = await deps.readSavedProjectName(contextProjectId);
  return name === null
    ? { botId }
    : { botId, contextProject: { projectId: contextProjectId, name } };
}
