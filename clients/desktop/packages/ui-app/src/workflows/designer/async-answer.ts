import { useCallback, useEffect, useMemo, useRef } from 'react';

/** The field changed, or a newer request for it was made, while it was written. */
export const ANSWER_DROPPED =
  'It changed while this was written. Generate it again.';

/** Its field was hidden (another section) when it arrived: never applied unseen. */
export const ANSWER_HIDDEN =
  'This was written while you were elsewhere. Generate it again.';

/** A save started while it was written: the save keeps what was typed. */
export const ANSWER_SAVE_STARTED =
  'Saving started before this was written. Generate it again.';

/**
 * One async request whose answer writes a field (a generated cron or If
 * command). `settle` says, when the answer arrives, whether it may apply:
 * `null` to apply it, or why it's dropped. It decides once; asking again
 * returns the same.
 */
export interface FieldRequest {
  readonly settle: () => string | null;
  readonly cancel: (reason: string) => void;
}

/** The latest request's generation, per field. */
const generations = new Map<string, number>();
/** Requests not yet settled, so a save can cancel them all. */
const unsettled = new Set<FieldRequest>();

/**
 * Starts a request for `field` (CAN-7836 phase 07). Its answer applies only
 * while it's the field's latest request, it wasn't cancelled (its requester
 * went, or a save started), the field is `shown` (not in a hidden section),
 * and the field, as `read` returns it, still holds what it held when asked.
 */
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

/**
 * Whether the place a request was made from (`element`, the control asked
 * from) is still on screen: none of its containers, as they were when
 * asked, is hidden (another section). The control itself may have gone
 * (a generator's prompt closes while it runs).
 */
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

/**
 * A write to `field` from any control, changed or not (a preset picked that
 * gives the cron it already has): an answer asked for before it is dropped,
 * as a newer request's would be.
 */
export function touchField(field: string): void {
  generations.set(field, (generations.get(field) ?? 0) + 1);
}

/**
 * Cancels every request still waiting: a save that writes these fields
 * keeps what was typed, and no answer lands after it.
 */
export function cancelFieldRequests(
  reason: string = ANSWER_SAVE_STARTED,
): void {
  for (const request of [...unsettled]) request.cancel(reason);
}

/**
 * `requestField` for a component: the requests it starts are cancelled when
 * it unmounts, so an answer never writes through a form that's gone.
 */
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
