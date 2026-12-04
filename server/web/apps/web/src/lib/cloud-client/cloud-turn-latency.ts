import { browserTelemetry } from '@/lib/browser-telemetry';

export type CloudTurnLatencyPhase =
  | 'user_submit'
  | 'capabilities_staged'
  | 'request_started'
  | 'response_received'
  | 'terminal'
  | 'request_failed';

type Scenario = 'send' | 'queued' | 'new_task';

export interface CloudTurnSubmissionTiming {
  readonly startedAt: number;
  readonly requestId: string;
  readonly scenario: 'send' | 'new_task';
}

// Browser-owned command/draft objects: nothing is serialized or retained once
// a cancelled draft and its command leave the UI.
const submissions = new WeakMap<object, CloudTurnSubmissionTiming>();

export function createCloudSubmissionTiming(
  scenario: 'send' | 'new_task',
): CloudTurnSubmissionTiming {
  return {
    startedAt: performance.now(),
    requestId: crypto.randomUUID(),
    scenario,
  };
}

export function bindCloudSubmissionTiming(
  payload: object,
  timing: CloudTurnSubmissionTiming,
): void {
  submissions.set(payload, timing);
}

export function cloudSubmissionTiming(
  payload: object,
): CloudTurnSubmissionTiming | undefined {
  return submissions.get(payload);
}
interface TurnTiming {
  readonly requestId?: string;
  readonly agentSessionId?: string;
  readonly startedAt: number;
  readonly scenario: Scenario;
  readonly phases: Set<CloudTurnLatencyPhase>;
  acceptedMessageId?: string;
  turnId?: string;
}

// Observations survive a client rebuild, but never an unbounded chat history.
// No text, prompts, tokens, attachments, URLs or credentials enter this map.
const turns = new Map<string, TurnTiming>();
const MAX_OBSERVED_CHATS = 128;

export function beginCloudTurnTiming(
  chatId: string,
  options: {
    readonly requestId?: string;
    readonly agentSessionId?: string;
    readonly startedAt?: number;
    readonly scenario: Scenario;
  },
): void {
  turns.delete(chatId);
  turns.set(chatId, {
    ...options,
    startedAt: options.startedAt ?? performance.now(),
    phases: new Set(),
  });
  if (turns.size > MAX_OBSERVED_CHATS) {
    const oldest = turns.keys().next().value;
    if (oldest !== undefined) turns.delete(oldest);
  }
}

export function ensureCloudTurnTiming(
  chatId: string,
  scenario: Scenario,
): void {
  if (!turns.has(chatId) || turns.get(chatId)?.phases.has('terminal'))
    beginCloudTurnTiming(chatId, { scenario });
}

export function recordCloudTurnPhase(
  chatId: string,
  phase: CloudTurnLatencyPhase,
  ids: {
    readonly acceptedMessageId?: string;
    readonly turnId?: string;
  } = {},
): void {
  const turn = turns.get(chatId);
  if (turn === undefined) return;
  if (
    turn.requestId !== undefined &&
    !turn.phases.has('response_received') &&
    phase === 'terminal'
  )
    return;
  if (ids.acceptedMessageId !== undefined)
    turn.acceptedMessageId = ids.acceptedMessageId;
  if (ids.turnId !== undefined && turn.turnId === undefined)
    turn.turnId = ids.turnId;
  if (turn.phases.has(phase)) return;
  turn.phases.add(phase);
  const detail = {
    chatId,
    requestId: turn.requestId,
    agentSessionId: turn.agentSessionId,
    acceptedMessageId: turn.acceptedMessageId,
    turnId: turn.turnId,
    scenario: turn.scenario,
    phase,
    elapsedMs:
      phase === 'user_submit'
        ? 0
        : Math.max(0, performance.now() - turn.startedAt),
  };
  // Observability must never change delivery or queue semantics.
  try {
    browserTelemetry.addAction('cloud.turn_latency', detail);
    if (typeof performance.mark === 'function') {
      // Retain only the newest entry. PerformanceObservers still receive each
      // mark, allowing local browser benchmarks without a telemetry backend.
      performance.clearMarks('cloud.turn_latency');
      performance.mark('cloud.turn_latency', {
        detail,
        ...(phase === 'user_submit' ? { startTime: turn.startedAt } : {}),
      });
    }
  } catch {
    // The page still works when RUM or User Timing is unavailable.
  }
}

export function clearCloudTurnTiming(chatId: string): void {
  turns.delete(chatId);
}
