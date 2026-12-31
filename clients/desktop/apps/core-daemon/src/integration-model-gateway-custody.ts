import { createHmac, randomBytes } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  localModelGatewayBindingMatches,
  type ModelGatewayCustody,
  type ModelGatewayCustodyFailure,
  type ModelGatewayEgressAllowance,
  type ModelGatewayMutationFence,
} from '@canopy/core-runtime/node/vault';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_DEFINITIONS,
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_OPERATIONS,
  CORE_INTEGRATION_MODEL_GATEWAY_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_MODEL_GATEWAY_QUERY_DEFINITIONS,
  CORE_INTEGRATION_MODEL_GATEWAY_STREAM_DEFINITIONS,
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
  legacySecretNeedsAppMessage,
  type CanopyErrorPayload,
  type CoreIntegrationModelGatewayCredentialSaveParams,
  type ModelGatewayCredentialClearParams,
  type ModelGatewayCredentialClearResult,
  type ModelGatewayCredentialLeaseResult,
  type ModelGatewayCredentialProbeParams,
  type ModelGatewayCredentialSaveResult,
  type ModelGatewayDeviceAdoptResult,
} from '@canopy/protocol/canopy-core';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { AiGatewayConnectionResult } from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import type { GatewayEgressDecision } from './model-gateway-egress';
import type { ModelGatewayProbe } from './model-gateway-probe';

export const CORE_INTEGRATION_MODEL_GATEWAY_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_DEFINITIONS),
  ...CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_OPERATIONS,
];

const C = MODEL_GATEWAY_CUSTODY_ERROR_CODES;
const MAX_REMEMBERED_SAVES = 256;
const VAULT_STATUS = 'core.vault.status';
const CLOUD_ACCOUNT = 'core.integration.cloudAccount';

function fail(payload: CanopyErrorPayload): never {
  throw new CanopyOperationError(payload);
}

function custodyFailure(failure: ModelGatewayCustodyFailure): never {
  throw custodyError(failure);
}

function custodyError(
  failure: ModelGatewayCustodyFailure,
): CanopyOperationError {
  const error = (payload: CanopyErrorPayload): CanopyOperationError =>
    new CanopyOperationError(payload);
  switch (failure.kind) {
    case 'notServed':
      return error({
        kind: 'capability_unavailable',
        code: C.notServed,
        message: 'This core does not hold the AI gateway keys yet.',
        retry: { kind: 'never' },
      });
    case 'accountChanged':
      return error({
        kind: 'conflict',
        code: C.accountChanged,
        message: 'The signed-in account changed.',
        retry: { kind: 'after_refresh', resource: CLOUD_ACCOUNT },
      });
    case 'storageUnavailable':
    case 'outcomeUnknown':
      return error({
        kind: 'unavailable',
        code: C.storageUnavailable,
        message: 'The AI gateway keys cannot be read now.',
        retry: { kind: 'after_refresh', resource: VAULT_STATUS },
      });
    case 'writeFailed':
      return error({
        kind: 'unavailable',
        code: C.writeFailed,
        message: 'The AI gateway keys could not be saved.',
        retry: { kind: 'never' },
      });
    case 'cancelled':
      return error({
        kind: 'cancelled',
        message: 'The operation was cancelled.',
        retry: { kind: 'never' },
      });
    case 'notSeeded':
      return error({
        kind: 'unavailable',
        code: C.notSeeded,
        message: notSeededMessage(failure),
        retry: { kind: 'same_request' },
      });
  }
}

function notSeededMessage(failure: ModelGatewayCustodyFailure): string {
  return failure.kind === 'notSeeded' && failure.slot !== undefined
    ? legacySecretNeedsAppMessage(failure.slot)
    : 'The AI gateway keys have not been moved to this core yet.';
}

const NOT_SERVED = Object.freeze({ kind: 'notServed' } as const);

