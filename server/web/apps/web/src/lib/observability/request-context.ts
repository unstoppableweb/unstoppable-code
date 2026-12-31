import { AsyncLocalStorage } from 'node:async_hooks';

import { loggerFor, type WebLogger } from '@/lib/logger';

export interface RequestLogContext {
  log: WebLogger;
  requestId: string;
  metadata?: RequestLogMetadata;
  rejection?: { errorCode: string };
  error?: unknown;
}

export type RequestLogMetadata = Record<
  string,
  string | number | boolean | null | undefined
>;

const storage = new AsyncLocalStorage<RequestLogContext>();

const fallbackLog = loggerFor('request');

export function runWithRequestLog<T>(ctx: RequestLogContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function getRequestLog(): WebLogger {
  return storage.getStore()?.log ?? fallbackLog;
}

export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

export function getRequestLogMetadata():
  | Readonly<RequestLogMetadata>
  | undefined {
  return storage.getStore()?.metadata;
}

export function annotateRequestLog(meta: RequestLogMetadata): void {
  const context = storage.getStore();
  if (!context) return;
  context.metadata ??= {};
  Object.assign(context.metadata, meta);
}

export function markRequestRejected(errorCode: string): void {
  const context = storage.getStore();
  if (!context) return;
  context.rejection = { errorCode };
}

export function annotateRequestError(error: unknown): void {
  const context = storage.getStore();
  if (!context || context.error !== undefined) return;
  context.error = error;
}
