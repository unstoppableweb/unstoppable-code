/// <reference types="vite/client" />

import binaryPreviewWorkerUrl from './binary-preview.worker?worker&url';
import { createModuleWorker } from './desktop-office-worker';

export function createDesktopBinaryPreviewWorker(): Worker {
  return createModuleWorker(binaryPreviewWorkerUrl);
}
