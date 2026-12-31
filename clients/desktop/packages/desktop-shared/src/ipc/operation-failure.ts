import {
  CanopyErrorKindSchema,
  CanopyErrorPayloadSchema,
  CanopyOperationCodeSchema,
  CanopyRetryDirectiveSchema,
  readCanopyErrorDiagnostic,
  type CanopyErrorDiagnostic,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import {
  safeErrorProperty,
  type IpcOperationFailure,
} from './app-error-rejection';

export const IpcOperationFailureSchema: z.ZodType<IpcOperationFailure> =
  z.strictObject({
    status: CanopyErrorKindSchema,
    code: CanopyOperationCodeSchema.optional(),
    retry: CanopyRetryDirectiveSchema,
    effects: z.enum(['none', 'unknown']).optional(),
  });

const operationPayloadMarker = Symbol.for('canopy.ipcOperationPayload');

export function markIpcOperationPayload<ErrorValue>(
  error: ErrorValue,
  payload: CanopyErrorPayload,
): ErrorValue {
  try {
    if (typeof error === 'object' && error !== null)
      Object.defineProperty(error, operationPayloadMarker, {
        value: payload,
        enumerable: false,
        configurable: true,
      });
  } catch {}
  return error;
}

function toOperationFailure(payload: CanopyErrorPayload): IpcOperationFailure {
  const claim =
    typeof payload.details === 'object' &&
    payload.details !== null &&
    !Array.isArray(payload.details)
      ? payload.details.effects
      : undefined;
  return {
    status: payload.kind,
    ...(payload.code === undefined ? {} : { code: payload.code }),
    retry: payload.retry,
    ...(claim === undefined
      ? {}
      : { effects: claim === 'none' ? 'none' : 'unknown' }),
  };
}

function readOperationPayload(thrown: unknown): CanopyErrorPayload | undefined {
  const visited = new Set<unknown>();
  let current = thrown;
  for (let depth = 0; depth <= 4 && !visited.has(current); depth++) {
    visited.add(current);
    for (const key of [operationPayloadMarker, 'payload']) {
      const parsed = CanopyErrorPayloadSchema.safeParse(
        safeErrorProperty(current, key),
      );
      if (parsed.success) return parsed.data;
    }
    current = safeErrorProperty(current, 'cause');
    if (current === undefined) break;
  }
  return undefined;
}

export function readIpcOperationFailure(
  thrown: unknown,
): IpcOperationFailure | undefined {
  const payload = readOperationPayload(thrown);
  return payload && toOperationFailure(payload);
}

export function readIpcOperationDiagnostic(
  thrown: unknown,
): CanopyErrorDiagnostic | undefined {
  return readCanopyErrorDiagnostic(readOperationPayload(thrown)?.details);
}
