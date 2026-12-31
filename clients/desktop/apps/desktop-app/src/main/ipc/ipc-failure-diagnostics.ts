import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { IdentifierValidationError } from '@canopy/core-runtime/node/identifiers';
import {
  W5AuthorityUnreachableError,
  W5RecordOverloadedError,
} from '@canopy/core-runtime/node/w5/file-store';
import { WorkspaceMetadataRefusedError } from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';
import { WorkspaceIndexUnreadableError } from '@canopy/core-runtime/node/w5/workspace-index-repository';
import type { AppError } from '@canopy/protocol/app-errors';
import type { IpcOperationFailure } from '@canopy/desktop-shared/ipc/app-error-rejection';
import {
  ProjectsReloadRequiredError,
  SidebarItemsInvalidError,
} from '../lib/sidebar-save-errors';
import { W5DaemonHandoffError } from '../lib/w5-handoff-store';
import type { AppDiagnosticRecord } from '../observability/service';
import {
  allowlistedErrorCode,
  isStandardErrorName,
} from '../observability/telemetry-error-details';
import { ipcErrorChain } from './error-chain';

type NamedClass = {
  readonly name: string;
  readonly matches: (value: unknown) => boolean;
};

const byName =
  (name: string) =>
  (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null) return false;
    if (Reflect.get(value, 'name') === name) return true;
    const prototype: unknown = Reflect.getPrototypeOf(value);
    const constructor: unknown =
      typeof prototype === 'object' && prototype !== null
        ? Reflect.get(prototype, 'constructor')
        : undefined;
    return (
      typeof constructor === 'function' &&
      Reflect.get(constructor, 'name') === name
    );
  };

const byClass =
  (type: abstract new (...args: never[]) => unknown) =>
  (value: unknown): boolean =>
    value instanceof type;

const SPECIFIC_CLASSES: readonly NamedClass[] = [
  { name: 'W5DaemonHandoffError', matches: byClass(W5DaemonHandoffError) },
  {
    name: 'W5AuthorityUnreachableError',
    matches: byClass(W5AuthorityUnreachableError),
  },
  {
    name: 'W5RecordOverloadedError',
    matches: byClass(W5RecordOverloadedError),
  },
  {
    name: 'ProjectsReloadRequiredError',
    matches: byClass(ProjectsReloadRequiredError),
  },
  {
    name: 'SidebarItemsInvalidError',
    matches: byClass(SidebarItemsInvalidError),
  },
  {
    name: 'SidebarSaveRefusedError',
    matches: byName('SidebarSaveRefusedError'),
  },
  {
    name: 'WorkspaceMetadataRefusedError',
    matches: byClass(WorkspaceMetadataRefusedError),
  },
  {
    name: 'WorktreeUpdateRefusedError',
    matches: byName('WorktreeUpdateRefusedError'),
  },
  {
    name: 'WorkspaceIndexUnreadableError',
    matches: byClass(WorkspaceIndexUnreadableError),
  },
  {
    name: 'IdentifierValidationError',
    matches: byClass(IdentifierValidationError),
  },
];

const WRAPPER_CLASSES: readonly NamedClass[] = [
  { name: 'CanopyOperationError', matches: byClass(CanopyOperationError) },
  { name: 'CanopyClientError', matches: byClass(CanopyClientError) },
];

const TOKEN = /^[a-z][a-z0-9_-]{0,63}$/;

const DEDUPE_WINDOW_MS = 60_000;
const DEDUPE_MAX_KEYS = 200;

interface DedupeEntry {
  readonly openedAt: number;
  suppressed: number;
}

const windows = new Map<string, DedupeEntry>();
const carried = new Map<string, number>();