const OUTSIDE_ACCOUNT_POLICY: CanopyErrorPayload = {
  kind: 'permission_denied',
  code: MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
  message: 'AI gateway authorization is unavailable',
  retry: { kind: 'never' },
};

function saveFailure(
  failure:
    | ModelGatewayCustodyFailure
    | { readonly kind: 'outsideAccountPolicy' },
): never {
  switch (failure.kind) {
    case 'notServed':
      return custodyFailure(failure);
    case 'notSeeded':
      return fail({
        kind: 'unavailable',
        code: C.notSeeded,
        message: notSeededMessage(failure),
        retry: { kind: 'same_idempotency_key' },
      });
    case 'accountChanged':
      return fail({
        kind: 'conflict',
        code: 'core.integration.modelGatewayCredential.accountChanged',
        message: 'Gateway account changed',
        retry: { kind: 'after_refresh', resource: CLOUD_ACCOUNT },
      });
    case 'storageUnavailable':
      return fail({
        kind: 'unavailable',
        code: 'core.integration.modelGatewayCredential.storageUnavailable',
        message: 'Secure storage is unavailable.',
        retry: { kind: 'after_refresh', resource: VAULT_STATUS },
      });
    case 'writeFailed':
      return fail({
        kind: 'unavailable',
        code: 'core.integration.modelGatewayCredential.writeFailed',
        message: 'The gateway key could not be saved.',
        retry: { kind: 'never' },
      });
    case 'outcomeUnknown':
      return fail({
        kind: 'unavailable',
        code: CANOPY_OUTCOME_UNKNOWN_CODE,
        message: 'The outcome is unknown.',
        retry: { kind: 'never' },
      });
    case 'outsideAccountPolicy':
      return fail(OUTSIDE_ACCOUNT_POLICY);
    case 'cancelled':
      return fail({
        kind: 'cancelled',
        code: 'core.integration.modelGatewayCredential.cancelled',
        message: 'The operation was cancelled.',
        retry: { kind: 'never' },
      });
  }
}

function gatewayVerdict(
  status: AiGatewayConnectionResult['status'],
):
  | { readonly valid: true }
  | Extract<
      ModelGatewayCredentialSaveResult,
      { action: 'notSaved' }
    >['validation'] {
  switch (status) {
    case 'connected':
      return { valid: true };
    case 'invalid_url':
    case 'key_required':
      return { valid: false, errorKind: 'invalid' };
    case 'unauthorized':
    case 'unreachable':
      return { valid: false, errorKind: status };
  }
}

function isFailure<T extends { readonly kind: string }>(
  result: T | ModelGatewayCustodyFailure,
): result is ModelGatewayCustodyFailure {
  return (
    result.kind === 'notServed' ||
    result.kind === 'accountChanged' ||
    result.kind === 'storageUnavailable' ||
    result.kind === 'writeFailed' ||
    result.kind === 'outcomeUnknown' ||
    result.kind === 'cancelled' ||
    result.kind === 'notSeeded'
  );
}

function wrote(result: {
  readonly kind: string;
}): result is { readonly kind: 'saved' | 'cleared' } {
  return result.kind === 'saved' || result.kind === 'cleared';
}

function unwrap<T extends { readonly kind: string }>(
  result: T | ModelGatewayCustodyFailure,
): T {
  if (isFailure(result)) return custodyFailure(result);
  return result;
}

function unwrapUnsafeReplay<T extends { readonly kind: string }>(
  result: T | ModelGatewayCustodyFailure,
): T {
  if (isFailure(result) && result.kind === 'outcomeUnknown')
    return fail({
      kind: 'unavailable',
      code: CANOPY_OUTCOME_UNKNOWN_CODE,
      message: 'The outcome is unknown.',
      retry: { kind: 'never' },
    });
  if (isFailure(result) && result.kind === 'notSeeded')
    return fail({
      kind: 'unavailable',
      code: C.notSeeded,
      message: notSeededMessage(result),
      retry: { kind: 'after_refresh', resource: VAULT_STATUS },
    });
  return unwrap(result);
}

