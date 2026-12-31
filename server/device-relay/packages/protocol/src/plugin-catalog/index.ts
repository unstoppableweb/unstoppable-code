import type { HarnessCompatibility } from '../plugins/harness-compatibility';

export const PLUGIN_CATALOG_API_VERSION = 1;

export interface CuratedSkillFileManifestEntry {
  path: string;
  sha256: string;
  size: number;
}

export interface CuratedPluginSkillManifest {
  key: string;
  name: string;
  contentHash: string;
  files: CuratedSkillFileManifestEntry[];
}

export interface CuratedPluginEntry {
  harnessCompatibility?: HarnessCompatibility;
  key: string;
  name: string;
  shortDescription: string;
  longDescription?: string;
  tryNowPrompt?: string;
  logoUrl?: string;
  version?: string;
  authorName?: string;
  authorUrl?: string;
  docsUrl?: string;
  categories: string[];
  popular: boolean;
  recommended?: boolean;
  sortOrder: number;
  contentHash: string;
  mcpServers: string[];
  skills: CuratedPluginSkillManifest[];
  updatedAt: string;
}

export interface CuratedPluginListResponse {
  version: number;
  plugins: CuratedPluginEntry[];
}

export const CURATED_PLUGIN_EVENT_TYPES = ['INSTALLED'] as const;

export type CuratedPluginEventType =
  (typeof CURATED_PLUGIN_EVENT_TYPES)[number];

export interface CuratedPluginEventRequest {
  clientEventId: string;
  curatedPluginKey: string;
  eventType: CuratedPluginEventType;
  occurredAt: string;
}

export function isCuratedPluginEventRequest(
  value: unknown,
): value is CuratedPluginEventRequest {
  if (!isRecord(value)) return false;
  if (!isUuid(value.clientEventId)) return false;
  if (!isCuratedCatalogKey(value.curatedPluginKey)) return false;
  if (
    typeof value.eventType !== 'string' ||
    !CURATED_PLUGIN_EVENT_TYPES.some((type) => type === value.eventType)
  ) {
    return false;
  }
  return isIsoTimestamp(value.occurredAt);
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function isIsoTimestamp(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  ) {
    return false;
  }
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
  );
}

export interface CuratedSkillFileContentEntry extends CuratedSkillFileManifestEntry {
  content: string;
}

export interface CuratedPluginSkillContent {
  key: string;
  contentHash: string;
  files: CuratedSkillFileContentEntry[];
}

export interface CuratedPluginContentResponse {
  version: number;
  key: string;
  contentHash: string;
  skills: CuratedPluginSkillContent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

export const PROFILE_ROLES = [
  'software-engineer',
  'engineering-leader',
  'product-manager',
  'designer',
  'founder',
  'data-analytics',
  'marketing',
  'sales',
  'marketing-sales',
  'operations',
  'support',
  'operations-support',
  'student',
  'other',
] as const;

export type ProfileRoleId = (typeof PROFILE_ROLES)[number];

export function expandLegacyProfileRoles(
  roles: readonly ProfileRoleId[],
): ProfileRoleId[] {
  return Array.from(
    new Set(
      roles.flatMap((role): ProfileRoleId[] => {
        if (role === 'marketing-sales') return ['marketing', 'sales'];
        if (role === 'operations-support') return ['operations', 'support'];
        return [role];
      }),
    ),
  );
}

export interface OnboardingProfilePatch {
  profileRole?: ProfileRoleId | null;
  profileRoles?: ProfileRoleId[] | null;
  profileRoleDetail?: string | null;
  attributionSource?: string | null;
  attributionSourceDetail?: string | null;
}

export const PROFILE_ROLE_LABELS: Record<ProfileRoleId, string> = {
  'software-engineer': 'Software engineer',
  'engineering-leader': 'Engineering leader',
  'product-manager': 'Product manager',
  designer: 'Designer',
  founder: 'Founder or executive',
  'data-analytics': 'Data or analytics',
  marketing: 'Marketing',
  sales: 'Sales',
  'marketing-sales': 'Marketing or sales',
  operations: 'Operations',
  support: 'Support',
  'operations-support': 'Operations or support',
  student: 'Student',
  other: 'Other',
};

export interface ProfileRoleOption {
  id: ProfileRoleId;
  label: string;
}

export const PROFILE_ROLE_OPTIONS: readonly ProfileRoleOption[] =
  PROFILE_ROLES.filter(
    (id) => id !== 'marketing-sales' && id !== 'operations-support',
  ).map((id) => ({
    id,
    label: PROFILE_ROLE_LABELS[id],
  }));

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

const CURATED_CATALOG_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WINDOWS_RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function isCuratedCatalogKey(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    CURATED_CATALOG_KEY_PATTERN.test(value) &&
    !WINDOWS_RESERVED_DEVICE_NAME.test(value)
  );
}

