import { hasHostAbsolutePath } from '@canopy/protocol/canopy-core';
import type {
  AgentActionLimitKind,
  AgentActionLimitReason,
  AgentActionLimitsPort,
} from './limits';
import { AgentPortError, isUnknownWriteOutcome } from './port/environment-port';
import type {
  AgentActionErrorCode,
  AgentActionResponse,
  AgentJson,
} from './response';
import type { AgentActionReceiptStore } from './receipts';
import { sha256Hex } from './sha256';
import type { AgentActionCall, AgentActionCallScope } from './surface/family';
import type { AgentActionToolResult } from './tools/definition';

export function agentActionError(
  call: AgentActionCall<unknown>,
  code: AgentActionErrorCode,
  message: string,
  options: { retryable?: boolean; result?: AgentJson } = {},
): AgentActionResponse {
  return {
    requestId: call.toolUseId ?? '',
    ok: false,
    ...(options.result !== undefined ? { result: options.result } : {}),
    error: {
      code,
      message,
      ...(options.retryable ? { retryable: true } : {}),
    },
  };
}

const TEXT_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'title',
  'label',
  'description',
  'lastResponse',
  'message',
]);

export function containsHostPath(
  value: AgentJson,
  textFields: ReadonlySet<string> = TEXT_FIELDS,
): boolean {
  if (Array.isArray(value))
    return value.some((item) => containsHostPath(item, textFields));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(
      ([key, field]) =>
        !textFields.has(key) && containsHostPath(field, textFields),
    );
  }
  return hasHostAbsolutePath(value);
}

export function agentActionResult(
  call: AgentActionCall<unknown>,
  type: string,
  result: AgentJson,
  freeText: readonly string[] = [],
): AgentActionResponse {
  if (
    containsHostPath(
      result,
      freeText.length === 0
        ? TEXT_FIELDS
        : new Set([...TEXT_FIELDS, ...freeText]),
    )
  ) {
    return agentActionError(
      call,
      'execution_failed',
      `${type} returned a host-local path, which is not portable.`,
    );
  }
  return { requestId: call.toolUseId ?? '', ok: true, result };
}

export function portErrorResponse(
  call: AgentActionCall<unknown>,
  type: string,
  error: unknown,
): AgentActionResponse {
  if (error instanceof AgentPortError) {
    return agentActionError(call, error.code, error.message, {
      retryable: error.retryable,
    });
  }
  call.reportUnexpectedError?.(error);
  return agentActionError(call, 'execution_failed', `${type} failed.`);
}