function fenceOf(context: CanopyHandlerContext): ModelGatewayMutationFence {
  return {
    signal: context.signal,
    ...(context.markDispatched && { markDispatched: context.markDispatched }),
  };
}

function callerOf(context: CanopyHandlerContext): string {
  const { caller } = context;
  return JSON.stringify([
    caller.principalId,
    caller.clientInstanceId,
    caller.authorityId,
  ]);
}

interface SaveReceipt {
  readonly fingerprint: string;
  answer?: Promise<ModelGatewayCredentialSaveResult>;
  settled?: true;
  dispatched: boolean;
  readonly marks: (() => void)[];
}

const SAVE_FINGERPRINT_FIELDS: {
  readonly [
    Field in keyof CoreIntegrationModelGatewayCredentialSaveParams
  ]-?: Field;
} = {
  organizationId: 'organizationId',
  baseUrl: 'baseUrl',
  apiKey: 'apiKey',
  gatewayId: 'gatewayId',
  kind: 'kind',
  expectedAccountId: 'expectedAccountId',
};

export interface DaemonModelGatewayProbePorts {
  readonly probe: ModelGatewayProbe;
  readonly blockedByEgress: (baseUrl: string) => Promise<GatewayEgressDecision>;
}

const UNNORMALIZED_URL: GatewayEgressDecision = () => true;

function egressFor(
  ports: DaemonModelGatewayProbePorts,
  baseUrl: string,
): Promise<GatewayEgressDecision> {
  const normalized = normalizeModelGatewayBaseUrl(baseUrl);
  return normalized === null
    ? Promise.resolve(UNNORMALIZED_URL)
    : ports.blockedByEgress(normalized);
}

function probeDecided(
  ports: DaemonModelGatewayProbePorts,
  egress: GatewayEgressDecision,
  input: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly kind: AiGatewayKind | undefined;
    readonly allowance: ModelGatewayEgressAllowance;
    readonly signal: AbortSignal;
  },
): Promise<AiGatewayConnectionResult | ModelGatewayCustodyFailure> {
  if (normalizeModelGatewayBaseUrl(input.baseUrl) === null)
    return Promise.resolve({ status: 'invalid_url' });
  if (!input.apiKey.trim()) return Promise.resolve({ status: 'key_required' });
  const blocked = egress(input.allowance);
  if (typeof blocked !== 'boolean') return Promise.resolve(blocked);
  if (blocked) return Promise.resolve({ status: 'unreachable' });
  if (input.signal.aborted) return Promise.resolve({ kind: 'cancelled' });
  return ports
    .probe({
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      ...(input.kind !== undefined && { kind: input.kind }),
      signal: input.signal,
    })
    .then((result) => withoutEchoedKey(result, input.apiKey));
}

function withoutEchoedKey(
  result: AiGatewayConnectionResult,
  apiKey: string,
): AiGatewayConnectionResult {
  const key = apiKey.trim();
  if (result.status !== 'connected' || key.length < 8) return result;
  return {
    ...result,
    models: result.models.filter(
      (model) => !model.id.includes(key) && !model.label.includes(key),
    ),
  };
}

export interface DaemonModelGatewayCustodyModule extends RuntimeModule {
  readonly validationProbe: (
    params: ModelGatewayCredentialProbeParams,
    context: CanopyHandlerContext,
  ) => Promise<AiGatewayConnectionResult>;
}

