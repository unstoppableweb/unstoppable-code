import { registerPairedTeardown } from '@/lib/paired-teardown';

let lastShownPairedChat: string | null = null;

export function lastAcknowledgedShownPairedChat(): string | null {
  return lastShownPairedChat;
}

export function noteShownPairedChat(key: string | null): void {
  lastShownPairedChat = key;
}

registerPairedTeardown('last acknowledged shown paired chat', (drops) => {
  if (lastShownPairedChat !== null && drops(lastShownPairedChat))
    lastShownPairedChat = null;
});
