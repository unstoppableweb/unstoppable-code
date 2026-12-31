import type { HookCompleteEvent } from '../types';

export interface HookChatStartNoticeEvent extends HookCompleteEvent {
  readonly hookChatStartNotice: string;
}

export function readHookChatStartNotice(
  event: HookCompleteEvent,
): string | undefined {
  return 'hookChatStartNotice' in event &&
    typeof event.hookChatStartNotice === 'string'
    ? event.hookChatStartNotice
    : undefined;
}
