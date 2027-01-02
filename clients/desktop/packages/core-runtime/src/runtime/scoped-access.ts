import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

import {
  canopyPermissionDeniedError,
  type CanopyOperationError,
} from './errors';
import type { CanopyHandlerContext } from './types';

export type CanopyScopedItem =
  | { readonly kind: 'item'; readonly item: unknown }
  | { readonly kind: 'skip' };

export interface CanopyScopedPermit {
  readonly family: string;
  readonly result?: (result: unknown) => unknown;
  readonly item?: (item: unknown) => CanopyScopedItem | undefined;
  readonly committed?: (value: unknown) => void;
  readonly accepts?: (stored: unknown) => boolean;
}

export interface CanopyScopedPolicy {
  readonly caller: CanopyCallerDescriptor;
  readonly operations: ReadonlySet<string>;
  readonly families: ReadonlySet<string>;
  readonly signal: AbortSignal;
  admit(operation: string, params: unknown): CanopyScopedPermit | undefined;
}

export interface CanopyScopedCall {
  readonly family: string;
  readonly families: ReadonlySet<string>;
  readonly live: boolean;
  assertLive(): void;
  onRevoked(stop: () => void): () => void;
  committed(value: unknown): void;
  accepts(stored: unknown): boolean;
}

export interface CanopyScopedAdmission {
  readonly call: CanopyScopedCall;
  readonly signal: AbortSignal;
  result(result: unknown): unknown;
  item(item: unknown): CanopyScopedItem;
}

export interface CanopyScopedAccess {
  readonly caller: CanopyCallerDescriptor;
  readonly operations: ReadonlySet<string>;
  readonly signal: AbortSignal;
  refusal(): CanopyOperationError | null;
  assertReachable(operation: string): void;
  admit(operation: string, params: unknown): CanopyScopedAdmission;
}

export function canopyScopedRefusal(): CanopyOperationError {
  return canopyPermissionDeniedError();
}

const minted = new WeakSet<object>();
const calls = new WeakSet<object>();
const marks = new WeakMap<CanopyHandlerContext, CanopyScopedCall>();

const SCOPED_ACCESS = Symbol('canopy.scopedAccess');

export const CANOPY_SCOPED_PRINCIPAL_PREFIX = 'scoped-caller:';

export function mintCanopyScopedAccess(
  policy: CanopyScopedPolicy,
): CanopyScopedAccess {
  const { signal } = policy;
  if (!policy.caller.principalId.startsWith(CANOPY_SCOPED_PRINCIPAL_PREFIX))
    throw new Error('A scoped access needs a scoped principal.');
  const caller: CanopyCallerDescriptor = Object.freeze({
    ...policy.caller,
    grants: [...policy.caller.grants],
  });
  const operations: ReadonlySet<string> = new Set(policy.operations);
  const families: ReadonlySet<string> = new Set(policy.families);
  const stops = new Set<{ readonly stop: () => void }>();
  signal.addEventListener(
    'abort',
    () => {
      const running = [...stops];
      stops.clear();
      for (const { stop } of running)
        try {
          stop();
        } catch {}
    },
    { once: true },
  );
  const refusal = (): CanopyOperationError | null =>
    signal.aborted ? canopyScopedRefusal() : null;
  const assertLive = (): void => {
    const refused = refusal();
    if (refused) throw refused;
  };
  const assertReachable = (operation: string): void => {
    assertLive();
    if (!operations.has(operation)) throw canopyScopedRefusal();
  };
  const access: CanopyScopedAccess = Object.freeze({
    caller,
    operations,
    signal,
    refusal,
    assertReachable,
    admit: (operation: string, params: unknown): CanopyScopedAdmission => {
      assertReachable(operation);
      let permit: CanopyScopedPermit | undefined;
      try {
        permit = policy.admit(operation, params);
      } catch {
        throw canopyScopedRefusal();
      }
      if (!permit || !families.has(permit.family)) throw canopyScopedRefusal();
      const admitted = permit;
      const call: CanopyScopedCall = Object.freeze({
        family: admitted.family,
        families,
        get live(): boolean {
          return !signal.aborted;
        },
        assertLive,
        onRevoked: (stop: () => void): (() => void) => {
          assertLive();
          const entry = { stop };
          stops.add(entry);
          return (): void => void stops.delete(entry);
        },
        committed: (value: unknown): void => admitted.committed?.(value),
        accepts: (stored: unknown): boolean =>
          admitted.accepts?.(stored) === true,
      });
      calls.add(call);
      return {
        call,
        signal,
        result: (result) => {
          assertLive();
          if (!admitted.result) return result;
          const seen = admitted.result(result);
          if (seen === undefined) throw canopyScopedRefusal();
          return seen;
        },
        item: (item) => {
          assertLive();
          if (!admitted.item) return { kind: 'item', item };
          const seen = admitted.item(item);
          if (!seen) throw canopyScopedRefusal();
          return seen;
        },
      };
    },
  });
  minted.add(access);
  return access;
}

export function withCanopyScopedAccess<T extends object>(
  callOptions: T,
  access: CanopyScopedAccess,
): T {
  const scoped: T = { ...callOptions };
  Reflect.set(scoped, SCOPED_ACCESS, access);
  return scoped;
}

export function readCanopyScopedAccess(
  callOptions: unknown,
): CanopyScopedAccess | undefined {
  if (
    typeof callOptions !== 'object' ||
    callOptions === null ||
    !(SCOPED_ACCESS in callOptions)
  )
    return undefined;
  const access: unknown = Reflect.get(callOptions, SCOPED_ACCESS);
  if (typeof access !== 'object' || access === null || !minted.has(access))
    throw canopyScopedRefusal();
  return access as CanopyScopedAccess;
}

export function markCanopyScopedCall(
  context: CanopyHandlerContext,
  call: CanopyScopedCall,
): void {
  if (!calls.has(call)) throw canopyScopedRefusal();
  marks.set(context, call);
}

export function canopyScopedCall(
  context: CanopyHandlerContext,
  family: string,
): CanopyScopedCall | undefined {
  const call = marks.get(context);
  return call?.family === family ? call : undefined;
}

export function requireCanopyScopedCall(
  context: CanopyHandlerContext,
  family: string,
): CanopyScopedCall | undefined {
  const call = canopyScopedCall(context, family);
  if (
    !call &&
    context.caller.principalId.startsWith(CANOPY_SCOPED_PRINCIPAL_PREFIX)
  )
    throw canopyScopedRefusal();
  return call;
}