export function isCuratedSkillFilePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > 256) return false;
  if (value.startsWith('/')) return false;
  if (value.includes('\\')) return false;
  const segments = value.split('/');
  return segments.every((segment) => {
    if (
      segment.length === 0 ||
      new TextEncoder().encode(segment).byteLength > 255 ||
      segment === '.' ||
      segment === '..'
    ) {
      return false;
    }
    if (
      /[<>:"|?*]/.test(segment) ||
      /[ .]$/.test(segment) ||
      Array.from(segment).some((character) => character.charCodeAt(0) <= 0x1f)
    ) {
      return false;
    }
    return !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment);
  });
}

function hasValidSkillFileManifestFields(
  value: Record<string, unknown>,
): boolean {
  return (
    isCuratedSkillFilePath(value.path) &&
    isNonEmptyString(value.sha256) &&
    isFiniteNumber(value.size)
  );
}

export function isCuratedSkillFileManifestEntry(
  value: unknown,
): value is CuratedSkillFileManifestEntry {
  return isRecord(value) && hasValidSkillFileManifestFields(value);
}

export function isCuratedPluginSkillManifest(
  value: unknown,
): value is CuratedPluginSkillManifest {
  if (!isRecord(value)) return false;
  return (
    isCuratedCatalogKey(value.key) &&
    isNonEmptyString(value.name) &&
    isNonEmptyString(value.contentHash) &&
    Array.isArray(value.files) &&
    value.files.every(isCuratedSkillFileManifestEntry)
  );
}

export function isCuratedPluginEntry(
  value: unknown,
): value is CuratedPluginEntry {
  if (!isRecord(value)) return false;
  return (
    isCuratedCatalogKey(value.key) &&
    isNonEmptyString(value.name) &&
    typeof value.shortDescription === 'string' &&
    isOptionalString(value.longDescription) &&
    isOptionalString(value.tryNowPrompt) &&
    isOptionalString(value.logoUrl) &&
    isOptionalString(value.version) &&
    isOptionalString(value.authorName) &&
    isOptionalString(value.authorUrl) &&
    isOptionalString(value.docsUrl) &&
    isStringArray(value.categories) &&
    typeof value.popular === 'boolean' &&
    isOptionalBoolean(value.recommended) &&
    isFiniteNumber(value.sortOrder) &&
    isNonEmptyString(value.contentHash) &&
    isStringArray(value.mcpServers) &&
    Array.isArray(value.skills) &&
    value.skills.every(isCuratedPluginSkillManifest) &&
    typeof value.updatedAt === 'string'
  );
}

export function isCuratedPluginListResponse(
  value: unknown,
): value is CuratedPluginListResponse {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.version) &&
    Array.isArray(value.plugins) &&
    value.plugins.every(isCuratedPluginEntry)
  );
}

export function isCuratedSkillFileContentEntry(
  value: unknown,
): value is CuratedSkillFileContentEntry {
  if (!isRecord(value)) return false;
  return (
    hasValidSkillFileManifestFields(value) && typeof value.content === 'string'
  );
}

export function isCuratedPluginSkillContent(
  value: unknown,
): value is CuratedPluginSkillContent {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value.key) &&
    isNonEmptyString(value.contentHash) &&
    Array.isArray(value.files) &&
    value.files.every(isCuratedSkillFileContentEntry)
  );
}

export function isCuratedPluginContentResponse(
  value: unknown,
): value is CuratedPluginContentResponse {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.version) &&
    isNonEmptyString(value.key) &&
    isNonEmptyString(value.contentHash) &&
    Array.isArray(value.skills) &&
    value.skills.every(isCuratedPluginSkillContent)
  );
}

export {
  DEFAULT_PLUGIN_RECOMMENDATION_ROLE,
  ROLE_PLUGIN_RECOMMENDATIONS,
} from './role-recommendations';
