'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useFirstScreen } from '@/components/first-screen/first-screen';
import { cloudWorkspaceDefaultsOf } from '@/lib/cloud-client/cloud-workspace-defaults';
import { cloudWorkspaceSettingsPath } from '@/lib/first-screen/first-screen-paths';
import {
  firstScreenBody,
  type FirstScreenRead,
} from '@/lib/first-screen/first-screen-payload';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  cloudModelCatalogOwnerOf,
  isSameCloudModelCatalogOwner,
  type CloudModelCatalogOwner,
} from '@/lib/cloud-client/cloud-model-catalog-owner';
import type { ComposerControlsData } from './chat/composer-controls-view';
import {
  newTaskChatInputControls,
  newTaskControlSources,
  resolveNewTaskComposerControls,
  type NewTaskComposerControlsInput,
} from './new-task-composer-controls';
import type { RemoteControlSessionShellState } from './remote-control-types';

/**
 * The cloud shell state a first screen's reads make, as the chat surface
 * builds its own from them (`useCloudWorkspaces`), with the owner its model
 * catalog was read for.
 */
export interface ServedShellState {
  readonly state: RemoteControlSessionShellState;
  readonly catalogOwner: CloudModelCatalogOwner;
}

/** What the chat surface tells New Task's first-screen data region. */
export interface FirstScreenShellState {
  readonly setNewTaskModelOwner?: (
    owner: CloudModelCatalogOwner | null,
  ) => void;
  /** The shell state the reads make, or `null` when they do not carry it. */
  readonly served: (
    peek: (path: string) => FirstScreenRead | undefined,
  ) => ServedShellState | null;
  /**
   * The surface's own model catalog for this project's owner has landed,
   * empty or not. Until it has, an empty catalog means one on its way.
   */
  readonly catalogLanded: (workspaceLocalId: string) => boolean;
}

export const FirstScreenShellStateContext =
  createContext<FirstScreenShellState | null>(null);

/** What New Task decides its controls from besides the shell state. */
export type NewTaskControlsBase = Omit<
  NewTaskComposerControlsInput,
  | 'referenceChat'
  | 'coworkReferenceChat'
  | 'controlsWorktree'
  | 'carrierCatalog'
  | 'shellCatalog'
>;

/**
 * New Task's model, effort, plan, fast and plugins controls in its
 * composer's first-screen data region (CAN-3751). While New Task's own state
 * holds no model catalog for the opened project, the controls render from the
 * shell state the server's reads make, decided by the same function New Task
 * decides its own with; once its state holds one, from New Task's own props.
 * Both come from the same reads, so the controls do not change when New
 * Task's state catches up.
 *
 * The reads' catalog is the one the page opened on was offered, so it stands
 * in only for a project with that catalog's owner, the rule the surface's own
 * catalog follows; and only until the surface's own catalog for the project
 * lands, so an empty one stays empty.
 */
export function NewTaskControlsFromFirstScreen({
  base,
  workspaceLocalId,
  baseWorktreeId,
  ownCatalog,
  render,
}: {
  readonly base: NewTaskControlsBase;
  readonly workspaceLocalId: string;
  readonly baseWorktreeId: string;
  /** New Task's own state holds a model catalog. */
  readonly ownCatalog: boolean;
  readonly render: (data: ComposerControlsData | null) => ReactNode;
}): ReactNode {
  const scope = useFirstScreen();
  const shellState = useContext(FirstScreenShellStateContext);
  const servedFrom = shellState?.served ?? null;
  // Read once per scope and project: the reads do not change, a read leaves
  // its render window in time, and the build is the whole of stage one, not
  // a keystroke's work.
  const served = useMemo((): ServedReads | null => {
    if (scope === null || servedFrom === null) return null;
    const read = servedFrom((path) => scope.peek(path));
    if (read === null) return null;
    const row = read.state.workspaces.find(
      (entry) => entry.localId === workspaceLocalId,
    );
    if (
      row === undefined ||
      !isSameCloudModelCatalogOwner(
        read.catalogOwner,
        cloudModelCatalogOwnerOf(
          workspaceLocalId,
          row.sharedFrom === true ? row : null,
        ),
      )
    )
      return null;
    const settings = isCloudLocalId(workspaceLocalId)
      ? firstScreenBody(
          scope.peek(
            cloudWorkspaceSettingsPath(cloudExternalIdOf(workspaceLocalId)),
          ),
        )
      : undefined;
    return {
      state: read.state,
      projectDefaultModel:
        settings === undefined
          ? undefined
          : (cloudWorkspaceDefaultsOf(settings)?.defaultModelDefinitionId ??
            undefined),
      defaultPluginSelections:
        settings === undefined
          ? undefined
          : (cloudWorkspaceDefaultsOf(settings)?.defaultPluginSelections ??
            undefined),
    };
  }, [scope, servedFrom, workspaceLocalId]);
  const ownCatalogLanded =
    ownCatalog || shellState?.catalogLanded(workspaceLocalId) === true;
  return render(
    ownCatalogLanded || served === null
      ? null
      : newTaskServedControls(served, {
          base,
          workspaceLocalId,
          baseWorktreeId,
        }),
  );
}

export interface ServedReads {
  readonly projectDefaultModel?: string;
  readonly state: RemoteControlSessionShellState;
  /** The opened project's default plugins, as the server read them. */
  readonly defaultPluginSelections:
    | RemoteControlChatTabPluginSelections
    | undefined;
}

/**
 * The controls the reads decide: New Task's own rule, applied to the shell
 * state the reads make. `null` when that state holds no catalog.
 */
export function newTaskServedControls(
  served: ServedReads,
  {
    base,
    workspaceLocalId,
    baseWorktreeId,
  }: {
    readonly base: NewTaskControlsBase;
    readonly workspaceLocalId: string;
    readonly baseWorktreeId: string;
  },
): ComposerControlsData | null {
  const cloudDefaultPluginSelections = base.cloudDefaults
    ? (base.cloudDefaultPluginSelections ?? served.defaultPluginSelections)
    : undefined;
  const controls = resolveNewTaskComposerControls({
    ...base,
    projectDefaultModel: base.projectDefaultModel ?? served.projectDefaultModel,
    ...newTaskControlSources(served.state, {
      workspaceLocalId,
      baseWorktreeId,
      isCowork: base.isCowork,
      targetIsCloud: base.targetIsCloud,
    }),
    ...(cloudDefaultPluginSelections === undefined
      ? {}
      : { cloudDefaultPluginSelections }),
  });
  return (controls.availableModels?.length ?? 0) > 0
    ? newTaskChatInputControls(controls, base.cloudWorkspace)
    : null;
}
