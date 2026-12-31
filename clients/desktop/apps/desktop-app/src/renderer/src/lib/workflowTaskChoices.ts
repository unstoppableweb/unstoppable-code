import { useEffect, useState } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  BOT_PRIMARY_SCOPE_ID,
  isBotId,
  isBotProjectId,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import { getAutomationChatRunModeLabel } from '@canopy/desktop-shared/lib/automations';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import type { PipelineInputTaskPlace } from '@canopy/execution-engine/pipelines/input-pickers';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import type { PipelineTaskChoice } from '@canopy/ui-app/workflows';
import { useProjectsStore } from '@/stores/projectsStore';
import { getWorktreeBranchDisplayName } from './worktreeDisplayName';

/**
 * The least time between Work Entry reads that stale notices ask for: chat
 * activity marks the session stale often.
 */
const REREAD_GAP_MS = 1000;

/** A code project's tasks: its worktrees, by the name the sidebar shows. */
export function worktreeTaskChoices(
  worktrees: readonly WorktreeData[],
): PipelineTaskChoice[] {
  return worktrees.map((worktree) => {
    const branch = getWorktreeBranchDisplayName({
      rawBranch: worktree.branchName,
      worktreeName: worktreeNameOf(worktree),
      hasMultipleBranches: false,
      getBranchDisplayName: (branchName) => branchName,
    });
    return { id: worktree.uuid, name: worktree.label?.trim() || branch };
  });
}

/** A Cowork project's or a Bot's tasks: its Work Entries. */
export async function workEntryTaskChoices(
  projectId: string,
): Promise<PipelineTaskChoice[]> {
  const listed = await window.api.workEntries.list({ projectId });
  return listed.entries.map((entry) => ({
    id: entry.id,
    name: entry.title || entry.id,
  }));
}

/**
 * A Bot's tasks with its Primary chat first (CAN-10659): a schedule's send
 * step takes the Bot's {@link BOT_PRIMARY_SCOPE_ID} scope as its task and
 * posts into the current Primary, so that value reads as "Primary chat".
 */
export function withBotPrimaryTaskChoice(
  choices: readonly PipelineTaskChoice[],
): PipelineTaskChoice[] {
  return [
    {
      id: BOT_PRIMARY_SCOPE_ID,
      name: getAutomationChatRunModeLabel('primary_chat'),
    },
    ...choices.filter((choice) => choice.id !== BOT_PRIMARY_SCOPE_ID),
  ];
}

/**
 * The project a task input's tasks belong to, from the place its steps post
 * to and the values the form holds now: a project's own id, or a Bot's
 * project. `null` when it isn't known yet (an input left blank) or names no
 * Bot.
 */
export function workflowTaskProjectId(
  place: PipelineInputTaskPlace | undefined,
  valueOf: (input: string) => string,
): string | null {
  if (place === undefined) return null;
  const id = ('input' in place ? valueOf(place.input) : place.id).trim();
  if (id === '' || id.includes('${{')) return null;
  if (place.kind === 'project') return id;
  return isBotId(id) ? projectIdForBotId(id) : null;
}

/**
 * The tasks of one project or Bot project: `undefined` while they load,
 * `null` when they can't be listed (no project, an unknown one, or a failed
 * read), so the field stays a text box. Work Entries are read again when the
 * host marks its session stale (an entry created, renamed or archived), so
 * an archived task leaves the list while the picker is open.
 */
export function useWorkflowTaskChoices(
  projectId: string | null,
): readonly PipelineTaskChoice[] | null | undefined {
  const client = useOptionalCanopyClient();
  const project = useProjectsStore((state) =>
    projectId === null
      ? undefined
      : state.projects.find((candidate) => candidate.id === projectId),
  );
  // Work Entries are read over IPC: the projects store doesn't mirror them.
  const workEntryProjectId =
    projectId === null
      ? null
      : project === undefined
        ? isBotProjectId(projectId)
          ? projectId
          : null
        : project.type === 'cowork'
          ? project.id
          : null;
  const [loaded, setLoaded] = useState<{
    readonly projectId: string;
    readonly choices: readonly PipelineTaskChoice[] | null;
  } | null>(null);
  useEffect(() => {
    if (workEntryProjectId === null) return undefined;
    let current = true;
    // One read at a time: stale notices during a read fold into one more
    // read after it, so a burst of notices can't keep the list loading.
    let reading = false;
    let readAgain = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const read = (): void => {
      if (reading) {
        readAgain = true;
        return;
      }
      reading = true;
      void workEntryTaskChoices(workEntryProjectId)
        .then(
          (choices) => {
            if (current) setLoaded({ projectId: workEntryProjectId, choices });
          },
          () => {
            if (current)
              setLoaded({ projectId: workEntryProjectId, choices: null });
          },
        )
        .finally(() => {
          reading = false;
          if (current && readAgain) {
            readAgain = false;
            read();
          }
        });
    };
    const unsubscribe = client?.subscribe('session.snapshot-stale', () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (current) read();
      }, REREAD_GAP_MS);
    });
    read();
    return (): void => {
      current = false;
      if (timer !== null) clearTimeout(timer);
      unsubscribe?.();
    };
  }, [client, workEntryProjectId]);
  if (workEntryProjectId !== null)
    return loaded?.projectId === workEntryProjectId
      ? loaded.choices
      : undefined;
  return project === undefined || project.type === 'cowork'
    ? null
    : worktreeTaskChoices(project.worktrees);
}
