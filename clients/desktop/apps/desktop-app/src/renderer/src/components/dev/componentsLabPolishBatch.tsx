import type { ComponentsLabEntry } from './componentsLabCatalog';
import {
  ChatEmptyStateSpecimen,
  ChatTranscriptSkeletonSpecimen,
  PanelTabActionSpecimen,
  PanelTabLabelSkeletonSpecimen,
  SettingsLoadMoreRowSpecimen,
} from './componentsLabPolishBatchSpecimens';

export const POLISH_BATCH_LAB_ENTRIES: readonly ComponentsLabEntry[] = [
  {
    id: 'chat-empty-state',
    name: 'Chat empty state',
    group: 'Unified',
    note: 'A chat with no messages yet, on desktop and the web: the shared EmptyState in its subtle tone, words only.',
    source: 'packages/ui-shared/src/components/chat/ChatEmptyState.tsx',
    prs: [],
    View: ChatEmptyStateSpecimen,
  },
  {
    id: 'chat-transcript-skeleton',
    name: 'Chat transcript skeleton',
    group: 'Unified',
    note: 'A chat whose transcript or whose worktree chat list has not arrived: the real message rows from samples inside the measured Skeleton. Mounted on the web; desktop reads its chats locally.',
    source: 'packages/ui-app/src/code/ChatTranscriptSkeleton.tsx',
    prs: [],
    View: ChatTranscriptSkeletonSpecimen,
  },
  {
    id: 'panel-tab-action',
    name: 'Panel tab action',
    group: 'Unified',
    note: "One icon action inside a panel tab: a Bot's Primary chat tab opens its Work.",
    source: 'packages/ui-shared/src/components/panels/PanelTabActionButton.tsx',
    prs: [],
    View: PanelTabActionSpecimen,
  },
  {
    id: 'panel-tab-label-skeleton',
    name: 'Panel tab label skeleton',
    group: 'Unified',
    note: "A panel tab whose chat isn't known yet: one measured bar in place of a stand-in title. Mounted on the web.",
    source:
      'packages/ui-shared/src/components/panels/PanelTabLabelSkeleton.tsx',
    prs: [],
    View: PanelTabLabelSkeletonSpecimen,
  },
  {
    id: 'settings-load-more-row',
    name: 'Settings load more row',
    group: 'Unified',
    note: 'Load more as the last row of a paged settings list (Invoices): a down chevron in the mark column, a spinner in its place while the next page loads.',
    source:
      'packages/ui-shared/src/components/settings/SettingsLoadMoreRow.tsx',
    prs: [],
    View: SettingsLoadMoreRowSpecimen,
  },
];