export function missingScopeResponse(
  call: AgentActionCall<unknown>,
  type: string,
): AgentActionResponse {
  return agentActionError(
    call,
    'surface_unavailable',
    `${type} needs the calling chat's scope, which this surface did not supply.`,
  );
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, field]) => `${JSON.stringify(key)}:${stableJson(field)}`)
      .join(',')}}`;
  }
  const text: string | undefined = JSON.stringify(value);
  return text ?? 'null';
}

export function agentActionFingerprint(payload: unknown): string {
  return sha256Hex(stableJson(payload));
}

export function agentActionIdempotencyKey(
  type: string,
  call: AgentActionCall<unknown>,
  payload: unknown,
): string {
  return [
    'agent-action',
    type,
    ...[
      call.scope?.workspaceId ?? 'workspace-unknown',
      call.scope?.chatId ?? 'chat-unknown',
      call.actorKey ?? 'actor-unknown',
      call.turnKey ?? 'turn-unknown',
      call.toolUseId ?? `payload-${agentActionFingerprint(payload)}`,
    ].map(encodeURIComponent),
  ].join(':');
}

const LIMIT_MESSAGES: Record<
  AgentActionLimitReason,
  (limit: number) => string
> = {
  per_turn: (limit) =>
    `This turn already started ${limit} agent actions, the most one turn may start.`,
  per_hour: (limit) =>
    `You started ${limit} agent actions in the last hour, the most allowed per hour.`,
  depth: (limit) =>
    `Chats started by agents may nest at most ${limit} levels deep.`,
};

export type AgentLimitOutcome =
  | {
      ok: true;
      commit(): Promise<void>;
      markUncertain(): Promise<void>;
      release(): Promise<void>;
    }
  | { ok: false; response: AgentActionResponse };

interface BoundAgentActionLimits {
  port: AgentActionLimitsPort;
  turnKey: string;
  actorKey: string;
  parentChatId: string;
}

const LIMIT_IDENTITY_UNAVAILABLE_MESSAGE =
  'This chat cannot start agent actions right now because its turn could not be identified. Retry shortly.';

function bindAgentActionLimits(
  limits: AgentActionLimitsPort | null,
  call: AgentActionCall<unknown>,
):
  | { ok: true; limits: BoundAgentActionLimits | null }
  | { ok: false; response: AgentActionResponse } {
  if (!limits) return { ok: true, limits: null };
  const { turnKey, actorKey, scope } = call;
  if (!turnKey || !actorKey || !scope) {
    return {
      ok: false,
      response: agentActionError(
        call,
        'surface_unavailable',
        LIMIT_IDENTITY_UNAVAILABLE_MESSAGE,
        { retryable: true },
      ),
    };
  }
  return {
    ok: true,
    limits: { port: limits, turnKey, actorKey, parentChatId: scope.chatId },
  };
}

async function reserveAgentActionLimit(
  limits: BoundAgentActionLimits | null,
  request: {
    kind: AgentActionLimitKind;
    call: AgentActionCall<unknown>;
    parentDepth: number;
    idempotencyKey: string;
    attemptId: string;
  },
): Promise<AgentLimitOutcome> {
  if (!limits) {
    return {
      ok: true,
      commit: () => Promise.resolve(),
      markUncertain: () => Promise.resolve(),
      release: () => Promise.resolve(),
    };
  }
  const { call } = request;
  const reservation = await limits.port.reserve({
    kind: request.kind,
    turnKey: limits.turnKey,
    actorKey: limits.actorKey,
    parentChatId: limits.parentChatId,
    parentDepth: request.parentDepth,
    idempotencyKey: request.idempotencyKey,
    attemptId: request.attemptId,
  });
  if (reservation.ok) return reservation;
  return {
    ok: false,
    response: agentActionError(
      call,
      'quota_exceeded',
      LIMIT_MESSAGES[reservation.reason](reservation.limit),
      { result: { reason: reservation.reason, limit: reservation.limit } },
    ),
  };
}

export interface AgentWriteAttempt {
  uncertain: boolean;
}

export type AgentWritePreparation =
  | {
      ok: true;
      parentDepth: number;
      write(attempt: AgentWriteAttempt): Promise<AgentActionToolResult>;
    }
  | { ok: false; response: AgentActionResponse };

export function agentActionToolResult(
  response: AgentActionResponse<string>,
): AgentActionToolResult {
  return {
    text: JSON.stringify(response, null, 2),
    isError: response.ok !== true,
  };
}

export const IDEMPOTENCY_CONFLICT_MESSAGE =
  'This tool call was already made with a different request. Use a new tool call for a new request.';

export const WRITE_IN_PROGRESS_MESSAGE =
  'An earlier attempt of this tool call is still running. Retry it shortly to get its result.';

let attempts = 0;

function newAttemptId(): string {
  attempts += 1;
  return `attempt-${Date.now().toString(36)}-${attempts.toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export async function runIdempotentWrite<H>(options: {
  receipts: AgentActionReceiptStore<H>;
  limits: AgentActionLimitsPort | null;
  kind: AgentActionLimitKind;
  call: AgentActionCall<H>;
  idempotencyKey: string;
  payload: unknown;
  prepare(): Promise<AgentWritePreparation>;
}): Promise<AgentActionToolResult> {
  const { receipts, call, idempotencyKey } = options;
  const bound = bindAgentActionLimits(options.limits, call);
  if (!bound.ok) return agentActionToolResult(bound.response);
  const attempt = {
    idempotencyKey,
    attemptId: newAttemptId(),
    fingerprint: agentActionFingerprint(options.payload),
  };
  const claim = await receipts.claim(attempt, call);
  if (claim.status === 'committed') return claim.result;
  if (claim.status === 'conflict') {
    return agentActionToolResult(
      agentActionError(
        call,
        'idempotency_conflict',
        IDEMPOTENCY_CONFLICT_MESSAGE,
      ),
    );
  }
  if (claim.status === 'in_progress') {
    return agentActionToolResult(
      agentActionError(call, 'in_progress', WRITE_IN_PROGRESS_MESSAGE, {
        retryable: true,
      }),
    );
  }
  let recorded = false;
  let mayHaveWritten = false;
  try {
    const prepared = await options.prepare();
    if (!prepared.ok) return agentActionToolResult(prepared.response);
    const reservation = await reserveAgentActionLimit(bound.limits, {
      kind: options.kind,
      call,
      parentDepth: prepared.parentDepth,
      idempotencyKey,
      attemptId: attempt.attemptId,
    });
    if (!reservation.ok) return agentActionToolResult(reservation.response);
    let result: AgentActionToolResult;
    try {
      result = await prepared.write({ uncertain: claim.uncertain });
    } catch (error) {
      if (isUnknownWriteOutcome(error)) {
        mayHaveWritten = true;
        await reservation.markUncertain();
      } else if (claim.uncertain) {
        await reservation.markUncertain();
      } else {
        await reservation.release();
      }
      throw error;
    }
    mayHaveWritten = true;
    try {
      await reservation.commit();
    } catch (error) {
      await reservation.markUncertain();
      throw error;
    }
    await receipts.record({ ...attempt, result }, call);
    recorded = true;
    return result;
  } finally {
    if (!recorded) {
      await (mayHaveWritten
        ? receipts.markUncertain(attempt, call)
        : receipts.abandon(attempt, call));
    }
  }
}

export function lineageOf(
  scope: AgentActionCallScope,
  callerDepth: number,
): { parentChatId: string; depth: number } {
  return { parentChatId: scope.chatId, depth: callerDepth + 1 };
}
