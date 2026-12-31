import {
  isUnknownKeyedWriteOutcome,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  CoreCoworkRequestError,
  type CoreCoworkInvoker,
} from '../core-cowork/invoker';

export interface ReplySchema<Result> {
  safeParse(
    value: unknown,
  ): { success: true; data: Result } | { success: false };
}

const INVALID_REPLY: CanopyErrorPayload = {
  kind: 'internal',
  message: 'The cloud sent a reply this app cannot read.',
  retry: { kind: 'never' },
};

export class CloudReplyUnreadableError extends CoreCoworkRequestError {
  constructor() {
    super(INVALID_REPLY);
  }
}

export async function requestCloud<Result>(
  invoker: CoreCoworkInvoker,
  method: string,
  params: Record<string, unknown>,
  schema: ReplySchema<Result>,
): Promise<Result> {
  const reply = await invoker.request(method, params);
  if (!reply.ok) throw new CoreCoworkRequestError(reply.error);
  const parsed = schema.safeParse(reply.value);
  if (!parsed.success) throw new CloudReplyUnreadableError();
  return parsed.data;
}

export function cloudErrorOf(error: unknown): CanopyErrorPayload {
  if (error instanceof CoreCoworkRequestError) return error.payload;
  return {
    kind: 'unavailable',
    message: error instanceof Error ? error.message : String(error),
    retry: { kind: 'same_request' },
  };
}

export function isOutcomeUnknown(error: unknown): boolean {
  if (!(error instanceof CoreCoworkRequestError)) return true;
  if (error instanceof CloudReplyUnreadableError) return true;
  return isUnknownKeyedWriteOutcome(error.payload);
}
