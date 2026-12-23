import { z } from 'zod';

import {
  AppErrorClassSchema,
  AppErrorErrnoSchema,
} from '../app-errors/primitives';
import { appErrorNativeFrames } from '../app-errors/native-frames';
import { utf8ByteLength } from './core/ledger/text';
import { CanopyOperationCodeSchema } from './names';

export const CANOPY_ERROR_KINDS = [
  'invalid_argument',
  'unauthenticated',
  'permission_denied',
  'not_found',
  'already_exists',
  'conflict',
  'failed_precondition',
  'capability_unavailable',
  'cancelled',
  'deadline_exceeded',
  'unavailable',
  'resource_exhausted',
  'internal',
] as const;

export const CanopyErrorKindSchema = z.enum(CANOPY_ERROR_KINDS);
export type CanopyErrorKind = z.output<typeof CanopyErrorKindSchema>;

const RETRY_DELAY_SCHEMA = z.number().int().nonnegative().max(86_400_000);

export const CanopyRetryDirectiveSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('never') }),
  z.strictObject({
    kind: z.literal('same_request'),
    delayMs: RETRY_DELAY_SCHEMA.optional(),
  }),
  z.strictObject({
    kind: z.literal('same_idempotency_key'),
    delayMs: RETRY_DELAY_SCHEMA.optional(),
  }),
  z.strictObject({
    kind: z.literal('after_refresh'),
    resource: z.string().min(1).max(512),
    delayMs: RETRY_DELAY_SCHEMA.optional(),
  }),
]);

export const CanopyQueryRetryDirectiveSchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[1],
  CanopyRetryDirectiveSchema.options[3],
]);

// Keyed operations replay only with their idempotency key.
export const CanopyKeyedRetryDirectiveSchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[2],
  CanopyRetryDirectiveSchema.options[3],
]);

export type CanopyRetryDirective = z.output<typeof CanopyRetryDirectiveSchema>;

export type CanopyJsonValue =
  | null
  | boolean
  | number
  | string
  | CanopyJsonValue[]
  | { [key: string]: CanopyJsonValue };

const MAX_DETAILS_DEPTH = 16;
const MAX_DETAILS_COLLECTION_SIZE = 1_000;
const MAX_DETAILS_SERIALIZED_LENGTH = 32_768;

interface JsonValueLimits {
  readonly depth: number;
  readonly collectionSize: number;
}

const DETAILS_LIMITS: JsonValueLimits = {
  depth: MAX_DETAILS_DEPTH,
  collectionSize: MAX_DETAILS_COLLECTION_SIZE,
};

function isJsonValue(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
  limits: JsonValueLimits = DETAILS_LIMITS,
): value is CanopyJsonValue {
  if (value === null) return true;
  if (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return true;
  }
  if (typeof value !== 'object' || depth >= limits.depth) return false;
  if (ancestors.has(value)) return false;

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return (
        value.length <= limits.collectionSize &&
        value.every((entry) => isJsonValue(entry, depth + 1, ancestors, limits))
      );
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;

    const keys = Object.getOwnPropertyNames(value);
    const symbolKeys = Object.getOwnPropertySymbols(value);
    if (keys.length > limits.collectionSize || symbolKeys.length !== 0) {
      return false;
    }

    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        descriptor === undefined ||
        !descriptor.enumerable ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined ||
        !isJsonValue(descriptor.value, depth + 1, ancestors, limits)
      ) {
        return false;
      }
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

export function isBoundedCanopyJsonValue(
  value: unknown,
): value is CanopyJsonValue {
  if (!isJsonValue(value, 0, new Set())) return false;
  try {
    return JSON.stringify(value).length <= MAX_DETAILS_SERIALIZED_LENGTH;
  } catch {
    return false;
  }
}

/**
 * Marks the schemas the protocol catalog renders as a JSON value, so its
 * generators map {@link canopyJsonValueSchemaWithin} schemas as they map
 * {@link CanopyJsonValueSchema}.
 */
export const CANOPY_JSON_VALUE_SCHEMA_MARKER = Symbol.for('canopy.jsonValue');

