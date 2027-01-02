import {
  isW5ProjectionOnlyView,
  readW5FallbackFile,
  withoutW5Projection,
} from './w5-fallback-read';
import { AsyncLocalStorage } from 'node:async_hooks';
import { relative, resolve, sep } from 'node:path';
import type {
  W5CaptureFile,
  W5CaptureResult,
  W5FileImage,
} from '@canopy/core-runtime/node/w5/commit-log/worker-contract';
import type { W5FileRead } from './w5-file-store';
import { logMainProcessWarn } from './main-process-logging';
import { recordW5Work } from '@canopy/desktop-shared/node/work-counters';
import { W5_AGGREGATE_KEYS } from './w5-work-counters';

export type W5ReadViewUncapturedReason =
  | 'unsupported-platform'
  | 'confinement-unavailable'
  | 'root-changed'
  | 'capture-limit'
  | 'unsupported-id'
  | 'undecodable-index'
  | 'direct-store'
  | 'mutation-scope'
  | 'handoff-degraded'
  | 'root-unavailable'
  | 'capture-failed'
  | 'daemon-unavailable';

export function failsW5ReadsClosed(
  reason: W5ReadViewUncapturedReason,
): boolean {
  return (
    reason === 'capture-failed' ||
    reason === 'root-unavailable' ||
    reason === 'root-changed'
  );
}

export type W5ReadViewOutcome =
  | {
      readonly status: 'captured';
      readonly capture: W5CaptureResult;
      readonly uncapturedReads: readonly W5CaptureFile[];
    }
  | {
      readonly status: 'uncaptured';
      readonly reason: W5ReadViewUncapturedReason;
      readonly error?: Error;
    };

export class W5ReadViewWriteRefusedError extends Error {
  constructor() {
    super("Projects can't be changed while they're being read.");
    this.name = 'W5ReadViewWriteRefusedError';
  }
}

interface ActiveReadView {
  read?: (path: string) => W5FileRead;
  image?: (path: string) => W5FileImage | undefined;
  closed: boolean;
  deferred: (() => Promise<unknown>)[];
}

const context = new AsyncLocalStorage<ActiveReadView>();

function currentView(): ActiveReadView | undefined {
  const view = context.getStore();
  return view && !view.closed ? view : undefined;
}

export function readFromW5ReadView(
  path: string,
): W5FileRead | Promise<W5FileRead> | undefined {
  return readW5FallbackFile(path) ?? currentView()?.read?.(path);
}

export function isInsideW5ReadView(): boolean {
  return currentView() !== undefined || isW5ProjectionOnlyView();
}

export function assertOutsideW5ReadView(): void {
  if (currentView() || isW5ProjectionOnlyView())
    throw new W5ReadViewWriteRefusedError();
}

export function deferUntilW5ReadViewCloses(
  write: () => Promise<unknown>,
): boolean {
  if (isW5ProjectionOnlyView()) return true;
  const view = currentView();
  view?.deferred.push(write);
  return view !== undefined;
}

function captureFileForPath(
  root: string,
  path: string,
): W5CaptureFile | undefined {
  const parts = relative(resolve(root), resolve(path)).split(sep);
  if (parts.length === 1) {
    if (parts[0] === 'index.json') return { kind: 'index' };
    if (parts[0] === 'index.json.bak') return { kind: 'index-backup' };
    return undefined;
  }
  const [workspaceId, name] = parts;
  if (parts.length !== 2 || !workspaceId || workspaceId === '..')
    return undefined;
  if (name === 'workspace.json') return { kind: 'manifest', workspaceId };
  if (name === 'worktrees.json') return { kind: 'worktrees', workspaceId };
  return undefined;
}

function sameFile(left: W5CaptureFile, right: W5CaptureFile): boolean {
  return (
    left.kind === right.kind &&
    ('workspaceId' in left ? left.workspaceId : null) ===
      ('workspaceId' in right ? right.workspaceId : null)
  );
}

function notCaptured(): W5FileRead {
  return {
    state: 'unreadable',
    error: new Error('This project file was not part of the read.'),
  };
}

const decodedImages = new WeakMap<object, string>();

export function createW5ImageReadCache<T>(): (
  path: string,
  read: () => Promise<T>,
) => Promise<T> {
  const values = new WeakMap<W5FileImage, Promise<T>>();
  return async (path, read) => {
    const image = currentView()?.image?.(path);
    if (!image || !Object.isFrozen(image)) return read();
    let value = values.get(image);
    if (!value) {
      value = read();
      values.set(image, value);
      void value.catch(() => values.delete(image));
    }
    return structuredClone(await value);
  };
}

function decoded(image: { readonly base64: string }): string {
  const known = decodedImages.get(image);
  if (known !== undefined) return known;
  const bytes = Buffer.from(image.base64, 'base64');
  recordW5Work(W5_AGGREGATE_KEYS.viewDecodedBytes, bytes.byteLength);
  const text = bytes.toString('utf8');
  if (Object.isFrozen(image)) decodedImages.set(image, text);
  return text;
}

export function runInW5CapturedView<T>(
  capture: W5CaptureResult,
  root: string,
  work: (view: W5ReadViewOutcome) => Promise<T>,
  options?: { cacheParsedReads?: true },
): Promise<T> {
  const uncapturedReads: W5CaptureFile[] = [];
  const imageForPath = (path: string): W5FileImage | undefined => {
    const file = captureFileForPath(root, path);
    return file
      ? capture.files.find((entry) => sameFile(entry, file))
      : undefined;
  };
  const view: ActiveReadView = {
    closed: false,
    deferred: [],
    ...(options?.cacheParsedReads ? { image: imageForPath } : {}),
    read: (path): W5FileRead => {
      const file = captureFileForPath(root, path);
      const image = imageForPath(path);
      if (!file || !image) {
        if (file && !uncapturedReads.some((entry) => sameFile(entry, file)))
          uncapturedReads.push(file);
        return notCaptured();
      }
      if (image.state === 'present')
        return { state: 'present', raw: decoded(image) };
      return image.state === 'absent'
        ? { state: 'absent' }
        : {
            state: 'unreadable',
            error: new Error(
              `This project file could not be read (${image.reason}).`,
            ),
          };
    },
  };
  return runInView(view, () =>
    work({ status: 'captured', capture, uncapturedReads }),
  );
}

export function runInW5UncapturedView<T>(
  reason: W5ReadViewUncapturedReason,
  work: (view: W5ReadViewOutcome) => Promise<T>,
  error?: Error,
): Promise<T> {
  const view: ActiveReadView = {
    closed: false,
    deferred: [],
    ...(failsW5ReadsClosed(reason)
      ? {
          read: (): W5FileRead =>
            error ? { state: 'unreadable', error } : notCaptured(),
        }
      : {}),
  };
  return runInView(view, () =>
    work({ status: 'uncaptured', reason, ...(error ? { error } : {}) }),
  );
}

async function runInView<T>(
  view: ActiveReadView,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await withoutW5Projection(() => context.run(view, work));
  } finally {
    view.closed = true;
    for (const write of view.deferred)
      if (!deferUntilW5ReadViewCloses(write))
        await write().catch((error: unknown) => {
          logMainProcessWarn('A write deferred past a W5 query failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
  }
}
