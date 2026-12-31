import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../common';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  SHARED_ARTIFACT_MEDIA_TYPES,
} from '../../shared-artifacts';

export const WORKER_VISUAL_GRANTS = {
  render: 'worker.visual.render',
} as const;

export const WORKER_VISUAL_LIMITS = Object.freeze({
  preparedMaxBytes: 4 * 1024 * 1024,
  minWidth: 240,
  maxWidth: 1_600,
  minHeight: 80,
  maxHeight: 2_000,
  measureWidths: 8,
  measureDeadlineMs: 3_000,
  imageBudgetBytes: 1024 * 1024,
  diagnostics: { console: 100, cspViolations: 50, blockedRequests: 50 },
  diagnosticChars: 4096,
  firstScreenMaxChars: 12 * 1024 * 1024,
  firstScreenDeadlineMs: 10_000,
  firstScreenSizes: 4,
  firstScreenMaxSide: 1_280,
  firstScreenImageMaxBytes: 512 * 1024,
  imageMaxBytes: MAX_SHARED_ARTIFACT_BYTES,
});

const PreparedVisualSchema = z.strictObject({
  html: z.string().max(WORKER_VISUAL_LIMITS.preparedMaxBytes),
});

const width = z
  .number()
  .int()
  .min(WORKER_VISUAL_LIMITS.minWidth)
  .max(WORKER_VISUAL_LIMITS.maxWidth);

const FirstScreenSizesSchema = z
  .array(
    z.strictObject({
      width: z
        .number()
        .int()
        .min(1)
        .max(WORKER_VISUAL_LIMITS.firstScreenMaxSide),
      height: z
        .number()
        .int()
        .min(1)
        .max(WORKER_VISUAL_LIMITS.firstScreenMaxSide),
    }),
  )
  .min(1)
  .max(WORKER_VISUAL_LIMITS.firstScreenSizes);

const FirstScreenMaxBytesSchema = z
  .number()
  .int()
  .min(1)
  .max(WORKER_VISUAL_LIMITS.firstScreenImageMaxBytes);

const FirstScreenDeadlineSchema = z
  .number()
  .int()
  .min(0)
  .max(WORKER_VISUAL_LIMITS.firstScreenDeadlineMs);

export const WorkerVisualScopeSchema = CanopyWorkspaceScopeSchema.pick({
  authorityId: true,
  targetId: true,
});

const MeasureParamsSchema = z.strictObject({
  scope: WorkerVisualScopeSchema,
  mode: z.literal('measure'),
  prepared: PreparedVisualSchema,
  appearance: z.enum(['light', 'dark']).optional(),
  maxHeight: z
    .number()
    .int()
    .min(WORKER_VISUAL_LIMITS.minHeight)
    .max(WORKER_VISUAL_LIMITS.maxHeight),
  widths: z.array(width).min(1).max(WORKER_VISUAL_LIMITS.measureWidths),
  deadlineMs: z
    .number()
    .int()
    .min(0)
    .max(WORKER_VISUAL_LIMITS.measureDeadlineMs),
});

const PreviewParamsSchema = z.strictObject({
  scope: WorkerVisualScopeSchema,
  mode: z.literal('preview'),
  prepared: PreparedVisualSchema,
  appearance: z.enum(['light', 'dark']).optional(),
  width,
  imageBudgetBytes: z
    .number()
    .int()
    .min(0)
    .max(WORKER_VISUAL_LIMITS.imageBudgetBytes),
});

export const WorkerVisualPageParamsSchema = z.discriminatedUnion('mode', [
  MeasureParamsSchema,
  PreviewParamsSchema,
]);
export type WorkerVisualPageParams = z.output<
  typeof WorkerVisualPageParamsSchema
>;

