import type { ChatCancelRequest } from '@canopy/desktop-shared/types';

type StopWaitingHook = (
  target: ChatCancelRequest,
  stopMessage: (messageId: string) => Promise<boolean>,
) => { readonly messageId: string; readonly done: Promise<void> } | undefined;

let stop: StopWaitingHook | undefined;

export function registerWaitingHookStop(handler: StopWaitingHook): void {
  stop = handler;
}

export const stopWaitingHook: StopWaitingHook = (target, stopMessage) =>
  stop?.(target, stopMessage);
