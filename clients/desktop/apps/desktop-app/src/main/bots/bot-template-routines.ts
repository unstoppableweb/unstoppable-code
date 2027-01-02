import type { AutomationCreateRequest } from '@canopy/desktop-shared/types';
import type { BotTemplateRoutine } from '@canopy/protocol/bots/bot-templates';
import type { BotId } from '@canopy/protocol/chat-targets';

export interface BotTemplateRoutineKey {
  readonly importKey: string;
  readonly sharedRoutineId: string;
  readonly hold: 'bot-template';
}

export type CreateBotTemplateRoutine = (
  botId: BotId,
  request: AutomationCreateRequest,
  key: BotTemplateRoutineKey,
) => Promise<boolean>;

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

export async function createBotTemplateRoutine(
  botId: BotId,
  request: AutomationCreateRequest,
  key: BotTemplateRoutineKey,
): Promise<boolean> {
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