function read(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function matchIn(
  chain: readonly unknown[],
  classes: readonly NamedClass[],
): { readonly name: string; readonly value: unknown } | undefined {
  for (const named of classes) {
    for (const value of chain) {
      try {
        if (named.matches(value)) return { name: named.name, value };
      } catch {}
    }
  }
  return undefined;
}

function nameOf(thrown: unknown): {
  readonly errorName: string;
  readonly value?: unknown;
} {
  const chain = ipcErrorChain(thrown);
  const matched =
    matchIn(chain, SPECIFIC_CLASSES) ?? matchIn(chain, WRAPPER_CLASSES);
  if (matched) return { errorName: matched.name, value: matched.value };
  for (const value of chain) {
    const name = read(value, 'name');
    if (isStandardErrorName(name)) return { errorName: name };
  }
  return { errorName: 'Error' };
}

const token = (value: unknown): string | undefined =>
  typeof value === 'string' && TOKEN.test(value) ? value : undefined;

function expire(now: number): void {
  for (const [key, entry] of windows) {
    if (now - entry.openedAt < DEDUPE_WINDOW_MS) continue;
    windows.delete(key);
    if (entry.suppressed > 0) carried.set(key, entry.suppressed);
  }
}

function reserve(key: string, now: number): void {
  while (windows.size >= DEDUPE_MAX_KEYS) {
    const oldest = windows.entries().next();
    if (oldest.done) break;
    const [oldestKey, entry] = oldest.value;
    windows.delete(oldestKey);
    if (entry.suppressed > 0) carried.set(oldestKey, entry.suppressed);
  }
  while (carried.size >= DEDUPE_MAX_KEYS) {
    const oldest = carried.keys().next();
    if (oldest.done) break;
    carried.delete(oldest.value);
  }
  windows.set(key, { openedAt: now, suppressed: 0 });
}

export interface IpcRequestFailure {
  readonly error: AppError;
  readonly thrown: unknown;
  readonly operationFailure?: IpcOperationFailure;
}

export function recordIpcRequestFailure(
  failure: IpcRequestFailure,
  now: () => number = Date.now,
): void {
  let reservedKey: string | undefined;
  try {
    const { error, thrown, operationFailure } = failure;
    if (error.kind === 'input') return;
    const ipcSource =
      typeof error.source === 'string' && error.source.startsWith('ipc:')
        ? error.source
        : undefined;
    const { errorName, value } = nameOf(thrown);
    const reason =
      value === undefined ? undefined : token(read(value, 'reason'));
    const handoffStage =
      value instanceof W5DaemonHandoffError ? token(value.stage) : undefined;
    const key = [ipcSource ?? 'ipc', error.code, errorName, reason ?? ''].join(
      '|',
    );
    const at = now();
    expire(at);
    const open = windows.get(key);
    if (open) {
      open.suppressed += 1;
      return;
    }
    reserve(key, at);
    reservedKey = key;
    const suppressedCount = carried.get(key);
    const errorCode = allowlistedErrorCode(error.detail.errno);
    const record: AppDiagnosticRecord = {
      version: 1,
      timestamp: new Date(at).toISOString(),
      kind: 'ipc_request_failed',
      referenceId: error.referenceId,
      ...(ipcSource === undefined ? {} : { ipcSource }),
      appErrorCode: error.code,
      errorName,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(reason === undefined ? {} : { reason }),
      ...(handoffStage === undefined ? {} : { handoffStage }),
      ...(operationFailure === undefined
        ? {}
        : {
            operationStatus: operationFailure.status,
            ...(operationFailure.code === undefined
              ? {}
              : { operationCode: operationFailure.code }),
          }),
      ...(suppressedCount === undefined ? {} : { suppressedCount }),
    };
    const reservation = windows.get(key);
    const release = (): void => {
      if (windows.get(key) === reservation) windows.delete(key);
    };
    void import('../observability')
      .then(({ peekObservabilityService }) => {
        const service = peekObservabilityService();
        if (!service) return release();
        service.recordAppDiagnostic(record);
        carried.delete(key);
      })
      .catch(release);
  } catch {
    if (reservedKey !== undefined) windows.delete(reservedKey);
  }
}
