import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { deriveWorktreeChatName } from '@canopy/desktop-shared/lib/worktree-chat-name';
import type {
  PersistedChatTab,
  SidebarItem,
} from '@canopy/desktop-shared/types';
import { useChatStore } from '@/stores/chatStore';
import { useSidebarProjects } from './sidebar-projects';

type ChatNameTab = Pick<
  PersistedChatTab,
  'kind' | 'title' | 'description' | 'customTitle' | 'createdAt'
>;

const EMPTY_NAMINGS: Readonly<Record<string, WorktreeRowNaming>> = {};
const EMPTY_LIVE_NAMES: Readonly<Record<string, string | null>> = {};

const liveNamesByTabs = new WeakMap<readonly ChatNameTab[], string | null>();

function liveChatName(tabs: readonly ChatNameTab[]): string | null {
  const known = liveNamesByTabs.get(tabs);
  if (known !== undefined) return known;
  const name = deriveWorktreeChatName(tabs) ?? null;
  liveNamesByTabs.set(tabs, name);
  return name;
}

export function liveWorktreeChatNames(
  worktreeChats: Readonly<Record<string, { tabs: readonly ChatNameTab[] }>>,
): Record<string, string | null> {
  const names: Record<string, string | null> = {};
  for (const [key, chats] of Object.entries(worktreeChats)) {
    names[key] = liveChatName(chats.tabs);
  }
  return names;
}

export interface WorktreeRowNaming {
  readonly title: string | undefined;
}

export function deriveWorktreeRowNaming({
  storedLabel,
  chatName,
}: {
  storedLabel: string | undefined;
  chatName: string | undefined;
}): WorktreeRowNaming {
  if (storedLabel?.trim()) return { title: undefined };
  return { title: chatName };
}

export function deriveWorktreeRowNamings(
  live: Readonly<Record<string, string | null>>,
  projects: readonly SidebarItem[],
): Record<string, WorktreeRowNaming> {
  const namings: Record<string, WorktreeRowNaming> = {};
  for (const project of projects) {
    if (project.type === 'cowork') continue;
    for (const worktree of project.worktrees) {
      const key = `${project.id}/${worktree.uuid}`;
      const chatName =
        (key in live ? live[key] : worktree.chatBadges?.chatName?.trim()) ||
        undefined;
      namings[key] = deriveWorktreeRowNaming({
        storedLabel: worktree.label,
        chatName,
      });
    }
  }
  return namings;
}

export function useWorktreeRowNamings(
  enabled: boolean,
): Readonly<Record<string, WorktreeRowNaming>> {
  const live = useChatStore(
    useShallow((state) =>
      enabled ? liveWorktreeChatNames(state.worktreeChats) : EMPTY_LIVE_NAMES,
    ),
  );
  const projects = useSidebarProjects();
  return useMemo(
    () => (enabled ? deriveWorktreeRowNamings(live, projects) : EMPTY_NAMINGS),
    [enabled, live, projects],
  );
}
