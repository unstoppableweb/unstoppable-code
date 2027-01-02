export type MemoryReportKind = 'report' | 'auto';

export interface MemoryReportSummary {
  readonly reportId: string;
  readonly kind: MemoryReportKind;
  readonly createdAt: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly durationMs: number;
  readonly samplingIncluded: boolean;
}

export interface MemoryDiagnosticsStatus {
  readonly enabled: boolean;
  readonly samplingActive: boolean;
  readonly samplingUnavailableReason: string | null;
  readonly mainHeapUsedBytes: number;
  readonly mainHeapLimitBytes: number;
  readonly rendererCount: number;
  readonly estimatedReportSeconds: number;
  readonly reportInProgress: boolean;
  readonly lastReport: MemoryReportSummary | null;
}

export type CreateMemoryReportFailureReason =
  | 'disabled'
  | 'in-progress'
  | 'insufficient-disk'
  | 'failed';

export type CreateMemoryReportResult =
  | { readonly ok: true; readonly report: MemoryReportSummary }
  | {
      readonly ok: false;
      readonly reason: CreateMemoryReportFailureReason;
      readonly message: string;
    };
