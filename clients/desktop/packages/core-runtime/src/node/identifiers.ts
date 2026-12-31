import {
  isReservedProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { isWorktreeUuid } from '@canopy/protocol/uuid';

export class IdentifierValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'IdentifierValidationError';
  }
}

const SAFE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

export function validateId(
  value: unknown,
  label: string,
): asserts value is string {
  if (!isValidId(value)) {
    throw new IdentifierValidationError(
      `Invalid ${label}: must be lowercase alphanumeric with hyphens`,
    );
  }
}

const DELETION_ASIDE_PREFIX = '.deleting-';
const UUID_LENGTH = 36;

export function archiveDeletionAsideName(
  archiveId: string,
  uuid: string,
): string {
  return `${DELETION_ASIDE_PREFIX}${archiveId}-${uuid}`;
}

export function isArchiveDeletionAside(name: string): boolean {
  const uuid = name.slice(-UUID_LENGTH);
  const archiveId = name.slice(
    DELETION_ASIDE_PREFIX.length,
    -(UUID_LENGTH + 1),
  );
  return (
    isWorktreeUuid(uuid) &&
    isValidId(archiveId) &&
    name === archiveDeletionAsideName(archiveId, uuid)
  );
}

export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

export function uniqueId(baseId: string, existingIds: Set<string>): string {
  if (!existingIds.has(baseId)) return baseId;
  let n = 2;
  while (existingIds.has(`${baseId}-${n}`)) n++;
  return `${baseId}-${n}`;
}

const SAFE_WORKSPACE_ID_MAX = 128;
const RESERVED_WORKSPACE_ID = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[. ].*)?$/i;

export function isWindowsDeviceName(segment: string): boolean {
  return WINDOWS_DEVICE_NAME.test(segment);
}

export function isSafeWorkspaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
    !RESERVED_WORKSPACE_ID.test(value)
  );
}

const WORKSPACE_ID_MAX = 255;

export function isWorkspaceId(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false;
  if (/^[A-Za-z0-9_-]{1,128}$/.test(value))
    return !RESERVED_WORKSPACE_ID.test(value);
  return (
    value.length <= WORKSPACE_ID_MAX &&
    /^[a-z0-9][a-z0-9-]*$/.test(value) &&
    !isWindowsDeviceName(value)
  );
}

export function safeWorkspaceIdBase(name: string): string {
  const base = (slugify(name) || 'workspace').slice(0, SAFE_WORKSPACE_ID_MAX);
  return RESERVED_WORKSPACE_ID.test(base) ? `${base}-2` : base;
}

function safeWorkspaceIdCandidate(base: string, suffix: number): string {
  const ending = suffix === 1 ? '' : `-${suffix}`;
  return `${base.slice(0, SAFE_WORKSPACE_ID_MAX - ending.length)}${ending}`;
}

export function allocateSafeWorkspaceId(
  name: string,
  existingIds: ReadonlySet<string>,
): string {
  const taken = new Set(Array.from(existingIds, (id) => id.toLowerCase()));
  taken.add(STANDALONE_CHAT_PROJECT_ID);
  const base = safeWorkspaceIdBase(name);
  let suffix = 1;
  let candidate = base;
  while (taken.has(candidate.toLowerCase()) || isReservedProjectId(candidate)) {
    candidate = safeWorkspaceIdCandidate(base, ++suffix);
  }
  return candidate;
}