function markJsonValueSchema<T extends object>(schema: T): T {
  Object.defineProperty(schema, CANOPY_JSON_VALUE_SCHEMA_MARKER, {
    value: true,
  });
  return schema;
}

export const CanopyJsonValueSchema = markJsonValueSchema(
  z.custom<CanopyJsonValue>(
    isBoundedCanopyJsonValue,
    'Expected bounded JSON-safe data',
  ),
);

/** Nesting a byte-bounded JSON value may reach (CAN-5095). */
const BYTE_BOUNDED_LIMITS: JsonValueLimits = {
  depth: 64,
  collectionSize: Number.POSITIVE_INFINITY,
};

/**
 * JSON-safe data of at most `maxBytes` as UTF-8 JSON, for payloads larger
 * than {@link CanopyJsonValueSchema} admits, such as tool calls (CAN-5095).
 */
export function canopyJsonValueSchemaWithin(
  maxBytes: number,
): z.ZodCustom<CanopyJsonValue> {
  return markJsonValueSchema(
    z.custom<CanopyJsonValue>((value) => {
      if (!isJsonValue(value, 0, new Set(), BYTE_BOUNDED_LIMITS)) return false;
      try {
        const serialized = JSON.stringify(value);
        // UTF-8 never takes fewer bytes than UTF-16 code units.
        return (
          serialized.length <= maxBytes &&
          utf8ByteLength(serialized) <= maxBytes
        );
      } catch {
        return false;
      }
    }, 'Expected bounded JSON-safe data'),
  );
}

/**
 * JSON-safe data nested at most `depth` deep, of any size: the caller bounds
 * the bytes of the whole payload it carries in one pass (CAN-9909 Codex
 * reconstruction seeds), so no item is serialized twice.
 */
export function canopyJsonValueSchemaNestedWithin(
  depth: number,
): z.ZodCustom<CanopyJsonValue> {
  const limits: JsonValueLimits = {
    depth,
    collectionSize: Number.POSITIVE_INFINITY,
  };
  return markJsonValueSchema(
    z.custom<CanopyJsonValue>(
      (value) => isJsonValue(value, 0, new Set(), limits),
      'Expected JSON-safe data',
    ),
  );
}

/**
 * A JSON-safe object of at most `maxBytes`, typed as `T`: a shape another
 * protocol module defines and its reader checks (CAN-9910 Bot sharing's
 * documents and cloud rows). The catalog shows it as JSON.
 */
export function canopyJsonObjectSchemaWithin<T extends object>(
  maxBytes: number,
): z.ZodCustom<T, T> {
  const json = canopyJsonValueSchemaWithin(maxBytes);
  return markJsonValueSchema(
    z.custom<T>(
      (value) =>
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        json.safeParse(value).success,
      'Expected a bounded JSON object',
    ),
  );
}

/**
 * The reference a daemon gives a failure it reports (CAN-8606): `ERR-` and
 * eight Crockford base32 characters, as app errors use. Never a request id,
 * idempotency key or receipt.
 */
export const CanopyErrorReferenceIdSchema = z
  .string()
  .regex(/^ERR-[0-9A-HJKMNP-TV-Z]{8}$/);

/**
 * The `core.runtime.initialize` client capability that asks for failure
 * references. A client that does not announce it gets refusals without
 * `referenceId`, which its strict payload schema would refuse.
 */
export const CORE_ERROR_REFERENCE_CAPABILITY = 'core.error.reference';

export const CanopyErrorPayloadSchema = z.strictObject({
  kind: CanopyErrorKindSchema,
  message: z.string().min(1).max(4_096),
  code: CanopyOperationCodeSchema.optional(),
  details: CanopyJsonValueSchema.optional(),
  referenceId: CanopyErrorReferenceIdSchema.optional(),
  retry: CanopyRetryDirectiveSchema,
});

export type CanopyErrorPayload = z.output<typeof CanopyErrorPayloadSchema>;

