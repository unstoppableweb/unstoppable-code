import { createHash } from 'node:crypto';
import { isCanonicalUuid } from '@/lib/uuid';
import { GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE } from '@/lib/github/app-client';

/**
 * The repository browser's service cursor is a one-based decimal page number
 * with at most six digits. The public cursor also carries an offset because
 * the service always fetches a fixed 100-row GitHub page while the MCP limit
 * can be smaller.
 *
 * The fixed `repo` prefix and the version-5 and RFC-variant fields leave 90
 * payload bits: 63 bits bind the token to the actor and organization, 20
 * bits store the service page, and 7 bits store the in-page offset. This is a
 * reversible UUID-shaped cursor that uses version-field value 5 to satisfy
 * the common canonical UUID contract; it is not a genuine name-based UUIDv5.
 * The SHA-256 fingerprint is truncated to 63 bits (a collision chance below
 * 1-in-9e18 for one pair) and is recomputed per request; cursors need no
 * server-side storage. This binding prevents a cursor from one actor/org from
 * being replayed against another.
 */
const REPOSITORY_CURSOR_PREFIX = '7265706f';
const BINDING_DOMAIN = 'canopy:org-repositories-list:cursor:v1';
const MAX_SERVICE_PAGE = 999_999;
const SERVICE_PAGE_BITS = BigInt(20);
const OFFSET_BITS = BigInt(7);
const BINDING_BITS = BigInt(63);
const PAGE_AND_OFFSET_BITS = SERVICE_PAGE_BITS + OFFSET_BITS;
const OFFSET_MASK = (BigInt(1) << OFFSET_BITS) - BigInt(1);
const PAGE_MASK = (BigInt(1) << SERVICE_PAGE_BITS) - BigInt(1);
const MIDDLE_MASK = (BigInt(1) << BigInt(14)) - BigInt(1);
const GROUP_MASK = (BigInt(1) << BigInt(12)) - BigInt(1);
const LAST_GROUP_MASK = (BigInt(1) << BigInt(48)) - BigInt(1);
const BINDING_MASK = (BigInt(1) << BINDING_BITS) - BigInt(1);
const REPOSITORY_CURSOR_PATTERN =
  /^7265706f-([0-9a-f]{4})-5([0-9a-f]{3})-([89ab])([0-9a-f]{3})-([0-9a-f]{12})$/;

export type DecodedRepositoryCursor = {
  serviceCursor: string;
  offset: number;
};

function isActorAndOrganization(
  actorId: number,
  organizationId: string,
): boolean {
  return (
    Number.isSafeInteger(actorId) &&
    actorId > 0 &&
    isCanonicalUuid(organizationId)
  );
}

function bindingFingerprint(actorId: number, organizationId: string): bigint {
  const digest = createHash('sha256')
    .update(`${BINDING_DOMAIN}\0${actorId}\0${organizationId}`)
    .digest('hex');
  return BigInt(`0x${digest.slice(0, 16)}`) & BINDING_MASK;
}

function parseServicePage(serviceCursor: string): number | null {
  if (!/^[1-9][0-9]{0,5}$/.test(serviceCursor)) return null;
  const page = Number(serviceCursor);
  return page > 0 && page <= MAX_SERVICE_PAGE ? page : null;
}

function hex(value: bigint, width: number): string {
  return value.toString(16).padStart(width, '0');
}

function formatRepositoryCursor(payload: bigint): string {
  const groupTwo = hex((payload >> BigInt(74)) & BigInt(0xffff), 4);
  const groupThree = `5${hex((payload >> BigInt(62)) & GROUP_MASK, 3)}`;
  const middle = (payload >> BigInt(48)) & MIDDLE_MASK;
  const variant = (BigInt(8) | (middle >> BigInt(12))).toString(16);
  const groupFour = `${variant}${hex(middle & GROUP_MASK, 3)}`;
  const groupFive = hex(payload & LAST_GROUP_MASK, 12);
  return `${REPOSITORY_CURSOR_PREFIX}-${groupTwo}-${groupThree}-${groupFour}-${groupFive}`;
}

/** Encode a returned service page and within-page offset as a UUID-shaped cursor. */
export function encodeRepositoryCursor(
  actorId: number,
  organizationId: string,
  serviceCursor: string,
  offset: number,
): string | null {
  const page = parseServicePage(serviceCursor);
  if (
    !isActorAndOrganization(actorId, organizationId) ||
    page === null ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset >= GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE ||
    offset >= Number(BigInt(1) << OFFSET_BITS)
  ) {
    return null;
  }

  const payload =
    (bindingFingerprint(actorId, organizationId) << PAGE_AND_OFFSET_BITS) |
    (BigInt(page) << OFFSET_BITS) |
    BigInt(offset);
  return formatRepositoryCursor(payload);
}

/** Decode a cursor only when its actor/org binding matches exactly. */
export function decodeRepositoryCursor(
  actorId: number,
  organizationId: string,
  cursor: string,
): DecodedRepositoryCursor | null {
  if (!isActorAndOrganization(actorId, organizationId)) return null;
  const match = REPOSITORY_CURSOR_PATTERN.exec(cursor);
  if (match === null) return null;

  const groupTwo = match[1];
  const groupThree = match[2];
  const variant = match[3];
  const groupFour = match[4];
  const groupFive = match[5];
  if (
    groupTwo === undefined ||
    groupThree === undefined ||
    variant === undefined ||
    groupFour === undefined ||
    groupFive === undefined
  ) {
    return null;
  }

  const middle =
    (BigInt(Number.parseInt(variant, 16) & 0x3) << BigInt(12)) |
    BigInt(`0x${groupFour}`);
  const payload =
    (BigInt(`0x${groupTwo}`) << BigInt(74)) |
    (BigInt(`0x${groupThree}`) << BigInt(62)) |
    (middle << BigInt(48)) |
    BigInt(`0x${groupFive}`);
  const fingerprint = payload >> PAGE_AND_OFFSET_BITS;
  const page = Number((payload >> OFFSET_BITS) & PAGE_MASK);
  const offset = Number(payload & OFFSET_MASK);
  if (
    fingerprint !== bindingFingerprint(actorId, organizationId) ||
    page <= 0 ||
    page > MAX_SERVICE_PAGE ||
    offset >= GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE
  ) {
    return null;
  }

  const serviceCursor = String(page);
  return encodeRepositoryCursor(
    actorId,
    organizationId,
    serviceCursor,
    offset,
  ) === cursor
    ? { serviceCursor, offset }
    : null;
}
