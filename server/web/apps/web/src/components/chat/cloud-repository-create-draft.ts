import {
  DEFAULT_ADD_PROJECT_SOURCE,
  isAddProjectSource,
  type AddProjectSource,
} from './add-project-param';
import { GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH } from '@/lib/cloud/cloud-repository-contracts';
import { isCanonicalGitHubId } from '@/lib/github/cloud-connection-contracts';
import {
  GITHUB_REPOSITORY_NAME_MAX_LENGTH,
  GITHUB_REPOSITORY_URL_MAX_LENGTH,
} from '@/lib/github/repository-url';
import { isCanonicalUuid } from '@/lib/uuid';

export const REPOSITORY_CREATE_DRAFT_STORAGE_PREFIX =
  'canopy:cloud-repository-create:v1:';

const RECORD_VERSION = 1;
const USER_KEY_MAX_LENGTH = 256;
export const REPOSITORY_CREATE_CLAIM_REQUEST_MAX_LENGTH = 4096;

export interface RepositoryCreateDraftInputs {
  readonly projectName?: string;
  readonly installationId?: string;
  readonly providerRepoId?: string;
  readonly url?: string;
  readonly newRepoName?: string;
  readonly newRepoPrivate?: boolean;
  readonly newRepoDescription?: string;
}

export interface RepositoryCreateClaim {
  readonly externalId: string;
  readonly canonicalRequest: string;
}

export interface RepositoryCreateDraft {
  readonly source: AddProjectSource;
  readonly inputs: RepositoryCreateDraftInputs;
  readonly claim: RepositoryCreateClaim | null;
}

