export {
  VISUAL_PREVIEW_BUDGETS,
  VISUAL_PREVIEW_LIMITS,
} from '@canopy/execution-engine/lib/visual-preview-limits';
import type { SHARED_ARTIFACT_MEDIA_TYPES } from '@canopy/protocol/shared-artifacts';

export type VisualAppearance = 'light' | 'dark';

export interface PreparedVisual {
  readonly html: string;
  readonly unresolvedImagePaths: readonly string[];
}

export type VisualPreviewStatus =
  | 'ok'
  | 'busy'
  | 'timeout'
  | 'aborted'
  | 'error';

export interface VisualDiagnostic {
  readonly level: 'log' | 'info' | 'warning' | 'error';
  readonly message: string;
  readonly line?: number;
  readonly source?: string;
}

export interface VisualCspViolation {
  readonly directive: string;
  readonly blockedUri: string;
  readonly line?: number;
  readonly source?: string;
}

export interface VisualPreviewImage {
  readonly dataUrl: string;
  readonly mime: 'image/png' | 'image/jpeg';
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
}

export interface VisualPreviewRequest {
  readonly prepared: PreparedVisual;
  readonly width: number;
  readonly appearance?: VisualAppearance;
  readonly imageBudgetBytes: number;
  readonly signal?: AbortSignal;
}

export interface VisualPreviewResult {
  readonly status: VisualPreviewStatus;
  readonly image: VisualPreviewImage | null;
  readonly imageOmittedReason?: string;
  readonly contentHeight: number;
  readonly capturedHeight: number;
  readonly console: readonly VisualDiagnostic[];
  readonly cspViolations: readonly VisualCspViolation[];
  readonly blockedRequests: readonly string[];
  readonly omitted: {
    readonly console: number;
    readonly cspViolations: number;
    readonly blockedRequests: number;
  };
  readonly timing: {
    readonly queuedMs: number;
    readonly loadMs: number;
    readonly settleMs: number;
    readonly captureMs: number;
    readonly totalMs: number;
  };
}

export interface VisualMeasureRequest {
  readonly prepared: PreparedVisual;
  readonly appearance?: VisualAppearance;
  readonly maxHeight: number;
  readonly widths: readonly number[];
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
}

export interface VisualMeasureResult {
  readonly status: VisualPreviewStatus;
  readonly heights: ReadonlyArray<readonly [number, number]>;
}

export interface VisualFirstScreenRequest {
  readonly html: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly appearance: VisualAppearance;
  readonly sizes: ReadonlyArray<{
    readonly width: number;
    readonly height: number;
  }>;
  readonly maxBytes: number;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
}

export interface VisualFirstScreenResult {
  readonly status: VisualPreviewStatus;
  readonly png: Uint8Array | null;
}

export type VisualImageMediaType =
  (typeof SHARED_ARTIFACT_MEDIA_TYPES.image)[number];

export interface VisualScaledImageRequest {
  readonly image: {
    readonly mediaType: VisualImageMediaType;
    readonly bytes: Uint8Array<ArrayBuffer>;
  };
  readonly sizes: VisualFirstScreenRequest['sizes'];
  readonly maxBytes: number;
  readonly deadlineMs: number;
  readonly signal?: AbortSignal;
}

export interface VisualPreviewService {
  preview(request: VisualPreviewRequest): Promise<VisualPreviewResult>;
  measure(request: VisualMeasureRequest): Promise<VisualMeasureResult>;
  firstScreen(
    request: VisualFirstScreenRequest,
  ): Promise<VisualFirstScreenResult>;
  scaledImage(
    request: VisualScaledImageRequest,
  ): Promise<VisualFirstScreenResult>;
}
