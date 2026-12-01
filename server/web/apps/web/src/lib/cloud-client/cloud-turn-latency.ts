import { browserTelemetry } from '@/lib/browser-telemetry';

export type CloudTurnLatencyPhase =
  | 'user_submit'
  | 'capabilities_staged'
  | 'request_started'
  | 'response_received'
  | 'stream_constructed'
  | 'stream_reused'
  | 'stream_open'
  | 'first_frame_received'
  | 'first_text_received'
  | 'first_text_committed'
  | 'first_text_paint_opportunity'
  | 'terminal'
  | 'request_failed';

type Scenario = 'send' | 'queued' | 'resume' | 'new_task' | 'initial_open';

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
  after?: string;
  turnId?: string;
  firstTextMessageId?: string;
  deltaCount: number;
  textBytes: number;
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
    deltaCount: 0,
    textBytes: 0,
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
    readonly after?: string;
    readonly eventId?: string;
  } = {},
): void {
  const turn = turns.get(chatId);
  if (turn === undefined) return;
  if (
    turn.requestId !== undefined &&
    !turn.phases.has('response_received') &&
    (phase === 'terminal' || phase === 'first_frame_received')
  )
    return;
  if (
    phase === 'first_frame_received' &&
    isReplayCursor(turn.after, ids.eventId)
  )
    return;
  if (ids.after !== undefined) turn.after = ids.after;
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
    ...(phase === 'terminal'
      ? { deltaCount: turn.deltaCount, textBytes: turn.textBytes }
      : {}),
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

// Compare durable sequence numbers, ignoring transport prefixes and offsets.
export function isReplayCursor(
  after: string | undefined,
  eventId: string | undefined,
): boolean {
  const cursorSequence = (cursor: string | undefined): bigint | undefined => {
    const match = /^(?:stream:)?(\d{1,18})(?::.*)?$/.exec(cursor ?? '');
    return match?.[1] === undefined ? undefined : BigInt(match[1]);
  };
  const accepted = cursorSequence(after);
  const received = cursorSequence(eventId);
  return (
    accepted !== undefined && received !== undefined && received <= accepted
  );
}

export function recordCloudFirstText(
  chatId: string,
  messageId: string,
  turnId?: string,
  eventId?: string,
): void {
  const turn = turns.get(chatId);
  if (turn === undefined || turn.firstTextMessageId !== undefined) return;
  if (turn.requestId !== undefined && !turn.phases.has('response_received'))
    return;
  if (isReplayCursor(turn.after, eventId)) return;
  turn.firstTextMessageId = messageId;
  recordCloudTurnPhase(chatId, 'first_text_received', { turnId });
}

export function cloudTurnRequestId(chatId: string): string | undefined {
  return turns.get(chatId)?.requestId;
}

export function recordCloudTurnDelta(
  chatId: string,
  textDelta: string,
  turnId?: string,
  eventId?: string,
): void {
  const turn = turns.get(chatId);
  if (
    turn === undefined ||
    turn.phases.has('terminal') ||
    (turn.requestId !== undefined && !turn.phases.has('response_received')) ||
    isReplayCursor(turn.after, eventId) ||
    (turn.turnId !== undefined &&
      turnId !== undefined &&
      turn.turnId !== turnId)
  )
    return;
  try {
    const textBytes = new TextEncoder().encode(textDelta).byteLength;
    turn.deltaCount += 1;
    turn.textBytes += textBytes;
    if (turn.turnId === undefined) turn.turnId = turnId;
  } catch {
    return;
  }
}

export function cloudFirstTextMessageId(chatId: string): string | undefined {
  return turns.get(chatId)?.firstTextMessageId;
}

/** Called after the active transcript's React commit, never from an SSE handler.
 * Two animation frames establish a paint opportunity, not proof of pixel output.
 * The browser may skip painting; hidden documents deliberately emit no sample.
 */
export function observeCloudTextCommit(
  chatId: string,
  messageId: string,
): () => void {
  const turn = turns.get(chatId);
  if (
    turn === undefined ||
    turn.firstTextMessageId !== messageId ||
    document.visibilityState !== 'visible'
  )
    return (): void => undefined;
  recordCloudTurnPhase(chatId, 'first_text_committed');
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      if (
        turns.get(chatId) === turn &&
        document.visibilityState === 'visible'
      ) {
        recordCloudTurnPhase(chatId, 'first_text_paint_opportunity');
      }
    });
  });
  return (): void => cancelAnimationFrame(frame);
}

export function clearCloudTurnTiming(chatId: string): void {
  turns.delete(chatId);
}
