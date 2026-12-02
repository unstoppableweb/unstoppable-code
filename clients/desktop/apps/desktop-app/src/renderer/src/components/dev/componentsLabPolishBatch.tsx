import type { ComponentsLabEntry } from './componentsLabCatalog';
import {
  ChatEmptyStateSpecimen,
  SettingsLoadMoreRowSpecimen,
} from './componentsLabPolishBatchSpecimens';

/** Shared parts added in the 2026-11-30 settings and chat polish batch. */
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
