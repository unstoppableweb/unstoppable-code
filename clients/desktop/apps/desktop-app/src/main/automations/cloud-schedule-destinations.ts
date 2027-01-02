import type { PipelineScheduleDestination } from '@canopy/protocol/canopy-core';
import type {
  AutomationAction,
  AutomationCloudDestinationCandidate,
  AutomationCloudScheduleLocalDestination,
} from '@canopy/desktop-shared/types';

type PipelineAction = Extract<AutomationAction, { type: 'worktree_pipeline' }>;

export interface CloudScheduleTask {
  readonly worktreeId: string;
  readonly name: string;
  readonly branch: string;
}

export interface CloudSchedulePlace {
  readonly workspaceId: string;
  readonly name: string;
  readonly kind: 'git' | 'cowork';
  readonly ownerOrganizationId: string | null;
  readonly repository: string | null;
  readonly tasks: readonly CloudScheduleTask[];
}

export interface LocalSchedulePlace {
  readonly kind: 'git' | 'cowork';
  readonly repository: string | null;
  readonly branch: string | null;
}

export const CLOUD_DESTINATION_MESSAGES = {
  choose: 'Choose where this schedule runs in the cloud.',
  chooseProject:
    "This project isn't in the cloud as one project of this owner. Choose the cloud project it runs in.",
  chooseTask:
    "This task isn't in the cloud as one task of that project. Choose the cloud task it runs in.",
  noPlaces:
    'This owner has no cloud project to run this schedule in. Create one on the web, then move it again. Or move it with No project.',
  coworkTask:
    "A Cowork task's schedule can't move to the cloud yet. Schedule the project instead, or keep it on this computer.",
  invalidPick:
    "That cloud project or task isn't this owner's. Choose another one.",
} as const;

function organizationOf(owner: string): string | null {
  return owner.startsWith('org:') ? owner.slice('org:'.length) : null;
}

function placesOf(
  owner: string,
  places: readonly CloudSchedulePlace[],
): CloudSchedulePlace[] {
  const organization = organizationOf(owner);
  return places.filter((place) => place.ownerOrganizationId === organization);
}

