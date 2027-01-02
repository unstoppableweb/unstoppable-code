/// <reference types="vite/client" />

import officeWorkerUrl from './office-parse.worker?worker&url';

const wrapperUrlByModule = new Map<string, string>();

function blobWrapperUrl(moduleUrl: string): string {
  const cached = wrapperUrlByModule.get(moduleUrl);
  if (cached !== undefined) return cached;
  const wrapper = URL.createObjectURL(
    new Blob([`import ${JSON.stringify(moduleUrl)};`], {
      type: 'text/javascript',
    }),
  );
  wrapperUrlByModule.set(moduleUrl, wrapper);
  return wrapper;
}

export function createModuleWorker(url: string): Worker {
  const moduleUrl = new URL(url, document.baseURI).href;
  const workerUrl =
    new URL(moduleUrl).protocol === 'file:'
      ? blobWrapperUrl(moduleUrl)
      : moduleUrl;
  return new Worker(workerUrl, { type: 'module' });
}

export function createDesktopOfficeWorker(): Worker {
  return createModuleWorker(officeWorkerUrl);
}
