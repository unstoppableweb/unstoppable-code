import { BRAND } from '@canopy/brand/current';
import type { PlanRealtimeSignal } from '@canopy/protocol/realtime';
import { getCanopyCloudCredentials } from '../lib/canopy-cloud-account-store';

const BASE_RETRY_MS = 5000;
const MAX_RETRY_MS = 5 * 60 * 1000;

export interface CreatePlanRealtimeSubscriptionOptions {
  remoteId: string;
  onSignal: (signal: PlanRealtimeSignal) => void;
}

export interface PlanRealtimeSubscription {
  stop: () => void;
}

export interface ParsedSseEvent {
  event: string | null;
  data: string;
  id: string | null;
}

export function parseSseEvents(buffer: string): {
  events: ParsedSseEvent[];
  remainder: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const frames = normalized.split('\n\n');
  const remainder = frames.pop() ?? '';
  const events: ParsedSseEvent[] = [];

  for (const frame of frames) {
    if (frame.length === 0) {
      continue;
    }
    let event: string | null = null;
    let id: string | null = null;
    const dataLines: string[] = [];
    for (const rawLine of frame.split('\n')) {
      if (rawLine.length === 0 || rawLine.startsWith(':')) {
        continue;
      }
      const colon = rawLine.indexOf(':');
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
      let value = colon === -1 ? '' : rawLine.slice(colon + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }
      if (field === 'event') {
        event = value;
      } else if (field === 'data') {
        dataLines.push(value);
      } else if (field === 'id') {
        id = value;
      }
    }
    if (dataLines.length > 0 || event !== null) {
      events.push({ event, id, data: dataLines.join('\n') });
    }
  }

  return { events, remainder };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parsePlanSignal(data: string): PlanRealtimeSignal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const candidate = isRecord(parsed.payload) ? parsed.payload : parsed;
  const planId = candidate.planId;
  const revision = candidate.revision;
  if (typeof planId !== 'string' || typeof revision !== 'number') {
    return null;
  }
  return { planId, revision };
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function createPlanRealtimeSubscription(
  options: CreatePlanRealtimeSubscriptionOptions,
): PlanRealtimeSubscription {
  const { remoteId, onSignal } = options;

  const controller = new AbortController();
  let stopped = false;
  let lastEventId: string | null = null;

  const run = async (): Promise<void> => {
    let attempt = 0;
    while (!stopped) {
      try {
        const { baseUrl, apiKey } = await getCanopyCloudCredentials();
        const url = `${baseUrl}/api/v1/${BRAND.web.apiNamespace}/plans/${remoteId}/stream`;
        const headers: Record<string, string> = {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${apiKey}`,
        };
        if (lastEventId !== null) {
          headers['Last-Event-ID'] = lastEventId;
        }

        const response = await fetch(url, {
          headers,
          signal: controller.signal,
        });

        if (
          response.status === 404 ||
          response.status === 401 ||
          response.status === 403
        ) {
          return;
        }
        if (!response.ok || !response.body) {
          throw new Error(`Plan stream responded ${response.status}`);
        }

        attempt = 0;
        await consumeStream(response.body);
      } catch (error) {
        if (stopped || isAbortError(error) || controller.signal.aborted) {
          return;
        }
        if (isTerminalCredentialError(error)) {
          return;
        }
      }

      if (stopped) {
        return;
      }
      const backoff = Math.min(BASE_RETRY_MS * 2 ** attempt, MAX_RETRY_MS);
      attempt += 1;
      await abortableDelay(backoff, controller.signal);
    }
  };

  const consumeStream = async (
    body: ReadableStream<Uint8Array>,
  ): Promise<void> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        const { events, remainder } = parseSseEvents(buffer);
        buffer = remainder;
        for (const sseEvent of events) {
          if (sseEvent.id !== null) {
            lastEventId = sseEvent.id;
          }
          if (sseEvent.event !== 'plan.detail') {
            continue;
          }
          const signal = parsePlanSignal(sseEvent.data);
          if (signal) {
            onSignal(signal);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  };

  void run();

  return {
    stop: (): void => {
      stopped = true;
      controller.abort();
    },
  };
}

function isTerminalCredentialError(error: unknown): boolean {
  return error instanceof Error && error.name === 'CanopyCloudConfigError';
}
