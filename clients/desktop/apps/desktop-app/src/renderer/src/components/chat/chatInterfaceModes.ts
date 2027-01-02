import type {
  ChatInterfaceMode,
  ClaudeTerminalTurnState,
} from '@canopy/desktop-shared/types';
import { brandText } from '@/lib/brand';

export interface ChatInterfaceModeControl {
  mode: ChatInterfaceMode;
  onChange: (next: ChatInterfaceMode) => void;
  providerIsClaude: boolean;
  canopyNativeBusy: boolean;
  claudeTerminalTurnState?: ClaudeTerminalTurnState;
  claudeTerminalBusy?: boolean;
}

export const CHAT_INTERFACE_MODE_NAMES: Record<ChatInterfaceMode, string> = {
  canopy: brandText.appName,
  auto: 'Auto',
  'claude-code': 'Claude Code',
};

export const CHAT_INTERFACE_MODE_DESCRIPTIONS: Record<
  ChatInterfaceMode,
  string
> = {
  canopy: 'Chat view',
  auto: `${brandText.appName} viewing, terminal execution`,
  'claude-code': 'Terminal',
};

export const CHAT_INTERFACE_MODE_BUSY_REASONS = {
  canopyTurn: `Claude Code is available when the ${brandText.appName} turn is idle.`,
  autoCanopyTurn: `Auto mode is available when the ${brandText.appName} turn is idle.`,
  terminalTurn: `${brandText.appName} is available when the Claude Code turn is idle.`,
} as const;

export const CHAT_INTERFACE_MODE_ORDER: readonly ChatInterfaceMode[] = [
  'canopy',
  'auto',
  'claude-code',
];

export interface ChatInterfaceModeOption {
  mode: ChatInterfaceMode;
  active: boolean;
  disabled: boolean;
  busyReason?: string;
}

export function resolveChatInterfaceModeOptions(
  control: ChatInterfaceModeControl,
): ChatInterfaceModeOption[] {
  const {
    mode,
    canopyNativeBusy,
    claudeTerminalTurnState,
    claudeTerminalBusy,
  } = control;
  const terminalBusy =
    claudeTerminalBusy ??
    (claudeTerminalTurnState === 'starting' ||
      claudeTerminalTurnState === 'running' ||
      claudeTerminalTurnState === 'cleaning_up');
  const canopyTurnBusy = mode === 'canopy' && canopyNativeBusy;
  return CHAT_INTERFACE_MODE_ORDER.map((option): ChatInterfaceModeOption => {
    if (option === 'canopy') {
      const disabled = terminalBusy || canopyTurnBusy;
      return {
        mode: option,
        active: mode === option,
        disabled,
        ...(disabled
          ? {
              busyReason: terminalBusy
                ? CHAT_INTERFACE_MODE_BUSY_REASONS.terminalTurn
                : CHAT_INTERFACE_MODE_BUSY_REASONS.canopyTurn,
            }
          : {}),
      };
    }
    return {
      mode: option,
      active: mode === option,
      disabled: canopyNativeBusy,
      ...(canopyNativeBusy
        ? {
            busyReason:
              option === 'auto'
                ? CHAT_INTERFACE_MODE_BUSY_REASONS.autoCanopyTurn
                : CHAT_INTERFACE_MODE_BUSY_REASONS.canopyTurn,
          }
        : {}),
    };
  });
}
