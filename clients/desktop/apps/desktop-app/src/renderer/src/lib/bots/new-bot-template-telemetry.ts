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

function recordTemplateBotCreate(template: BotTemplateRef): void {
  const context = {
    template_id: template.id,
    template_version: template.version,
  };
  startClientOperation(TEMPLATE_BOT_CREATE, { context });
  succeedClientOperation(TEMPLATE_BOT_CREATE, { context });
}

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

export function useDesktopNewBotTemplates(): {
  readonly templates: readonly BotTemplate[];
  readonly countCreated: (
    request: Pick<BotsNewBotRequest, 'idempotencyKey' | 'template'>,
  ) => void;
} {
  const [countCreated] = useState(() => templateBotCreateCounter());
  return { templates: BOT_TEMPLATES, countCreated };
}
