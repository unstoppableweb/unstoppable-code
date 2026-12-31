import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import type { Toast, ToastCategory } from '@/stores/toastStore';

export function toastMessageReplayClass(
  type: Toast['type'],
  category?: ToastCategory,
  blockMessageFromReplay = false,
): string {
  return blockMessageFromReplay ||
    type === 'error' ||
    category === 'Chat' ||
    category === 'Hook'
    ? POSTHOG_REPLAY_BLOCK_CLASS
    : '';
}