export const WorkerVisualRenderParamsSchema = z.discriminatedUnion('mode', [
  MeasureParamsSchema,
  PreviewParamsSchema,
  z.strictObject({
    scope: WorkerVisualScopeSchema,
    mode: z.literal('image'),
    image: z.strictObject({
      mediaType: z.enum(SHARED_ARTIFACT_MEDIA_TYPES.image),
      base64: z
        .string()
        .min(1)
        .max(Math.ceil(WORKER_VISUAL_LIMITS.imageMaxBytes / 3) * 4),
    }),
    sizes: FirstScreenSizesSchema,
    maxBytes: FirstScreenMaxBytesSchema,
    deadlineMs: FirstScreenDeadlineSchema,
  }),
  z.strictObject({
    scope: WorkerVisualScopeSchema,
    mode: z.literal('firstScreen'),
    prepared: z.strictObject({
      html: z.string().max(WORKER_VISUAL_LIMITS.firstScreenMaxChars),
    }),
    appearance: z.enum(['light', 'dark']),
    viewport: z.strictObject({
      width,
      height: z
        .number()
        .int()
        .min(WORKER_VISUAL_LIMITS.minHeight)
        .max(WORKER_VISUAL_LIMITS.maxHeight),
    }),
    sizes: FirstScreenSizesSchema,
    maxBytes: FirstScreenMaxBytesSchema,
    deadlineMs: FirstScreenDeadlineSchema,
  }),
]);

export type WorkerVisualRenderParams = z.output<
  typeof WorkerVisualRenderParamsSchema
>;

const status = z.enum(['ok', 'busy', 'timeout', 'aborted', 'error']);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const ms = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const text = z.string().max(WORKER_VISUAL_LIMITS.diagnosticChars);
const line = z.number().int().optional();

const DiagnosticSchema = z.strictObject({
  level: z.enum(['log', 'info', 'warning', 'error']),
  message: text,
  line,
  source: text.optional(),
});

const CspViolationSchema = z.strictObject({
  directive: text,
  blockedUri: text,
  line,
  source: text.optional(),
});

const ImageSchema = z.strictObject({
  dataUrl: z
    .string()
    .max(Math.ceil(WORKER_VISUAL_LIMITS.imageBudgetBytes / 3) * 4 + 64),
  mime: z.enum(['image/png', 'image/jpeg']),
  width: count,
  height: count,
  bytes: count.max(WORKER_VISUAL_LIMITS.imageBudgetBytes),
});

const EncodedPngSchema = z
  .strictObject({
    base64: z
      .string()
      .max(Math.ceil(WORKER_VISUAL_LIMITS.firstScreenImageMaxBytes / 3) * 4),
    bytes: count.max(WORKER_VISUAL_LIMITS.firstScreenImageMaxBytes),
  })
  .nullable();

const MeasureResultSchema = z.strictObject({
  mode: z.literal('measure'),
  status,
  heights: z
    .array(z.tuple([count, count]))
    .max(WORKER_VISUAL_LIMITS.measureWidths),
});

const PreviewResultSchema = z.strictObject({
  mode: z.literal('preview'),
  status,
  image: ImageSchema.nullable(),
  imageOmittedReason: text.optional(),
  contentHeight: count,
  capturedHeight: count,
  console: z
    .array(DiagnosticSchema)
    .max(WORKER_VISUAL_LIMITS.diagnostics.console),
  cspViolations: z
    .array(CspViolationSchema)
    .max(WORKER_VISUAL_LIMITS.diagnostics.cspViolations),
  blockedRequests: z
    .array(text)
    .max(WORKER_VISUAL_LIMITS.diagnostics.blockedRequests),
  omitted: z.strictObject({
    console: count,
    cspViolations: count,
    blockedRequests: count,
  }),
  timing: z.strictObject({
    queuedMs: ms,
    loadMs: ms,
    settleMs: ms,
    captureMs: ms,
    totalMs: ms,
  }),
});

export const WorkerVisualPageResultSchema = z.discriminatedUnion('mode', [
  MeasureResultSchema,
  PreviewResultSchema,
]);
export type WorkerVisualPageResult = z.output<
  typeof WorkerVisualPageResultSchema
>;

export const WorkerVisualRenderResultSchema = z.discriminatedUnion('mode', [
  MeasureResultSchema,
  PreviewResultSchema,
  z.strictObject({
    mode: z.literal('firstScreen'),
    status,
    png: EncodedPngSchema,
  }),
  z.strictObject({
    mode: z.literal('image'),
    status,
    png: EncodedPngSchema,
  }),
]);

export type WorkerVisualRenderResult = z.output<
  typeof WorkerVisualRenderResultSchema
>;

export const WorkerVisualRenderErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const WORKER_VISUAL_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'worker',
  {
    'worker.visual.render': defineCanopyQuery({
      plane: 'worker',
      domain: 'visual',
      version: 1,
      placement: 'worker-only',
      params: WorkerVisualRenderParamsSchema,
      result: WorkerVisualRenderResultSchema,
      error: WorkerVisualRenderErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_VISUAL_GRANTS.render],
    }),
  },
);
