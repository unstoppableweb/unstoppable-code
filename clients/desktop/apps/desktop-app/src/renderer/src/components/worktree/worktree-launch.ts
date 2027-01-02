import type {
  MultiRepoSidebarItem,
  ScriptRunResponse,
  SidebarItem,
  SingleRepoSidebarItem,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isRemoteWindow } from '@/client/relay-call';
import {
  buildScriptEntries,
  findLaunchEntry,
  launchScriptsProject,
  type ScriptEntry,
} from '@/components/activity/script-utils';
import type { AppliedProjectWorktreeScripts } from '@/lib/projectWorktreeScripts';
import {
  isScriptRunActive,
  useScriptsStore,
  type ScriptRunState,
} from '@/stores/scriptsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useGitHubStore } from '@/stores/githubStore';

const NO_LAUNCH_COMMAND = 'This worktree has no launch command';
const LAUNCH_UNREADABLE = "Couldn't read this worktree's launch command";

type CodeProject = SingleRepoSidebarItem | MultiRepoSidebarItem;

export async function readFreshLaunchProject(
  projectId: string,
  worktreeId: string,
): Promise<CodeProject | null> {
  const read = await useProjectsStore
    .getState()
    .ensureWorktreeEffective(projectId, [worktreeId]);
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === projectId);
  const own =
    project && project.type !== 'cowork'
      ? project.worktreeEffective?.[worktreeId]
      : undefined;
  if (!read || !project || project.type === 'cowork' || !own) {
    useGitHubStore.getState().addToast(LAUNCH_UNREADABLE, 'warning');
    return null;
  }
  return launchScriptsProject(project, worktreeId);
}

const pendingLaunches = new Set<string>();

export async function guardWorktreeLaunch(
  projectId: string,
  worktreeId: string,
  launch: () => Promise<void>,
): Promise<void> {
  const key = `${projectId}/${worktreeId}`;
  if (pendingLaunches.has(key)) return;
  pendingLaunches.add(key);
  try {
    await launch();
  } finally {
    pendingLaunches.delete(key);
  }
}

export function launchWorktreeFresh(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  return guardWorktreeLaunch(projectId, worktreeId, async () => {
    const project = await readFreshLaunchProject(projectId, worktreeId);
    if (!project) return;
    const entry = resolveWorktreeLaunchEntry(
      project,
      worktreeId,
      useProjectsStore.getState().appliedProjectWorktreeScripts,
    );
    if (!entry) {
      useGitHubStore.getState().addToast(NO_LAUNCH_COMMAND, 'warning');
      return;
    }
    const runs = useScriptsStore.getState().runs[`${projectId}/${worktreeId}`];
    if (isWorktreeLaunchActive(entry, runs)) return;
    runWorktreeLaunch(projectId, worktreeId, entry);
  });
}

export function resolveWorktreeLaunchEntry(
  project: SidebarItem,
  worktreeId: string,
  appliedProjectWorktreeScripts: AppliedProjectWorktreeScripts,
): ScriptEntry | undefined {
  return findLaunchEntry(
    buildScriptEntries(
      project.type === 'cowork'
        ? project
        : launchScriptsProject(project, worktreeId),
      worktreeId,
      appliedProjectWorktreeScripts,
    ),
  );
}

export function isWorktreeLaunchActive(
  launchEntry: ScriptEntry | undefined,
  runs: Readonly<Record<string, ScriptRunState>> | undefined,
): boolean {
  if (!launchEntry || !runs) return false;
  if (launchEntry.onRun) {
    return Object.values(runs).some(
      (run) => run.lifecycle === 'launch' && isScriptRunActive(run.status),
    );
  }
  const existingRun = runs[launchEntry.script.scriptKey];
  return existingRun ? isScriptRunActive(existingRun.status) : false;
}

export function runWorktreeLaunch(
  projectId: string,
  worktreeId: string,
  launchEntry: ScriptEntry,
): void {
  if (launchEntry.onRun) {
    void launchEntry.onRun().catch(() => undefined);
    return;
  }
  const request = launchEntry.request;
  if (!request) return;
  const scriptKey = launchEntry.script.scriptKey;
  useScriptsStore
    .getState()
    .startRun(projectId, worktreeId, launchEntry.script);
  void window.api
    .runScript(request)
    .then((response: ScriptRunResponse) => {
      useScriptsStore
        .getState()
        .completeRun(projectId, worktreeId, scriptKey, response);
    })
    .catch((cause: unknown) => {
      useScriptsStore.getState().completeRun(projectId, worktreeId, scriptKey, {
        success: false,
        exitCode: null,
        output:
          cause instanceof Error ? cause.message : 'Script execution failed',
        timedOut: false,
        durationMs: 0,
      });
    });
}

