import { Buffer } from 'node:buffer';
import { types } from 'node:util';
import { SqliteStoreError } from './errors';
import { hasNonRecordInternalState } from './record-value';

const refusedPromises = new WeakSet<Promise<unknown>>();

export function isRefusedPromise(promise: Promise<unknown>): boolean {
  return refusedPromises.has(promise);
}

export function recordRefusedPromise(value: unknown): boolean {
  if (!types.isPromise(value)) return false;
  refusedPromises.add(value);
  return true;
}

type ResultStep = 'migration_result' | 'receipt_result' | 'result_clone';

function refuse(step: ResultStep | 'thenable'): never {
  throw new SqliteStoreError('INVALID_REQUEST', undefined, { step });
}

export function requireSynchronousResult(
  value: unknown,
  step: ResultStep,
): void {
  if (types.isPromise(value)) refuse('thenable');
  if (
    (typeof value !== 'object' && typeof value !== 'function') ||
    value === null
  )
    return;
  for (
    let owner: object | null = value;
    owner !== null;
    owner = Reflect.getPrototypeOf(owner)
  ) {
    if (types.isProxy(owner) || types.isModuleNamespaceObject(owner))
      refuse(step);
    const then = Reflect.getOwnPropertyDescriptor(owner, 'then');
    if (then !== undefined) {
      if (
        !Object.prototype.hasOwnProperty.call(then, 'value') ||
        typeof then.value === 'function'
      )
        refuse('thenable');
      return;
    }
  }
}

const MAX_RESULT_DEPTH = 64;

export function copyTransportResult(value: unknown): unknown {
  const seen = new WeakMap<object, object>();
  const copy = (input: unknown, depth: number): unknown => {
    if (depth > MAX_RESULT_DEPTH) refuse('result_clone');
    if (input === null) return null;
    switch (typeof input) {
      case 'undefined':
      case 'boolean':
      case 'string':
      case 'number':
      case 'bigint':
        return input;
      case 'object':
        break;
      default:
        return refuse('result_clone');
    }
    if (
      types.isProxy(input) ||
      types.isNativeError(input) ||
      types.isModuleNamespaceObject(input) ||
      recordRefusedPromise(input)
    )
      refuse('result_clone');
    const previous = seen.get(input);
    if (previous !== undefined) return previous;
    const prototype: unknown = Reflect.getPrototypeOf(input);
    if (types.isUint8Array(input)) {
      if (prototype !== Uint8Array.prototype && prototype !== Buffer.prototype)
        refuse('result_clone');
      const bytes = new Uint8Array(input);
      seen.set(input, bytes);
      return bytes;
    }
    if (types.isArrayBuffer(input)) {
      if (
        prototype !== ArrayBuffer.prototype ||
        Reflect.ownKeys(input).length !== 0
      )
        refuse('result_clone');
      const buffer = new Uint8Array(new Uint8Array(input)).buffer;
      seen.set(input, buffer);
      return buffer;
    }
    if (types.isDate(input)) {
      if (prototype !== Date.prototype || Reflect.ownKeys(input).length !== 0)
        refuse('result_clone');
      const date = new Date(Date.prototype.getTime.call(input));
      seen.set(input, date);
      return date;
    }
    if (types.isMap(input)) {
      if (prototype !== Map.prototype || Reflect.ownKeys(input).length !== 0)
        refuse('result_clone');
      const map = new Map<unknown, unknown>();
      seen.set(input, map);
      Map.prototype.forEach.call(input, (item: unknown, key: unknown) => {
        map.set(copy(key, depth + 1), copy(item, depth + 1));
      });
      return map;
    }
    if (types.isSet(input)) {
      if (prototype !== Set.prototype || Reflect.ownKeys(input).length !== 0)
        refuse('result_clone');
      const set = new Set<unknown>();
      seen.set(input, set);
      Set.prototype.forEach.call(input, (item: unknown) => {
        set.add(copy(item, depth + 1));
      });
      return set;
    }
    let output: object;
    if (Array.isArray(input) && prototype === Array.prototype) {
      const length: unknown = Reflect.getOwnPropertyDescriptor(
        input,
        'length',
      )?.value;
      if (typeof length !== 'number') refuse('result_clone');
      output = new Array<unknown>(length);
    } else if (prototype === null || prototype === Object.prototype) {
      if (Array.isArray(input) || hasNonRecordInternalState(input))
        refuse('result_clone');
      output = {};
    } else {
      return refuse('result_clone');
    }
    seen.set(input, output);
    for (const key of Reflect.ownKeys(input)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(input, key);
      if (
        descriptor === undefined ||
        !Object.prototype.hasOwnProperty.call(descriptor, 'value')
      )
        refuse('result_clone');
      if (typeof key !== 'string' || !descriptor.enumerable) continue;
      Object.defineProperty(output, key, {
        value: copy(descriptor.value, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return output;
  };
  try {
    return copy(value, 0);
  } catch {
    return refuse('result_clone');
  }
}
