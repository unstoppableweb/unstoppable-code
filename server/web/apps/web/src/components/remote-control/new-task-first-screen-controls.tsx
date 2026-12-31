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

export interface ServedShellState {
  readonly state: RemoteControlSessionShellState;
  readonly catalogOwner: CloudModelCatalogOwner;
}

export interface FirstScreenShellState {
  readonly setNewTaskModelOwner?: (
    owner: CloudModelCatalogOwner | null,
  ) => void;
  readonly served: (
    peek: (path: string) => FirstScreenRead | undefined,
  ) => ServedShellState | null;
  readonly catalogLanded: (workspaceLocalId: string) => boolean;
}

export const FirstScreenShellStateContext =
  createContext<FirstScreenShellState | null>(null);

export type NewTaskControlsBase = Omit<
  NewTaskComposerControlsInput,
  | 'referenceChat'
  | 'coworkReferenceChat'
  | 'controlsWorktree'
  | 'carrierCatalog'
  | 'shellCatalog'
>;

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
  readonly ownCatalog: boolean;
  readonly render: (data: ComposerControlsData | null) => ReactNode;
}): ReactNode {
  const scope = useFirstScreen();
  const shellState = useContext(FirstScreenShellStateContext);
  const servedFrom = shellState?.served ?? null;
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
  readonly defaultPluginSelections:
    | RemoteControlChatTabPluginSelections
    | undefined;
}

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
