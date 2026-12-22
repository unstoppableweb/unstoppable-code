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

/**
 * CAN-10597 (G-1): `core.integration.modelGatewayCredential.save` and the
 * gateway custody's peer-only operations, thin wrappers over
 * `createModelGatewayCustody`. Inert while the rows are reserved: the save
 * answers `notServed` before it reads, probes or sends the key, and so does
 * every other operation. CAN-10598 (G-2a) adds the re-probe, inert the
 * same way.
 */
export const CORE_INTEGRATION_MODEL_GATEWAY_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_INTEGRATION_MODEL_GATEWAY_CREDENTIAL_SAVE_DEFINITIONS),
  ...CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_OPERATIONS,
];

const C = MODEL_GATEWAY_CUSTODY_ERROR_CODES;
/** Keyed saves this daemon answers again; the oldest is forgotten first. */
const MAX_REMEMBERED_SAVES = 256;
const VAULT_STATUS = 'core.vault.status';
const CLOUD_ACCOUNT = 'core.integration.cloudAccount';

// Fixed text only: never a key, URL, account, gateway or storage path.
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
    // A vault put that may have committed reads as storage unavailable on
    // the reject and the legacy claim, whose replay is safe; every other
    // mutation answers outcome-unknown (`unwrapUnsafeReplay`).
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
    // Aborted before its first put: nothing was written.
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
        message: 'The AI gateway keys have not been moved to this core yet.',
        retry: { kind: 'same_request' },
      });
  }
}

const NOT_SERVED = Object.freeze({ kind: 'notServed' } as const);

/** The CAN-8794 refusal; the probe answers the same policy the same way. */
const OUTSIDE_ACCOUNT_POLICY: CanopyErrorPayload = {
  kind: 'permission_denied',
  code: MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
  message: 'AI gateway authorization is unavailable',
  retry: { kind: 'never' },
};

