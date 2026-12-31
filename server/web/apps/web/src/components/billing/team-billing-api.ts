import type { ModelLibraryUnlockSource } from '@canopy/protocol/billing';
import { TeamApiError } from '@canopy/ui-app/settings/organization/team-api';
import type { PaymentMethodSummary } from '@/lib/billing/payment-method-service';
import {
  isTopUpResult,
  isCreditsAutoTopUpSettingsResponse,
  type AutoTopUpSettingsInput,
  type CreditsAutoTopUpSettings,
  type TopUpResult,
} from '@/lib/billing-api-contracts';
import { fetchBackendUrl } from '@/lib/backend-api/base';

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readRecordString(value: unknown, key: string): string | null {
  if (!isRecord(value)) {
    return null;
  }
  const item = value[key];
  return typeof item === 'string' ? item : null;
}

async function readError(res: Response): Promise<TeamApiError> {
  let serverDetail: string | undefined;
  let code: string | undefined;
  try {
    const body: unknown = await res.json();
    serverDetail = readRecordString(body, 'error') ?? undefined;
    const details = isRecord(body) ? body.details : undefined;
    code =
      readRecordString(body, 'code') ??
      readRecordString(details, 'code') ??
      undefined;
  } catch {}
  return new TeamApiError(res.status, serverDetail, code);
}

async function parseJson<T>(
  res: Response,
  validate: (value: unknown) => value is T,
): Promise<T> {
  if (!res.ok) {
    throw await readError(res);
  }
  const body: unknown = await res.json();
  if (!validate(body)) {
    throw new TeamApiError(res.status, 'Invalid server response');
  }
  return body;
}

async function expectNoContent(res: Response): Promise<void> {
  if (!res.ok) {
    throw await readError(res);
  }
}

function isNullableString(value: unknown): boolean {
  return typeof value === 'string' || value === null;
}

function isNullableNumber(value: unknown): boolean {
  return typeof value === 'number' || value === null;
}

function isPaymentMethodSummary(value: unknown): value is PaymentMethodSummary {
  return (
    isRecord(value) &&
    isNullableString(value.brand) &&
    isNullableString(value.last4) &&
    isNullableNumber(value.expMonth) &&
    isNullableNumber(value.expYear)
  );
}

function isSetupIntentResponse(
  value: unknown,
): value is { clientSecret: string } {
  return isRecord(value) && typeof value.clientSecret === 'string';
}

export async function createOrgSetupIntent(
  orgId: string,
): Promise<{ clientSecret: string }> {
  const res = await fetchBackendUrl(
    `/account/organizations/${encodeURIComponent(orgId)}/billing/setup-intent`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
    },
  );
  return parseJson(res, isSetupIntentResponse);
}

export async function confirmOrgPaymentMethod(
  orgId: string,
  setupIntentId: string,
): Promise<PaymentMethodSummary> {
  const body = { setupIntentId };
  const res = await fetchBackendUrl(
    `/account/organizations/${encodeURIComponent(orgId)}/billing/payment-method/confirm`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    },
  );
  return parseJson(res, isPaymentMethodSummary);
}

export async function deleteOrgPaymentMethod(orgId: string): Promise<void> {
  const res = await fetchBackendUrl(
    `/account/organizations/${encodeURIComponent(orgId)}/billing/payment-method`,
    {
      method: 'DELETE',
      headers: { Accept: 'application/json' },
    },
  );
  await expectNoContent(res);
}

function creditsBase(orgId?: string): string {
  return orgId
    ? `/account/organizations/${encodeURIComponent(orgId)}/billing/credits`
    : '/account/billing/credits';
}

export async function topUpCredits(
  orgId: string | undefined,
  amountUsd: number,
  attempt?: { requestId: string; source?: ModelLibraryUnlockSource },
): Promise<TopUpResult> {
  const res = await fetchBackendUrl(`${creditsBase(orgId)}/top-up`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ amountUsd, ...attempt }),
  });
  return parseJson(res, isTopUpResult);
}

export async function updateAutoTopUp(
  orgId: string | undefined,
  input: AutoTopUpSettingsInput,
): Promise<CreditsAutoTopUpSettings> {
  const res = await fetchBackendUrl(`${creditsBase(orgId)}/auto-top-up`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(input),
  });
  return parseJson(res, isCreditsAutoTopUpSettingsResponse);
}
