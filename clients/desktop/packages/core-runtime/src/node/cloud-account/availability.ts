import {
  AI_CREDITS_WORK_OWNER_HEADER,
  type WorkOwner,
} from '@canopy/protocol/llm-gateway';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  cloudAccountSnapshotProvenance,
  type CloudAccountAuthority,
  type CloudAccountAuthorityRead,
} from './authority';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
  type CloudAccountRecord,
} from './record';
import type { CloudAccountSessionProbe } from './session';

export type CloudPolicyUnknownReason =
  | 'inactive'
  | 'unavailable'
  | 'owner-unknown'
  | 'policy-unavailable'
  | 'session-expired';

export type CloudModelPolicyAnswer =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'blocked'; readonly organizationId: string | null }
  | { readonly kind: 'unknown'; readonly reason: CloudPolicyUnknownReason };

export function cloudAccountExecutionUnknownReason(
  read: CloudAccountAuthorityRead,
  owner: WorkOwner | null,
): CloudPolicyUnknownReason | null {
  return accountPolicyUnknownReason(read, owner, false);
}

export function cloudAccountBrokerPresentationUnknownReason(
  read: CloudAccountAuthorityRead,
  owner: WorkOwner | null,
): CloudPolicyUnknownReason | null {
  return accountPolicyUnknownReason(read, owner, true);
}

function accountPolicyUnknownReason(
  read: CloudAccountAuthorityRead,
  owner: WorkOwner | null,
  allowUnverifiedCredential: boolean,
): CloudPolicyUnknownReason | null {
  if (read.kind === 'inactive') return 'inactive';
  if (read.kind !== 'ok') return 'unavailable';
  if (read.sessionExpired) return 'session-expired';
  const proof =
    read.provenance ??
    (read.record
      ? cloudAccountSnapshotProvenance(read.record, read.credentialGeneration)
      : undefined);
  if (
    !hasCloudAccountCredential(read.record) ||
    !proof ||
    proof.credentialGeneration !== read.credentialGeneration ||
    (proof.credential !== 'accepted' &&
      !(allowUnverifiedCredential && proof.credential === 'unknown')) ||
    !proof.membership ||
    !proof.policy ||
    read.record.modelPolicyEnforcementUnavailable
  )
    return 'policy-unavailable';
  if (
    owner?.kind === 'organization' &&
    !read.record.organizationIds.includes(
      owner.organizationId.trim().toLowerCase(),
    )
  )
    return 'owner-unknown';
  return null;
}

export function evaluateCloudModelPolicy(input: {
  readonly read: CloudAccountAuthorityRead;
  readonly owner: WorkOwner | null;
  readonly scope: 'owner' | 'union';
  readonly governedModelId: string;
  readonly mode?: 'admission' | 'presentation';
  readonly exemptOrganizationId?: string;
}): CloudModelPolicyAnswer {
  const { read } = input;
  const unknown =
    input.mode === 'presentation'
      ? cloudAccountBrokerPresentationUnknownReason(read, input.owner)
      : cloudAccountExecutionUnknownReason(read, input.owner);
  if (unknown) return { kind: 'unknown', reason: unknown };
  if (read.kind === 'inactive') return { kind: 'unknown', reason: 'inactive' };
  if (read.kind !== 'ok') return { kind: 'unknown', reason: 'unavailable' };
  if (read.sessionExpired)
    return { kind: 'unknown', reason: 'session-expired' };
  const record = read.record;
  if (!record) return { kind: 'unknown', reason: 'policy-unavailable' };
  if (
    input.owner?.kind === 'organization' &&
    !record.organizationIds.includes(
      input.owner.organizationId.trim().toLowerCase(),
    )
  )
    return { kind: 'unknown', reason: 'owner-unknown' };
  if (input.scope === 'owner' && !input.owner)
    return { kind: 'unknown', reason: 'owner-unknown' };
  if (input.scope === 'owner' && input.owner?.kind === 'personal')
    return { kind: 'allowed' };
  if (record.modelPolicyEnforcementUnavailable)
    return { kind: 'unknown', reason: 'policy-unavailable' };
  const ownerOrganization =
    input.scope === 'owner' && input.owner?.kind === 'organization'
      ? input.owner.organizationId.trim().toLowerCase()
      : null;
  const exempt = input.exemptOrganizationId?.trim().toLowerCase();
  for (const setting of record.enforcedSettings) {
    const organizationId = setting.organizationId.trim().toLowerCase();
    if (ownerOrganization !== null && organizationId !== ownerOrganization)
      continue;
    if (exempt && organizationId === exempt) continue;
    for (const policy of setting.policies) {
      if (policy.kind !== 'model-policy') continue;
      if (
        policy.blockedModelIds.includes(input.governedModelId) ||
        !policy.reviewedModelIds.includes(input.governedModelId)
      )
        return { kind: 'blocked', organizationId: organizationId || null };
    }
  }
  return { kind: 'allowed' };
}

