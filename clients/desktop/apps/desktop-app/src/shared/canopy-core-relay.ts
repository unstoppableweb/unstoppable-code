import type {
  CanopyErrorPayload,
  CanopyRetryDirective,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_SANDBOX_SLEEPING_REASON,
  isCloudSandboxNotAwakeCode,
} from '@canopy/protocol/cloud-session/sandbox-status';
import type { WEB_CORE_AUTHORITY_ID } from '@canopy/protocol/authority-qualified-id';

export const CANOPY_CORE_RELAY_DEADLINE_MS = 30_000;

const UNRETAINED_KEYED_METHODS: ReadonlySet<string> = new Set([
  'worker.filesystem.file.write',
  'worker.filesystem.directory.create',
  'worker.filesystem.entry.delete',
  'worker.filesystem.entry.copy',
  'worker.filesystem.entry.move',
]);

export function relayRetryFor(
  method: string | undefined,
  retry: CanopyRetryDirective,
): CanopyRetryDirective {
  return retry.kind === 'same_idempotency_key' &&
    method !== undefined &&
    UNRETAINED_KEYED_METHODS.has(method)
    ? { kind: 'never' }
    : retry;
}

const SECRET_REFUSAL_FIELD =
  /^(?:values\.[A-Z_][A-Z0-9_]{0,63}|values|action|submissionId|body)$/;
const SECRET_REFUSAL_REASON = /^[a-z][a-z_]{0,63}$/;
const AGENT_SENDER_UNVERIFIABLE_REASON = 'agent_sender_unverifiable';

export function relayableErrorDetails(
  details: unknown,
): CanopyErrorPayload['details'] | undefined {
  if (typeof details !== 'object' || details === null) return undefined;
  const reason: unknown = Reflect.get(details, 'reason');
  if (reason === AGENT_SENDER_UNVERIFIABLE_REASON)
    return { reason: AGENT_SENDER_UNVERIFIABLE_REASON };
  const field: unknown = Reflect.get(details, 'field');
  if (
    typeof field === 'string' &&
    typeof reason === 'string' &&
    SECRET_REFUSAL_FIELD.test(field) &&
    SECRET_REFUSAL_REASON.test(reason)
  )
    return { field, reason };
  if (reason !== CLOUD_SANDBOX_SLEEPING_REASON) return undefined;
  const wakeAllowed: unknown = Reflect.get(details, 'wakeAllowed');
  const cloudCode: unknown = Reflect.get(details, 'cloudCode');
  return {
    reason: CLOUD_SANDBOX_SLEEPING_REASON,
    ...(typeof wakeAllowed === 'boolean' ? { wakeAllowed } : {}),
    ...(isCloudSandboxNotAwakeCode(cloudCode) ? { cloudCode } : {}),
  };
}

export type CanopyCoreRelayAuthority = typeof WEB_CORE_AUTHORITY_ID;

export type CanopyCoreRelayRequest = {
  authority?: CanopyCoreRelayAuthority;
} & (
  | {
      kind: 'request' | 'openStream';
      method: string;
      params: Record<string, unknown>;
    }
  | { kind: 'readStream' | 'closeStream'; subscriptionId: string }
  | { kind: 'close' }
  | { kind: 'describe' }
);

export type CanopyCoreRelayReply =
  | { ok: true; value: unknown }
  | { ok: false; error: CanopyErrorPayload };

export interface CanopyCoreRelayApi {
  invoke(request: CanopyCoreRelayRequest): Promise<CanopyCoreRelayReply>;
}
