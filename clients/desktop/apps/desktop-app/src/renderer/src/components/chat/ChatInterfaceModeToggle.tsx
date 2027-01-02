import type { JSX } from 'react';
import type { ChatInterfaceMode } from '@canopy/desktop-shared/types';
import { CHAT_LABEL } from '@canopy/protocol';
import { SegmentedControl } from '@canopy/ui-shared/components';
import {
  AutoIcon,
  ChatIcon,
  TerminalBorderedIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useClaudeTuiChatsEnabled } from '@/lib/claude-tui-chats';
import {
  CHAT_INTERFACE_MODE_DESCRIPTIONS,
  CHAT_INTERFACE_MODE_NAMES,
  resolveChatInterfaceModeOptions,
  type ChatInterfaceModeControl,
} from './chatInterfaceModes';

const TOOLTIP_CANOPY = CHAT_INTERFACE_MODE_NAMES.canopy;
const TOOLTIP_CLAUDE_CODE = CHAT_INTERFACE_MODE_NAMES['claude-code'];
const TOOLTIP_AUTO = `Auto: ${CHAT_INTERFACE_MODE_DESCRIPTIONS.auto}`;

const MODE_SEGMENTS: Record<
  ChatInterfaceMode,
  { readonly label: string; readonly icon: JSX.Element }
> = {
  canopy: {
    label: TOOLTIP_CANOPY,
    icon: <ChatIcon size={16} aria-hidden="true" />,
  },
  auto: {
    label: TOOLTIP_AUTO,
    icon: <AutoIcon size={16} aria-hidden="true" />,
  },
  'claude-code': {
    label: TOOLTIP_CLAUDE_CODE,
    icon: <TerminalBorderedIcon size={16} aria-hidden="true" />,
  },
};

export interface ChatInterfaceModeToggleProps extends ChatInterfaceModeControl {
  readonly floating?: boolean;
}

export function ChatInterfaceModeToggle({
  floating = false,
  ...control
}: ChatInterfaceModeToggleProps): JSX.Element | null {
  const claudeTuiChatsEnabled = useClaudeTuiChatsEnabled();
  if (!control.providerIsClaude || !claudeTuiChatsEnabled) {
    return null;
  }

  return (
    <SegmentedControl
      semantics="toggle"
      width="content"
      touchTarget
      floating={floating}
      label={`${CHAT_LABEL} interface mode`}
      value={control.mode}
      dataTestId="chat-interface-mode-toggle"
      onChange={(next): void => {
        if (next !== control.mode) control.onChange(next);
      }}
      options={resolveChatInterfaceModeOptions(control).map((option) => ({
        value: option.mode,
        label: MODE_SEGMENTS[option.mode].label,
        icon: MODE_SEGMENTS[option.mode].icon,
        tooltip: option.busyReason ?? MODE_SEGMENTS[option.mode].label,
        unavailable: option.disabled,
        dataTestId: `chat-interface-mode-toggle-${option.mode}`,
      }))}
    />
  );
}
