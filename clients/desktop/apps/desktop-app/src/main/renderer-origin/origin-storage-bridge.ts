import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RENDERER_SCHEME_ORIGIN } from '@canopy/desktop-shared/lib/renderer-scheme';
import type {
  OriginStorageBridge,
  OriginStorageChanges,
  OriginStorageSnapshot,
  RendererOrigin,
} from './renderer-origin-migration';
import { RENDERER_STORAGE_BRIDGE_PAGE } from './renderer-scheme-handler';

export interface BridgeContents {
  loadURL(url: string): Promise<void>;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  setWindowOpenHandler(handler: () => { action: 'deny' }): void;
  on(
    event: 'will-navigate',
    listener: (event: { preventDefault: () => void }) => void,
  ): void;
  close(): void;
  isDestroyed(): boolean;
}

export interface OriginStorageBridgeOptions {
  rendererDir: string;
  createContents: () => BridgeContents;
  flushStorage: () => void;
}

const BRIDGE_TIMEOUT_MS = 15_000;

export const READ_ORIGIN_STORAGE_SCRIPT = `(async () => {
  const entries = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key === null) continue;
    const value = localStorage.getItem(key);
    if (value !== null) entries.push([key, value]);
  }
  let indexedDbNames = [];
  try {
    const databases = await indexedDB.databases();
    indexedDbNames = databases
      .map((database) => database.name)
      .filter((name) => typeof name === 'string');
  } catch {
    indexedDbNames = [];
  }
  return JSON.stringify({ localStorage: entries, indexedDbNames });
})()`;

export function buildReplaceOriginStorageScript(
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  const payload = JSON.stringify(JSON.stringify(entries));
  return `(() => {
  const entries = JSON.parse(${payload});
  localStorage.clear();
  for (const [key, value] of entries) localStorage.setItem(key, value);
  return localStorage.length;
})()`;
}

export function buildUpdateOriginStorageScript(
  changes: OriginStorageChanges,
): string {
  const payload = JSON.stringify(JSON.stringify(changes));
  return `(() => {
  const changes = JSON.parse(${payload});
  const changed = [];
  const write = (key, value) => {
    changed.push([key, localStorage.getItem(key)]);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  };
  try {
    for (const key of changes.remove) write(key, null);
    for (const [key, value] of changes.set) write(key, value);
  } catch (error) {
    for (const [key, value] of changed.reverse()) {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    }
    throw error;
  }
  return localStorage.length;
})()`;
}

function isStringPair(value: unknown): value is [string, string] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'string'
  );
}

export function parseOriginStorageSnapshot(
  raw: unknown,
): OriginStorageSnapshot {
  if (typeof raw !== 'string') {
    throw new Error('The storage bridge returned no snapshot.');
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('The storage bridge returned an invalid snapshot.');
  }
  const localStorage: unknown = Reflect.get(parsed, 'localStorage');
  const indexedDbNames: unknown = Reflect.get(parsed, 'indexedDbNames');
  if (
    !Array.isArray(localStorage) ||
    !localStorage.every(isStringPair) ||
    !Array.isArray(indexedDbNames) ||
    !indexedDbNames.every((name) => typeof name === 'string')
  ) {
    throw new Error('The storage bridge returned an invalid snapshot.');
  }
  return {
    localStorage: localStorage.map(([key, value]) => [key, value]),
    indexedDbNames: indexedDbNames.map(String),
  };
}

export function storageBridgePageUrl(
  origin: RendererOrigin,
  rendererDir: string,
): string {
  return origin === 'file'
    ? pathToFileURL(join(rendererDir, RENDERER_STORAGE_BRIDGE_PAGE)).href
    : `${RENDERER_SCHEME_ORIGIN}/${RENDERER_STORAGE_BRIDGE_PAGE}`;
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`The storage bridge timed out: ${label}.`));
    }, BRIDGE_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function stopped(): Error {
  return new Error('The storage bridge was stopped.');
}

export function createOriginStorageBridge(
  options: OriginStorageBridgeOptions,
): OriginStorageBridge {
  let aborted = false;
  let open: BridgeContents | null = null;

  async function onOriginPage<T>(
    origin: RendererOrigin,
    run: (contents: BridgeContents) => Promise<T>,
  ): Promise<T> {
    if (aborted) throw stopped();
    const contents = options.createContents();
    open = contents;
    try {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', (event) => {
        event.preventDefault();
      });
      await withTimeout(
        contents.loadURL(storageBridgePageUrl(origin, options.rendererDir)),
        `loading the ${origin} page`,
      );
      if (aborted) throw stopped();
      return await withTimeout(run(contents), `${origin} storage`);
    } finally {
      if (open === contents) open = null;
      if (!contents.isDestroyed()) contents.close();
    }
  }

  return {
    read: (origin) =>
      onOriginPage(origin, async (contents) =>
        parseOriginStorageSnapshot(
          await contents.executeJavaScript(READ_ORIGIN_STORAGE_SCRIPT, false),
        ),
      ),
    replace: (origin, entries) =>
      onOriginPage(origin, async (contents) => {
        if (aborted) throw stopped();
        const count = await contents.executeJavaScript(
          buildReplaceOriginStorageScript(entries),
          false,
        );
        if (count !== entries.length) {
          throw new Error('The storage bridge wrote an unexpected key count.');
        }
      }),
    update: (origin, changes) =>
      onOriginPage(origin, async (contents) => {
        if (aborted) throw stopped();
        await contents.executeJavaScript(
          buildUpdateOriginStorageScript(changes),
          false,
        );
      }),
    flush: (): Promise<void> => {
      options.flushStorage();
      return Promise.resolve();
    },
    abort: (): void => {
      aborted = true;
      const contents = open;
      open = null;
      if (contents && !contents.isDestroyed()) contents.close();
    },
  };
}
