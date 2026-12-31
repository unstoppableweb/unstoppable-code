import { lazy, Suspense, useCallback, useMemo, type JSX } from 'react';
import type { FileRichDocumentSlot } from '@canopy/ui-app';
import { LoadingRegion } from '@canopy/ui-shared/components';
import type { OfficePreviewCopy } from '@canopy/ui-rich/office';
import { createDesktopOfficeWorker } from '@/lib/file-viewer/desktop-office-worker';
import { createDesktopBinaryPreviewWorker } from '@/lib/file-viewer/desktop-binary-preview-worker';
import { resolveDesktopPdfPreviewAssets } from '@/lib/pdf-preview-assets';
import { isRemoteWindow } from '@/client/relay-call';
import { pt } from '@/lib/platform-text';
import { uiText } from '@/lib/ui-text';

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
const LazySqlitePreview = lazy(() =>
  import('@canopy/ui-rich/binary').then((module) => ({
    default: module.SqlitePreview,
  })),
);
const LazyArchivePreview = lazy(() =>
  import('@canopy/ui-rich/binary').then((module) => ({
    default: module.ArchivePreview,
  })),
);

const DESKTOP_DOCUMENT_KINDS = [
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'video',
  'sqlite',
  'archive',
] as const;

export function desktopDocumentKinds(): ReadonlyArray<
  (typeof DESKTOP_DOCUMENT_KINDS)[number]
> {
  return isRemoteWindow()
    ? DESKTOP_DOCUMENT_KINDS.filter(
        (kind) => kind !== 'sqlite' && kind !== 'archive',
      )
    : DESKTOP_DOCUMENT_KINDS;
}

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
      onDefect,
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
        ) : renderKind === 'archive' ? (
          <LazyArchivePreview
            bytes={bytes}
            fileName={displayName}
            createWorker={createDesktopBinaryPreviewWorker}
            onRenderFailure={onRenderFailure}
            onDefect={onDefect}
          />
        ) : renderKind === 'sqlite' ? (
          <LazySqlitePreview
            bytes={bytes}
            createWorker={createDesktopBinaryPreviewWorker}
            onRenderFailure={onRenderFailure}
            onDefect={onDefect}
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
