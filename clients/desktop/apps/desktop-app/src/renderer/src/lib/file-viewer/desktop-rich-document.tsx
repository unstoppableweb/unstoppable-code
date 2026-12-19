import { lazy, Suspense, useCallback, useMemo, type JSX } from 'react';
import type { FileRichDocumentSlot } from '@canopy/ui-app';
import { LoadingRegion } from '@canopy/ui-shared/components';
import type { OfficePreviewCopy } from '@canopy/ui-rich/office';
import { createDesktopOfficeWorker } from '@/lib/file-viewer/desktop-office-worker';
import { resolveDesktopPdfPreviewAssets } from '@/lib/pdf-preview-assets';
import { pt } from '@/lib/platform-text';
import { uiText } from '@/lib/ui-text';

/*
 * Desktop's renderers for the shared file view's rich documents: PDF, Word,
 * Excel and PowerPoint, each loaded on first use. One copy, for the local
 * file viewer and live share's viewer (CAN-10565).
 */

const LazyPdfPreview = lazy(() =>
  import('@canopy/ui-app/pdf-preview').then((module) => ({
    default: module.FindablePdfPreview,
  })),
);
const LazyDocxPreview = lazy(() =>
  import('@canopy/ui-rich/office').then((module) => ({
    default: module.DocxPreview,
  })),
);
const LazyXlsxPreview = lazy(() =>
  import('@canopy/ui-rich/office').then((module) => ({
    default: module.XlsxPreview,
  })),
);
const LazyPptxPreview = lazy(() =>
  import('@canopy/ui-rich/office').then((module) => ({
    default: module.PptxPreview,
  })),
);

/** The document kinds desktop renders. */
export const DESKTOP_DOCUMENT_KINDS = [
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'video',
] as const;

/** `renderRichDocument` for the shared file view on desktop. */
export function useDesktopRichDocumentRenderer(): (
  slot: FileRichDocumentSlot,
) => JSX.Element {
  const officePreviewCopy = useMemo<OfficePreviewCopy>(
    () => ({
      banner: pt(uiText.officePreview.banner),
      truncationRecovery: pt(uiText.officePreview.truncationRecovery),
    }),
    [],
  );
  return useCallback(
    ({
      bytes,
      displayName,
      onRenderFailure,
      renderKind,
    }: FileRichDocumentSlot): JSX.Element => (
      <Suspense fallback={<LoadingRegion layout="fill" />}>
        {renderKind === 'docx' ? (
          <LazyDocxPreview
            bytes={bytes}
            fileName={displayName}
            createWorker={createDesktopOfficeWorker}
            copy={officePreviewCopy}
            onRenderFailure={onRenderFailure}
          />
        ) : renderKind === 'xlsx' ? (
          <LazyXlsxPreview
            bytes={bytes}
            fileName={displayName}
            createWorker={createDesktopOfficeWorker}
            copy={officePreviewCopy}
            onRenderFailure={onRenderFailure}
          />
        ) : renderKind === 'pptx' ? (
          <LazyPptxPreview
            bytes={bytes}
            fileName={displayName}
            createWorker={createDesktopOfficeWorker}
            copy={officePreviewCopy}
            onRenderFailure={onRenderFailure}
          />
        ) : (
          <LazyPdfPreview
            bytes={bytes}
            fileName={displayName}
            onRenderFailure={onRenderFailure}
            resolveAssets={resolveDesktopPdfPreviewAssets}
          />
        )}
      </Suspense>
    ),
    [officePreviewCopy],
  );
}