export function cloudAccountMayRequireGateway(
  record: CloudAccountRecord,
  owner: WorkOwner | null,
): boolean {
  const personalOrganization = record.personalOrganizationId?.toLowerCase();
  const governs = (organizationId: string | null | undefined): boolean =>
    record.enforcedSettings.some(
      (setting) =>
        (organizationId === null ||
          setting.organizationId.trim().toLowerCase() === organizationId) &&
        (setting.modelGatewayEnforcementUnavailable === true ||
          setting.policies.some(
            (policy) => policy.kind === 'model-gateway' && policy.enforced,
          )),
    );
  const personalGateway: unknown = record.entry.personalModelGateway;
  const personal =
    record.entry.personalModelGatewayEnforcementUnavailable === true ||
    (typeof personalGateway === 'object' &&
      personalGateway !== null &&
      Reflect.get(personalGateway, 'enforced') === true) ||
    (personalOrganization !== undefined && governs(personalOrganization));
  if (owner?.kind === 'personal') return personal;
  if (record.modelGatewayEnforcementUnavailable) return true;
  if (owner?.kind === 'organization')
    return governs(owner.organizationId.trim().toLowerCase());
  return personal || governs(null);
}

export type CloudAiCreditsUnknownReason =
  | 'inactive'
  | 'unavailable'
  | 'offline'
  | 'rejected'
  | 'forbidden'
  | 'session-expired'
  | 'owner-unknown'
  | 'policy-unavailable';

export type CloudAiCreditsAvailability =
  | {
      readonly kind: 'spendable';
      readonly source: 'personal' | 'organization';
      readonly accountId: string | null;
      readonly credentialGeneration: number;
    }
  | {
      readonly kind: 'not-spendable';
      readonly reason:
        | 'signed-out'
        | 'guest'
        | 'no-cloud-account'
        | 'exhausted';
    }
  | { readonly kind: 'unknown'; readonly reason: CloudAiCreditsUnknownReason };

export interface CloudJsonResponse {
  readonly status: number;
  readonly body: unknown;
}

export type CloudJsonRequest = (input: {
  readonly path: string;
  readonly apiKey: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}) => Promise<CloudJsonResponse>;

function subscriptionDecoded(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    typeof Reflect.get(body, 'active') === 'boolean'
  );
}

function field(body: unknown, name: string): unknown {
  return typeof body === 'object' && body !== null
    ? Reflect.get(body, name)
    : undefined;
}

function unknownReason(status: number): CloudAiCreditsUnknownReason {
  if (status === 401) return 'rejected';
  if (status === 403) return 'forbidden';
  return 'offline';
}

function classifyFailure(
  status: number,
): CloudAiCreditsUnknownReason | 'no-cloud-account' {
  if (status === 401) return 'rejected';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'no-cloud-account';
  return 'offline';
}

export type CloudAiCreditsSubscriptionAnswer =
  | {
      readonly kind: 'ok';
      readonly active: boolean;
      readonly plan: string | null;
      readonly status: string | null;
    }
  | {
      readonly kind: 'none';
      readonly reason: 'signed-out' | 'no-cloud-account';
    }
  | { readonly kind: 'unknown'; readonly reason: CloudAiCreditsUnknownReason };

export interface CloudAiCreditsAvailabilityService {
  subscription(signal?: AbortSignal): Promise<CloudAiCreditsSubscriptionAnswer>;
  load(
    owner: WorkOwner | null,
    signal?: AbortSignal,
  ): Promise<CloudAiCreditsAvailability>;
}

