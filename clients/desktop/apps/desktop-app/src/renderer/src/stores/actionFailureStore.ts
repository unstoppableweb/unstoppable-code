import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import { create } from 'zustand';
import { extractIpcErrorMessage } from '@/lib/errors';
import { registerPairedTeardown } from '@/lib/paired-teardown';

export type ActionFailurePlace =
  | `chat:${string}`
  | `worktree:${string}`
  | `browser:${string}`
  | `plan:${string}`
  | `activity:${string}`
  | `archive:${string}`
  | `page:${'customize' | 'workflows' | 'copilot'}`;

interface WorktreeScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export function chatFailurePlace(
  scope: WorktreeScope & { readonly chatId: string },
): ActionFailurePlace {
  return `chat:${scope.projectId}/${scope.worktreeId}/${scope.chatId}`;
}

export function worktreeFailurePlace(scope: WorktreeScope): ActionFailurePlace {
  return `worktree:${scope.projectId}/${scope.worktreeId}`;
}

export function browserFailurePlace(browserId: string): ActionFailurePlace {
  return `browser:${browserId}`;
}

export function planFailurePlace(planId: string): ActionFailurePlace {
  return `plan:${planId}`;
}

export function activityFailurePlace(scope: WorktreeScope): ActionFailurePlace {
  return `activity:${scope.projectId}/${scope.worktreeId}`;
}

export function archiveFailurePlace(workspaceId: string): ActionFailurePlace {
  return `archive:${workspaceId}`;
}

export function failureDetails(
  caught: unknown,
): Pick<ActionFailureInput, 'caught' | 'details'> {
  const details = extractIpcErrorMessage(caught).trim();
  return details === '' || details === 'Unknown error'
    ? { caught }
    : { caught, details };
}

export interface ActionFailureInput {
  readonly source: string;
  readonly message: string;
  readonly details?: string | undefined;
  readonly caught?: unknown;
  readonly retry?: () => Promise<unknown>;
  readonly retryLabel?: string;
}

export interface ActionFailure {
  readonly seq: number;
  readonly place: ActionFailurePlace;
  readonly source: string;
  readonly message: string;
  readonly details?: string;
  readonly recorded: boolean;
  readonly retry?: () => Promise<unknown>;
  readonly retryLabel?: string;
  readonly retrying: boolean;
  readonly corner: boolean;
}

interface ActionFailureState {
  readonly failures: Readonly<Record<string, ActionFailure>>;
}

export const useActionFailureStore = create<ActionFailureState>(() => ({
  failures: {},
}));

const shownPlaces = new Map<ActionFailurePlace, number>();
let lastSeq = 0;

export function registerActionFailurePlace(
  place: ActionFailurePlace,
): () => void {
  shownPlaces.set(place, (shownPlaces.get(place) ?? 0) + 1);
  return (): void => {
    const left = (shownPlaces.get(place) ?? 1) - 1;
    if (left > 0) shownPlaces.set(place, left);
    else shownPlaces.delete(place);
  };
}

function replaceFailure(
  place: string,
  seq: number,
  next: ActionFailure | undefined,
): void {
  useActionFailureStore.setState((state) => {
    if (state.failures[place]?.seq !== seq) return state;
    const failures = { ...state.failures };
    if (next === undefined) delete failures[place];
    else failures[place] = next;
    return { failures };
  });
}

export function raiseActionFailure(
  place: ActionFailurePlace,
  { source, message, details, retry, retryLabel, ...rest }: ActionFailureInput,
): void {
  const recorded = rest.caught !== undefined;
  if (recorded) {
    recordSurfacedError({
      chokePoint: 'banner',
      identifier: source,
      surface: 'banner',
      error: rest.caught,
    });
  }
  lastSeq += 1;
  const failure: ActionFailure = {
    seq: lastSeq,
    place,
    source,
    message,
    recorded,
    retrying: false,
    corner: !shownPlaces.has(place),
    ...(details === undefined || details === '' ? {} : { details }),
    ...(retry === undefined ? {} : { retry }),
    ...(retryLabel === undefined ? {} : { retryLabel }),
  };
  useActionFailureStore.setState((state) => ({
    failures: { ...state.failures, [place]: failure },
  }));
}

export function raiseActionFailureOnScreen(
  places: readonly ActionFailurePlace[],
  failure: ActionFailureInput,
): boolean {
  const place = places.find((candidate) => shownPlaces.has(candidate));
  if (place === undefined) return false;
  raiseActionFailure(place, failure);
  return true;
}

export function raiseActivityFailure(
  scope: WorktreeScope,
  failure: ActionFailureInput,
): void {
  raiseActionFailure(activityFailurePlace(scope), failure);
}

export function yieldActionFailure(
  place: ActionFailurePlace,
  seq: number,
): void {
  const failure = useActionFailureStore.getState().failures[place];
  if (failure && !failure.corner)
    replaceFailure(place, seq, { ...failure, corner: true });
}

export function actionFailureScope(place: string): Partial<WorktreeScope> {
  const [kind = '', ...rest] = place.split(':');
  const [projectId = '', worktreeId = ''] = rest.join(':').split('/');
  if (kind !== 'chat' && kind !== 'worktree' && kind !== 'activity') return {};
  return projectId === '' || worktreeId === '' ? {} : { projectId, worktreeId };
}

export function raisePlanFailure(
  plan: WorktreeScope & { readonly id: string },
  failure: ActionFailureInput,
): void {
  if (!raiseActionFailureOnScreen([planFailurePlace(plan.id)], failure))
    raiseActionFailure(worktreeFailurePlace(plan), failure);
}

export function dismissActionFailure(
  place: ActionFailurePlace,
  seq: number,
): void {
  replaceFailure(place, seq, undefined);
}

export async function retryActionFailure(
  place: ActionFailurePlace,
  seq: number,
): Promise<void> {
  const failure = useActionFailureStore.getState().failures[place];
  if (failure?.seq !== seq || !failure.retry || failure.retrying) return;
  replaceFailure(place, seq, { ...failure, retrying: true });
  let next: ActionFailure | undefined;
  try {
    await failure.retry();
  } catch (error) {
    reportClientAppError(error, { source: failure.source });
    next = { ...failure, retrying: false };
  }
  const current = useActionFailureStore.getState().failures[place];
  replaceFailure(
    place,
    seq,
    next && current ? { ...next, corner: current.corner } : undefined,
  );
}

registerPairedTeardown('failed actions', (drops) => {
  useActionFailureStore.setState(({ failures }) => ({
    failures: Object.fromEntries(
      Object.entries(failures).filter(
        ([place]) =>
          !place.startsWith('page:') &&
          !drops(place.slice(place.indexOf(':') + 1)),
      ),
    ),
  }));
});

export function resetActionFailures(): void {
  shownPlaces.clear();
  useActionFailureStore.setState({ failures: {} });
}
