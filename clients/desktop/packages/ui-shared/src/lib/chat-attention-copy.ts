import { isOrchestratorLabel } from '@canopy/protocol';

export type UnreadChatToastReason = 'activity' | 'plan' | 'question';
export type UnreadChatAlertReason = UnreadChatToastReason | 'approval';

export function chatAttentionDelivery(options: {
  readonly chatInView: boolean;
  readonly windowFocused: boolean;
}): { readonly toast: boolean; readonly systemNotification: boolean } {
  return {
    toast: !options.chatInView,
    systemNotification: !(options.chatInView && options.windowFocused),
  };
}

export function getUnreadChatLabel(chatTitle: string | undefined): string {
  const trimmed = chatTitle?.trim();
  if (!trimmed) return '';
  const normalized = trimmed.toLowerCase();
  if (normalized === 'new chat' || isOrchestratorLabel(normalized)) return '';
  return `: ${trimmed}`;
}

export function getUnreadChatFallbackMessage(options: {
  reason: UnreadChatAlertReason;
  chatLabel: string;
  worktreeName: string | undefined;
}): string {
  const where =
    options.worktreeName === undefined ? '' : ` in ${options.worktreeName}`;
  if (options.reason === 'plan') {
    return `Plan ready for review${where}${options.chatLabel}`;
  }
  if (options.reason === 'question') {
    return `Question waiting${where}${options.chatLabel}`;
  }
  if (options.reason === 'approval') {
    return `Approval needed${where}${options.chatLabel}`;
  }
  return `New chat activity${where}${options.chatLabel}`;
}
