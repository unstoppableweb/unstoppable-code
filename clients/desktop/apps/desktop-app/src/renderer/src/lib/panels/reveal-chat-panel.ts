import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  makeWorktreePanelKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
} from '@/stores/panelLayoutStore';
import { ensureWorktreePanelLayout } from './persistence-bridge';
import { revealPanel } from './panel-reveal';

export interface ChatPanelRevealTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface RevealChatPanelOptions {
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 2000;
const POLL_INTERVAL_MS = 25;

function locate(target: ChatPanelRevealTarget): PanelInstanceLocation | null {
  return findPanelByInstanceKey(
    makeWorktreePanelKey(target.projectId, target.worktreeId),
    getPanelInstanceKey({
      kind: 'chat',
      instance: { chatTabId: target.chatId },
    }),
  );
}

export async function revealChatPanel(
  target: ChatPanelRevealTarget,
  options: RevealChatPanelOptions = {},
): Promise<boolean> {
  const ownerKey = makeWorktreePanelKey(target.projectId, target.worktreeId);
  let location = locate(target);
  if (location === null) {
    if (usePanelLayoutStore.getState().layouts[ownerKey] === undefined) {
      await ensureWorktreePanelLayout(ownerKey).catch(() => undefined);
    }
    const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    location = locate(target);
    while (location === null && Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, POLL_INTERVAL_MS);
      });
      location = locate(target);
    }
  }
  if (location === null) return false;
  revealPanel(location);
  return true;
}
