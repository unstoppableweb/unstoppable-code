import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  parseBotModeOrigins,
  type BotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { desktopChatReader } from './desktop-runtime-identity';

export const INPUT_BOT_ORIGINS_FIELD = 'inputBotOrigins';

const BOT_CHAT_ORIGINS_FEATURE = 'bot-chat-origins';

export function mainInputBotOriginsReader(): CanopyCallerDescriptor {
  return desktopChatReader(BOT_CHAT_ORIGINS_FEATURE);
}

export function isMainInputBotOriginsReader(
  caller: CanopyCallerDescriptor,
): boolean {
  const own = mainInputBotOriginsReader();
  return (
    caller.principalId === own.principalId &&
    caller.clientInstanceId === own.clientInstanceId &&
    caller.authorityId === own.authorityId &&
    caller.interfaceKind === own.interfaceKind &&
    caller.grants.length === 1 &&
    caller.grants[0] === 'core.chat.read' &&
    Object.keys(caller).every((key) => key in own)
  );
}

export function withoutInputBotOrigins<T>(page: T): T {
  if (
    typeof page !== 'object' ||
    page === null ||
    !Object.prototype.hasOwnProperty.call(page, INPUT_BOT_ORIGINS_FIELD)
  )
    return page;
  const copy = { ...page };
  Reflect.deleteProperty(copy, INPUT_BOT_ORIGINS_FIELD);
  return copy;
}

export function pageForCaller<T>(page: T, caller: CanopyCallerDescriptor): T {
  return isMainInputBotOriginsReader(caller)
    ? page
    : withoutInputBotOrigins(page);
}

export function pageInputBotOrigins(
  page: unknown,
): 'absent' | BotModeOrigins | null {
  const value: unknown =
    typeof page === 'object' && page !== null
      ? Reflect.get(page, INPUT_BOT_ORIGINS_FIELD)
      : undefined;
  if (value === undefined) return 'absent';
  if (
    typeof value !== 'object' ||
    value === null ||
    Reflect.get(value, 'kind') !== 'set'
  )
    return null;
  const parsed = parseBotModeOrigins(Reflect.get(value, 'origins'));
  return parsed.kind === 'set' ? parsed.origins : null;
}
