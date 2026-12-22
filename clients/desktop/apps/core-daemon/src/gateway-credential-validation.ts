import type {
  CloudAccountAuthorityRead,
  CloudAccountRecord,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type {
  CredentialProbeOutcome,
  ModelGatewayCredentialPort,
} from '@canopy/core-runtime/node/github';
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { normalizeCanopyOrganizationSummaries } from '@canopy/protocol/canopy-server/account-snapshot';
import { modelGatewayAccountFields } from '@canopy/protocol/canopy-server/org-enforced-parsing';
import type { LocalGatewayRead } from '@canopy/protocol/canopy-core';
import {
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
interface GatewayValidationHost {
  readAccount(): Promise<CloudAccountAuthorityRead>;
  readDevice(): Promise<LocalGatewayRead | null>;
  isBlocked(url: string, configured: boolean): Promise<boolean>;
  send: typeof fetch;
}
interface Target {
  kind?: AiGatewayKind;
  configured: boolean;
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
  host: GatewayValidationHost,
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

export function createGatewayValidationPort(
  host: GatewayValidationHost,
  provisionalDeviceOrganizationId?: string,
): ModelGatewayCredentialPort {
  return {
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
