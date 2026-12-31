import type {
  ChatSearchMatchRange,
  ChatSearchSource,
} from '@canopy/desktop-shared/types';
import type { WorktreeUiStatus } from '@/lib/worktree-status';
import type { SettingsSection } from '@/components/settings/SettingsNav';
import type {
  SearchPaletteItemKind,
  SearchPaletteProjectBadge,
} from '@canopy/ui-app/search-palette';
import type { CommandExecutionResult } from './paletteCommands';

type PaletteItemKind = SearchPaletteItemKind;

export interface PaletteProjectBadge extends SearchPaletteProjectBadge {
  repoPath?: string;
}

interface PaletteItemBase {
  id: string;
  title: string;
  subtitle?: string;
  keywords?: string[];
  timestamp?: number;
  archived?: boolean;
  archiveState?: 'archived' | 'deleted';
  statusBadge?: string;
  shortcut?: string;
  project?: PaletteProjectBadge;
  context?: string;
  worktreeStatus?: WorktreeUiStatus;
  providerType?: string | null;
  subtitleMatchRanges?: readonly ChatSearchMatchRange[];
  subtitleReplayBlocked?: boolean;
  titleReplayMasked?: boolean;
  subtitleReplayMasked?: boolean;
  execute: () => Promise<CommandExecutionResult> | CommandExecutionResult;
}

export interface PaletteNavigationByKind {
  command: { type: 'command'; commandKey: string };
  worktree: { type: 'worktree'; projectId: string; worktreeId: string };
  archive: { type: 'archive'; projectId: string; containerId: string };
  chat:
    | { type: 'bot-entry'; projectId: string; worktreeId: string }
    | {
        type: 'chat';
        projectId: string;
        worktreeId: string;
        chatId: string;
        source: Exclude<ChatSearchSource, 'plan'>;
      };
  'chat-content': {
    type: 'chat-content';
    projectId: string;
    worktreeId: string;
    chatId: string;
    source: Exclude<ChatSearchSource, 'plan'>;
  };
  plan: { type: 'plan'; projectId: string; worktreeId: string; planId: string };
  pipeline: { type: 'pipeline'; pipelineId: string; filePath?: string };
  automation: { type: 'automation'; activityId: string };
  watcher: { type: 'watcher'; watcherId: string };
  agent: { type: 'agent'; agentId: string };
  plugin: { type: 'plugin'; marketplaceId: string; pluginName: string };
  skill: { type: 'skill'; sourceId: string; skillName: string };
  setting:
    | { type: 'setting'; section: SettingsSection }
    | { type: 'setting-route'; path: string };
}

export type PaletteItem = {
  [Kind in PaletteItemKind]: PaletteItemBase & {
    kind: Kind;
    navigation: PaletteNavigationByKind[Kind];
  };
}[PaletteItemKind];
