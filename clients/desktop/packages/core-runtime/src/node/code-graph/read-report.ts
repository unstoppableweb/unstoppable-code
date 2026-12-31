import {
  WORKER_CODE_GRAPH_READ_REPORT_CAPABILITY,
  WorkerCodeGraphReadFailureDetailsSchema,
  WorkerCodeGraphReportedReadSchema,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type WorkerCodeGraphReadReport,
  type WorkerCodeGraphReportedRead,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyControlReplyFit } from '../daemon/control-plane';

type Read = WorkerCodeGraphReportedRead;

export interface CodeGraphReadObservationInput {
  readonly kind: string;
  readonly outcome: string;
  readonly queueDurationMs: number;
  readonly executionDurationMs: number;
  readonly readFailure?: string;
}

export interface CodeGraphReadRecorders {
  recordReadDiagnostic(input: Read & { key: string }): void;
}

const MAX_REPORTED_READS = 64;
const MAX_DURATION_MS = 86_400_000;

function duration(value: number): number {
  return Number.isFinite(value)
    ? Math.max(0, Math.min(value, MAX_DURATION_MS))
    : 0;
}

export class CodeGraphReadReportCollector {
  private readonly reads: Read[] = [];

  observe(input: CodeGraphReadObservationInput): void {
    if (this.reads.length >= MAX_REPORTED_READS) return;
    const read = WorkerCodeGraphReportedReadSchema.safeParse({
      kind: input.kind,
      outcome: input.outcome,
      queueDurationMs: duration(input.queueDurationMs),
      executionDurationMs: duration(input.executionDurationMs),
      ...(input.readFailure === undefined
        ? {}
        : { readFailure: input.readFailure }),
    });
    if (read.success) this.reads.push(read.data);
  }

  report(): WorkerCodeGraphReadReport | undefined {
    return this.reads.length === 0 ? undefined : { reads: [...this.reads] };
  }
}

export function withCodeGraphReadReport(
  error: unknown,
  report: WorkerCodeGraphReadReport | undefined,
): unknown {
  if (
    report === undefined ||
    !(error instanceof CanopyOperationError) ||
    error.payload.details !== undefined
  )
    return error;
  return new CanopyOperationError(
    { ...error.payload, details: { read: report } },
    error.runtimeCause,
  );
}

export function codeGraphReadReportOf(
  details: unknown,
): WorkerCodeGraphReadReport | null {
  const parsed = WorkerCodeGraphReadFailureDetailsSchema.safeParse(details);
  return parsed.success ? parsed.data.read : null;
}

export function recordCodeGraphReadReport(
  report: WorkerCodeGraphReadReport,
  key: string,
  recorders: CodeGraphReadRecorders,
): void {
  for (const read of report.reads) {
    try {
      recorders.recordReadDiagnostic({ ...read, key });
    } catch {}
  }
}

const QUERY = 'worker.codeGraph.query';

function without(value: object, key: string): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([name]) => name !== key),
  );
}

export const codeGraphReadReportFit: CanopyControlReplyFit = {
  result: (method, result, capabilities) =>
    method === QUERY &&
    !capabilities.has(WORKER_CODE_GRAPH_READ_REPORT_CAPABILITY) &&
    typeof result === 'object' &&
    result !== null &&
    'read' in result
      ? without(result, 'read')
      : result,
  error: (method, error, capabilities): CanopyErrorPayload => {
    const { details } = error;
    if (
      method !== QUERY ||
      capabilities.has(WORKER_CODE_GRAPH_READ_REPORT_CAPABILITY) ||
      typeof details !== 'object' ||
      details === null ||
      Array.isArray(details) ||
      !('read' in details)
    )
      return error;
    const rest: Record<string, CanopyJsonValue> = {};
    for (const [key, value] of Object.entries(details))
      if (key !== 'read') rest[key] = value;
    if (Object.keys(rest).length > 0) return { ...error, details: rest };
    return {
      kind: error.kind,
      message: error.message,
      ...(error.code === undefined ? {} : { code: error.code }),
      retry: error.retry,
    };
  },
};