export interface RepositoryCreateDraftPatch {
  readonly source?: AddProjectSource;
  readonly inputs?: RepositoryCreateDraftInputs;
  readonly claim?: RepositoryCreateClaim | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(record: Record<string, unknown>, name: string): unknown {
  return Reflect.get(record, name);
}

function boundedString(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.length <= maxLength ? value : null;
}

const AUTHORITY = /^(?:[a-z][a-z0-9+.-]*:)?\/*([^/?#]*)/i;

function asUrlParserSees(value: string): string {
  let result = '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) continue;
    result += character === '\\' ? '/' : character;
  }
  return result;
}

function carriesCredentials(value: string): boolean {
  return AUTHORITY.exec(asUrlParserSees(value))?.[1]?.includes('@') === true;
}

function sanitizeInputs(value: unknown): RepositoryCreateDraftInputs {
  if (!isRecord(value)) return {};
  const projectName = boundedString(field(value, 'projectName'), 256);
  const installationId = field(value, 'installationId');
  const providerRepoId = field(value, 'providerRepoId');
  const url = boundedString(
    field(value, 'url'),
    GITHUB_REPOSITORY_URL_MAX_LENGTH,
  );
  const newRepoName = boundedString(
    field(value, 'newRepoName'),
    GITHUB_REPOSITORY_NAME_MAX_LENGTH,
  );
  const newRepoPrivate = field(value, 'newRepoPrivate');
  const newRepoDescription = boundedString(
    field(value, 'newRepoDescription'),
    GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH,
  );
  return {
    ...(projectName === null ? {} : { projectName }),
    ...(isCanonicalGitHubId(installationId) ? { installationId } : {}),
    ...(isCanonicalGitHubId(providerRepoId) ? { providerRepoId } : {}),
    ...(url !== null && !carriesCredentials(url) ? { url } : {}),
    ...(newRepoName === null ? {} : { newRepoName }),
    ...(typeof newRepoPrivate === 'boolean' ? { newRepoPrivate } : {}),
    ...(newRepoDescription === null ? {} : { newRepoDescription }),
  };
}

function sanitizeClaim(value: unknown): RepositoryCreateClaim | null {
  if (!isRecord(value)) return null;
  const externalId = field(value, 'externalId');
  const canonicalRequest = boundedString(
    field(value, 'canonicalRequest'),
    REPOSITORY_CREATE_CLAIM_REQUEST_MAX_LENGTH,
  );
  return typeof externalId === 'string' &&
    isCanonicalUuid(externalId) &&
    canonicalRequest !== null &&
    canonicalRequest !== ''
    ? { externalId, canonicalRequest }
    : null;
}

function isUsableUserKey(userKey: string): boolean {
  return userKey.trim() !== '' && userKey.length <= USER_KEY_MAX_LENGTH;
}

function storageKey(userKey: string): string {
  return `${REPOSITORY_CREATE_DRAFT_STORAGE_PREFIX}${encodeURIComponent(userKey)}`;
}

function sessionStore(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

const unsavedClaims = new Map<string, RepositoryCreateClaim | null>();

export function readRepositoryCreateDraft(
  userKey: string,
): RepositoryCreateDraft | null {
  const store = sessionStore();
  if (store === null || !isUsableUserKey(userKey)) return null;
  let raw: string | null;
  try {
    raw = store.getItem(storageKey(userKey));
  } catch {
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    field(parsed, 'v') !== RECORD_VERSION ||
    field(parsed, 'userKey') !== userKey
  ) {
    return null;
  }
  const source = field(parsed, 'source');
  if (!isAddProjectSource(source)) return null;
  return {
    source,
    inputs: sanitizeInputs(field(parsed, 'inputs')),
    claim: sanitizeClaim(field(parsed, 'claim')),
  };
}

export function readRepositoryCreateClaim(
  userKey: string,
): RepositoryCreateClaim | null {
  if (!isUsableUserKey(userKey)) return null;
  const unsaved = unsavedClaims.get(userKey);
  if (unsaved !== undefined) return unsaved;
  return readRepositoryCreateDraft(userKey)?.claim ?? null;
}

function nextClaim(
  current: RepositoryCreateClaim | null,
  patched: RepositoryCreateClaim | null | undefined,
): RepositoryCreateClaim | null {
  if (patched === undefined) return current;
  if (patched === null) return null;
  return sanitizeClaim(patched) ?? current;
}

export function writeRepositoryCreateDraft(
  userKey: string,
  patch: RepositoryCreateDraftPatch,
): RepositoryCreateDraft | null {
  if (!isUsableUserKey(userKey)) return null;
  const current = readRepositoryCreateDraft(userKey);
  const next: RepositoryCreateDraft = {
    source:
      patch.source !== undefined && isAddProjectSource(patch.source)
        ? patch.source
        : (current?.source ?? DEFAULT_ADD_PROJECT_SOURCE),
    inputs:
      patch.inputs === undefined
        ? (current?.inputs ?? {})
        : sanitizeInputs(patch.inputs),
    claim: nextClaim(readRepositoryCreateClaim(userKey), patch.claim),
  };
  const store = sessionStore();
  try {
    if (store === null) throw new Error('session storage is unavailable');
    store.setItem(
      storageKey(userKey),
      JSON.stringify({ v: RECORD_VERSION, userKey, ...next }),
    );
  } catch {
    if (patch.claim !== undefined) unsavedClaims.set(userKey, next.claim);
    return null;
  }
  unsavedClaims.delete(userKey);
  return next;
}

export function clearRepositoryCreateDraft(userKey: string): void {
  if (!isUsableUserKey(userKey)) return;
  unsavedClaims.delete(userKey);
  const store = sessionStore();
  if (store === null) return;
  try {
    store.removeItem(storageKey(userKey));
  } catch {
    unsavedClaims.set(userKey, null);
  }
}

export function clearRepositoryCreateDraftForClaim(
  userKey: string,
  externalId: string,
): void {
  if (readRepositoryCreateClaim(userKey)?.externalId !== externalId) return;
  clearRepositoryCreateDraft(userKey);
}

export function discardUnclaimedRepositoryCreateDraft(userKey: string): void {
  if (readRepositoryCreateClaim(userKey) !== null) return;
  clearRepositoryCreateDraft(userKey);
}

export function purgeRepositoryCreateDraftsExcept(
  userKey: string | null,
): void {
  for (const key of [...unsavedClaims.keys()]) {
    if (key !== userKey) unsavedClaims.delete(key);
  }
  const store = sessionStore();
  if (store === null) return;
  const keep =
    userKey !== null && isUsableUserKey(userKey) ? storageKey(userKey) : null;
  const doomed: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (
        key !== null &&
        key.startsWith(REPOSITORY_CREATE_DRAFT_STORAGE_PREFIX) &&
        key !== keep
      ) {
        doomed.push(key);
      }
    }
  } catch {
    return;
  }
  for (const key of doomed) {
    try {
      store.removeItem(key);
    } catch {}
  }
}
