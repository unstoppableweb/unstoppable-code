import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  CloudAccountAuthorityRead,
  CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type {
  CredentialProbeOutcome,
  ModelGatewayCredentialPort,
} from '@canopy/core-runtime/node/github';
import type { ModelGatewayCustodyFailure } from '@canopy/core-runtime/node/vault';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { normalizeCanopyOrganizationSummaries } from '@canopy/protocol/canopy-server/account-snapshot';
import { modelGatewayAccountFields } from '@canopy/protocol/canopy-server/org-enforced-parsing';
import {
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
  type LocalGatewayRead,
} from '@canopy/protocol/canopy-core';
import {
  aiGatewayConnectionResultSchema,
  gatewayDiscoveryFailureStatus,
  gatewayDiscoveryRequest,
  MODEL_GATEWAY_DISCOVERY_MAX_BYTES,
  type GatewayValidationVerdict,
} from '@canopy/protocol/model-gateway/discovery';
import { ibmBobUserAgent } from '@canopy/protocol/model-gateway/ibm-bob';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import { readBoundedCredentialResponse } from './cloud-key-status';

declare const __CANOPY_E2E__: boolean | undefined;

type Candidate = Parameters<ModelGatewayCredentialPort['validate']>[0];
/** What the target decision reads of the device gateway. */
type GatewayDeviceRead = Pick<LocalGatewayRead, 'organizationId'> & {
  readonly config?: Pick<
    NonNullable<LocalGatewayRead['config']>,
    'baseUrl' | 'kind'
  >;
};
type ReadDevice = () => Promise<GatewayDeviceRead | null>;
interface GatewayValidationHost {
  readAccount(): Promise<CloudAccountAuthorityRead>;
  readDevice: ReadDevice;
  isBlocked(url: string, configured: boolean): Promise<boolean>;
  send: typeof fetch;
}
interface Target {
  kind?: AiGatewayKind;
  configured: boolean;
}

/**
 * Today's port, which also lends its target decision (the account policy, a
 * policy it couldn't persist refused, the matched gateway's preset) to the
 * custody's validate, over the device record the custody holds.
 */
export interface GatewayValidationPort extends ModelGatewayCredentialPort {
  /** Null outside the policy; throws while the policy is unavailable. */
  resolveTarget(
    input: Candidate,
    readDevice: ReadDevice,
  ): Promise<{
    readonly kind?: AiGatewayKind;
    readonly configured: boolean;
  } | null>;
  /** Today's egress refusal of a target's normalized URL, before any send. */
  isBlocked(url: string, configured: boolean): Promise<boolean>;
}

// Setup is open to Personal and organization admins. A member can test
// only the named gateway (or the default), at its own policy URL.
function accountTarget(
  account: CloudAccountRecord,
  { organizationId, gatewayId, baseUrl }: Candidate,
): Target | null {
  if (!account.accountId || account.modelGatewayEnforcementUnavailable)
    return null;
  const personal = account.personalOrganizationId === organizationId;
  const fields = modelGatewayAccountFields(account.entry);
  if (personal && fields.personalModelGatewayEnforcementUnavailable)
    return null;
  const policies = personal
    ? fields.personalModelGateways?.length
      ? fields.personalModelGateways
      : fields.personalModelGateway
        ? [fields.personalModelGateway]
        : []
    : account.enforcedSettings
        .filter((entry) => entry.organizationId === organizationId)
        .flatMap((entry) =>
          entry.policies.filter((policy) => policy.kind === 'model-gateway'),
        );
  const selected =
    gatewayId === undefined
      ? policies[0]
      : policies.find((policy) => policy.gatewayId === gatewayId);
  const url = normalizeModelGatewayBaseUrl(baseUrl);
  if (selected && url && normalizeModelGatewayBaseUrl(selected.baseUrl) === url)
    return { configured: true, kind: selected.gatewayKind };
  const membership = normalizeCanopyOrganizationSummaries(
    account.entry.organizations,
  ).find((org) => org.id === organizationId);
  return personal ||
    membership?.role === 'OWNER' ||
    membership?.role === 'ADMIN'
    ? { configured: false }
    : null;
}

async function resolveTarget(
  host: Pick<GatewayValidationHost, 'readAccount' | 'readDevice'>,
  input: Candidate,
  provisionalDeviceOrganizationId?: string,
): Promise<Target | null> {
  const account = await host.readAccount();
  if (account.kind !== 'ok' || account.policyUnavailable)
    throw new Error('Gateway policy unavailable');
  const record = account.record;
  if (!normalizeUuid(record?.personalOrganizationId)) {
    const device = await host.readDevice();
    const id = device?.organizationId ?? provisionalDeviceOrganizationId;
    if (id && id === normalizeUuid(input.organizationId)) {
      const url = normalizeModelGatewayBaseUrl(input.baseUrl);
      const config = device?.config;
      return config?.baseUrl &&
        url &&
        normalizeModelGatewayBaseUrl(config.baseUrl) === url
        ? { configured: true, kind: config.kind }
        : { configured: false };
    }
  }
  return record && accountTarget(record, input);
}

