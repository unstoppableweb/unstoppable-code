import type {
  WorkerVisualRenderParams,
  WorkerVisualRenderResult,
} from '@canopy/protocol/canopy-core';
import type { VisualPreviewService } from '../browser/visual-preview-types';
import type { DesktopDomainAdapter } from './desktop-runtime';

export type WorkerVisualHost = Pick<
  VisualPreviewService,
  'measure' | 'preview' | 'firstScreen' | 'scaledImage'
>;

const desktopVisualHost: WorkerVisualHost = {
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
          unresolvedImagePaths: [],
        };
        if (params.mode === 'firstScreen') {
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
