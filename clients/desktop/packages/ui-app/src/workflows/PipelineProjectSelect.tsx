'use client';

import { useCallback, useSyncExternalStore, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { CanopyClient, SessionViewModel } from '@canopy/app-core';
import {
  PipelineIdSelect,
  pipelineIdEntries,
  type PipelineIdEntry,
  type PipelineIdSelectProps,
} from './PipelineIdSelect';

export type PipelineProjectKind = 'code' | 'cowork';

export interface PipelineProjectChoice {
  readonly id: string;
  readonly name: string;
  readonly kind: PipelineProjectKind;
}

export const PIPELINE_PROJECT_INPUT_LABEL = 'Project';
const PROJECT_PLACEHOLDER = 'Choose a project';
const LOADING_PLACEHOLDER = 'Loading projects…';
const UNLISTED_PROJECT_LABEL = 'Unlisted project';

const CLOUD_ID_PREFIX = 'cloud:';

export function pipelineProjectChoices(
  workspaces: SessionViewModel['workspaces'],
): PipelineProjectChoice[] {
  const runnable = workspaces.filter(
    (workspace) =>
      workspace.placeholder === undefined &&
      !workspace.localId.startsWith(CLOUD_ID_PREFIX),
  );
  return [
    ...runnable.filter((workspace) => workspace.hidden !== true),
    ...runnable.filter((workspace) => workspace.hidden === true),
  ].map((workspace) => ({
    id: workspace.localId,
    name: workspace.name,
    kind: workspace.type === 'cowork' ? 'cowork' : 'code',
  }));
}

export type PipelineProjectEntry = PipelineIdEntry;

export function pipelineProjectEntries(
  choices: readonly PipelineProjectChoice[],
  {
    value,
    required,
    projectKind,
  }: {
    readonly value: string;
    readonly required: boolean;
    readonly projectKind?: PipelineProjectKind;
  },
): PipelineProjectEntry[] | null {
  return pipelineIdEntries(
    choices.filter(
      (choice) => projectKind === undefined || choice.kind === projectKind,
    ),
    { value, required, unlistedLabel: UNLISTED_PROJECT_LABEL },
  );
}

type ProjectChoicesState = readonly PipelineProjectChoice[] | null | undefined;

interface ProjectChoicesLoader {
  choices: ProjectChoicesState;
  readonly listeners: Set<() => void>;
  unsubscribe: (() => void) | null;
  reading: boolean;
  readAgain: boolean;
  generation: number;
}

const loaders = new WeakMap<CanopyClient, ProjectChoicesLoader>();

const FOLLOW_UP_READ_GAP_MS = 1000;

function loaderFor(client: CanopyClient): ProjectChoicesLoader {
  let loader = loaders.get(client);
  if (loader === undefined) {
    loader = {
      choices: undefined,
      listeners: new Set(),
      unsubscribe: null,
      reading: false,
      readAgain: false,
      generation: 0,
    };
    loaders.set(client, loader);
  }
  return loader;
}

function publish(
  loader: ProjectChoicesLoader,
  choices: ProjectChoicesState,
): void {
  loader.choices = choices;
  for (const listener of loader.listeners) listener();
}

function readChoices(client: CanopyClient, loader: ProjectChoicesLoader): void {
  if (loader.reading) {
    loader.readAgain = true;
    return;
  }
  loader.reading = true;
  const generation = loader.generation;
  const current = (): boolean =>
    loader.generation === generation && loader.listeners.size > 0;
  client
    .query('session.snapshot', {})
    .then(
      (snapshot) => {
        if (current())
          publish(loader, pipelineProjectChoices(snapshot.workspaces));
      },
      () => {
        if (current()) publish(loader, null);
      },
    )
    .finally(() => {
      if (loader.generation !== generation) return;
      if (!loader.readAgain) {
        loader.reading = false;
        return;
      }
      setTimeout(() => {
        if (loader.generation !== generation) return;
        loader.reading = false;
        loader.readAgain = false;
        if (loader.listeners.size > 0) readChoices(client, loader);
      }, FOLLOW_UP_READ_GAP_MS);
    });
}

function watchChoices(client: CanopyClient, listener: () => void): () => void {
  const loader = loaderFor(client);
  loader.listeners.add(listener);
  if (loader.unsubscribe === null) {
    loader.unsubscribe = client.subscribe('session.snapshot-stale', () =>
      readChoices(client, loader),
    );
    readChoices(client, loader);
  }
  return (): void => {
    loader.listeners.delete(listener);
    if (loader.listeners.size > 0) return;
    loader.unsubscribe?.();
    loader.unsubscribe = null;
    loader.readAgain = false;
    loader.generation += 1;
    loader.reading = false;
    loader.choices = undefined;
  };
}

export function usePipelineProjectChoices(
  enabled: boolean,
): ProjectChoicesState {
  const client = useOptionalCanopyClient();
  const active = enabled && client !== null ? client : null;
  const subscribe = useCallback(
    (listener: () => void): (() => void) =>
      active === null ? (): void => {} : watchChoices(active, listener),
    [active],
  );
  const choices = useSyncExternalStore(
    subscribe,
    (): ProjectChoicesState =>
      active === null ? null : loaderFor(active).choices,
    (): ProjectChoicesState => null,
  );
  return active === null ? null : choices;
}

export function usePipelineProjectEntries(
  enabled: boolean,
  settings: {
    readonly value: string;
    readonly required: boolean;
    readonly projectKind?: PipelineProjectKind;
  },
): PipelineProjectEntry[] | null | undefined {
  const choices = usePipelineProjectChoices(enabled);
  if (choices === undefined || choices === null) return choices;
  return pipelineProjectEntries(choices, settings);
}

export type PipelineProjectSelectProps = PipelineIdSelectProps;

export function PipelineProjectSelect(
  props: PipelineProjectSelectProps,
): JSX.Element {
  return (
    <PipelineIdSelect
      {...props}
      keyPrefix="project"
      placeholder={PROJECT_PLACEHOLDER}
      loadingPlaceholder={LOADING_PLACEHOLDER}
    />
  );
}
