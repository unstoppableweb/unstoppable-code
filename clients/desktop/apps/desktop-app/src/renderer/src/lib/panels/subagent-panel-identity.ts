import { clampPanelTitle, type SubagentKind } from '@canopy/protocol';
import type { ContentPanelSeed } from './chat-panel-sync';

export const SUBAGENTS_PANEL_TITLE = 'Subagents';
export const SUBAGENT_CHAT_PANEL_FALLBACK_TITLE = 'Subagent';
export const SUBAGENTS_PANEL_ID = 'panel-subagents';

export interface SubagentChatPanelTarget {
  readonly rootChatId: string;
  readonly subagentId: string;
  readonly subagentKind: SubagentKind;
  readonly title: string;
}

export function subagentsPanelSeed(): ContentPanelSeed {
  return {
    kind: 'subagents',
    panelId: SUBAGENTS_PANEL_ID,
    title: SUBAGENTS_PANEL_TITLE,
    instance: {},
  };
}

export function subagentChatPanelIdFor(
  rootChatId: string,
  subagentId: string,
): string {
  const safeIdentity = `${rootChatId}-${subagentId}`.replace(
    /[^A-Za-z0-9_-]/g,
    '_',
  );
  return `panel-subagent-chat-${safeIdentity}`;
}

export function subagentChatPanelTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed.length === 0
    ? SUBAGENT_CHAT_PANEL_FALLBACK_TITLE
    : clampPanelTitle(trimmed);
}

export function subagentChatPanelSeed(
  target: SubagentChatPanelTarget,
): ContentPanelSeed {
  return {
    kind: 'subagent-chat',
    panelId: subagentChatPanelIdFor(target.rootChatId, target.subagentId),
    title: subagentChatPanelTitle(target.title),
    instance: {
      rootChatId: target.rootChatId,
      subagentId: target.subagentId,
      subagentKind: target.subagentKind,
    },
  };
}
