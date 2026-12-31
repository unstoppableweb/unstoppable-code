import { useCallback, useEffect, useMemo, useRef } from 'react';

export const ANSWER_DROPPED =
  'It changed while this was written. Generate it again.';

export const ANSWER_HIDDEN =
  'This was written while you were elsewhere. Generate it again.';

export const ANSWER_SAVE_STARTED =
  'Saving started before this was written. Generate it again.';

export interface FieldRequest {
  readonly settle: () => string | null;
  readonly cancel: (reason: string) => void;
}

const generations = new Map<string, number>();
const unsettled = new Set<FieldRequest>();

export function requestField<T>(
  field: string,
  read: () => T,
  shown?: () => boolean,
): FieldRequest {
  const generation = (generations.get(field) ?? 0) + 1;
  generations.set(field, generation);
  const asked = read();
  let cancelled: string | null = null;
  let settled: { readonly dropped: string | null } | null = null;
  const decide = (): string | null => {
    if (cancelled !== null) return cancelled;
    if (shown !== undefined && !shown()) return ANSWER_HIDDEN;
    if (generations.get(field) !== generation) return ANSWER_DROPPED;
    return Object.is(read(), asked) ? null : ANSWER_DROPPED;
  };
  const request: FieldRequest = {
    settle: (): string | null => {
      unsettled.delete(request);
      settled ??= { dropped: decide() };
      return settled.dropped;
    },
    cancel: (reason: string): void => {
      unsettled.delete(request);
      if (settled === null) cancelled ??= reason;
    },
  };
  unsettled.add(request);
  return request;
}

export function shownElement(element: Element): () => boolean {
  const containers: Element[] = [];
  for (let at = element.parentElement; at !== null; at = at.parentElement)
    containers.push(at);
  return (): boolean => {
    const still = containers.filter((container) => container.isConnected);
    return (
      still.length > 0 &&
      still.every((container) => !container.hasAttribute('hidden'))
    );
  };
}

export function touchField(field: string): void {
  generations.set(field, (generations.get(field) ?? 0) + 1);
}

export function cancelFieldRequests(
  reason: string = ANSWER_SAVE_STARTED,
): void {
  for (const request of [...unsettled]) request.cancel(reason);
}

export function useFieldRequests(): {
  readonly request: <T>(
    field: string,
    read: () => T,
    shown?: () => boolean,
  ) => FieldRequest;
  readonly cancelAll: (reason: string) => void;
} {
  const mine = useRef(new Set<FieldRequest>());
  const cancelAll = useCallback((reason: string): void => {
    for (const request of mine.current) request.cancel(reason);
    mine.current.clear();
  }, []);
  useEffect(() => (): void => cancelAll(ANSWER_DROPPED), [cancelAll]);
  const request = useCallback(
    <T>(field: string, read: () => T, shown?: () => boolean): FieldRequest => {
      const started = requestField(field, read, shown);
      const own: FieldRequest = {
        settle: (): string | null => {
          mine.current.delete(own);
          return started.settle();
        },
        cancel: started.cancel,
      };
      mine.current.add(own);
      return own;
    },
    [],
  );
  return useMemo(() => ({ request, cancelAll }), [request, cancelAll]);
}
