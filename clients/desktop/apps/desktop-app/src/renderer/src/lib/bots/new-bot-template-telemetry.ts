import { useState } from 'react';
import type { BotsNewBotRequest } from '@canopy/app-core';
import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import {
  BOT_TEMPLATES,
  type BotTemplate,
  type BotTemplateRef,
} from '@canopy/protocol/bots/bot-templates';

const TEMPLATE_BOT_CREATE = 'canopy.bots_template_bot_create';

/**
 * CAN-10494: a Bot was created from a built-in template. Only the
 * template's id and version are sent, never the Bot's name or text.
 */
function recordTemplateBotCreate(template: BotTemplateRef): void {
  const context = {
    template_id: template.id,
    template_version: template.version,
  };
  startClientOperation(TEMPLATE_BOT_CREATE, { context });
  succeedClientOperation(TEMPLATE_BOT_CREATE, { context });
}

/**
 * Counts the template of each created Bot once. Call it with a create's
 * request when the host first answers that the Bot exists: a replay of the
 * same key (after an unknown outcome or an unfinished setup) is the same
 * Bot, so it counts nothing more. A Bot with no template counts nothing.
 */
export function templateBotCreateCounter(
  record: (template: BotTemplateRef) => void = recordTemplateBotCreate,
): (request: Pick<BotsNewBotRequest, 'idempotencyKey' | 'template'>) => void {
  const counted = new Set<string>();
  return (request): void => {
    const { template } = request;
    if (template === undefined || counted.has(request.idempotencyKey)) return;
    counted.add(request.idempotencyKey);
    record(template);
  };
}

/**
 * What this window passes to the New Bot setup: the templates offered, and
 * the count of a Bot created from one (CAN-10611 B7: the setup's create
 * success is the only place it is sent).
 *
 * The templates are the bundled list the setup shows. A create names one
 * by id and version only, and main resolves it from the verified curated
 * catalog first (CAN-10571), so the window never sends template text.
 */
export function useDesktopNewBotTemplates(): {
  readonly templates: readonly BotTemplate[];
  readonly countCreated: (
    request: Pick<BotsNewBotRequest, 'idempotencyKey' | 'template'>,
  ) => void;
} {
  const [countCreated] = useState(() => templateBotCreateCounter());
  return { templates: BOT_TEMPLATES, countCreated };
}
