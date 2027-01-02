import type { WorkspaceKind } from '@canopy/ui-shared/components';
import { WORKFLOW_TYPE_TAB_LABELS } from '@canopy/ui-shared/lib/workflow-labels';
import { MODEL_PRESET_LABEL_PLURAL } from '@canopy/ui-shared/lib/model-preset-labels';

export type SearchPaletteItemKind =
  | 'command'
  | 'worktree'
  | 'archive'
  | 'chat'
  | 'chat-content'
  | 'plan'
  | 'pipeline'
  | 'automation'
  | 'watcher'
  | 'agent'
  | 'plugin'
  | 'skill'
  | 'setting';

export interface SearchPaletteProjectBadge {
  readonly kind: WorkspaceKind;
  readonly color: string;
  readonly temporary: boolean;
  readonly avatarUrl?: string;
}

export interface SearchPaletteMatchRange {
  readonly start: number;
  readonly end: number;
}

export interface SearchPaletteItem {
  readonly id: string;
  readonly kind: SearchPaletteItemKind;
  readonly title: string;
  readonly subtitle?: string;
  readonly keywords?: readonly string[];
  readonly timestamp?: number;
  readonly archived?: boolean;
  readonly archiveState?: 'archived' | 'deleted';
  readonly statusBadge?: string;
  readonly shortcut?: string;
  readonly project?: SearchPaletteProjectBadge;
  readonly context?: string;
  readonly subtitleMatchRanges?: readonly SearchPaletteMatchRange[];
  readonly titleReplayMasked?: boolean;
}

export interface SearchPaletteSectionMeta {
  readonly id: string;
  readonly label: string;
}

export const SEARCH_PALETTE_SECTION_BY_KIND: Readonly<
  Record<SearchPaletteItemKind, SearchPaletteSectionMeta>
> = {
  chat: { id: 'chats', label: 'Chats' },
  worktree: { id: 'worktrees', label: 'Worktrees' },
  archive: { id: 'archives', label: 'Archived and deleted' },
  plan: { id: 'plans', label: 'Plans' },
  pipeline: { id: 'pipelines', label: WORKFLOW_TYPE_TAB_LABELS.pipeline },
  automation: {
    id: 'automations',
    label: WORKFLOW_TYPE_TAB_LABELS.automation,
  },
  watcher: { id: 'watchers', label: 'Watchers' },
  agent: { id: 'agents', label: MODEL_PRESET_LABEL_PLURAL },
  plugin: { id: 'plugins', label: 'Plugins' },
  skill: { id: 'skills', label: 'Skills' },
  setting: { id: 'settings', label: 'Settings' },
  command: { id: 'commands', label: 'Commands' },
  'chat-content': { id: 'transcripts', label: 'In content' },
};

export const SEARCH_PALETTE_SECTION_ORDER: readonly SearchPaletteItemKind[] = [
  'chat',
  'worktree',
  'archive',
  'plan',
  'pipeline',
  'automation',
  'watcher',
  'agent',
  'plugin',
  'skill',
  'setting',
  'command',
  'chat-content',
];

export const SEARCH_PALETTE_SECTION_CAP = 6;

export const SEARCH_PALETTE_RECENT_CAP = 8;
