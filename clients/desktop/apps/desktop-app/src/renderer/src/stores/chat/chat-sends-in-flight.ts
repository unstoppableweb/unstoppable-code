const sends = new Map<string, number>();

export function holdChatSend(chatId: string): () => void {
  sends.set(chatId, (sends.get(chatId) ?? 0) + 1);
  let held = true;
  return (): void => {
    if (!held) return;
    held = false;
    const remaining = (sends.get(chatId) ?? 1) - 1;
    if (remaining > 0) sends.set(chatId, remaining);
    else sends.delete(chatId);
  };
}

export function isChatSending(chatId: string): boolean {
  return sends.has(chatId);
}
