import type { SendWhileRunning } from '@canopy/protocol/remote-control/shell';

export function defaultChatPlaceholder(
  slashEnabled: boolean,
  fileMentionsEnabled: boolean,
  isPhone: boolean = false,
): string {
  if (isPhone) {
    if (slashEnabled) return 'Ask anything, / for skills';
    if (fileMentionsEnabled) return 'Ask anything';
    return 'Send a message';
  }
  if (slashEnabled && fileMentionsEnabled) {
    return '@ to mention, / skills and commands';
  }
  if (fileMentionsEnabled) return 'Send a message, @ to mention';
  if (slashEnabled) return 'Send a message, / skills and commands';
  return 'Send a message';
}

export function runningTurnPlaceholder(
  mode: SendWhileRunning,
  isPhone: boolean = false,
): string {
  if (mode === 'steer') {
    return isPhone ? 'Steer this reply…' : 'Type to steer this reply…';
  }
  return isPhone ? 'Queue a follow-up…' : 'Type to queue a follow-up message…';
}
