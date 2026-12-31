const DOWNLOAD_URL_LIFETIME_MS = 30_000;

export function downloadBlob(
  blob: Blob,
  filename: string,
  ownerDocument: Document = globalThis.document,
): void {
  const view = ownerDocument.defaultView ?? window;
  const url = view.URL.createObjectURL(blob);
  const anchor = ownerDocument.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.click();
  view.setTimeout(
    (): void => view.URL.revokeObjectURL(url),
    DOWNLOAD_URL_LIFETIME_MS,
  );
}
