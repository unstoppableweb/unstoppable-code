/**
 * Main's wiring for sharing a Bot (CAN-9525): the real Bot files behind
 * `ipc/bot-share.ts`. Loaded on first use, off the startup path. Rule M: it
 * never loads the plugin catalog; plugin references come from the Bot's
 * stored selections.
 */
import type { BotId } from '@canopy/protocol/chat-targets';
import { readBotInstructions } from '../bot-home';
import { readBotSettings } from '../bot-settings';
import { readVisibleBot } from '../visibility';
import {
  buildSharedBotDocument,
  type BuiltSharedBotDocument,
  type SharedBotInclude,
} from './build-shared-bot-document';

export function buildMainSharedBotDocument(
  botId: BotId,
  include: SharedBotInclude,
): Promise<BuiltSharedBotDocument> {
  return buildSharedBotDocument(botId, include, {
    readBot: readVisibleBot,
    readInstructions: async (id) => (await readBotInstructions(id)).content,
    readPluginSelections: async (id) =>
      (await readBotSettings(id)).definition.pluginSelections,
  });
}