export function createDaemonModelGatewayCustodyModule(
  options: DaemonModelGatewayProbePorts & {
    readonly custody: ModelGatewayCustody;
    readonly now?: () => Date;
  },
): DaemonModelGatewayCustodyModule {
  const { custody } = options;
  const now = options.now ?? ((): Date => new Date());
  const organizationQueues = new Map<string, Promise<void>>();
  function inOrder<T>(
    organizationId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const key = normalizeUuid(organizationId) ?? organizationId;
    const result = (organizationQueues.get(key) ?? Promise.resolve()).then(run);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    organizationQueues.set(key, tail);
    void tail.finally(() => {
      if (organizationQueues.get(key) === tail) organizationQueues.delete(key);
    });
    return result;
  }
  const runningSaves = new Map<string, SaveReceipt>();
  const saveReceipts = new Map<string, SaveReceipt>();
  function retain(key: string, receipt: SaveReceipt): void {
    receipt.settled = true;
    receipt.marks.length = 0;
    if (runningSaves.get(key) !== receipt) return;
    runningSaves.delete(key);
    saveReceipts.set(key, receipt);
    for (const oldest of saveReceipts.keys()) {
      if (saveReceipts.size <= MAX_REMEMBERED_SAVES) break;
      saveReceipts.delete(oldest);
    }
  }
  const fingerprintSecret = randomBytes(32);
  function keyedSave(
    context: CanopyHandlerContext,
    params: CoreIntegrationModelGatewayCredentialSaveParams,
    run: (mark: () => void) => Promise<ModelGatewayCredentialSaveResult>,
  ): Promise<ModelGatewayCredentialSaveResult> {
    const { idempotencyKey } = context.metadata;
    const own = (): void => context.markDispatched?.();
    if (!idempotencyKey) return run(own);
    const key = JSON.stringify([callerOf(context), idempotencyKey]);
    const fingerprint = createHmac('sha256', fingerprintSecret)
      .update(
        JSON.stringify(
          Object.fromEntries(
            Object.values(SAVE_FINGERPRINT_FIELDS).map((field) => [
              field,
              params[field],
            ]),
          ),
        ),
      )
      .digest('hex');
    const held = runningSaves.get(key) ?? saveReceipts.get(key);
    if (held && held.fingerprint !== fingerprint)
      return Promise.reject(
        new CanopyOperationError({
          kind: 'conflict',
          message: 'This idempotency key was used with other parameters.',
          retry: { kind: 'never' },
        }),
      );
    if (held?.answer) {
      if (context.markDispatched) {
        if (held.dispatched) context.markDispatched();
        else if (!held.settled) held.marks.push(context.markDispatched);
      }
      return held.answer;
    }
    const receipt: SaveReceipt = { fingerprint, dispatched: false, marks: [] };
    runningSaves.set(key, receipt);
    const answer = run(() => {
      receipt.dispatched = true;
      own();
      for (const mark of receipt.marks.splice(0)) mark();
    });
    receipt.answer = answer;
    answer.then(
      () => retain(key, receipt),
      (error: unknown) => {
        if (
          error instanceof CanopyOperationError &&
          error.payload.code === CANOPY_OUTCOME_UNKNOWN_CODE
        )
          retain(key, receipt);
        else {
          receipt.marks.length = 0;
          if (runningSaves.get(key) === receipt) runningSaves.delete(key);
        }
      },
    );
    return answer;
  }
  async function save(
    params: CoreIntegrationModelGatewayCredentialSaveParams,
    context: CanopyHandlerContext,
    markDispatched: () => void,
  ): Promise<ModelGatewayCredentialSaveResult> {
    const { signal } = context;
    if (!custody.served) return saveFailure(NOT_SERVED);
    const normalizedBaseUrl = normalizeModelGatewayBaseUrl(params.baseUrl);
    const egress = params.apiKey.trim()
      ? await egressFor(options, normalizedBaseUrl ?? params.baseUrl)
      : null;
    const target = {
      ...(params.expectedAccountId !== undefined && {
        expectedAccountId: params.expectedAccountId,
      }),
      organizationId: params.organizationId,
      ...(params.gatewayId !== undefined && {
        gatewayId: params.gatewayId,
      }),
    };
    const authorized = await custody.authorize({
      ...target,
      baseUrl: params.baseUrl,
      forSave: true,
    });
    if (authorized.kind !== 'authorized') return saveFailure(authorized);
    const baseUrl = authorized.baseUrl ?? normalizedBaseUrl ?? params.baseUrl;
    const device = authorized.device;
    const grant = {
      accountId: authorized.accountId,
      slotKey: authorized.slotKey,
      gatewayId: authorized.gatewayId,
      ...(device && {
        device:
          params.kind === undefined
            ? device
            : {
                endpoint: device.endpoint,
                config: device.config,
                credentialGeneration: device.credentialGeneration,
              },
      }),
    };
    if (!egress) {
      const cleared = await custody.save({
        ...target,
        baseUrlAtSave: baseUrl,
        apiKey: '',
        authorized: grant,
        signal,
        markDispatched,
      });
      if (cleared.kind === 'invalidEndpoint')
        return saveFailure({ kind: 'writeFailed' });
      if (!wrote(cleared)) return saveFailure(cleared);
      return { organizationId: params.organizationId, action: 'cleared' };
    }
    if (signal.aborted) return saveFailure({ kind: 'cancelled' });
    const probed = await probeDecided(options, egress, {
      baseUrl: authorized.endpoint ?? baseUrl,
      apiKey: params.apiKey,
      kind: params.kind ?? authorized.gatewayKind,
      allowance: authorized.egress,
      signal,
    });
    if ('kind' in probed) return saveFailure(probed);
    if (signal.aborted) return saveFailure({ kind: 'cancelled' });
    const validation = gatewayVerdict(probed.status);
    if (validation.valid === false) {
      const current = await custody.authorize({
        ...target,
        baseUrl: params.baseUrl,
      });
      if (
        current.kind === 'accountChanged' ||
        current.kind === 'outsideAccountPolicy' ||
        current.kind === 'notServed' ||
        (current.kind === 'authorized' &&
          (current.accountId !== grant.accountId ||
            current.slotKey !== grant.slotKey ||
            current.gatewayId !== grant.gatewayId ||
            (grant.device !== undefined &&
              (current.device === undefined ||
                !localModelGatewayBindingMatches(
                  current.device,
                  grant.device,
                )))))
      )
        return saveFailure({ kind: 'accountChanged' });
      return {
        organizationId: params.organizationId,
        action: 'notSaved',
        validation,
      };
    }
    const saved = await custody.save({
      ...target,
      baseUrlAtSave: baseUrl,
      apiKey: params.apiKey,
      validated: true,
      lastValidatedAt: now().toISOString(),
      authorized: grant,
      signal,
      markDispatched,
    });
    if (saved.kind === 'invalidEndpoint')
      return saveFailure({ kind: 'writeFailed' });
    if (!wrote(saved)) return saveFailure(saved);
    return {
      organizationId: params.organizationId,
      action: 'saved',
      validation: { valid: true },
    };
  }

  async function probeKey(
    params: ModelGatewayCredentialProbeParams,
    context: CanopyHandlerContext,
    authorizedCandidate = false,
  ): Promise<AiGatewayConnectionResult> {
    if (!custody.served) return custodyFailure(NOT_SERVED);
    if (context.signal.aborted) return custodyFailure({ kind: 'cancelled' });
    const egress = await egressFor(options, params.baseUrl);
    const key = await custody.probeKey({
      ...(params.expectedAccountId !== undefined && {
        expectedAccountId: params.expectedAccountId,
      }),
      organizationId: params.organizationId,
      ...(params.gatewayId !== undefined && { gatewayId: params.gatewayId }),
      baseUrl: params.baseUrl,
      ...(params.apiKey !== undefined && { apiKey: params.apiKey }),
      ...(authorizedCandidate && { authorizedCandidate }),
    });
    if (key.kind === 'outsideAccountPolicy')
      return fail(OUTSIDE_ACCOUNT_POLICY);
    if (isFailure(key)) return custodyFailure(key);
    if (key.kind === 'noKey') return { status: 'key_required' };
    const probed = await probeDecided(options, egress, {
      baseUrl: params.baseUrl,
      apiKey: key.apiKey,
      kind: params.kind ?? key.gatewayKind,
      allowance: key.egress,
      signal: context.signal,
    });
    return 'kind' in probed ? custodyFailure(probed) : probed;
  }

  async function clear(
    params: ModelGatewayCredentialClearParams,
    fence: ModelGatewayMutationFence,
  ): Promise<ModelGatewayCredentialClearResult> {
    switch (params.scope) {
      case 'gateway': {
        const cleared = unwrapUnsafeReplay(
          await custody.clear({
            ...(params.expectedAccountId !== undefined && {
              expectedAccountId: params.expectedAccountId,
            }),
            organizationId: params.organizationId,
            ...(params.gatewayId !== undefined && {
              gatewayId: params.gatewayId,
            }),
            ...fence,
          }),
        );
        return {
          outcome:
            cleared.kind === 'nothing-to-clear'
              ? 'nothingToClear'
              : cleared.kind,
        };
      }
      case 'endpoint': {
        const cleared = unwrapUnsafeReplay(
          await custody.clearForEndpoint({ ...params, ...fence }),
        );
        return {
          outcome: cleared.deleted ? 'cleared' : 'nothingToClear',
        };
      }
      case 'removedGateway': {
        const cleared = unwrapUnsafeReplay(
          await custody.clearForRemovedGateway({ ...params, ...fence }),
        );
        return {
          outcome: cleared.deleted ? 'cleared' : 'nothingToClear',
        };
      }
    }
  }

  const runtimeModule = defineRuntimeModule({
    name: 'core.integration.modelGatewayCustody',
    plane: 'core',
    services: [],
    definitions: {
      queries: CORE_INTEGRATION_MODEL_GATEWAY_QUERY_DEFINITIONS,
      instructions: {
        ...CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_DEFINITIONS,
        ...CORE_INTEGRATION_MODEL_GATEWAY_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_INTEGRATION_MODEL_GATEWAY_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.integration.modelGateway.credential.status': async (params) => {
          const status = unwrap(await custody.status(params));
          if (status.kind === 'invalidEndpoint')
            return fail({
              kind: 'invalid_argument',
              message: 'Invalid AI gateway endpoint.',
              retry: { kind: 'never' },
            });
          return {
            ...(status.connectionFingerprint !== undefined && {
              connectionFingerprint: status.connectionFingerprint,
            }),
            hasKey: status.hasKey,
            maskedSuffix: status.maskedSuffix,
            baseUrlAtSave: status.baseUrlAtSave,
            keyForOtherUrl: status.keyForOtherUrl,
            ...(status.updatedAt !== undefined && {
              updatedAt: status.updatedAt,
            }),
            ...(status.lastValidatedAt !== undefined && {
              lastValidatedAt: status.lastValidatedAt,
            }),
            ...(status.validated !== undefined && {
              validated: status.validated,
            }),
            ...(status.lastError !== undefined && {
              lastError: status.lastError,
            }),
          };
        },
        'core.integration.modelGateway.credential.lease': async (
          params,
        ): Promise<ModelGatewayCredentialLeaseResult> => {
          const lease = unwrap(await custody.lease(params));
          if (lease.kind === 'missing') return { status: 'missing' };
          return {
            status: 'available',
            value: lease.value,
            credentialVersion: lease.credentialVersion,
            rejection: { ...lease.rejection },
          };
        },
        'core.integration.modelGateway.credential.gatewayIds': async (
          params,
        ) => ({
          gatewayIds: [
            ...unwrap(await custody.listGatewayIds(params)).gatewayIds,
          ],
        }),
        'core.integration.modelGateway.device.get': async (params) => {
          const device = unwrap(
            await custody.readDevice(
              params.accountId === undefined
                ? {}
                : { accountId: params.accountId },
            ),
          );
          return {
            organizationId: device.organizationId,
            gateway: device.gateway,
            gatewayKind: device.gatewayKind,
            revision: device.revision,
            endpointHosts: [...device.endpointHosts],
            ...(device.keptAccountRevision !== undefined && {
              keptAccountRevision: device.keptAccountRevision,
            }),
          };
        },
      },
      instructions: {
        'core.integration.modelGatewayCredential.save': (params, context) =>
          keyedSave(context, params, (mark) =>
            inOrder(params.organizationId, () => save(params, context, mark)),
          ),
        'core.integration.modelGateway.credential.clear': (
          params,
          context,
        ): Promise<ModelGatewayCredentialClearResult> =>
          inOrder(params.organizationId, () => clear(params, fenceOf(context))),
        'core.integration.modelGateway.credential.probe': (params, context) =>
          inOrder(params.organizationId, () => probeKey(params, context)),
        'core.integration.modelGateway.credential.claimLegacy': async (
          params,
          context,
        ) => ({
          changed: unwrap(
            await custody.claimLegacy({ ...params, ...fenceOf(context) }),
          ).changed,
        }),
        'core.integration.modelGateway.credential.reject': async (
          params,
          context,
        ) => ({
          outcome: unwrap(
            await custody.reject({ ...params, ...fenceOf(context) }),
          ).kind,
        }),
        'core.integration.modelGateway.device.adopt': async (
          params,
          context,
        ): Promise<ModelGatewayDeviceAdoptResult> => {
          const adopted = unwrapUnsafeReplay(
            await custody.adoptDevice({ ...params, ...fenceOf(context) }),
          );
          return {
            key: adopted.key === 'no-key' ? 'noKey' : adopted.key,
            deviceCleared: adopted.deviceCleared,
          };
        },
        'core.integration.modelGateway.device.update': async (
          params,
          context,
        ) => {
          const updated = unwrapUnsafeReplay(
            await custody.updateDevice(params.patch, fenceOf(context)),
          );
          if (updated.kind === 'ok') return { gateway: updated.gateway };
          if (updated.kind === 'invalid')
            return fail({
              kind: 'invalid_argument',
              code: C.invalidConfig,
              message: 'AI gateway configuration is invalid.',
              retry: { kind: 'never' },
            });
          return fail({
            kind: 'conflict',
            code: C.staleConfig,
            message: 'AI gateway settings changed. Reload before saving.',
            retry: {
              kind: 'after_refresh',
              resource: 'core.integration.modelGateway.device.get',
            },
          });
        },
        'core.integration.modelGateway.device.clear': async (
          params,
          context,
        ) => ({
          cleared: unwrapUnsafeReplay(
            await custody.clearDevice({ ...params, ...fenceOf(context) }),
          ).cleared,
        }),
        'core.integration.modelGateway.device.choice.record': async (
          params,
          context,
        ) => {
          const input = {
            accountId: params.accountId,
            revision: params.revision,
            ...fenceOf(context),
          };
          if (params.choice === 'conflictNotice')
            return {
              recorded: unwrapUnsafeReplay(
                await custody.recordConflictNotice(input),
              ).recorded,
            };
          unwrapUnsafeReplay(await custody.recordKeptAccountChoice(input));
          return { recorded: true };
        },
      },
      streams: {
        'core.integration.modelGateway.events': (_params, _context, sink) => {
          if (!custody.served)
            return Promise.reject(custodyError({ kind: 'notServed' }));
          sink.emit({ family: null });
          const unsubscribe = custody.onChange((change) => {
            if (sink.emit({ family: change.family }) === null) unsubscribe();
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
  });
  return {
    ...runtimeModule,
    validationProbe: (params, context) =>
      inOrder(params.organizationId, () => probeKey(params, context, true)),
  };
}