export function indexActiveScriptRuns(
  runs: Readonly<Record<string, Readonly<Record<string, ScriptRunState>>>>,
): Record<string, string> {
  const index: Record<string, string> = {};
  for (const [worktreeKey, worktreeRuns] of Object.entries(runs)) {
    for (const [scriptKey, run] of Object.entries(worktreeRuns)) {
      if (isScriptRunActive(run.status)) {
        index[`${worktreeKey}\u0000${scriptKey}`] = run.lifecycle;
      }
    }
  }
  return index;
}

export function isWorktreeLaunchActiveInIndex(
  launchEntry: ScriptEntry | undefined,
  index: Readonly<Record<string, string>>,
  worktreeKey: string,
): boolean {
  if (!launchEntry) return false;
  const prefix = `${worktreeKey}\u0000`;
  if (launchEntry.onRun) {
    return Object.entries(index).some(
      ([key, lifecycle]) => key.startsWith(prefix) && lifecycle === 'launch',
    );
  }
  return `${prefix}${launchEntry.script.scriptKey}` in index;
}

export function worktreesWithActiveRun(
  index: Readonly<Record<string, string>>,
  lifecycle: ScriptRunState['lifecycle'],
): Set<string> {
  const keys = new Set<string>();
  for (const [key, runLifecycle] of Object.entries(index)) {
    if (runLifecycle !== lifecycle) continue;
    keys.add(key.slice(0, key.indexOf('\u0000')));
  }
  return keys;
}

export function worktreesWithStoppableScripts(
  runs: Readonly<Record<string, Readonly<Record<string, ScriptRunState>>>>,
): string[] {
  return Object.entries(runs)
    .filter(([, worktreeRuns]) =>
      Object.values(worktreeRuns).some((run) => run.status === 'running'),
    )
    .map(([worktreeKey]) => worktreeKey);
}

export function stopWorktreeScript(
  projectId: string,
  worktreeId: string,
  scriptKey: string,
): void {
  const scriptsState = useScriptsStore.getState();
  const status =
    scriptsState.runs[`${projectId}/${worktreeId}`]?.[scriptKey]?.status;
  if (status === 'stopping') return;
  const tracked =
    status === 'running' &&
    scriptsState.markStopping(projectId, worktreeId, scriptKey);
  void window.api
    .stopScript({ projectId, worktreeId, scriptKey })
    .then((response) => {
      if (!tracked) return;
      const latest = useScriptsStore.getState();
      if (response) {
        latest.completeRun(projectId, worktreeId, scriptKey, response);
        return;
      }
      latest.completeStaleRun(projectId, worktreeId, scriptKey);
    })
    .catch((cause: unknown) => {
      if (tracked) {
        useScriptsStore
          .getState()
          .completeStaleRun(projectId, worktreeId, scriptKey);
      }
      reportClientAppError(cause);
    });
}

export async function stopWorktreeScripts(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const keys = new Set<string>();
  const runs = useScriptsStore.getState().runs[`${projectId}/${worktreeId}`];
  for (const [scriptKey, run] of Object.entries(runs ?? {})) {
    if (run.status === 'running') keys.add(scriptKey);
  }
  const remoteWindow =
    typeof window !== 'undefined' &&
    typeof window.api?.remoteControl?.getContext === 'function' &&
    isRemoteWindow();
  if (remoteWindow) {
    try {
      const persisted = await window.api.loadWorktreeScriptRuns({
        projectId,
        worktreeId,
        maxLines: 0,
      });
      for (const run of persisted) keys.add(run.script.scriptKey);
    } catch (cause: unknown) {
      for (const key of Object.keys(runs ?? {})) keys.add(key);
      reportClientAppError(cause);
    }
    for (const scriptKey of keys) {
      stopWorktreeScript(projectId, worktreeId, scriptKey);
    }
    return;
  }
  for (const scriptKey of keys) {
    stopWorktreeScript(projectId, worktreeId, scriptKey);
  }
  try {
    await window.api.stopScript({ projectId, worktreeId, scriptKey: '' });
  } catch (cause: unknown) {
    reportClientAppError(cause);
  }
}
