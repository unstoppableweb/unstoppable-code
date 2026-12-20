import {
  startClientOperation,
  succeedClientOperation,
} from '@canopy/desktop-instrumentation/client';
import {
  BOT_TEMPLATES,
  type BotTemplate,
  type BotTemplateRef,
} from '@canopy/protocol/bots/bot-templates';
import { useDesktopBotTriggersEnabled } from './desktop-bot-triggers';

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
 * What this window passes to the shared New Bot dialog, the New Bot setup
 * and their hooks: the templates offered, the template count, and whether
 * "Comes with" lists suggested triggers (only where Bot settings shows the
 * Triggers tab).
 *
 * The templates are the bundled list the dialog shows. A create names one
 * by id and version only, and main resolves it from the verified curated
 * catalog first (CAN-10571), so the window never sends template text.
 */
export function useDesktopNewBotTemplates(): {
  readonly templates: readonly BotTemplate[];
  readonly onCreatedFromTemplate: (template: BotTemplateRef) => void;
  readonly showSuggestedTriggers: boolean;
} {
  return {
    templates: BOT_TEMPLATES,
    onCreatedFromTemplate: recordTemplateBotCreate,
    showSuggestedTriggers: useDesktopBotTriggersEnabled(),
  };
}
