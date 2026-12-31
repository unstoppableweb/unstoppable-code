'use client';

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import {
  SearchPalette,
  buildSnapshotSearchPaletteItems,
  type SearchPaletteActivation,
  type SearchPaletteScopeId,
  type SnapshotSearchPaletteItem,
} from '@canopy/ui-app/search-palette';
import { matchesShortcut } from '@canopy/ui-shared/lib/shortcuts';
import { useSidebarValue } from './use-sidebar-live-source';
import { useSidebarSearchInventory } from './use-sidebar-search-inventory';

const OPENED: SearchPaletteActivation = { closePalette: true };

function RemoteControlSearchPalette({
  onClose,
}: {
  readonly onClose: () => void;
}): JSX.Element {
  const value = useSidebarValue();
  const { snapshot, candidates, contextWorkspaces } =
    useSidebarSearchInventory(value);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<SearchPaletteScopeId>('all');
  const items = useMemo(
    () =>
      buildSnapshotSearchPaletteItems({
        workspaces: contextWorkspaces,
        worktrees: snapshot.worktrees,
        standaloneChats: snapshot.standaloneChats,
        chats: candidates,
      }),
    [snapshot, candidates, contextWorkspaces],
  );
  const { onChatSearchSelect } = value;
  const { onSelect } = value.surfaceProps;
  const openItem = useCallback(
    (item: SnapshotSearchPaletteItem): SearchPaletteActivation => {
      const { target } = item;
      if (target.type === 'chat') {
        onChatSearchSelect(target.result);
      } else {
        onSelect?.({
          kind: 'worktree',
          workspaceLocalId: target.workspaceLocalId,
          worktreeLocalId: target.worktreeLocalId,
        });
      }
      return OPENED;
    },
    [onChatSearchSelect, onSelect],
  );
  return (
    <SearchPalette
      query={query}
      onQueryChange={setQuery}
      scope={scope}
      onScopeChange={setScope}
      items={items}
      onActivate={openItem}
      onClose={onClose}
    />
  );
}

export function RemoteControlSearchPaletteHost(): JSX.Element | null {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (!matchesShortcut(event, 'open-command-palette')) return;
      event.preventDefault();
      setOpen((current) => !current);
    };
    window.addEventListener('keydown', handleKeyDown);
    return (): void => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);
  const close = useCallback((): void => setOpen(false), []);
  return open ? <RemoteControlSearchPalette onClose={close} /> : null;
}
