/**
 * The repository-backed project create draft (REG-3021), kept in this tab's
 * `sessionStorage` so it survives what a page cannot: the full-page
 * round-trip to GitHub for Connect or Install, a reload, and a lost response.
 *
 * ONE record per account holds everything the flow must remember:
 *
 * - the selected Add project source (`addProject` vocabulary);
 * - what the user typed or picked: installation id, repository id, URL,
 *   new-repository name, visibility and description;
 * - the create claim, `{ externalId, canonicalRequest }`: the idempotency key
 *   of the pending request together with the canonical identity
 *   (`canonicalCloudRepositoryRequest`) it was minted for. A retry of the
 *   same request reuses the `externalId`; a changed request mints a new claim.
 *
 * Never stored: tokens, provider responses, repository metadata, or a URL
 * that carries credentials. The record is rebuilt field by field from a fixed
 * allowlist on write and again on read, so nothing else can ride along even
 * if a caller or an older build tries.
 *
 * Account scoping: the storage key and the stored record both carry the
 * authenticated user key (the Better Auth user id, never a session id), and a
 * read verifies they agree, so one account never sees another's draft. Clear
 * it on explicit abandon, on successful completion (`clearRepositoryCreateDraft`),
 * on logout and on an account switch (`purgeRepositoryCreateDraftsExcept`).
 * Closing the dialog drops an unsubmitted draft but keeps a claim, which only
 * completion or an explicit abandon may release
 * (`discardUnclaimedRepositoryCreateDraft`).
 *
 * Browser-safe. Storage can be missing or throw (privacy mode, quota): reads
 * then see no draft, and a write returns `null` so the caller knows nothing
 * was persisted. The claim is the exception: a claim or release storage could
 * not record stays in effect for this tab in memory, so there is one claim in
 * effect per account (`readRepositoryCreateClaim`), never an older stored one
 * shadowing a newer request.
 */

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

/** Every key this module writes starts with it; nothing else does. */
export const REPOSITORY_CREATE_DRAFT_STORAGE_PREFIX =
  'canopy:cloud-repository-create:v1:';

const RECORD_VERSION = 1;
const USER_KEY_MAX_LENGTH = 256;
/** Comfortably above the longest canonical request the parser can produce. */
export const REPOSITORY_CREATE_CLAIM_REQUEST_MAX_LENGTH = 4096;

/** What the user typed or picked. Every field is optional and independent. */
export interface RepositoryCreateDraftInputs {
  readonly projectName?: string;
  /** GitHub installation id (canonical decimal string). */
  readonly installationId?: string;
  /** Selected repository's provider id (canonical decimal string). */
  readonly providerRepoId?: string;
  /** The URL field as typed; it need not be valid yet. */
  readonly url?: string;
  /** Create new: repository name as typed. */
  readonly newRepoName?: string;
  readonly newRepoPrivate?: boolean;
  readonly newRepoDescription?: string;
}

/**
 * The pending create request. `externalId` is the canonical lower-case UUID
 * sent as the project's idempotency key; `canonicalRequest` is
 * `canonicalCloudRepositoryRequest(request)` for the request it was minted
 * for, so a later submit can tell "the same request, retry it" from "a
 * different request, mint a new claim".
 */
export interface RepositoryCreateClaim {
  readonly externalId: string;
  readonly canonicalRequest: string;
}

export interface RepositoryCreateDraft {
  readonly source: AddProjectSource;
  readonly inputs: RepositoryCreateDraftInputs;
  /** `null` until a create is submitted, and again once it is released. */
  readonly claim: RepositoryCreateClaim | null;
}

/**
 * A partial update. An omitted section keeps its stored value; `inputs`
 * replaces the whole inputs section (write every field you hold); `claim:
 * null` releases the claim.
 */
export interface RepositoryCreateDraftPatch {
  readonly source?: AddProjectSource;
  readonly inputs?: RepositoryCreateDraftInputs;
  readonly claim?: RepositoryCreateClaim | null;
}

// ---------------------------------------------------------------------------
// Validation: rebuilt field by field, never copied
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(record: Record<string, unknown>, name: string): unknown {
  return Reflect.get(record, name);
}

function boundedString(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.length <= maxLength ? value : null;
}

/**
 * The authority of a URL-like value: after an optional `scheme:` and any run
 * of slashes, up to the first path, query or fragment delimiter.
 */