const unreachable: GatewayValidationVerdict = {
  valid: false,
  errorKind: 'unreachable',
};

async function probe(
  host: GatewayValidationHost,
  input: Candidate,
  target: Target,
  signal: AbortSignal,
): Promise<GatewayValidationVerdict> {
  const url = normalizeModelGatewayBaseUrl(input.baseUrl);
  const key = input.secret.trim();
  if (!url || !key || /[^\x20-\x7e]/.test(key))
    return { valid: false, errorKind: 'invalid' };
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    if (await host.isBlocked(url, target.configured)) return unreachable;
    const mock =
      typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__
        ? process.env.CANOPY_MOCK_LLM_BASE_URL?.trim()
        : undefined;
    const request = gatewayDiscoveryRequest(url, key, {
      kind: target.kind,
      requestBaseUrl: mock || url,
      userAgent: ibmBobUserAgent('desktop'),
    });
    deadline.throwIfAborted();
    const response = await host.send(request.url, {
      method: 'GET',
      headers: request.headers,
      redirect: 'error',
      signal: deadline,
    });
    if (
      !response.ok ||
      Number(response.headers.get('content-length')) >
        MODEL_GATEWAY_DISCOVERY_MAX_BYTES
    ) {
      void response.body?.cancel().catch(() => undefined);
      return {
        valid: false,
        errorKind: gatewayDiscoveryFailureStatus(
          url,
          target.kind,
          response.status,
          response.headers.get('content-type'),
        ),
      };
    }
    const body = await readBoundedCredentialResponse(
      response,
      'Gateway response too large',
      deadline,
      MODEL_GATEWAY_DISCOVERY_MAX_BYTES,
    );
    // Discovery accepts an empty catalog. Never return any model or error text.
    JSON.parse(new TextDecoder().decode(body));
    return { valid: true };
  } catch {
    // Network and parser errors can contain arbitrary portions of the secret.
    return unreachable;
  }
}

/**
 * CAN-10598 (G-2c): the custody decisions the gateway validate re-points at
 * once the custody is served: its account policy (`authorize`, main's
 * `authorizeModelGatewayCredential`) and its re-probe of a candidate key
 * (`core.integration.modelGateway.credential.probe`), whose typed refusals
 * it throws, and its device record, which replaces main's device file.
 */
export interface GatewayValidationCustody {
  readonly served: boolean;
  authorize(input: {
    readonly organizationId: string;
    readonly baseUrl: string;
    readonly gatewayId?: string;
  }): Promise<{ readonly kind: string }>;
  probe(
    params: {
      readonly organizationId: string;
      readonly baseUrl: string;
      readonly gatewayId?: string;
      readonly apiKey: string;
      readonly kind?: AiGatewayKind;
    },
    signal: AbortSignal,
  ): Promise<unknown>;
  readDevice(): Promise<
    | {
        readonly kind: 'ok';
        readonly organizationId: string;
        readonly gateway: { readonly baseUrl: string | null } | null;
        readonly gatewayKind: AiGatewayKind | null;
      }
    | ModelGatewayCustodyFailure
  >;
}

/** The custody's device record isn't the truth yet: today's port answers. */
class CustodyNotReady extends Error {}

function custodyDevice(
  custody: GatewayValidationCustody,
): () => Promise<GatewayDeviceRead> {
  return async () => {
    const read = await custody.readDevice();
    if (read.kind === 'notServed' || read.kind === 'notSeeded')
      throw new CustodyNotReady();
    if (read.kind !== 'ok') throw new Error('Gateway device unavailable');
    return {
      organizationId: read.organizationId,
      ...(read.gateway && {
        config: {
          baseUrl: read.gateway.baseUrl,
          ...(read.gatewayKind && { kind: read.gatewayKind }),
        },
      }),
    };
  };
}

const CUSTODY_CODES = MODEL_GATEWAY_CUSTODY_ERROR_CODES;

const outsidePolicy = (): CredentialProbeOutcome => ({
  kind: 'outside-account-policy',
  cause: new Error('Gateway not authorized'),
});
const policyUnavailable = (): CredentialProbeOutcome => ({
  kind: 'storage-unavailable',
  cause: new Error('Gateway policy unavailable'),
});

function custodyVerdict(result: unknown): GatewayValidationVerdict {
  const parsed = aiGatewayConnectionResultSchema.safeParse(result);
  if (!parsed.success) return unreachable;
  switch (parsed.data.status) {
    case 'connected':
      return { valid: true };
    case 'invalid_url':
    case 'key_required':
      return { valid: false, errorKind: 'invalid' };
    case 'unauthorized':
    case 'unreachable':
      return { valid: false, errorKind: parsed.data.status };
  }
}