function sameRepository(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

export function localDestinationOf(
  action: PipelineAction,
): AutomationCloudScheduleLocalDestination {
  return {
    ...(action.target === undefined ? {} : { target: action.target }),
    ...(action.workspaceId === undefined
      ? {}
      : { workspaceId: action.workspaceId }),
    ...(action.baseWorktreeId === undefined
      ? {}
      : { baseWorktreeId: action.baseWorktreeId }),
    ...(action.repoId === undefined ? {} : { repoId: action.repoId }),
  };
}

export function withLocalDestination(
  action: PipelineAction,
  local: AutomationCloudScheduleLocalDestination,
): PipelineAction {
  const rest: PipelineAction = { ...action };
  delete rest.target;
  delete rest.workspaceId;
  delete rest.baseWorktreeId;
  delete rest.repoId;
  return { ...rest, ...local };
}

function candidatesFor(
  local: PipelineScheduleDestination,
  places: readonly CloudSchedulePlace[],
): AutomationCloudDestinationCandidate[] {
  const { kind } = local;
  if (local.kind === 'new_worktree' && local.baseWorktreeId !== undefined)
    return places
      .filter((place) => place.kind === 'git')
      .flatMap((place) =>
        place.tasks.map((task) => ({
          destination: {
            kind: 'new_worktree' as const,
            workspaceId: place.workspaceId,
            baseWorktreeId: task.worktreeId,
          },
          label: `${place.name} · ${task.name}`,
        })),
      );
  switch (kind) {
    case 'global':
      return [];
    case 'project':
      return places.map((place) => ({
        destination: { kind: 'project', workspaceId: place.workspaceId },
        label: place.name,
      }));
    case 'new_worktree':
      return places
        .filter((place) => place.kind === 'git')
        .map((place) => ({
          destination: { kind: 'new_worktree', workspaceId: place.workspaceId },
          label: place.name,
        }));
    case 'task':
      return places.flatMap((place) =>
        place.tasks.map((task) => ({
          destination: {
            kind: 'task' as const,
            workspaceId: place.workspaceId,
            taskId: task.worktreeId,
          },
          label: `${place.name} · ${task.name}`,
        })),
      );
  }
}

export type CloudDestinationOutcome =
  | {
      readonly kind: 'ready';
      readonly destination: PipelineScheduleDestination;
    }
  | {
      readonly kind: 'choose';
      readonly message: string;
      readonly candidates: AutomationCloudDestinationCandidate[];
    }
  | { readonly kind: 'refused'; readonly message: string };

export function cloudDestinationFor(input: {
  readonly local: PipelineScheduleDestination;
  readonly owner: string;
  readonly here: LocalSchedulePlace | null;
  readonly places: readonly CloudSchedulePlace[];
}): CloudDestinationOutcome {
  const { local } = input;
  if (local.kind === 'global') return { kind: 'ready', destination: local };
  if (input.here?.kind === 'cowork' && local.kind === 'task')
    return { kind: 'refused', message: CLOUD_DESTINATION_MESSAGES.coworkTask };
  const places = placesOf(input.owner, input.places);
  const choose = (message: string): CloudDestinationOutcome => {
    const candidates = candidatesFor(local, places);
    return candidates.length === 0
      ? { kind: 'refused', message: CLOUD_DESTINATION_MESSAGES.noPlaces }
      : { kind: 'choose', message, candidates };
  };
  const repository = input.here?.repository ?? null;
  const projects = places.filter(
    (place) =>
      place.kind === (input.here?.kind ?? 'git') &&
      sameRepository(place.repository, repository),
  );
  const [project] = projects;
  if (project === undefined || projects.length > 1)
    return choose(CLOUD_DESTINATION_MESSAGES.chooseProject);
  const branch = input.here?.branch ?? null;
  const tasks =
    branch === null
      ? []
      : project.tasks.filter((task) => task.branch === branch);
  switch (local.kind) {
    case 'project':
      return {
        kind: 'ready',
        destination: { kind: 'project', workspaceId: project.workspaceId },
      };
    case 'task': {
      const [task] = tasks;
      return task === undefined || tasks.length > 1
        ? choose(CLOUD_DESTINATION_MESSAGES.chooseTask)
        : {
            kind: 'ready',
            destination: {
              kind: 'task',
              workspaceId: project.workspaceId,
              taskId: task.worktreeId,
            },
          };
    }
    case 'new_worktree': {
      if (local.baseWorktreeId === undefined)
        return {
          kind: 'ready',
          destination: {
            kind: 'new_worktree',
            workspaceId: project.workspaceId,
          },
        };
      const [base] = tasks;
      return base === undefined || tasks.length > 1
        ? choose(CLOUD_DESTINATION_MESSAGES.chooseTask)
        : {
            kind: 'ready',
            destination: {
              kind: 'new_worktree',
              workspaceId: project.workspaceId,
              baseWorktreeId: base.worktreeId,
            },
          };
    }
  }
}

export function isPickableCloudDestination(input: {
  readonly picked: PipelineScheduleDestination;
  readonly local: PipelineScheduleDestination;
  readonly owner: string;
  readonly places: readonly CloudSchedulePlace[];
}): boolean {
  const { picked, local } = input;
  if (picked.kind !== local.kind) return false;
  if (picked.kind === 'global') return true;
  const places = placesOf(input.owner, input.places);
  const place = places.find(
    (candidate) => candidate.workspaceId === picked.workspaceId,
  );
  if (place === undefined) return false;
  switch (picked.kind) {
    case 'project':
      return picked.repoId === undefined;
    case 'task':
      return place.tasks.some((task) => task.worktreeId === picked.taskId);
    case 'new_worktree':
      return (
        place.kind === 'git' &&
        picked.repoId === undefined &&
        (picked.baseWorktreeId === undefined
          ? local.kind !== 'new_worktree' || local.baseWorktreeId === undefined
          : place.tasks.some(
              (task) => task.worktreeId === picked.baseWorktreeId,
            ))
      );
  }
}
