import { useEffect, useMemo, useRef } from 'react';
import {
  LIVE_SHARE_MAX_TITLES_PER_REQUEST,
  type LiveShareEntryRef,
} from '@canopy/protocol/live-share';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  CoworkWorkEntryMeta,
  SidebarItem,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useWorktreeRowNamings } from '@/components/sidebar/worktreeChatNames';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import {
  getSidebarProjectEntries,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import { useLiveShareOwnerAvailable } from './useLiveShareOwnerAvailable';

let rowTitles: ReadonlyMap<string, string> = new Map();

function titleKey(projectId: string, entryId: string): string {
  return `${projectId}/${entryId}`;
}

const MAX_TITLE_LENGTH = 256;

function boundedTitle(title: string): string {
  return title.trim().slice(0, MAX_TITLE_LENGTH);
}

type CoworkEntryLists = Pick<
  ReturnType<typeof useStandaloneChatStore.getState>,
  'activeChatProjectId' | 'workEntries' | 'sidebarEntriesByProject'
>;

export function liveShareEntryRef(
  project: SidebarItem,
  entryId: string,
  rowTitle?: string,
): LiveShareEntryRef {
  if (project.type === 'cowork') {
    const listedTitle = (): string =>
      getSidebarProjectEntries(
        useStandaloneChatStore.getState(),
        project.id,
      ).find((item) => item.id === entryId)?.title ?? '';
    return {
      kind: 'coworkEntry',
      projectId: project.id,
      entryId,
      title:
        boundedTitle(rowTitle ?? '') ||
        boundedTitle(listedTitle()) ||
        boundedTitle(project.name) ||
        'Untitled',
    };
  }
  const worktree = project.worktrees.find((item) => item.uuid === entryId);
  const title =
    boundedTitle(rowTitle ?? '') ||
    boundedTitle(worktree?.label ?? '') ||
    boundedTitle(worktree?.displayName || project.name) ||
    'Untitled';
  return { kind: 'worktree', projectId: project.id, entryId, title };
}

export function currentLiveShareRowTitle(
  projectId: string,
  entryId: string,
): string | undefined {
  return rowTitles.get(titleKey(projectId, entryId));
}

function allEntries(
  projects: readonly SidebarItem[],
  namingTitle: (projectId: string, entryId: string) => string | undefined,
  lists: CoworkEntryLists,
): Map<string, LiveShareEntryRef> {
  const entries = new Map<string, LiveShareEntryRef>();
  for (const project of projects) {
    if (project.type === 'cowork') {
      if (isBotProjectId(project.id)) continue;
      for (const entry of getSidebarProjectEntries(lists, project.id))
        entries.set(
          titleKey(project.id, entry.id),
          liveShareEntryRef(project, entry.id, entry.title),
        );
      continue;
    }
    for (const worktree of project.worktrees)
      entries.set(
        titleKey(project.id, worktree.uuid),
        liveShareEntryRef(
          project,
          worktree.uuid,
          namingTitle(project.id, worktree.uuid),
        ),
      );
  }
  return entries;
}

const FIRST_SEND_DELAY_MS = 10_000;
const RETRY_DELAY_MS = 60_000;

const NO_ENTRIES: ReadonlyMap<string, LiveShareEntryRef> = new Map();
const NO_WORK_ENTRIES: CoworkWorkEntryMeta[] = [];
const NO_SIDEBAR_ENTRIES: Record<string, CoworkWorkEntryMeta[]> = {};

async function sendTitles(
  entries: readonly LiveShareEntryRef[],
): Promise<boolean> {
  try {
    const result = await window.api.liveShare.owner({
      type: 'titles',
      entries: [...entries],
    });
    return result.ok;
  } catch (error) {
    reportClientAppError(error, { source: 'live-share-owner' });
    return false;
  }
}

export function useLiveShareTitleSync(): void {
  const available = useLiveShareOwnerAvailable();
  const earlyAccess = useLabsExperimentEnabled('sidebar');
  const namings = useWorktreeRowNamings(earlyAccess && available);
  const projects = useProjectsStore((state) => state.projects);
  const activeChatProjectId = useStandaloneChatStore((state) =>
    available ? state.activeChatProjectId : '',
  );
  const workEntries = useStandaloneChatStore((state) =>
    available ? state.workEntries : NO_WORK_ENTRIES,
  );
  const sidebarEntriesByProject = useStandaloneChatStore((state) =>
    available ? state.sidebarEntriesByProject : NO_SIDEBAR_ENTRIES,
  );
  const entries = useMemo(
    () =>
      available
        ? allEntries(
            projects,
            (projectId, entryId) => namings[`${projectId}/${entryId}`]?.title,
            { activeChatProjectId, workEntries, sidebarEntriesByProject },
          )
        : NO_ENTRIES,
    [
      available,
      namings,
      projects,
      activeChatProjectId,
      workEntries,
      sidebarEntriesByProject,
    ],
  );
  const latest = useRef(entries);
  latest.current = entries;
  const sent = useRef<Map<string, string> | null>(null);
  const inflight = useRef(new Map<string, string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generation = useRef(0);

  useEffect(() => {
    rowTitles = new Map(
      [...entries].map(([key, entry]) => [key, entry.title] as const),
    );
  }, [entries]);

  const sync = useRef((): void => undefined);
  sync.current = (): void => {
    const taken = sent.current;
    if (taken === null) return;
    const owed = [...latest.current].filter(
      ([key, entry]) =>
        taken.get(key) !== entry.title &&
        inflight.current.get(key) !== entry.title,
    );
    if (owed.length === 0) return;
    const run = generation.current;
    for (
      let start = 0;
      start < owed.length;
      start += LIVE_SHARE_MAX_TITLES_PER_REQUEST
    ) {
      const chunk = owed.slice(
        start,
        start + LIVE_SHARE_MAX_TITLES_PER_REQUEST,
      );
      for (const [key, entry] of chunk) inflight.current.set(key, entry.title);
      void sendTitles(chunk.map(([, entry]) => entry)).then((ok) => {
        if (run !== generation.current) return;
        for (const [key, entry] of chunk) {
          if (inflight.current.get(key) === entry.title)
            inflight.current.delete(key);
          if (ok) sent.current?.set(key, entry.title);
        }
        if (!ok && timer.current === null)
          timer.current = setTimeout(() => {
            timer.current = null;
            sync.current();
          }, RETRY_DELAY_MS);
      });
    }
  };

  useEffect(() => {
    if (!available) {
      generation.current += 1;
      sent.current = null;
      inflight.current.clear();
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      return;
    }
    if (sent.current === null) {
      timer.current ??= setTimeout(() => {
        timer.current = null;
        sent.current = new Map();
        sync.current();
      }, FIRST_SEND_DELAY_MS);
      return;
    }
    sync.current();
  }, [available, entries]);

  useEffect(
    () => (): void => {
      generation.current += 1;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    },
    [],
  );
}
