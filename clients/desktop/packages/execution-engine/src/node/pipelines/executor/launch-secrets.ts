import { runSecretRedactionValues } from '@canopy/core-runtime/node/jira/run-secrets';
import type {
  ExecutionState,
  PipelineLaunchPlace,
} from '../../../types/pipeline';
import type { DisplacedClaudeStepLaunch } from '../../lib/displaced-claude-launch';
import type { ExecutionRuntime, PipelineLaunchSecretsView } from './types';

type LaunchState = Pick<ExecutionState, 'strict_claude_launches'>;

export function secretRedactionValues(values: readonly string[]): string[] {
  return values
    .flatMap(runSecretRedactionValues)
    .filter((value) => value.length >= 6);
}

export interface PipelineLaunchSecrets extends PipelineLaunchSecretsView {
  readonly unreadPlaces: readonly PipelineLaunchPlace[];
  expect(places: readonly PipelineLaunchPlace[]): void;
  add(place: PipelineLaunchPlace, values: readonly string[]): Promise<void>;
  firstFailure(place: PipelineLaunchPlace): boolean;
}

function placeKey(place: PipelineLaunchPlace): string {
  return JSON.stringify([place.project_id, place.worktree_id, place.runtime]);
}

function recordPlace(state: LaunchState, place: PipelineLaunchPlace): boolean {
  const saved = state.strict_claude_launches ?? [];
  if (saved.some((known) => placeKey(known) === placeKey(place))) return false;
  state.strict_claude_launches = [...saved, place];
  return true;
}

function placeSaver(
  state: LaunchState,
  save: () => Promise<void>,
): (place: PipelineLaunchPlace) => Promise<void> {
  const unsaved = new Set<string>();
  return async (place) => {
    const key = placeKey(place);
    if (recordPlace(state, place)) unsaved.add(key);
    if (!unsaved.has(key)) return;
    await save();
    unsaved.delete(key);
  };
}

export function createPipelineLaunchSecrets(
  state: LaunchState,
  save: () => Promise<void>,
  parent?: PipelineLaunchSecrets,
): PipelineLaunchSecrets {
  const savePlace = placeSaver(state, save);
  if (parent) {
    parent.expect(state.strict_claude_launches ?? []);
    return {
      values: parent.values,
      get unread(): boolean {
        return parent.unread;
      },
      get unreadPlaces(): readonly PipelineLaunchPlace[] {
        return parent.unreadPlaces;
      },
      expect: (places) => parent.expect(places),
      add: async (place, added) => {
        await parent.add(place, added);
        await savePlace(place);
      },
      firstFailure: (place) => parent.firstFailure(place),
    };
  }
  const values = new Set<string>();
  const read = new Set<string>();
  const failed = new Set<string>();
  const unreadPlaces = (): readonly PipelineLaunchPlace[] =>
    (state.strict_claude_launches ?? []).filter(
      (place) => !read.has(placeKey(place)),
    );
  return {
    values,
    get unread(): boolean {
      return unreadPlaces().length > 0;
    },
    get unreadPlaces(): readonly PipelineLaunchPlace[] {
      return unreadPlaces();
    },
    expect: (places) => {
      for (const place of places) recordPlace(state, place);
    },
    add: async (place, added) => {
      for (const value of added) values.add(value);
      read.add(placeKey(place));
      await savePlace(place);
    },
    firstFailure: (place) => {
      const key = placeKey(place);
      if (failed.has(key)) return false;
      failed.add(key);
      return true;
    },
  };
}

export async function readLaunchSecretValues(
  launch: Pick<
    DisplacedClaudeStepLaunch,
    'readLaunchSecretEnv' | 'terminalSecretValues'
  >,
): Promise<{
  readonly env: Readonly<Record<string, string>>;
  readonly values: readonly string[];
}> {
  const env = await launch.readLaunchSecretEnv();
  return {
    env,
    values: secretRedactionValues([
      ...Object.values(env),
      ...launch.terminalSecretValues,
    ]),
  };
}

export async function addAgentEnvironmentSecrets(
  runtime: Pick<ExecutionRuntime, 'readAgentEnvironmentSecretValues'>,
  launchSecrets: PipelineLaunchSecrets,
  projectId: string | undefined,
  runSecretValues: readonly string[],
): Promise<void> {
  const read = runtime.readAgentEnvironmentSecretValues;
  if (!read) return;
  const values = secretRedactionValues(
    await read(projectId === undefined ? {} : { projectId }),
  );
  if (values.every((value) => runSecretValues.includes(value))) return;
  await launchSecrets.add(
    {
      ...(projectId === undefined ? {} : { project_id: projectId }),
      runtime: 'pipeline',
    },
    values,
  );
}
