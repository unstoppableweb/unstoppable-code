import {
  CANOPY_LEGACY_SAME_REQUEST_OVERLOAD_OPERATIONS,
  CANOPY_NOT_ADMITTED_CODE,
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CANOPY_OVERLOAD_MESSAGE,
  canopyErrorSchemaDeclaresCode,
  safeParseCanopySchema,
  type CanopyInstructionDefinition,
  type CanopyInstructionDefinitionMap,
  type CanopyQueryDefinitionMap,
  type CanopyRetryDirective,
  type CanopyStreamDefinitionMap,
} from '@canopy/protocol/canopy-core';
import { paramsDeclareMeta } from '../runtime/request-metadata';
import type { CanopyRuntimeProfile } from '../runtime/types';

export interface RuntimeOperationOwner {
  name: string;
  plane?: 'core' | 'worker';
  operations: readonly string[];
}

export interface RuntimeOperation {
  name: string;
  kind: 'query' | 'instruction' | 'stream';
  plane: 'core' | 'worker';
  owner: string;
  /** The params schema declares `_meta`, so a framed host keeps it in params. */
  declaresMeta: boolean;
  /**
   * The error schema declares `core.runtime.notAdmitted`, so a refusal
   * before admission carries it.
   */
  declaresNotAdmitted: boolean;
  /** Error schema declares `core.runtime.outcomeUnknown`. */
  declaresOutcomeUnknown?: boolean;
  /** Instruction idempotency mode; absent for queries and streams. */
  idempotency?: CanopyInstructionDefinition['idempotency'];
  /**
   * The schema-valid refusal kind and retry the control plane answers with
   * when a connection is saturated.
   */
  overload?: CanopyOverloadShape;
}

/** The kind and retry of a connection-overload refusal. */
export interface CanopyOverloadShape {
  readonly kind: 'resource_exhausted' | 'unavailable';
  readonly retry: Readonly<CanopyRetryDirective>;
}

const OVERLOAD_SAME_REQUEST: CanopyRetryDirective = Object.freeze({
  kind: 'same_request',
  delayMs: 100,
});
const OVERLOAD_SAME_KEY: CanopyRetryDirective = Object.freeze({
  kind: 'same_idempotency_key',
  delayMs: 100,
});
const OVERLOAD_NEVER: CanopyRetryDirective = Object.freeze({ kind: 'never' });
const OVERLOAD_LEGACY: CanopyOverloadShape = Object.freeze({
  kind: 'resource_exhausted',
  retry: OVERLOAD_SAME_REQUEST,
});
const OVERLOAD_KINDS: readonly CanopyOverloadShape['kind'][] = [
  'resource_exhausted',
  'unavailable',
];

function overloadFor(
  errorSchema: CanopyInstructionDefinition['error'],
  idempotency: CanopyInstructionDefinition['idempotency'] | undefined,
  declaresNotAdmitted: boolean,
): CanopyOverloadShape {
  const accepts = (shape: CanopyOverloadShape): boolean =>
    safeParseCanopySchema(errorSchema, {
      kind: shape.kind,
      message: CANOPY_OVERLOAD_MESSAGE,
      retry: shape.retry,
      ...(declaresNotAdmitted ? { code: CANOPY_NOT_ADMITTED_CODE } : {}),
    }).success;
  const retries: readonly CanopyRetryDirective[] =
    idempotency === 'keyed'
      ? [OVERLOAD_SAME_KEY, OVERLOAD_NEVER]
      : [OVERLOAD_SAME_REQUEST, OVERLOAD_NEVER];
  // A schema that reserves `resource_exhausted` for its own refusal (a
  // hosted cap, say) still declares a plain `unavailable` for refusals
  // before anything ran; the overload is one of those.
  for (const kind of OVERLOAD_KINDS)
    for (const retry of retries) {
      const shape = Object.freeze({ kind, retry });
      if (accepts(shape)) return shape;
    }
  return Object.freeze({
    kind: 'resource_exhausted',
    retry: idempotency === 'keyed' ? OVERLOAD_NEVER : OVERLOAD_SAME_REQUEST,
  });
}

export interface OperationRegistryOptions {
  profile: CanopyRuntimeProfile;
  definitions: {
    queries: CanopyQueryDefinitionMap;
    instructions: CanopyInstructionDefinitionMap;
    streams: CanopyStreamDefinitionMap;
  };
  owners: readonly RuntimeOperationOwner[];
}

