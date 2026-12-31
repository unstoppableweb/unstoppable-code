import type { WebContents } from 'electron';
import type {
  CreateMemoryReportResult,
  MemoryDiagnosticsStatus,
} from '@canopy/desktop-shared/types';
import { createMemoryDiagnosticsService } from './service';

export interface MemoryDiagnosticsRendererTarget {
  readonly label: string;
  readonly webContents: WebContents;
}

export interface MemoryDiagnosticsHost {
  getAppRenderers(): readonly MemoryDiagnosticsRendererTarget[];
}

export interface MemoryDiagnosticsService {
  setEnabled(enabled: boolean): void;
  getStatus(): Promise<MemoryDiagnosticsStatus>;
  createReport(): Promise<CreateMemoryReportResult>;
  resolveReportPath(reportId: string): string | null;
  dispose(): Promise<void>;
}

const emptyHost: MemoryDiagnosticsHost = {
  getAppRenderers: (): readonly MemoryDiagnosticsRendererTarget[] => [],
};

let configuredHost = emptyHost;

const service: MemoryDiagnosticsService = createMemoryDiagnosticsService({
  getAppRenderers: (): readonly MemoryDiagnosticsRendererTarget[] =>
    configuredHost.getAppRenderers(),
});

export function configureMemoryDiagnostics(host: MemoryDiagnosticsHost): void {
  configuredHost = host;
}

export function getMemoryDiagnosticsService(): MemoryDiagnosticsService {
  return service;
}
