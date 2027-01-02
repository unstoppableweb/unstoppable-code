import type { NormalizedStep } from '../../../types/pipeline';
import { isPipelineHostActionId } from '../../../pipelines/host-actions';
import type { ExecutionMemoryReading, ExecutionResourceMonitor } from './types';

const MIB = 1024 * 1024;

export const PIPELINE_STEP_MEMORY_ESTIMATE_BYTES = 256 * MIB;
export const PIPELINE_AGENT_STEP_MEMORY_ESTIMATE_BYTES = 1024 * MIB;
export const PIPELINE_CAPACITY_SETTLE_MS = 2_000;
export const PIPELINE_CAPACITY_POLL_MS = 1_000;

const AGENT_STEP_ACTIONS: ReadonlySet<string> = new Set([
  'builtin/agent-prompt',
  'builtin/agent-resume',
  'builtin/agent-loop',
  'builtin/plan-with-review',
  'builtin/quality-gate',
  'builtin/router',
  'builtin/condenser',
  'builtin/parallel-agents',
]);

export interface PipelineStepActionFacts {
  readonly runsUsing?: string;
  readonly logFormatHint?: string;
}

export function pipelineStepMemoryEstimate(
  step: Pick<NormalizedStep, 'uses' | 'log_format_hint'>,
  action?: PipelineStepActionFacts,
): number {
  const uses = step.uses;
  if (uses === 'builtin/run-pipeline') return 0;
  if (uses?.startsWith('builtin/') && isPipelineHostActionId(uses.slice(8)))
    return 0;
  if (action?.runsUsing === 'host' || action?.runsUsing === 'pipeline')
    return 0;
  if (
    (uses !== undefined && AGENT_STEP_ACTIONS.has(uses)) ||
    step.log_format_hint === 'agent' ||
    action?.logFormatHint === 'agent'
  )
    return PIPELINE_AGENT_STEP_MEMORY_ESTIMATE_BYTES;
  return PIPELINE_STEP_MEMORY_ESTIMATE_BYTES;
}

export interface PipelineCapacityRequest {
  readonly estimateBytes: number;
  readonly keepChatReserve: boolean;
}

export interface PipelineCapacityAdmission {
  readonly started: () => void;
  readonly release: () => void;
}

export interface PipelineCapacityGate {
  admit(
    signal: AbortSignal,
    request: PipelineCapacityRequest,
    onHold: () => void,
  ): Promise<PipelineCapacityAdmission | null>;
}

export interface PipelineCapacityGateOptions {
  readonly now?: () => number;
  readonly pollMs?: number;
  readonly settleMs?: number;
}

interface Waiter {
  readonly request: PipelineCapacityRequest;
  readonly admit: (admission: PipelineCapacityAdmission) => void;
  readonly onHold: () => void;
  held: boolean;
}

interface Reservation {
  readonly bytes: number;
  startedAt?: number;
}

export function createPipelineCapacityGate(
  readMemory: () => Promise<ExecutionMemoryReading | undefined>,
  options: PipelineCapacityGateOptions = {},
): PipelineCapacityGate {
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? PIPELINE_CAPACITY_POLL_MS;
  const settleMs = options.settleMs ?? PIPELINE_CAPACITY_SETTLE_MS;
  const waiting: Waiter[] = [];
  const unmeasured = new Map<symbol, Reservation>();
  let running = 0;
  let pumping = false;
  let pumpAgain = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const read = async (): Promise<ExecutionMemoryReading | undefined> => {
    try {
      return await readMemory();
    } catch {
      return undefined;
    }
  };

  const fits = (
    reading: ExecutionMemoryReading | undefined,
    request: PipelineCapacityRequest,
    pending: number,
  ): boolean => {
    if (reading === undefined) return true;
    const reserve = request.keepChatReserve
      ? (reading.chatReserveBytes ?? 0)
      : 0;
    const free = reading.availableBytes - reserve;
    if (running === 0) return free > 0;
    return free - pending >= request.estimateBytes;
  };

  const start = (waiter: Waiter): void => {
    const token = Symbol('pipeline-step');
    running += 1;
    if (waiter.request.estimateBytes > 0)
      unmeasured.set(token, { bytes: waiter.request.estimateBytes });
    let released = false;
    waiter.admit({
      started: () => {
        const reservation = unmeasured.get(token);
        if (reservation) reservation.startedAt = now();
      },
      release: () => {
        if (released) return;
        released = true;
        running -= 1;
        unmeasured.delete(token);
        schedulePump();
      },
    });
  };

  const pump = async (): Promise<void> => {
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        if (waiting.length === 0) break;
        const reading = await read();
        if (reading !== undefined)
          for (const [token, reservation] of unmeasured)
            if (
              reservation.startedAt !== undefined &&
              reading.sampledAt >= reservation.startedAt + settleMs
            )
              unmeasured.delete(token);
        let pending = 0;
        for (const reservation of unmeasured.values())
          pending += reservation.bytes;
        while (waiting.length > 0) {
          const head = waiting[0];
          if (!fits(reading, head.request, pending)) break;
          waiting.shift();
          start(head);
          pending += head.request.estimateBytes;
        }
        for (const waiter of waiting)
          if (!waiter.held) {
            waiter.held = true;
            try {
              waiter.onHold();
            } catch {}
          }
      } while (pumpAgain);
    } finally {
      pumping = false;
    }
    if (waiting.length > 0 && timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        void pump();
      }, pollMs);
    }
  };

  const schedulePump = (): void => {
    void pump();
  };

  return {
    admit(signal, request, onHold) {
      if (signal.aborted) return Promise.resolve(null);
      return new Promise((resolve) => {
        const waiter: Waiter = {
          request,
          held: false,
          onHold,
          admit: (admission) => {
            signal.removeEventListener('abort', onAbort);
            resolve(admission);
          },
        };
        const onAbort = (): void => {
          const index = waiting.indexOf(waiter);
          if (index < 0) return;
          waiting.splice(index, 1);
          resolve(null);
          schedulePump();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiting.push(waiter);
        schedulePump();
      });
    },
  };
}

export interface PipelineStepCapacitySlot {
  readonly started: () => void;
  readonly leave: () => void;
  readonly retake: () => Promise<boolean>;
}

export function createPipelineStepCapacitySlot(
  gate: PipelineCapacityGate,
  signal: AbortSignal,
  request: PipelineCapacityRequest,
  admitted: PipelineCapacityAdmission,
): PipelineStepCapacitySlot {
  let held: PipelineCapacityAdmission | null = admitted;
  return {
    started: () => held?.started(),
    leave: () => {
      held?.release();
      held = null;
    },
    retake: async () => {
      held ??= await gate.admit(signal, request, () => undefined);
      return held !== null;
    },
  };
}

const gates = new WeakMap<ExecutionResourceMonitor, PipelineCapacityGate>();

export function pipelineCapacityGateFor(
  monitor: ExecutionResourceMonitor | undefined,
): PipelineCapacityGate | undefined {
  if (!monitor?.readMemory) return undefined;
  let gate = gates.get(monitor);
  if (!gate) {
    gate = createPipelineCapacityGate(() =>
      monitor.readMemory ? monitor.readMemory() : Promise.resolve(undefined),
    );
    gates.set(monitor, gate);
  }
  return gate;
}
