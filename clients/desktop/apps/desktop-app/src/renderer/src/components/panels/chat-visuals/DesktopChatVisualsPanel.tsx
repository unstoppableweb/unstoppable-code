import type { JSX } from 'react';
import { ChatVisualsPanel } from '@canopy/ui-app';
import { desktopChatVisualsKey } from '@/lib/desktop-chat-visuals-key';

export interface DesktopChatVisualsPanelProps {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export function DesktopChatVisualsPanel(
  props: DesktopChatVisualsPanelProps,
): JSX.Element {
  return <ChatVisualsPanel sourceKey={desktopChatVisualsKey(props)} />;
}