/**
 * The runtime refused the call before admitting it (closed or draining, or
 * the connection holds no live lease the operation needs): nothing ran.
 * Sent only for operations whose error schema declares it; every other
 * operation keeps the code-free refusal its schema expects.
 */
export const CANOPY_NOT_ADMITTED_CODE = 'core.runtime.notAdmitted';

/** A dispatched keyed write may still commit. Only sent where declared. */
export const CANOPY_OUTCOME_UNKNOWN_CODE = 'core.runtime.outcomeUnknown';

/** The message of a control plane's connection-overload refusal. */
export const CANOPY_OVERLOAD_MESSAGE =
  'Too many requests in flight on this connection.';

/**
 * Keyed writes whose clients pin `resource_exhausted` + `same_request` for the
 * overload refusal sent before admission (they predate keyed overload
 * retries): the vault writes, whose schemas declare it, and the desktop's
 * Cowork create, whose client definition accepts that exact payload and
 * reads it as "nothing was admitted" (CAN-9912). No other keyed operation may
 * be told to resend without its key.
 */
export const CANOPY_LEGACY_SAME_REQUEST_OVERLOAD_OPERATIONS: ReadonlySet<string> =
  new Set([
    'core.vault.entry.put',
    'core.vault.entry.delete',
    'core.workspace.create',
  ]);

const UNDECLARED_CODE_PROBE = 'core.runtime.undeclaredCodeProbe';
const CODE_PROBE_MESSAGES = [
  'probe',
  'The outcome is unknown.',
  'The runtime is unavailable.',
  CANOPY_OVERLOAD_MESSAGE,
] as const;

function unwrapCodeSchema(schema: z.ZodType): {
  readonly schema: z.ZodType;
  readonly hasWrapperChecks: boolean;
} {
  let current: z.ZodType = schema;
  let hasWrapperChecks = false;
  for (;;) {
    if (
      current instanceof z.ZodOptional ||
      current instanceof z.ZodNullable ||
      current instanceof z.ZodDefault ||
      current instanceof z.ZodReadonly
    ) {
      const inner: unknown = current.unwrap();
      if (inner instanceof z.ZodType) {
        hasWrapperChecks ||= Boolean(current.def.checks?.length);
        current = inner;
        continue;
      }
    }
    return { schema: current, hasWrapperChecks };
  }
}

function codeSchemaAccepts(schema: z.ZodType, code: string): boolean {
  if (!schema.def.checks?.length) {
    if (schema instanceof z.ZodLiteral) return schema.values.has(code);
    // Numeric enum options can contain reverse entries that parsing rejects.
    if (
      schema instanceof z.ZodEnum &&
      schema.options.every((option) => typeof option === 'string')
    )
      return schema.options.includes(code);
  }
  return schema.safeParse(code).success;
}

const errorCodeDeclarations = new WeakMap<z.ZodType, Map<string, boolean>>();

/**
 * Whether an operation's error schema names `code` itself, rather than
 * admitting any operation code as the base payload schema does.
 */
export function canopyErrorSchemaDeclaresCode(
  schema: z.ZodType,
  code: string,
): boolean {
  let byCode = errorCodeDeclarations.get(schema);
  if (!byCode) {
    byCode = new Map();
    errorCodeDeclarations.set(schema, byCode);
  }
  const cached = byCode.get(code);
  if (cached !== undefined) return cached;
  const declared = declaresErrorCode(schema, code);
  if (byCode.size < 16) byCode.set(code, declared);
  return declared;
}

