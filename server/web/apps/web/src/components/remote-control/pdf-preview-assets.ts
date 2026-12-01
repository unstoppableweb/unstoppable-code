import type { PdfPreviewAssets } from '@canopy/ui-rich/pdf';

export function resolveWebPdfPreviewAssets(v: string): PdfPreviewAssets {
  return {
    workerSrc: `/pdf-worker/${v}/pdf.worker.min.mjs`,
    assetBaseUrl: `/pdf-worker/${v}/`,
  };
}
