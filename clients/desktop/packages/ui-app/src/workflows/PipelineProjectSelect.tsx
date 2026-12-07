'use client';

/**
 * The project picker for a workflow input whose `hint-picker` is `project`:
 * the desktop Run dialog and the shared `PipelineInputField` (web Remote
 * Control's New Task and Plans forms) both mount it. The value stays the
 * project's local id, the id a workflow's `project_id` takes.
 */
import { useCallback, useRef, useSyncExternalStore, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type { CanopyClient, SessionViewModel } from '@canopy/app-core';
import { Select, type SelectOption } from '@canopy/ui-shared/components';

/** The project kind a creation step needs. */
export type PipelineProjectKind = 'code' | 'cowork';

export interface PipelineProjectChoice {
  readonly id: string;
  readonly name: string;
  readonly kind: PipelineProjectKind;
}

/** The label a project input gets when its author wrote no description. */
export const PIPELINE_PROJECT_INPUT_LABEL = 'Project';
const PROJECT_PLACEHOLDER = 'Choose a project';
const LOADING_PLACEHOLDER = 'Loading projects…';
// Matches the shared field's empty option for an optional choice input.
const USE_DEFAULT_LABEL = 'Use default';
// Shown for a saved value the list doesn't hold, in place of the raw id,
// which can carry a project name and would reach click capture as button
// text. The value itself is kept and submitted unchanged.
const UNLISTED_PROJECT_LABEL = 'Unlisted project';

/** Cloud rows a web client merges in carry this prefix; a local run can't take them. */
const CLOUD_ID_PREFIX = 'cloud:';

/**
 * The projects a workflow input can name, from a session snapshot: no
 * catalog placeholders (their ids aren't runnable) and no cloud projects.
 * The flat Cowork workspace that holds standalone chats ("Chats") stays: a
 * chat automation converted to a workflow names it as its project. Hidden
 * projects follow the visible ones, since hiding is only a sidebar
 * preference.
 */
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

/** One row of the picker. */
export interface PipelineProjectEntry {
  /** The value the input takes when this row is chosen; `''` is the default. */
  readonly id: string;
  readonly label: string;
}

const DEFAULT_KEY = 'project-default';

/**
 * The picker's rows, or `null` when the field should stay a text box
 * because no project fits. Projects that share a name get a number after
 * the first (`Site`, `Site (2)`), so they can be told apart without showing
 * an id, which click capture could record as button text. A current value that isn't listed (a deleted
 * project, say) stays selected as "Unlisted project", so it is never
 * cleared silently. An optional input can go back to its default.
 */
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
  const fitting = choices.filter(
    (choice) => projectKind === undefined || choice.kind === projectKind,
  );
  if (fitting.length === 0) return null;
  // Every real name and built-in row is taken first, so a numbered label
  // never matches another row (`Site`, `Site`, `Site (2)` gives `Site (3)`).
  const taken = new Set<string>([
    ...fitting.map((choice) => choice.name),
    UNLISTED_PROJECT_LABEL,
    USE_DEFAULT_LABEL,
  ]);
  const seenNames = new Set<string>();
  const entries: PipelineProjectEntry[] = fitting.map((choice) => {
    if (!seenNames.has(choice.name)) {
      seenNames.add(choice.name);
      return { id: choice.id, label: choice.name };
    }
    let n = 2;
    while (taken.has(`${choice.name} (${n})`)) n += 1;
    const label = `${choice.name} (${n})`;
    taken.add(label);
    return { id: choice.id, label };
  });
  if (value !== '' && !fitting.some((choice) => choice.id === value)) {
    entries.push({ id: value, label: UNLISTED_PROJECT_LABEL });
  }
  return required
    ? entries
    : [{ id: '', label: USE_DEFAULT_LABEL }, ...entries];
}

type ProjectChoicesState = readonly PipelineProjectChoice[] | null | undefined;

/**
 * One client's project list, shared by every project field reading it: one
 * `session.snapshot` read in flight and one stale subscription however many
 * fields are mounted, so a workflow with several project inputs costs the
 * host no more than one.
 */
interface ProjectChoicesLoader {
  choices: ProjectChoicesState;
  readonly listeners: Set<() => void>;
  unsubscribe: (() => void) | null;
  reading: boolean;
  readAgain: boolean;
  /** Bumped when the last field leaves, so a reply from before never lands after. */
  generation: number;
}

const loaders = new WeakMap<CanopyClient, ProjectChoicesLoader>();

/**
 * The least time between a read and the follow-up read that stale events
 * during it ask for. Chat activity marks the snapshot stale often, and each
 * read builds a whole snapshot on the host.
 */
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

/**
 * One read at a time: a stale event during a read asks for one more read
 * after it, so a burst of events can't keep the list away. A failed read
 * falls back to the text box (with the field's value kept), so a project id
 * can always be typed when the list can't be refreshed.
 */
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
      // Still "reading" through the gap, so events meanwhile fold into it.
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
    // A read still running belongs to the fields that left; the next field
    // to mount starts its own.
    loader.generation += 1;
    loader.reading = false;
    // The next field to mount reads afresh.
    loader.choices = undefined;
  };
}

/**
 * This host's projects: `undefined` while loading, `null` when the host
 * can't list them (no client, or the read fails), so the field stays a text
 * box. Reads again whenever the host marks its session snapshot stale (a
 * project added, renamed or removed). Reads nothing while `enabled` is false.
 */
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

/**
 * The picker's rows for one input: `undefined` while loading, `null` to
 * keep the text box (the host can't list projects, or none fits), else the
 * rows from {@link pipelineProjectEntries}.
 */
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

export interface PipelineProjectSelectProps {
  /** `undefined` while the list loads. */
  readonly entries: readonly PipelineProjectEntry[] | undefined;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly id?: string;
  readonly disabled?: boolean;
  readonly required?: boolean;
  readonly 'aria-label'?: string;
  readonly 'aria-labelledby'?: string;
  readonly 'aria-invalid'?: boolean;
  readonly 'aria-describedby'?: string;
  readonly 'data-testid'?: string;
}

/** The project dropdown. */
export function PipelineProjectSelect({
  entries,
  value,
  onChange,
  disabled = false,
  ...field
}: PipelineProjectSelectProps): JSX.Element {
  // Replay records option values, and a project's local id is often derived
  // from its name, so the DOM sees opaque keys. Each id keeps its key for
  // as long as the picker is mounted, so a refresh that reorders the list
  // never moves the focused row onto another project.
  const keys = useRef(new Map<string, string>());
  const keyFor = (id: string): string => {
    if (id === '') return DEFAULT_KEY;
    let key = keys.current.get(id);
    if (key === undefined) {
      key = `project-${keys.current.size}`;
      keys.current.set(id, key);
    }
    return key;
  };
  const rows = (entries ?? []).map((entry) => ({
    ...entry,
    key: keyFor(entry.id),
  }));
  const options: SelectOption[] = rows.map((row) => ({
    value: row.key,
    label: row.label,
    // Project names, and an unlisted id typed earlier, are user content. The
    // default row is product copy.
    maskInReplay: row.id !== '',
  }));
  const chosen = rows.find((row) => row.id === value);
  return (
    <Select
      {...field}
      options={options}
      value={chosen?.key ?? null}
      onValueChange={(key) => {
        const row = rows.find((candidate) => candidate.key === key);
        if (row) onChange(row.id);
      }}
      placeholder={entries ? PROJECT_PLACEHOLDER : LOADING_PLACEHOLDER}
      disabled={disabled || entries === undefined}
    />
  );
}
