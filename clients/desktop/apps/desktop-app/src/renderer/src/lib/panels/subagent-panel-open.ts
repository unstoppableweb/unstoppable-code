import { isSubagentChatPanelInstance } from '@canopy/protocol';
import type { SubagentChatKind } from '@canopy/agent-transcript';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';
import {
  openContentPanel,
  type ContentPanelIntent,
  type ContentPanelOpenResult,
  type ContentPanelOrigin,
} from './chat-panel-sync';
import {
  subagentChatPanelSeed,
  subagentsPanelSeed,
} from './subagent-panel-identity';
import type { SubagentChatPanelTarget } from './subagent-panel-identity';

export interface SubagentPanelScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export type SubagentPanelIntent =
  | 'auto'
  | { readonly groupId: string; readonly layoutKey?: string };

export interface OpenSubagentPanelOptions {
  readonly intent?: SubagentPanelIntent;
  readonly origin?: ContentPanelOrigin;
}

const FAILED: ContentPanelOpenResult = { status: 'failed' };

function worktreeKeyOf(scope: SubagentPanelScope): string {
  return makeWorktreePanelKey(scope.projectId, scope.worktreeId);
}

function toContentIntent(
  intent: SubagentPanelIntent | undefined,
): ContentPanelIntent {
  if (intent === undefined || intent === 'auto') return { kind: 'auto' };
  return intent.layoutKey === undefined
    ? { kind: 'group', groupId: intent.groupId }
    : { kind: 'group', groupId: intent.groupId, layoutKey: intent.layoutKey };
}

export function openSubagentsPanel(
  scope: SubagentPanelScope,
  options: OpenSubagentPanelOptions = {},
): Promise<ContentPanelOpenResult> {
  const intent = toContentIntent(options.intent);
  return openContentPanel(
    worktreeKeyOf(scope),
    subagentsPanelSeed(),
    options.origin === undefined
      ? { intent }
      : { intent, origin: options.origin },
  );
}

export function openSubagentChatPanel(
  scope: SubagentPanelScope,
  target: {
    readonly rootChatId: string;
    readonly subagentId: string;
    readonly subagentKind: SubagentChatKind;
    readonly title: string;
  },
  options: OpenSubagentPanelOptions = {},
): Promise<ContentPanelOpenResult> {
  const instance = {
    rootChatId: target.rootChatId,
    subagentId: target.subagentId,
    subagentKind: target.subagentKind,
  };
  if (!isSubagentChatPanelInstance(instance)) return Promise.resolve(FAILED);

  const origin = options.origin ?? { chatTabId: target.rootChatId };
  const openOptions = {
    intent: toContentIntent(options.intent),
    origin,
  };
  const seed: SubagentChatPanelTarget = {
    rootChatId: instance.rootChatId,
    subagentId: instance.subagentId,
    subagentKind: instance.subagentKind,
    title: target.title,
  };
  return openContentPanel(worktreeKeyOf(scope), subagentChatPanelSeed(seed), {
    ...openOptions,
  });
}
