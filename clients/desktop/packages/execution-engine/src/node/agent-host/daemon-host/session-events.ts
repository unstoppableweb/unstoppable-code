import { classifyAgentFailure } from '@canopy/execution-engine/agent-failures';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  createSessionEventProducer,
  type SessionEventPost,
} from '@canopy/protocol/agent-host';
import type {
  SessionEventScope,
  WorkerAgentSessionEvent,
  WorkerAgentTurnOutcome,
} from '@canopy/protocol/canopy-core';

type Effect<K extends WorkerAgentSessionEvent['kind']> = Extract<
  WorkerAgentSessionEvent,
  { kind: K }
>;
type Diagnostic = Effect<'diagnostic'>;

interface TurnSessionEvents {
  diagnostic(
    code: Diagnostic['code'],
    severity?: Diagnostic['severity'],
  ): boolean;
  recordSessionDiagnostic(record: {
    kind: Diagnostic['code'];
    eventType?: string;
    error?: unknown;
  }): void;
  usageLimited(
    resetAtMs: number | null,
    limit?: Effect<'usageLimited'>['limit'],
  ): void;
  attention(reason: Effect<'attention'>['reason']): boolean;
  observe(payload: unknown): void;
  finish(reason: WorkerAgentTurnOutcome): void;
}

/** A run-local projection. No previous session, provider string or caller-
 * supplied address can select the writer target. */
export function createTurnSessionEvents(
  scope: SessionEventScope,
  turnId: string,
  post: (value: SessionEventPost) => void,
): TurnSessionEvents {
  const send = createSessionEventProducer(scope, turnId, post);
  // The host never retains transcript payloads for owner delivery. Progress
  // is a latch, including an assistant frame too large for the effects stream.
  let progress = false,
    limited = false,
    settled = false,
    ended = false;
  // The classifier reads a preceding assistant error when the terminal frame
  // has no definitive signal. Keep only the latest one's closed error code and
  // status, never its message, so a reduced turn classifies like a raw one.
  let evidence: Record<string, unknown> | undefined;
  const attention = (reason: Effect<'attention'>['reason']): boolean =>
    send({ kind: 'attention', scope, reason });
  const diagnostic = (
    code: Diagnostic['code'],
    severity: Diagnostic['severity'] = 'warning',
  ): boolean => send({ kind: 'diagnostic', scope, code, severity, count: 1 });
  const usageLimited = (
    resetAtMs: number | null,
    limit: Effect<'usageLimited'>['limit'] = 'unknown',
  ): void => {
    if (!limited)
      limited = send({
        kind: 'usageLimited',
        scope,
        provider: 'claude',
        limit,
        resetAtMs,
      });
  };
  const retry = (
    errorClass: Effect<'transientRetry'>['errorClass'],
    verdict: Effect<'transientRetry'>['verdict'],
  ): boolean =>
    send({
      kind: 'transientRetry',
      turnId,
      scope,
      errorClass,
      verdict,
      attempt: 1,
      retryAfterMs: null,
    });
  const observe = (payload: unknown): void => {
    if (ended || settled || !isRecord(payload)) return;
    if (!progress && isRetryAgentActivityEvent(payload))
      progress = retry('activity', 'blocked');
    const frameError = assistantFailureEvidence(payload);
    if (frameError) evidence = frameError;
    const outcome = terminalOutcome(payload);
    if (!outcome) return;
    settled = true;
    if (outcome !== 'failure') {
      retry(outcome === 'success' ? 'completed' : outcome, 'blocked');
      return;
    }
    const failure = classifyAgentFailure({
      provider: 'claude',
      accountScope: 'native',
      events: evidence ? [evidence, payload] : [payload],
      error: payload,
    });
    if (failure?.kind === 'provider_usage_limit') {
      usageLimited(failure.resets_at ? Date.parse(failure.resets_at) : null);
    }
    if (failure?.kind === 'provider_temporarily_unavailable')
      retry(failure.kind, 'retryable');
    else if (failure) retry(failure.kind, 'blocked');
    else {
      retry('unknown', 'terminal_error');
      attention('error');
    }
  };
  return {
    diagnostic,
    recordSessionDiagnostic(record: {
      kind: Diagnostic['code'];
      eventType?: string;
      error?: unknown;
    }): void {
      if (
        record.kind === 'chat_event_dropped' &&
        record.eventType === 'claude_binding_limit'
      )
        diagnostic('claude_binding_limit', 'error');
      else
        diagnostic(
          record.kind,
          record.error === undefined ? 'warning' : 'error',
        );
    },
    usageLimited,
    attention,
    observe,
    finish(reason: WorkerAgentTurnOutcome): void {
      if (ended) return;
      ended = true;
      if (!settled)
        retry(
          reason === 'failed' ? 'unknown' : reason,
          reason === 'failed' ? 'terminal_error' : 'blocked',
        );
      send({ kind: 'sessionEnded', scope, reason, flushTelemetry: true });
    },
  };
}

// Only Claude transcript events reach this projection. The desktop audit
// helper is outside the execution host's package boundary.
function terminalOutcome(
  event: Record<string, unknown>,
): 'success' | 'failure' | 'interrupted' | 'cancelled' | undefined {
  if (event.type === 'error') return 'failure';
  if (event.type !== 'result' || event.canopy_session_continues === true)
    return;
  if (event.canopy_plan_handoff === true) return 'success';
  if (
    event.terminal_reason === 'aborted_streaming' ||
    event.terminal_reason === 'aborted_tools'
  )
    return 'interrupted';
  if (event.is_error === true) return 'failure';
  const result =
    typeof event.result === 'string' ? event.result.trim().toLowerCase() : '';
  if (result === 'turn cancelled') return 'cancelled';
  if (result === 'session aborted' || result === 'session ended')
    return 'interrupted';
  return 'success';
}

function assistantFailureEvidence(
  event: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (
    event.type !== 'assistant' ||
    typeof event.error !== 'string' ||
    !/^[a-z_]{1,64}$/.test(event.error)
  )
    return;
  const status = event.api_error_status;
  return Number.isInteger(status)
    ? { type: 'assistant', error: event.error, api_error_status: status }
    : { type: 'assistant', error: event.error };
}

function isRetryAgentActivityEvent(
  eventData: Record<string, unknown>,
): boolean {
  if (eventData.type === 'assistant') {
    if (typeof eventData.message === 'string') {
      return eventData.message.trim().length > 0;
    }
    if (!isRecord(eventData.message)) return false;
    if (typeof eventData.message.content === 'string') {
      return eventData.message.content.trim().length > 0;
    }
    if (!Array.isArray(eventData.message.content)) return false;
    return eventData.message.content.some((block) => {
      if (!isRecord(block)) return false;
      if (block.type === 'tool_use') return true;
      return typeof block.text === 'string' && block.text.trim().length > 0;
    });
  }
  return false;
}