const AUTHORITY = /^(?:[a-z][a-z0-9+.-]*:)?\/*([^/?#]*)/i;

/**
 * The value as a URL parser reads it before finding the host: spaces,
 * controls and DEL dropped (a parser trims or ignores them), backslashes
 * read as slashes.
 */
function asUrlParserSees(value: string): string {
  let result = '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) continue;
    result += character === '\\' ? '/' : character;
  }
  return result;
}

/**
 * True when the value names credentials in its authority (`user@host`,
 * `user:token@host`), with or without a scheme or slashes. The field is
 * stored on every keystroke, so this judges the value as a URL parser
 * would, not as the strict import parser does: a leading space, a tab
 * inside the scheme or `https:\\user@host` cannot hide the `@`.
 */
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

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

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

/**
 * Claims this tab could not get into storage, per account: the claim a
 * failed write was carrying, or `null` for a release storage could not
 * record. While an entry exists it, not the stored record, is the claim in
 * effect (`readRepositoryCreateClaim`); the next write that lands carries it
 * into storage and drops the entry. So a full or blocked storage can never
 * revive an older request's id in place of the newer one, and every release
 * (completion, abandon, logout, account switch) clears both copies.
 */
const unsavedClaims = new Map<string, RepositoryCreateClaim | null>();

/** This account's draft, or `null` when there is none or it cannot be read. */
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

/**
 * The claim in effect for this account: a claim (or release) storage could
 * not record, else the stored one. Read the pending request from here, never
 * from `readRepositoryCreateDraft(...).claim`, which shows storage only.
 */
export function readRepositoryCreateClaim(
  userKey: string,
): RepositoryCreateClaim | null {
  if (!isUsableUserKey(userKey)) return null;
  const unsaved = unsavedClaims.get(userKey);
  if (unsaved !== undefined) return unsaved;
  return readRepositoryCreateDraft(userKey)?.claim ?? null;
}

/**
 * The claim a patch leaves stored. Only an explicit `null` releases a claim:
 * a claim that fails validation is refused and the stored one stays, because
 * silently dropping a pending request's idempotency key would let the next
 * submit mint a second request for the same create.
 */
function nextClaim(
  current: RepositoryCreateClaim | null,
  patched: RepositoryCreateClaim | null | undefined,
): RepositoryCreateClaim | null {
  if (patched === undefined) return current;
  if (patched === null) return null;
  return sanitizeClaim(patched) ?? current;
}

/**
 * Applies `patch` over this account's stored draft and persists the result.
 * The claim is applied over the claim in effect (`readRepositoryCreateClaim`).
 *
 * Returns the draft as stored, or `null` when nothing was persisted (storage
 * unavailable or full, or an unusable user key). A claim (or release) that
 * could not be persisted still takes effect for this tab: it is kept in
 * memory until a later write lands. A field that failed validation is absent
 * from the returned draft (an invalid claim leaves the claim in effect in
 * place), so a caller that must not lose a value compares what it gets back
 * with what it wrote.
 */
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

/**
 * Explicit abandon, successful completion or logout: this account's draft
 * and its claim are gone. A removal storage refuses still releases the claim.
 */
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

/**
 * The request `externalId` names completed (its project is set up): this
 * account's draft is cleared, both copies of its claim included, only while
 * the claim in effect is still that request, so a newer request the user
 * started meanwhile keeps its claim.
 */
export function clearRepositoryCreateDraftForClaim(
  userKey: string,
  externalId: string,
): void {
  if (readRepositoryCreateClaim(userKey)?.externalId !== externalId) return;
  clearRepositoryCreateDraft(userKey);
}

/**
 * The dialog closed: an unsubmitted draft is dropped, but a draft holding a
 * claim stays, because the pending request it names is released only by
 * completion or an explicit abandon, never by closing the dialog.
 */
export function discardUnclaimedRepositoryCreateDraft(userKey: string): void {
  if (readRepositoryCreateClaim(userKey) !== null) return;
  clearRepositoryCreateDraft(userKey);
}

/**
 * Account switch or logout: removes every account's draft except `userKey`'s
 * (all of them for `null`). Only this module's keys are touched.
 */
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
    } catch {
      // Keep going: one stuck key must not keep the others.
    }
  }
}
