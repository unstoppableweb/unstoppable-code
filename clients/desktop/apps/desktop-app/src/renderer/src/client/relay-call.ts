/*
 * The main window's calls through the renderer relay, shared by the clients
 * that moved a channel onto it (CAN-4165 PR 7, CAN-6501 PR 7a). A remote
 * window can't use the relay (its channel is blocked there), so it keeps the
 * channels, which reach the computer it shows.
 */

export function isRemoteWindow(): boolean {
  return window.api.remoteControl.getContext().mode === 'remote';
}

export type RelayReply = Awaited<ReturnType<typeof window.canopyCore.invoke>>;

/** A read, with the same bounded busy re-sends as a write. */
export function query(
  method: string,
  params: Record<string, unknown>,
): Promise<RelayReply> {
  return send({ kind: 'request', method, params });
}

/** The value, or the refusal's own message, as the channel answered it. */
export function valueOf(reply: RelayReply): unknown {
  if (!reply.ok)
    throw Object.assign(new Error(reply.error.message), { cause: reply.error });
  return reply.value;
}

/** A call `valueOf` rejected because the relay's deadline passed. */
export function timedOut(error: unknown): boolean {
  if (!(error instanceof Error) || !('cause' in error)) return false;
  const { cause } = error;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'kind' in cause &&
    cause.kind === 'deadline_exceeded'
  );
}

/*
 * The relay's 1 MiB reply cap or the in-memory binding's 2 MiB frame cap
 * refused the answer for its size; the channels have no cap. Only a size
 * refusal falls back to the channel: every other relay failure still fails
 * with its own message and no fallback, so a guard failure or a busy relay
 * never reads the channel.
 */
export function refusedForSize(reply: RelayReply): boolean {
  if (reply.ok) return false;
  const { kind, retry } = reply.error;
  return (
    kind === 'resource_exhausted' &&
    retry.kind === 'after_refresh' &&
    (retry.resource === 'reply' || retry.resource === 'relay.frame')
  );
}

/*
 * A keyed write whose reply the relay's reply cap or the binding's frame cap
 * refused: the write committed, and only its answer is too large to cross.
 * A refusal before dispatch (a busy relay, an oversize request) names
 * after_refresh instead.
 */
export function committedTooLarge(reply: RelayReply): boolean {
  return (
    !reply.ok &&
    reply.error.kind === 'resource_exhausted' &&
    reply.error.retry.kind === 'same_idempotency_key'
  );
}

/** The relay's request cap turned it away, before dispatching anything. */
export function requestTooLarge(reply: RelayReply): boolean {
  return (
    !reply.ok &&
    reply.error.kind === 'resource_exhausted' &&
    reply.error.retry.kind === 'after_refresh' &&
    reply.error.retry.resource === 'request'
  );
}

/** The relay's own call cap turned it away, before dispatching anything. */
function turnedAwayBusy(reply: RelayReply): boolean {
  return (
    !reply.ok &&
    reply.error.kind === 'resource_exhausted' &&
    reply.error.retry.kind === 'after_refresh' &&
    reply.error.retry.resource === 'relay'
  );
}

const BUSY_BACKOFF_MS = [50, 150, 400];

/** One send, re-sent at each delay while the relay turns it away busy. */
async function send(
  request: Parameters<typeof window.canopyCore.invoke>[0],
  backoffMs: readonly number[] = BUSY_BACKOFF_MS,
): Promise<RelayReply> {
  let reply = await window.canopyCore.invoke(request);
  for (const delayMs of backoffMs) {
    if (!turnedAwayBusy(reply)) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    reply = await window.canopyCore.invoke(request);
  }
  return reply;
}

/** A write under a fresh idempotency key, so core runs it at most once. */
function keyed(
  method: string,
  params: Record<string, unknown>,
): Parameters<typeof window.canopyCore.invoke>[0] {
  return {
    kind: 'request',
    method,
    params: { ...params, _meta: { idempotencyKey: crypto.randomUUID() } },
  };
}

/*
 * Its outcome is unknown: the reply was lost, the deadline passed or the
 * attempt was cancelled. A committed write too large to answer is known.
 */
export function outcomeUnknown(reply: RelayReply): boolean {
  return (
    !reply.ok &&
    reply.error.retry.kind === 'same_idempotency_key' &&
    !committedTooLarge(reply)
  );
}

/*
 * A keyed write sent once, never again. The relay's deadline reaches core,
 * which abandons the attempt then and forgets it unless it committed, so a
 * same-key re-send could run it fresh after a newer write. A busy refusal
 * comes before dispatch, so a delayed re-send would be the first time core
 * sees an older payload; only a write no later copy can undo passes
 * `backoffMs`. The caller reads the outcome back instead (CAN-8382).
 */
export function instructOnce(
  method: string,
  params: Record<string, unknown>,
  backoffMs: readonly number[] = [],
): Promise<RelayReply> {
  return send(keyed(method, params), backoffMs);
}
