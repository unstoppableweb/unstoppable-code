import { registerPairedTeardown } from '@/lib/paired-teardown';

/**
 * The paired chat this window last acknowledged as shown (CAN-7866), as
 * `<task>/<chat>`, or null once its panels showed none. Every acknowledgement
 * of the shown paired chat records it, and the panel-layout trigger sends
 * only when the chat its panels show differs from it: a layout change that
 * keeps the same chat on screen, such as a resize, sends nothing, so a raise
 * on that chat waits for the next view.
 */
let lastShownPairedChat: string | null = null;

export function lastAcknowledgedShownPairedChat(): string | null {
  return lastShownPairedChat;
}

export function noteShownPairedChat(key: string | null): void {
  lastShownPairedChat = key;
}

// It names a paired computer's chat: it goes with that computer's access.
registerPairedTeardown('last acknowledged shown paired chat', (drops) => {
  if (lastShownPairedChat !== null && drops(lastShownPairedChat))
    lastShownPairedChat = null;
});