/**
 * Validates operation ownership metadata. Handler admission stays with the
 * dispatcher; this holds no handlers.
 */
export function createOperationRegistry(
  options: OperationRegistryOptions,
): readonly RuntimeOperation[] {
  const { profile, definitions, owners } = options;
  const ownerByOperation = new Map<string, string>();
  const ownerPlanes = new Map<string, RuntimeOperationOwner['plane']>();
  const ownerNames = new Set<string>();
  for (const owner of owners) {
    if (ownerNames.has(owner.name))
      throw new Error(`Duplicate operation owner ${owner.name}`);
    ownerNames.add(owner.name);
    ownerPlanes.set(owner.name, owner.plane);
    if (owner.plane && profile !== 'core+worker' && profile !== owner.plane)
      throw new Error(
        `Runtime profile ${profile} cannot host ${owner.plane} module ${owner.name}`,
      );
    for (const operation of owner.operations) {
      const existing = ownerByOperation.get(operation);
      if (existing !== undefined)
        throw new Error(
          `Operation ${operation} is claimed by both ${existing} and ${owner.name}`,
        );
      ownerByOperation.set(operation, owner.name);
    }
  }

  const groups: readonly [
    RuntimeOperation['kind'],
    Readonly<
      Record<
        string,
        {
          plane: RuntimeOperation['plane'];
          params: unknown;
          error: CanopyInstructionDefinition['error'];
          idempotency?: CanopyInstructionDefinition['idempotency'];
        }
      >
    >,
  ][] = [
    ['query', definitions.queries],
    ['instruction', definitions.instructions],
    ['stream', definitions.streams],
  ];
  const operations: RuntimeOperation[] = [];
  const seen = new Set<string>();
  const overloads = new Map<
    CanopyInstructionDefinition['error'],
    Map<string, CanopyOverloadShape>
  >();
  const cachedOverload = (
    name: string,
    error: CanopyInstructionDefinition['error'],
    idempotency: CanopyInstructionDefinition['idempotency'] | undefined,
    declaresNotAdmitted: boolean,
  ): CanopyOverloadShape => {
    // Legacy clients pin a same-request refusal before admission.
    if (
      idempotency === 'keyed' &&
      CANOPY_LEGACY_SAME_REQUEST_OVERLOAD_OPERATIONS.has(name)
    )
      return OVERLOAD_LEGACY;
    let byPolicy = overloads.get(error);
    if (!byPolicy) {
      byPolicy = new Map();
      overloads.set(error, byPolicy);
    }
    const key = `${idempotency}:${declaresNotAdmitted}`;
    const cached = byPolicy.get(key);
    if (cached) return cached;
    const overload = overloadFor(error, idempotency, declaresNotAdmitted);
    byPolicy.set(key, overload);
    return overload;
  };
  for (const [kind, map] of groups) {
    for (const [name, definition] of Object.entries(map)) {
      if (seen.has(name)) throw new Error(`Duplicate operation name ${name}`);
      seen.add(name);
      if (profile !== 'core+worker' && profile !== definition.plane)
        throw new Error(
          `Runtime profile ${profile} cannot register operation ${name}`,
        );
      const owner = ownerByOperation.get(name);
      if (owner === undefined)
        throw new Error(`Operation ${name} has no owner`);
      const ownerPlane = ownerPlanes.get(owner);
      if (ownerPlane && ownerPlane !== definition.plane)
        throw new Error(
          `Module ${owner} cannot register ${definition.plane} operation ${name}`,
        );
      const declaresNotAdmitted = canopyErrorSchemaDeclaresCode(
        definition.error,
        CANOPY_NOT_ADMITTED_CODE,
      );
      const declaresOutcomeUnknown = canopyErrorSchemaDeclaresCode(
        definition.error,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      );
      const idempotency =
        kind === 'instruction' ? definition.idempotency : undefined;
      operations.push(
        Object.freeze({
          name,
          kind,
          plane: definition.plane,
          owner,
          declaresMeta: paramsDeclareMeta(definition.params),
          declaresNotAdmitted,
          declaresOutcomeUnknown,
          overload: cachedOverload(
            name,
            definition.error,
            idempotency,
            declaresNotAdmitted,
          ),
          ...(idempotency !== undefined ? { idempotency } : {}),
        }),
      );
    }
  }
  ownerByOperation.forEach((owner, operation) => {
    if (!seen.has(operation))
      throw new Error(`Owner ${owner} claims unknown operation ${operation}`);
  });
  return Object.freeze(operations);
}
