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
import { readDeviceWithLegacyFallback } from './device-gateway-legacy-fallback';

declare const __CANOPY_E2E__: boolean | undefined;

type Candidate = Parameters<ModelGatewayCredentialPort['validate']>[0];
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

export interface GatewayValidationPort extends ModelGatewayCredentialPort {
  resolveTarget(
    input: Candidate,
    readDevice: ReadDevice,
  ): Promise<{
    readonly kind?: AiGatewayKind;
    readonly configured: boolean;
  } | null>;
  isBlocked(url: string, configured: boolean): Promise<boolean>;
}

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
    JSON.parse(new TextDecoder().decode(body));
    return { valid: true };
  } catch {
    return unreachable;
  }
}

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

class CustodyNotReady extends Error {}

function heldDevice(
  read: Awaited<ReturnType<GatewayValidationCustody['readDevice']>>,
): GatewayDeviceRead {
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
}

function custodyDevice(
  custody: GatewayValidationCustody,
): () => Promise<GatewayDeviceRead> {
  return async () => heldDevice(await custody.readDevice());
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

export function createCustodyGatewayValidationPort(
  custody: GatewayValidationCustody,
  legacy: GatewayValidationPort,
): ModelGatewayCredentialPort {
  type Options = Parameters<ModelGatewayCredentialPort['validate']>[1];
  async function validate(
    input: Candidate,
    options: Options,
    retried: boolean,
  ): Promise<CredentialProbeOutcome> {
    const { signal } = options;
    signal.throwIfAborted();
    if (!custody.served) return legacy.validate(input, options);
    const notReady = async (): Promise<CredentialProbeOutcome> => {
      const outcome = await legacy.validate(input, options);
      return outcome.kind === 'outside-account-policy' && !retried
        ? validate(input, options, true)
        : outcome;
    };
    const endpoint = normalizeModelGatewayBaseUrl(input.baseUrl);
    let matched: Awaited<ReturnType<GatewayValidationPort['resolveTarget']>>;
    try {
      matched = await legacy.resolveTarget(input, custodyDevice(custody));
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CustodyNotReady) return notReady();
      return policyUnavailable();
    }
    signal.throwIfAborted();
    if (!matched) return outsidePolicy();
    const sendable = !/[^\x20-\x7e]/.test(input.secret.trim());
    if (endpoint !== null && sendable && input.secret.trim()) {
      const blocked = await legacy
        .isBlocked(endpoint, matched.configured)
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
      return notReady();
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
        error instanceof CanopyOperationError ? error.payload.code : undefined;
      if (code === CUSTODY_CODES.notServed || code === CUSTODY_CODES.notSeeded)
        return notReady();
      if (code === MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE)
        return outsidePolicy();
      if (code === CUSTODY_CODES.storageUnavailable) return policyUnavailable();
      return { kind: 'verdict', verdict: unreachable };
    }
    signal.throwIfAborted();
    return { kind: 'verdict', verdict: custodyVerdict(result) };
  }
  return {
    validate: (input, options) => validate(input, options, false),
  };
}

export function createDaemonGatewayValidationPort(
  host: Omit<GatewayValidationHost, 'readDevice'> & {
    readDeviceFile(): Promise<LocalGatewayRead | null>;
    readonly custody?: GatewayValidationCustody;
  },
  provisionalDeviceOrganizationId?: string,
): ModelGatewayCredentialPort {
  const { custody } = host;
  const readDevice: ReadDevice = custody
    ? async () => {
        const read = await readDeviceWithLegacyFallback(
          () => custody.readDevice(),
          () => host.readDeviceFile(),
        );
        return read.source === 'file' ? read.file : heldDevice(read.held);
      }
    : () => host.readDeviceFile();
  const legacy = createGatewayValidationPort(
    {
      readAccount: () => host.readAccount(),
      readDevice,
      isBlocked: (url, configured) => host.isBlocked(url, configured),
      send: host.send,
    },
    provisionalDeviceOrganizationId,
  );
  return custody ? createCustodyGatewayValidationPort(custody, legacy) : legacy;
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
