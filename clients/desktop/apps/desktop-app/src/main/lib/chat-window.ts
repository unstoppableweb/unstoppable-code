import type { BrowserWindow } from 'electron';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { getMainWindow } from './main-window-focus';

let resolveBotWindow: () => BrowserWindow | null = () => null;

export function setBotWindowResolver(
  resolve: () => BrowserWindow | null,
): void {
  resolveBotWindow = resolve;
}

export function getWindowOfChat({
  projectId,
}: {
  readonly projectId: string;
}): BrowserWindow | null {
  return (
    (isBotProjectId(projectId) ? resolveBotWindow() : null) ?? getMainWindow()
  );
}