export function createCloudAiCreditsAvailability(options: {
  readonly authority: CloudAccountAuthority;
  readonly request: CloudJsonRequest;
  readonly organizationNamespace: string;
}): CloudAiCreditsAvailabilityService {
  const settled: CloudJsonRequest = (input) =>
    options.request(input).catch(() => ({ status: 0, body: null }));

  function outlivedAsker(
    probe: CloudAccountSessionProbe,
    askedGeneration: number,
    latest: CloudAccountAuthorityRead,
  ): boolean {
    return (
      latest.kind !== 'ok' ||
      latest.credentialGeneration !== askedGeneration ||
      options.authority.isProbeSuperseded(probe)
    );
  }

  async function balance(
    apiKey: string,
    owner: WorkOwner,
    signal?: AbortSignal,
  ): Promise<
    | {
        readonly kind: 'ok';
        readonly eligible: boolean;
        readonly personalEligible: boolean;
      }
    | { readonly kind: 'failed'; readonly status: number }
  > {
    const response = await settled({
      path: '/api/v1/ai-credits/balance',
      apiKey,
      headers: {
        [AI_CREDITS_WORK_OWNER_HEADER]: serializeWorkspaceContext(owner),
      },
      ...(signal ? { signal } : {}),
    });
    if (response.status < 200 || response.status > 299)
      return { kind: 'failed', status: response.status };
    const credits = field(response.body, 'credits');
    if (typeof credits !== 'number' || !Number.isFinite(credits))
      return { kind: 'failed', status: 0 };
    const poolForOwner =
      owner.kind === 'organization' &&
      field(field(response.body, 'orgPool'), 'orgId') === owner.organizationId;
    const eligible = field(response.body, 'eligible');
    if (poolForOwner && typeof eligible !== 'boolean')
      return { kind: 'failed', status: 0 };
    const personalEligible = credits > 0;
    return {
      kind: 'ok',
      eligible: poolForOwner ? eligible === true : personalEligible,
      personalEligible,
    };
  }

  async function organization(
    apiKey: string,
    organizationId: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: 'ok'; readonly spendable: boolean }
    | { readonly kind: 'failed'; readonly status: number }
  > {
    const response = await settled({
      path: `/api/v1/${options.organizationNamespace}/organizations/${encodeURIComponent(organizationId)}/billing/credits/spendable`,
      apiKey,
      ...(signal ? { signal } : {}),
    });
    if (response.status === 404) return { kind: 'ok', spendable: false };
    if (response.status < 200 || response.status > 299)
      return { kind: 'failed', status: response.status };
    const headroom = field(response.body, 'hasSpendableHeadroom');
    return typeof headroom === 'boolean'
      ? { kind: 'ok', spendable: headroom }
      : { kind: 'failed', status: 0 };
  }

  async function subscription(
    signal?: AbortSignal,
  ): Promise<CloudAiCreditsSubscriptionAnswer> {
    const probe = options.authority.beginProbe();
    const read = await options.authority.read();
    if (read.kind === 'inactive')
      return { kind: 'unknown', reason: 'inactive' };
    if (read.kind !== 'ok') return { kind: 'unknown', reason: 'unavailable' };
    if (!hasCloudAccountCredential(read.record))
      return { kind: 'none', reason: 'signed-out' };
    if (read.sessionExpired)
      return { kind: 'unknown', reason: 'session-expired' };
    try {
      const response = await options.request({
        path: '/api/v1/ai-credits/subscription',
        apiKey: read.record.apiKey,
        ...(signal ? { signal } : {}),
      });
      const failed = response.status < 200 || response.status > 299;
      if (response.status === 401)
        await options.authority.recordCredentialRejected(
          read.credentialGeneration,
          'rejected',
          probe,
        );
      const reason = failed ? classifyFailure(response.status) : null;
      if (reason !== null && reason !== 'no-cloud-account')
        return { kind: 'unknown', reason };
      const latest = await options.authority.read();
      if (
        outlivedAsker(probe, read.credentialGeneration, latest) ||
        cloudAccountExecutionUnknownReason(latest, null)
      )
        return { kind: 'unknown', reason: 'unavailable' };
      if (reason === 'no-cloud-account') return { kind: 'none', reason };
      if (!subscriptionDecoded(response.body))
        return { kind: 'unknown', reason: 'offline' };
      const plan = field(response.body, 'plan');
      const status = field(response.body, 'status');
      return {
        kind: 'ok',
        active: field(response.body, 'active') === true,
        plan: typeof plan === 'string' ? plan : null,
        status: typeof status === 'string' ? status : null,
      };
    } catch {
      return { kind: 'unknown', reason: 'offline' };
    }
  }

  return {
    subscription,
    load: async (owner, signal): Promise<CloudAiCreditsAvailability> => {
      const probe = options.authority.beginProbe();
      const read = await options.authority.read();
      if (read.kind === 'inactive')
        return { kind: 'unknown', reason: 'inactive' };
      if (read.kind !== 'ok') return { kind: 'unknown', reason: 'unavailable' };
      const record = read.record;
      if (!hasCloudAccountCredential(record))
        return { kind: 'not-spendable', reason: 'signed-out' };
      if (read.sessionExpired)
        return { kind: 'unknown', reason: 'session-expired' };
      if (!owner) return { kind: 'unknown', reason: 'owner-unknown' };
      const unknown = cloudAccountExecutionUnknownReason(read, null);
      if (unknown) return { kind: 'unknown', reason: unknown };
      const spendable = {
        accountId: record.accountId,
        credentialGeneration: read.credentialGeneration,
      };
      const member =
        owner.kind === 'organization' &&
        record.organizationIds.includes(
          owner.organizationId.trim().toLowerCase(),
        );
      try {
        const [personal, subscriptionRead, pool] = await Promise.all([
          balance(record.apiKey, owner, signal),
          settled({
            path: '/api/v1/ai-credits/subscription',
            apiKey: record.apiKey,
            ...(signal ? { signal } : {}),
          }),
          member && owner.kind === 'organization'
            ? organization(record.apiKey, owner.organizationId, signal)
            : Promise.resolve(null),
        ]);
        const statuses = [
          personal.kind === 'failed' ? personal.status : 200,
          subscriptionRead.status,
          pool?.kind === 'failed' ? pool.status : 200,
        ];
        const refusal = statuses.includes(401)
          ? 401
          : statuses.includes(403)
            ? 403
            : null;
        if (refusal !== null) {
          if (refusal === 401)
            await options.authority.recordCredentialRejected(
              read.credentialGeneration,
              'rejected',
              probe,
            );
          return { kind: 'unknown', reason: unknownReason(refusal) };
        }
        const latest = await options.authority.read();
        const unknown = cloudAccountExecutionUnknownReason(latest, null);
        if (unknown) return { kind: 'unknown', reason: unknown };
        if (outlivedAsker(probe, read.credentialGeneration, latest))
          return { kind: 'unknown', reason: 'unavailable' };
        const ownerUnknown = cloudAccountExecutionUnknownReason(latest, owner);
        const subscriptionFailed =
          subscriptionRead.status < 200 || subscriptionRead.status > 299
            ? subscriptionRead.status
            : !subscriptionDecoded(subscriptionRead.body)
              ? 0
              : null;
        const personalFailed =
          personal.kind === 'failed' ? personal.status : subscriptionFailed;
        const noCloudAccount =
          (personal.kind === 'failed' && personal.status === 404) ||
          subscriptionFailed === 404;
        if (!ownerUnknown && pool?.kind === 'ok' && pool.spendable)
          return { kind: 'spendable', source: 'organization', ...spendable };
        if (
          personalFailed === null &&
          personal.kind === 'ok' &&
          (ownerUnknown ? personal.personalEligible : personal.eligible)
        )
          return { kind: 'spendable', source: 'personal', ...spendable };
        if (ownerUnknown) return { kind: 'unknown', reason: ownerUnknown };
        if (owner.kind === 'organization' && pool === null)
          return { kind: 'unknown', reason: 'unavailable' };
        if (personalFailed !== null && !noCloudAccount)
          return { kind: 'unknown', reason: unknownReason(personalFailed) };
        if (pool?.kind === 'failed')
          return { kind: 'unknown', reason: unknownReason(pool.status) };
        if (noCloudAccount)
          return isGuestCloudAccount(record)
            ? { kind: 'not-spendable', reason: 'guest' }
            : { kind: 'not-spendable', reason: 'no-cloud-account' };
        return { kind: 'not-spendable', reason: 'exhausted' };
      } catch {
        return { kind: 'unknown', reason: 'offline' };
      }
    },
  };
}
