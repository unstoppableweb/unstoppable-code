export function isRemoteWindow(): boolean {
  return window.api.remoteControl.getContext().mode === 'remote';
}

export type RelayReply = Awaited<ReturnType<typeof window.canopyCore.invoke>>;

export function query(
  method: string,
  params: Record<string, unknown>,
): Promise<RelayReply> {
  return send({ kind: 'request', method, params });
}

export function valueOf(reply: RelayReply): unknown {
  if (!reply.ok)
    throw Object.assign(new Error(reply.error.message), { cause: reply.error });
  return reply.value;
}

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

export function refusedForSize(reply: RelayReply): boolean {
  if (reply.ok) return false;
  const { kind, retry } = reply.error;
  return (
    kind === 'resource_exhausted' &&
    retry.kind === 'after_refresh' &&
    (retry.resource === 'reply' || retry.resource === 'relay.frame')
  );
}

export function committedTooLarge(reply: RelayReply): boolean {
  return (
    !reply.ok &&
    reply.error.kind === 'resource_exhausted' &&
    reply.error.retry.kind === 'same_idempotency_key'
  );
}

export function requestTooLarge(reply: RelayReply): boolean {
  return (
    !reply.ok &&
    reply.error.kind === 'resource_exhausted' &&
    reply.error.retry.kind === 'after_refresh' &&
    reply.error.retry.resource === 'request'
  );
}

function turnedAwayBusy(reply: RelayReply): boolean {
  return (
    !reply.ok &&
    reply.error.kind === 'resource_exhausted' &&
    reply.error.retry.kind === 'after_refresh' &&
    reply.error.retry.resource === 'relay'
  );
}

const BUSY_BACKOFF_MS = [50, 150, 400];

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

export function outcomeUnknown(reply: RelayReply): boolean {
  return (
    !reply.ok &&
    reply.error.retry.kind === 'same_idempotency_key' &&
    !committedTooLarge(reply)
  );
}

export function instructOnce(
  method: string,
  params: Record<string, unknown>,
  backoffMs: readonly number[] = [],
): Promise<RelayReply> {
  return send(keyed(method, params), backoffMs);
}