/** The CAN-8794 codes, for the save. */
function saveFailure(
  failure:
    | ModelGatewayCustodyFailure
    | { readonly kind: 'outsideAccountPolicy' },
): never {
  switch (failure.kind) {
    case 'notServed':
      return custodyFailure(failure);
    case 'notSeeded':
      // A keyed save replays only with its key: the failed save frees it.
      return fail({
        kind: 'unavailable',
        code: C.notSeeded,
        message: 'The AI gateway keys have not been moved to this core yet.',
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
    // The put may have committed: the receipt keeps this answer.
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

/** Main's `gatewayVerdict`: valid only for `connected`. */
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

/** A save that wrote: `saved`, or `cleared` for a blank key. */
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

/**
 * A mutation whose contract declares outcome-unknown because its replay
 * could remove a later write: a put that may have committed answers that,
 * retry never, never a storage retry that replays it.
 */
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
  // CAN-10598: refused before any put, but the client reads `same_request`
  // on an operation that declares outcome-unknown as outcome-unknown, which
  // drops the code main seeds on. Retry after the seed instead.
  if (isFailure(result) && result.kind === 'notSeeded')
    return fail({
      kind: 'unavailable',
      code: C.notSeeded,
      message: 'The AI gateway keys have not been moved to this core yet.',
      retry: { kind: 'after_refresh', resource: VAULT_STATUS },
    });
  return unwrap(result);
}

/**
 * Every custody mutation's fence: the request's signal (and dispatch mark,
 * where the contract declares outcome-unknown), so a call that timed out or
 * was cancelled while it waited in the custody's queue writes nothing, and
 * one aborted after its put started is outcome-unknown, never replayed.
 */
function fenceOf(context: CanopyHandlerContext): ModelGatewayMutationFence {
  return {
    signal: context.signal,
    ...(context.markDispatched && { markDispatched: context.markDispatched }),
  };
}

/** Who sent a keyed save: its replay is bound to the caller, not its lease. */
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
  /** Set by the custody's dispatch mark, just before its put. */
  dispatched: boolean;
  /** Joined requests' dispatch marks, run when the put is dispatched. */
  readonly marks: (() => void)[];
}

/**
 * Every save param, so a key reused with any other parameter conflicts: a
 * param added to the schema fails to compile until it is listed here.
 */
const SAVE_FINGERPRINT_FIELDS: {
  readonly [Field in keyof CoreIntegrationModelGatewayCredentialSaveParams]-?: Field;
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
  /**
   * A local-only or self-host build's egress refusal for this URL, in two
   * halves: what needs no account is awaited before the custody decides,
   * and the returned decision runs synchronously over the egress sources the
   * custody read with its key or grant. A refusal never sends the key, and
   * the probe reads `unreachable`; a source's custody failure (CAN-10598)
   * is that operation's failure.
   */
  readonly blockedByEgress: (baseUrl: string) => Promise<GatewayEgressDecision>;
}

/** Never consulted: `probeDecided` answers such a URL `invalid_url` first. */
const UNNORMALIZED_URL: GatewayEgressDecision = () => true;

/**
 * The egress check's awaited half, for the normalized URL the probe will
 * reach. Main's probe order: a URL that doesn't normalize is `invalid_url`
 * before any egress check, so it never reaches the port.
 */
function egressFor(
  ports: DaemonModelGatewayProbePorts,
  baseUrl: string,
): Promise<GatewayEgressDecision> {
  const normalized = normalizeModelGatewayBaseUrl(baseUrl);
  return normalized === null
    ? Promise.resolve(UNNORMALIZED_URL)
    : ports.blockedByEgress(normalized);
}

/**
 * One probe of a key the custody just decided on, with nothing awaited
 * between that decision and the send: a URL or key the probe can't send
 * reads as it would, as main's probe answers them before its guard is
 * asked, then the egress decision over the custody's own sources; never a
 * socket when refused. `baseUrl` is the value the custody decided with (its
 * endpoint named as the lease names it); the probe normalizes it once, as
 * main's connect does, unless `asStored` names a stored device endpoint,
 * which is probed as stored (CAN-10670).
 */
function probeDecided(
  ports: DaemonModelGatewayProbePorts,
  egress: GatewayEgressDecision,
  input: {
    readonly baseUrl: string;
    readonly asStored?: boolean;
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
  // Aborted while the custody decided: the key is never sent.
  if (input.signal.aborted) return Promise.resolve({ kind: 'cancelled' });
  return ports
    .probe({
      baseUrl: input.baseUrl,
      ...(input.asStored === true && { asStored: true }),
      apiKey: input.apiKey,
      ...(input.kind !== undefined && { kind: input.kind }),
      signal: input.signal,
    })
    .then((result) => withoutEchoedKey(result, input.apiKey));
}

/**
 * The gateway's catalog minus any model whose ID or label echoes the key it
 * was sent (the probe sends it trimmed), so no result carries the key. A key
 * under 8 characters is a local gateway's placeholder (`ollama`, `x`), not a
 * secret, and would drop real models, so it is left alone, as
 * `cleanUpstreamMessage` leaves it.
 */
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

export function createDaemonModelGatewayCustodyModule(
  options: DaemonModelGatewayProbePorts & {
    readonly custody: ModelGatewayCustody;
    /** Tests only. */
    readonly now?: () => Date;
  },
): RuntimeModule {
  const { custody } = options;
  const now = options.now ?? ((): Date => new Date());
  /**
   * Main's `enqueueModelGatewayCredentialSave`: one organization's saves,
   * probe included, and its clears run in order, so a slow probe never
   * commits over a save or clear that started after it.
   */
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
  /*
   * A keyed save's answer, by caller and idempotency key: a retry joins or
   * replays it instead of writing again, so a lost response retried after a
   * later save or clear never restores the older key. Kept in memory only (a
   * daemon restart forgets it, and such a retry runs as a new save). A
   * failure that proves nothing was written frees its key; an outcome-unknown
   * put is kept and replayed as outcome-unknown, never probed or put again
   * (the vault holds the entry unconfirmed until its reconciliation). A
   * joined request is marked dispatched with the save it joined. The
   * fingerprint is keyed by a per-process secret, never the key. A running
   * save is never forgotten; a settled one is forgotten only to make room for
   * a newer retained answer, so a refused save never evicts one.
   */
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
    // An omitted field drops out and an explicit null stays: an omitted
    // expectedAccountId skips the account check, null requires sign-out.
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
    // A joined request gets the save's own answer, `cancelled` included (a
    // dropped connection, only ever before its dispatch): it never runs
    // again from the back of the queue, behind saves and clears sent after
    // the one it joined. Its caller's retry runs as a new save.
    if (held?.answer) {
      // A settled save that never dispatched never will: nothing to queue.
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
  /** One save: authorize, probe, then commit, under its organization's queue. */
  async function save(
    params: CoreIntegrationModelGatewayCredentialSaveParams,
    context: CanopyHandlerContext,
    markDispatched: () => void,
  ): Promise<ModelGatewayCredentialSaveResult> {
    const { signal } = context;
    // `markDispatched` runs in the custody just before its put: an abort
    // after it answers the keyed outcome-unknown, for every joined request
    // too, and a retry replays this save's answer.
    // Inert: refused before the egress check reads anything.
    if (!custody.served) return saveFailure(NOT_SERVED);
    const normalizedBaseUrl = normalizeModelGatewayBaseUrl(params.baseUrl);
    // The egress check's awaited half: the host and origin it compares are
    // the same for every URL the custody may pick below.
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
    // The policy and seed checks run first: an unserved or unseeded
    // custody, or an account that may not hold this key, never probes.
    const authorized = await custody.authorize({
      ...target,
      baseUrl: params.baseUrl,
      forSave: true,
    });
    if (authorized.kind !== 'authorized') return saveFailure(authorized);
    // The caller's URL normalized once, as main's IPC does, or a stored
    // device endpoint as stored: the probe and the save both name it.
    const baseUrl = authorized.baseUrl ?? normalizedBaseUrl ?? params.baseUrl;
    // A device grant carries what its probe relies on, which both outcomes
    // re-check; the config's preset only when the caller sent no kind.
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
    // Main's probe kind: the caller's, else the routed gateway's preset.
    const probed = await probeDecided(options, egress, {
      // The device key's endpoint, as the store files it, probed as stored:
      // a stored URL is never normalized again.
      ...(authorized.endpoint === undefined
        ? { baseUrl }
        : { baseUrl: authorized.endpoint, asStored: true }),
      apiKey: params.apiKey,
      kind: params.kind ?? authorized.gatewayKind,
      allowance: authorized.egress,
      signal,
    });
    if ('kind' in probed) return saveFailure(probed);
    if (signal.aborted) return saveFailure({ kind: 'cancelled' });
    const validation = gatewayVerdict(probed.status);
    // A failed replacement never destroys a working key or its URL. Its
    // verdict holds only for the grant it probed under, a device binding
    // included, as a commit's does; a refusal is never retained, so a retry
    // probes again. An unreadable recheck keeps main's verdict.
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
    // Saved only after a `connected` probe: validated, no carry-over.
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
    // The probe normalized the URL, so the model accepts it.
    if (saved.kind === 'invalidEndpoint')
      return saveFailure({ kind: 'writeFailed' });
    if (!wrote(saved)) return saveFailure(saved);
    return {
      organizationId: params.organizationId,
      action: 'saved',
      validation: { valid: true },
    };
  }

  /**
   * CAN-10598 (G-2a): the Settings re-probe, main's connect minus its write.
   * The custody decides once (the candidate, else the saved key after the
   * policy check) and returns the egress sources of that same read; the
   * egress decision and the send follow with nothing awaited. Stores nothing.
   */
  async function probeKey(
    params: ModelGatewayCredentialProbeParams,
    context: CanopyHandlerContext,
  ): Promise<AiGatewayConnectionResult> {
    if (!custody.served) return custodyFailure(NOT_SERVED);
    // Aborted while it waited in its organization's queue: no read, no send.
    if (context.signal.aborted) return custodyFailure({ kind: 'cancelled' });
    // As sent, to the custody and the probe alike: the custody names its
    // endpoint by its family's re-probe rule; the probe normalizes it once,
    // as main's, unless it names a stored device endpoint (CAN-10670).
    const egress = await egressFor(options, params.baseUrl);
    const key = await custody.probeKey({
      ...(params.expectedAccountId !== undefined && {
        expectedAccountId: params.expectedAccountId,
      }),
      organizationId: params.organizationId,
      ...(params.gatewayId !== undefined && { gatewayId: params.gatewayId }),
      baseUrl: params.baseUrl,
      ...(params.apiKey !== undefined && { apiKey: params.apiKey }),
    });
    if (key.kind === 'outsideAccountPolicy')
      return fail(OUTSIDE_ACCOUNT_POLICY);
    if (isFailure(key)) return custodyFailure(key);
    if (key.kind === 'noKey') return { status: 'key_required' };
    const probed = await probeDecided(options, egress, {
      baseUrl: params.baseUrl,
      ...(key.asStored && { asStored: true }),
      apiKey: key.apiKey,
      kind: params.kind ?? key.gatewayKind,
      allowance: key.egress,
      signal: context.signal,
    });
    return 'kind' in probed ? custodyFailure(probed) : probed;
  }

  /**
   * A clear, under its organization's queue like a save, fenced like every
   * mutation: one that timed out while it waited never removes a key saved
   * after the caller had its answer.
   */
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

  return defineRuntimeModule({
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
          // One queued read: the config and the kept-account choice agree.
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
        // In order with the organization's saves and clears, as main's connect.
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
          // The opening event says "read now"; each later one names the family.
          sink.emit({ family: null });
          const unsubscribe = custody.onChange((change) => {
            if (sink.emit({ family: change.family }) === null) unsubscribe();
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
  });
}
