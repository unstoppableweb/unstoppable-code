import type {
  WorkerVisualRenderParams,
  WorkerVisualRenderResult,
} from '@canopy/protocol/canopy-core';
import type { VisualPreviewService } from '../browser/visual-preview-types';
import type { DesktopDomainAdapter } from './desktop-runtime';

/** The render engine behind `worker.visual.render`; Electron main's offscreen service by default, tests inject one. */
export type WorkerVisualHost = Pick<
  VisualPreviewService,
  'measure' | 'preview' | 'firstScreen' | 'scaledImage'
>;

const desktopVisualHost: WorkerVisualHost = {
  // Window code is loaded only when a visual reaches rendering.
  measure: async (request) =>
    (await import('../browser/visual-preview-service'))
      .getVisualPreviewService()
      .measure(request),
  preview: async (request) =>
    (await import('../browser/visual-preview-service'))
      .getVisualPreviewService()
      .preview(request),
  firstScreen: async (request) =>
    (await import('../browser/visual-preview-service'))
      .getVisualPreviewService()
      .firstScreen(request),
  scaledImage: async (request) =>
    (await import('../browser/visual-preview-service'))
      .getVisualPreviewService()
      .scaledImage(request),
};

function encodedPng(
  png: Uint8Array | null,
): { base64: string; bytes: number } | null {
  return png === null
    ? null
    : {
        base64: Buffer.from(png).toString('base64'),
        bytes: png.byteLength,
      };
}

/**
 * `worker.visual.render` on the desktop dispatcher (CAN-6040): measures or
 * previews a prepared visual, captures a first screen or scales an image in
 * Electron main's offscreen preview service and returns its result
 * unchanged. The dispatcher's cancellation reaches the run
 * as its abort signal. The daemon has no render engine and does not serve the
 * operation (CAN-6216).
 */
export function createWorkerVisualAdapter(
  host: WorkerVisualHost = desktopVisualHost,
): DesktopDomainAdapter {
  return {
    queries: {
      'worker.visual.render': async (
        params: WorkerVisualRenderParams,
        context,
      ): Promise<WorkerVisualRenderResult> => {
        if (params.mode === 'image') {
          // An image artifact's poster (CAN-8322): the render decodes and
          // scales it; this only turns its base64 back into bytes.
          const result = await host.scaledImage({
            image: {
              mediaType: params.image.mediaType,
              bytes: Buffer.from(params.image.base64, 'base64'),
            },
            sizes: params.sizes,
            maxBytes: params.maxBytes,
            deadlineMs: params.deadlineMs,
            signal: context.signal,
          });
          return {
            mode: 'image',
            status: result.status,
            png: encodedPng(result.png),
          };
        }
        const prepared = {
          html: params.prepared.html,
          // The render never reads them; host paths stay with the caller.
          unresolvedImagePaths: [],
        };
        if (params.mode === 'firstScreen') {
          // An artifact's poster (CAN-8231): the first screen as PNG bytes.
          const result = await host.firstScreen({
            html: params.prepared.html,
            viewport: params.viewport,
            appearance: params.appearance,
            sizes: params.sizes,
            maxBytes: params.maxBytes,
            deadlineMs: params.deadlineMs,
            signal: context.signal,
          });
          return {
            mode: 'firstScreen',
            status: result.status,
            png: encodedPng(result.png),
          };
        }
        const appearance = params.appearance
          ? { appearance: params.appearance }
          : {};
        if (params.mode === 'measure') {
          const result = await host.measure({
            prepared,
            ...appearance,
            maxHeight: params.maxHeight,
            widths: params.widths,
            deadlineMs: params.deadlineMs,
            signal: context.signal,
          });
          return {
            mode: 'measure',
            status: result.status,
            heights: result.heights.map(([width, height]): [number, number] => [
              width,
              height,
            ]),
          };
        }
        const result = await host.preview({
          prepared,
          ...appearance,
          width: params.width,
          imageBudgetBytes: params.imageBudgetBytes,
          signal: context.signal,
        });
        return {
          mode: 'preview',
          status: result.status,
          image: result.image ? { ...result.image } : null,
          ...(result.imageOmittedReason === undefined
            ? {}
            : { imageOmittedReason: result.imageOmittedReason }),
          contentHeight: result.contentHeight,
          capturedHeight: result.capturedHeight,
          console: result.console.map((item) => ({ ...item })),
          cspViolations: result.cspViolations.map((item) => ({ ...item })),
          blockedRequests: [...result.blockedRequests],
          omitted: { ...result.omitted },
          timing: { ...result.timing },
        };
      },
    },
  };
}