function declaresErrorCode(schema: z.ZodType, code: string): boolean {
  if (
    schema instanceof z.ZodUnion ||
    schema instanceof z.ZodDiscriminatedUnion
  ) {
    const options: readonly unknown[] = schema.options;
    return options.some(
      (option) =>
        option instanceof z.ZodType &&
        canopyErrorSchemaDeclaresCode(option, code),
    );
  }
  if (
    (schema instanceof z.ZodReadonly || schema instanceof z.ZodDefault) &&
    !schema.def.checks?.length
  ) {
    const inner: unknown = schema.unwrap();
    if (inner instanceof z.ZodType)
      return canopyErrorSchemaDeclaresCode(inner, code);
  }
  if (schema instanceof z.ZodObject) {
    const shape: Record<string, unknown> = schema.shape;
    const hasCode = Object.prototype.hasOwnProperty.call(shape, 'code');
    const rawCodeSchema = hasCode ? shape.code : undefined;
    const codeSchema =
      rawCodeSchema instanceof z.ZodType
        ? unwrapCodeSchema(rawCodeSchema)
        : undefined;
    if (
      codeSchema &&
      codeSchemaAccepts(codeSchema.schema, code) &&
      !codeSchemaAccepts(codeSchema.schema, UNDECLARED_CODE_PROBE)
    )
      return true;
    const catchall = schema.def.catchall?._zod.def;
    // A wrapper check can distinguish codes even if its inner schema cannot.
    if (
      !schema.def.checks?.length &&
      !codeSchema?.hasWrapperChecks &&
      (!catchall ||
        ((catchall.type === 'never' || catchall.type === 'unknown') &&
          !catchall.checks?.length)) &&
      (!hasCode || codeSchema !== undefined)
    )
      return false;
  }
  const probe = (candidate: string): boolean =>
    CODE_PROBE_MESSAGES.some(
      (message) =>
        schema.safeParse({
          kind: 'unavailable',
          message,
          code: candidate,
          retry: { kind: 'never' },
        }).success,
    );
  return probe(code) && !probe(UNDECLARED_CODE_PROBE);
}

export const CANOPY_ERROR_DIAGNOSTIC_MAX_FRAMES = 12;
export const CANOPY_ERROR_DIAGNOSTIC_MAX_FRAME_LENGTH = 300;
const CANOPY_ERROR_DIAGNOSTIC_FRAME = /^[ \t]*at [^\r\n]*$/;

/**
 * What an unexpected handler failure keeps of its original error:
 * allowlisted class and system code, and V8 `at` frames. Never the message.
 * Carried as `details.diagnostic` of the fixed-message `internal` error.
 */
export const CanopyErrorDiagnosticSchema = z.strictObject({
  name: AppErrorClassSchema,
  code: AppErrorErrnoSchema.optional(),
  frames: z
    .array(
      z
        .string()
        .max(CANOPY_ERROR_DIAGNOSTIC_MAX_FRAME_LENGTH)
        .regex(CANOPY_ERROR_DIAGNOSTIC_FRAME),
    )
    .max(CANOPY_ERROR_DIAGNOSTIC_MAX_FRAMES),
});

export type CanopyErrorDiagnostic = z.output<
  typeof CanopyErrorDiagnosticSchema
>;

/** The diagnostic of an error payload; an invalid one is ignored whole. */
export function readCanopyErrorDiagnostic(
  details: unknown,
): CanopyErrorDiagnostic | undefined {
  if (typeof details !== 'object' || details === null) return undefined;
  const parsed = CanopyErrorDiagnosticSchema.safeParse(
    Reflect.get(details, 'diagnostic'),
  );
  return parsed.success ? parsed.data : undefined;
}

function readProperty(value: unknown, key: string): unknown {
  try {
    return typeof value === 'object' && value !== null
      ? Reflect.get(value, key)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The allowlisted facts of an unexpected failure: class, system code and V8
 * frames, never its message. Call it before anything reads `error.stack`.
 */
export function canopyErrorDiagnostic(error: unknown): CanopyErrorDiagnostic {
  const name = AppErrorClassSchema.safeParse(readProperty(error, 'name'));
  const code = AppErrorErrnoSchema.safeParse(readProperty(error, 'code'));
  return {
    name: name.success ? name.data : 'Error',
    ...(code.success ? { code: code.data } : {}),
    frames: appErrorNativeFrames(error)
      .filter((line) => CANOPY_ERROR_DIAGNOSTIC_FRAME.test(line))
      .slice(0, CANOPY_ERROR_DIAGNOSTIC_MAX_FRAMES)
      .map((line) => line.slice(0, CANOPY_ERROR_DIAGNOSTIC_MAX_FRAME_LENGTH)),
  };
}
