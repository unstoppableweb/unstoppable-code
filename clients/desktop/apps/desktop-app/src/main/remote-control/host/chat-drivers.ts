const MAX_TRACKED_CHATS = 1_000;

const drivers = new Map<string, string | null>();

export function noteChatDriver(
  chatId: string,
  controllerDeviceId: string | null,
): void {
  drivers.delete(chatId);
  drivers.set(chatId, controllerDeviceId);
  if (drivers.size > MAX_TRACKED_CHATS) {
    const oldest = drivers.keys().next();
    if (!oldest.done) drivers.delete(oldest.value);
  }
}

export function chatDriver(chatId: string): string | null {
  return drivers.get(chatId) ?? null;
}

export function resetChatDriversForTests(): void {
  drivers.clear();
}

const TERMINAL_REPLIES =
  // eslint-disable-next-line no-control-regex
  /^(?:\x1b\[[\d;?>]*(?:[Rcnt]|\$y)|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

export function isTerminalReplyOnly(data: string): boolean {
  return TERMINAL_REPLIES.test(data);
}
