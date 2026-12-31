import { z } from 'zod';
import {
  isAiGatewayModelCatalogResponse,
  type AiGatewayModelCatalogResponse,
} from '../../../ai-gateway-models';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

// ---------------------------------------------------------------------------
// The AI Gateway model catalog on the core (CAN-9909).
//
// The core daemon owns the catalog refresh: the TTL timer, the failure
// backoff, the conditional fetch of the public, credential-free
// `/ai-gateway/models` endpoint and the write of the shared
// `<data>/.cache/model-catalog/ai-gateway-v1.json` cache. Electron main reads
// the cache once at startup without writing, then follows
// `core.model.gatewayCatalog.events` and applies each catalog to its model
// registry. A Retry from the model picker is `core.model.gatewayCatalog.retry`.
// The desktop CLI is its own process and keeps its own refresh behind the
// same cross-process lock.
// ---------------------------------------------------------------------------

/** Only Electron main's own session holds this; windows and other peers never do. */
export const CORE_MODEL_GATEWAY_CATALOG_GRANT =
  'core.model.gatewayCatalog' as const;

/** A catalog that passed the wire-shape check main and the CLI apply. */
export const CoreModelGatewayCatalogResponseSchema =
  z.custom<AiGatewayModelCatalogResponse>(
    (value) => isAiGatewayModelCatalogResponse(value),
    'Expected an AI Gateway model catalog.',
  );

/**
 * `unconfigured`: the build has no Cloud endpoint, so no fetch is ever made
 * and the picker shows no failure. The other three are the picker's states.
 */
export const CoreModelGatewayCatalogStatusSchema = z.enum([
  'unconfigured',
  'loading',
  'ready',
  'failed',
]);
export type CoreModelGatewayCatalogStatus = z.output<
  typeof CoreModelGatewayCatalogStatusSchema
>;

/**
 * The service's state. `instance` names this daemon run; `revision` grows
 * with every change and `catalogRevision` with every applied refresh (a
 * not-modified refresh counts, as main re-applied it before). A follower
 * applies a state from a new instance, or a higher revision of the same one.
 */
/**
 * The server and brand namespace the daemon fetches from (the URL origin of
 * its build Cloud endpoint); null when it has none. Main applies a catalog
 * only from the server it would have fetched itself.
 */
export const CoreModelGatewayCatalogSourceSchema = z.strictObject({
  serverOrigin: z.string().min(1).max(2048),
  brandApiNamespace: z.string().min(1).max(64),
});
export type CoreModelGatewayCatalogSource = z.output<
  typeof CoreModelGatewayCatalogSourceSchema
>;

export const CoreModelGatewayCatalogStateSchema = z.strictObject({
  instance: z.string().min(1).max(128),
  source: CoreModelGatewayCatalogSourceSchema.nullable(),
  revision: z.number().int().nonnegative(),
  status: CoreModelGatewayCatalogStatusSchema,
  catalogRevision: z.number().int().nonnegative(),
  catalog: CoreModelGatewayCatalogResponseSchema.nullable(),
});
export type CoreModelGatewayCatalogState = z.output<
  typeof CoreModelGatewayCatalogStateSchema
>;

/**
 * A Retry's answer: the state without the catalog, so a burst of Retries
 * never sends the catalog back once per call. The follower reads `get` when
 * a catalog it has not applied is waiting.
 */
export const CoreModelGatewayCatalogRetryResultSchema =
  CoreModelGatewayCatalogStateSchema.omit({ catalog: true });
export type CoreModelGatewayCatalogRetryResult = z.output<
  typeof CoreModelGatewayCatalogRetryResultSchema
>;

const gatewayCatalogError = inherentOperationErrorSchema([
  'core.model.gatewayCatalog.failed',
]);

export const CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    // Starts the service on first use (cache read, then a fetch when stale);
    // the state it returns may still be `loading`.
    'core.model.gatewayCatalog.get': defineCanopyQuery({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
      params: z.strictObject({
        expectedSource: CoreModelGatewayCatalogSourceSchema.nullable(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CoreModelGatewayCatalogStateSchema,
      error: gatewayCatalogError,
    }),
  });

export const CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    // Fetches now with the backoff reset, only while no catalog has loaded;
    // joins a fetch already running. A loaded catalog keeps its TTL, so a
    // renderer cannot hammer the endpoint. Resolves when the attempt ends.
    'core.model.gatewayCatalog.retry': defineCanopyInstruction({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
      params: z.strictObject({
        expectedSource: CoreModelGatewayCatalogSourceSchema.nullable(),
        _meta: CanopyRequestMetadataSchema.optional(),
      }),
      result: CoreModelGatewayCatalogRetryResultSchema,
      error: gatewayCatalogError,
    }),
  });

export const CoreModelGatewayCatalogEventsParamsSchema = z.strictObject({
  expectedSource: CoreModelGatewayCatalogSourceSchema.nullable(),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});
export const CoreModelGatewayCatalogEventsOpenResultSchema = z.strictObject({
  subscriptionId: z.string().min(1).max(512),
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});
export const CoreModelGatewayCatalogEventsEndSchema =
  CanopyStreamEndSchema.extend({
    error: gatewayCatalogError.nullable(),
  });

export const CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    // Live only: each state change from the time the stream opened. A
    // reattach reads `core.model.gatewayCatalog.get` again.
    'core.model.gatewayCatalog.events': defineCanopyStream({
      plane: 'core',
      domain: 'model',
      version: 1,
      placement: 'core-only',
      requiredGrants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
      idempotency: 'inherent',
      params: CoreModelGatewayCatalogEventsParamsSchema,
      openResult: CoreModelGatewayCatalogEventsOpenResultSchema,
      item: CoreModelGatewayCatalogStateSchema,
      end: CoreModelGatewayCatalogEventsEndSchema,
      error: gatewayCatalogError,
    }),
  });

/** Every operation the daemon serves for the AI Gateway model catalog. */
export const CORE_MODEL_GATEWAY_CATALOG_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS),
  ...Object.keys(CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS),
];
