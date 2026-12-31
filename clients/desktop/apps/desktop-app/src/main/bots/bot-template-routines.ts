/**
 * CAN-10492: the routines a template brings, added to the Bot New Bot's
 * Create made from it, each off and held for the person's review.
 *
 * - What is written comes only from the template main resolved
 *   (`resolveBotTemplate`, CAN-10567), never from the window: a chat prompt
 *   to the new Bot on the template's local cron schedule, with no model,
 *   plugins or references.
 * - Each routine is one keyed create (`AutomationsService.create` with
 *   `sharedBotImport`, CAN-9833 Rule K) under `bots.template:<create key>` and
 *   the routine's id, written off with the `bot-template` hold in one write.
 *   A key already on a record returns it unchanged, so a replay of the same
 *   Create finds what landed and adds only what is missing.
 * - Bots off, or the Bot no longer active, inside the queued write: nothing
 *   is written. Nothing is ever deleted.
 */
import type { AutomationCreateRequest } from '@canopy/desktop-shared/types';
import type { BotTemplateRoutine } from '@canopy/protocol/bots/bot-templates';
import type { BotId } from '@canopy/protocol/chat-targets';

/** The identity of one template routine on the Bot's schedules. */
export interface BotTemplateRoutineKey {
  readonly importKey: string;
  readonly sharedRoutineId: string;
  readonly hold: 'bot-template';
}

/**
 * Saves one routine off and held under `key`, or finds it: true when it has
 * its record. Throws when the outcome is unknown.
 */
export type CreateBotTemplateRoutine = (
  botId: BotId,
  request: AutomationCreateRequest,
  key: BotTemplateRoutineKey,
) => Promise<boolean>;

/** The create request and key of each of `routines`, in order. */
function botTemplateRoutineRequests(
  botId: BotId,
  routines: readonly BotTemplateRoutine[],
  createKey: string,
): readonly {
  readonly request: AutomationCreateRequest;
  readonly key: BotTemplateRoutineKey;
}[] {
  return routines.map((routine) => ({
    request: {
      name: routine.name,
      schedule: {
        kind: 'cron',
        expression: routine.schedule.expression,
        timezone: 'local',
      },
      action: { type: 'app_advisor_prompt', botId, prompt: routine.prompt },
      enabled: false,
    },
    key: {
      importKey: `bots.template:${createKey}`,
      sharedRoutineId: routine.id,
      hold: 'bot-template',
    },
  }));
}

/**
 * Adds each of the resolved template's `routines` to `botId`. True only when
 * each one has its record afterwards; a failed one doesn't stop the rest.
 */
export async function installBotTemplateRoutines(
  createRoutine: CreateBotTemplateRoutine,
  botId: BotId,
  routines: readonly BotTemplateRoutine[],
  createKey: string,
): Promise<boolean> {
  let complete = true;
  for (const { request, key } of botTemplateRoutineRequests(
    botId,
    routines,
    createKey,
  )) {
    try {
      if (!(await createRoutine(botId, request, key))) complete = false;
    } catch {
      complete = false;
    }
  }
  return complete;
}

/**
 * Main's routine create, as the person (no agent author). Inside the queued
 * write, Bots on in Labs and the Bot active are checked again (the shared
 * Update's gate, `assertCustomBotHomeAvailable`).
 */
export async function createBotTemplateRoutine(
  botId: BotId,
  request: AutomationCreateRequest,
  key: BotTemplateRoutineKey,
): Promise<boolean> {
  // Loaded on use, as the other Bot hosts do: the service's module graph
  // imports this one's.
  const [{ getAutomationsService }, { assertCustomBotHomeAvailable }] =
    await Promise.all([
      import('../automations/service'),
      import('./bot-services-runtime'),
    ]);
  const created = await getAutomationsService().create(request, {
    agentAuthor: null,
    sharedBotImport: key,
    authorize: async () => {
      try {
        await assertCustomBotHomeAvailable(botId);
        return true;
      } catch {
        return false;
      }
    },
  });
  return created.ok;
}