/**
 * The gateway validate over the custody (KB #8225): its policy, then one
 * probe of the candidate, never stored. Until the custody is served, and
 * while it answers `notSeeded` (main's legacy files are still the truth),
 * `legacy`, today's port over the account authority and the device file,
 * answers instead, so nothing changes while the rows are reserved.
 */
export function createCustodyGatewayValidationPort(
  custody: GatewayValidationCustody,
  legacy: GatewayValidationPort,
): ModelGatewayCredentialPort {
  return {
    async validate(input, options): Promise<CredentialProbeOutcome> {
      const { signal } = options;
      signal.throwIfAborted();
      if (!custody.served) return legacy.validate(input, options);
      // A URL a second normalization changes (repeated `/v1`, q-4): the
      // custody's policy check normalizes it twice and its probe once, so
      // they'd name different URLs. Today's port, normalizing once for both,
      // answers it as it always has.
      const once = normalizeModelGatewayBaseUrl(input.baseUrl);
      if (once !== null && normalizeModelGatewayBaseUrl(once) !== once)
        return legacy.validate(input, options);
      // Today's target decision first, over the custody's device record: a
      // policy the account couldn't persist refuses before any send, and the
      // matched gateway's preset, a switched-off device gateway's included,
      // is the probe's kind.
      let matched: Awaited<ReturnType<GatewayValidationPort['resolveTarget']>>;
      try {
        matched = await legacy.resolveTarget(input, custodyDevice(custody));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CustodyNotReady)
          return legacy.validate(input, options);
        return policyUnavailable();
      }
      signal.throwIfAborted();
      if (!matched) return outsidePolicy();
      // A key no header can carry is never handed to the probe: as a blank
      // candidate it reads `invalid`, as today's port answers it.
      const sendable = !/[^\x20-\x7e]/.test(input.secret.trim());
      // Today's egress refusal, in today's order (after `invalid`): the
      // custody probe allows any configured device host, where a local-only
      // build refuses one outside its allow list before any send.
      if (once !== null && sendable && input.secret.trim()) {
        const blocked = await legacy
          .isBlocked(once, matched.configured)
          .catch(() => true);
        signal.throwIfAborted();
        if (blocked) return { kind: 'verdict', verdict: unreachable };
      }
      const target = {
        organizationId: input.organizationId,
        baseUrl: input.baseUrl,
        ...(input.gatewayId !== undefined && { gatewayId: input.gatewayId }),
      };
      const decided = await custody
        .authorize(target)
        .catch(() => ({ kind: 'storageUnavailable' }));
      signal.throwIfAborted();
      if (decided.kind === 'notServed' || decided.kind === 'notSeeded')
        return legacy.validate(input, options);
      if (decided.kind === 'outsideAccountPolicy') return outsidePolicy();
      if (decided.kind !== 'authorized') return policyUnavailable();
      let result: unknown;
      try {
        result = await custody.probe(
          {
            ...target,
            apiKey: sendable ? input.secret : '',
            ...(matched.kind !== undefined && { kind: matched.kind }),
          },
          signal,
        );
      } catch (error) {
        signal.throwIfAborted();
        const code =
          error instanceof CanopyOperationError
            ? error.payload.code
            : undefined;
        if (
          code === CUSTODY_CODES.notServed ||
          code === CUSTODY_CODES.notSeeded
        )
          return legacy.validate(input, options);
        if (code === MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE)
          return outsidePolicy();
        if (code === CUSTODY_CODES.storageUnavailable)
          return policyUnavailable();
        // Fixed text only, as today's port: never the probe's own error.
        return { kind: 'verdict', verdict: unreachable };
      }
      signal.throwIfAborted();
      return { kind: 'verdict', verdict: custodyVerdict(result) };
    },
  };
}

export function createGatewayValidationPort(
  host: GatewayValidationHost,
  provisionalDeviceOrganizationId?: string,
): GatewayValidationPort {
  return {
    resolveTarget: (input, readDevice) =>
      resolveTarget(
        { readAccount: () => host.readAccount(), readDevice },
        input,
        provisionalDeviceOrganizationId,
      ),
    isBlocked: (url, configured) => host.isBlocked(url, configured),
    async validate(input, { signal }): Promise<CredentialProbeOutcome> {
      signal.throwIfAborted();
      let target: Target | null;
      try {
        target = await resolveTarget(
          host,
          input,
          provisionalDeviceOrganizationId,
        );
      } catch {
        signal.throwIfAborted();
        return {
          kind: 'storage-unavailable',
          cause: new Error('Gateway policy unavailable'),
        };
      }
      signal.throwIfAborted();
      if (!target)
        return {
          kind: 'outside-account-policy',
          cause: new Error('Gateway not authorized'),
        };
      const verdict = await probe(host, input, target, signal);
      signal.throwIfAborted();
      return { kind: 'verdict', verdict };
    },
  };
}
