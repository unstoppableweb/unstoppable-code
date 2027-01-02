import { BRAND } from '@canopy/brand/current';
import type { SettingsPaymentHandoffFailure } from '@canopy/protocol/settings';
import { getCanopyCloudCredentials } from '../lib/canopy-cloud-account-store';
import { isRecord } from '../lib/type-guards';
import { openExternalGuarded } from '../lib/open-external';
import {
  requestCanopyCloudJson,
  type CanopyCloudCredentialContext,
} from './client';
import { getCanopyCloudBaseUrl } from './config';

export interface OpenAuthenticatedCloudPageOptions {
  credentialContext?: CanopyCloudCredentialContext;
  requireAuthentication?: boolean;
}

export interface OpenStrictAuthenticatedCloudPageOptions extends OpenAuthenticatedCloudPageOptions {
  credentialContext: CanopyCloudCredentialContext;
  requireAuthentication: true;
}

export interface OpenLegacyAuthenticatedCloudPageOptions extends OpenAuthenticatedCloudPageOptions {
  requireAuthentication?: false;
}

export type StrictAuthenticatedCloudPageFailure = Exclude<
  SettingsPaymentHandoffFailure,
  'forbidden'
>;

export type StrictAuthenticatedCloudPageResult =
  | { ok: true }
  | { ok: false; reason: StrictAuthenticatedCloudPageFailure };

const AUTH_LINK_MINT_PATH = `/api/v1/${BRAND.web.apiNamespace}/auth-link`;

export function openAuthenticatedCloudPage(
  path: string,
  options: OpenStrictAuthenticatedCloudPageOptions,
): Promise<StrictAuthenticatedCloudPageResult>;
export function openAuthenticatedCloudPage(
  path: string,
  options?: OpenLegacyAuthenticatedCloudPageOptions,
): Promise<boolean>;
export async function openAuthenticatedCloudPage(
  path: string,
  options: OpenAuthenticatedCloudPageOptions = {},
): Promise<boolean | StrictAuthenticatedCloudPageResult> {
  if (options.requireAuthentication === true) {
    if (!options.credentialContext) {
      normalizeCloudPagePath(path);
      return { ok: false, reason: 'unavailable' };
    }
    return openStrictAuthenticatedCloudPage(path, options.credentialContext);
  }
  return openCloudPageWithFallback(path, options.credentialContext);
}

export async function mintAuthenticatedCloudPageUrl(
  path: string,
  credentialContext?: CanopyCloudCredentialContext,
): Promise<string | null> {
  const normalizedPath = normalizeCloudPagePath(path);
  try {
    const payload = await requestCanopyCloudJson<unknown>(AUTH_LINK_MINT_PATH, {
      method: 'POST',
      body: JSON.stringify({ redirectPath: normalizedPath }),
      ...(credentialContext ? { credentialContext } : {}),
    });
    return isRecord(payload) &&
      typeof payload.url === 'string' &&
      isTrustedConsumeUrl(
        payload.url,
        () => credentialContext?.baseUrl ?? getCanopyCloudBaseUrl(),
      )
      ? payload.url
      : null;
  } catch {
    return null;
  }
}

async function openCloudPageWithFallback(
  path: string,
  credentialContext: CanopyCloudCredentialContext | undefined,
): Promise<boolean> {
  const normalizedPath = normalizeCloudPagePath(path);
  const baseUrl = (): string =>
    credentialContext?.baseUrl ?? getCanopyCloudBaseUrl();

  const openUnauthenticated = async (): Promise<boolean> => {
    try {
      await openExternalGuarded(`${baseUrl()}${normalizedPath}`);
      return true;
    } catch {
      return false;
    }
  };

  const url = await mintAuthenticatedCloudPageUrl(
    normalizedPath,
    credentialContext,
  );
  if (url === null) return openUnauthenticated();
  try {
    await openExternalGuarded(url);
    return true;
  } catch {
    return openUnauthenticated();
  }
}

export async function openStrictAuthenticatedCloudPage(
  path: string,
  credentialContext: CanopyCloudCredentialContext,
): Promise<StrictAuthenticatedCloudPageResult> {
  const normalizedPath = normalizeCloudPagePath(path);
  const accountId = credentialContext.account?.id;
  if (!accountId) {
    return { ok: false, reason: 'unavailable' };
  }
  if (!(await isCredentialStillCurrent(credentialContext, accountId))) {
    return { ok: false, reason: 'identity_changed' };
  }

  let payload: unknown;
  try {
    payload = await requestCanopyCloudJson<unknown>(AUTH_LINK_MINT_PATH, {
      method: 'POST',
      body: JSON.stringify({ redirectPath: normalizedPath }),
      credentialContext,
    });
  } catch {
    return { ok: false, reason: 'failed' };
  }
  if (
    !isRecord(payload) ||
    typeof payload.url !== 'string' ||
    !isTrustedConsumeUrl(payload.url, () => credentialContext.baseUrl)
  ) {
    return { ok: false, reason: 'failed' };
  }

  if (!(await isCredentialStillCurrent(credentialContext, accountId))) {
    return { ok: false, reason: 'identity_changed' };
  }
  try {
    await openExternalGuarded(payload.url);
  } catch {
    return { ok: false, reason: 'browser_failed' };
  }
  return { ok: true };
}

export async function isPaymentHandoffAvailable(
  accountId: string,
): Promise<boolean> {
  if (accountId.length === 0) return false;
  try {
    const credentials = await getCanopyCloudCredentials();
    return credentials.account?.id === accountId;
  } catch {
    return false;
  }
}

async function isCredentialStillCurrent(
  credentialContext: CanopyCloudCredentialContext,
  accountId: string,
): Promise<boolean> {
  try {
    const current = await getCanopyCloudCredentials();
    return (
      current.account?.id === accountId &&
      originOf(current.baseUrl) !== null &&
      originOf(current.baseUrl) === originOf(credentialContext.baseUrl)
    );
  } catch {
    return false;
  }
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isTrustedConsumeUrl(url: string, baseUrl: () => string): boolean {
  let baseOrigin: string;
  try {
    baseOrigin = new URL(baseUrl()).origin;
  } catch {
    return false;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    return !parsed.username && !parsed.password && parsed.origin === baseOrigin;
  } catch {
    return false;
  }
}

function normalizeCloudPagePath(path: string): string {
  const trimmed = typeof path === 'string' ? path.trim() : '';
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\')
  ) {
    throw new Error(
      'openAuthenticatedCloudPage requires a same-origin path starting with "/"',
    );
  }
  return trimmed;
}
