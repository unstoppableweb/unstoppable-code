export const DELEGATION_CAPABILITY_ID_PATTERN =
  /^deferred:v1:[A-Za-z0-9_-]{43}$/;

export const DELEGATION_CAPABILITY_LIMITS = Object.freeze({
  explicit: 64,
  summaryItems: 128,
  summarySkipped: 64,
  nameCharacters: 200,
});

export const DELEGATION_CAPABILITY_KINDS = ['skill', 'plugin', 'mcp'] as const;

export const DELEGATION_CAPABILITY_SOURCES = [
  'agent',
  'inherited',
  'explicit',
  'loaded',
] as const;

export type DelegationCapabilityKind =
  (typeof DELEGATION_CAPABILITY_KINDS)[number];

export type DelegationCapabilitySource =
  (typeof DELEGATION_CAPABILITY_SOURCES)[number];

export const DELEGATION_CAPABILITY_SKIP_REASONS = [
  'missing_selection',
  'unsupported_capability',
  'unsupported_hooks',
  'unsupported_lsp',
  'unsupported_skill_execution',
  'unavailable_asset',
] as const;

export type DelegationCapabilitySkipReason =
  (typeof DELEGATION_CAPABILITY_SKIP_REASONS)[number];

export interface DelegationCapabilitySummary {
  readonly inherit: boolean;
  readonly discovery: boolean;
  readonly items: readonly {
    readonly kind: DelegationCapabilityKind;
    readonly name: string;
    readonly source: DelegationCapabilitySource;
  }[];
  readonly skipped: readonly {
    readonly kind: DelegationCapabilityKind;
    readonly name: string;
    readonly reason: DelegationCapabilitySkipReason;
  }[];
  readonly omittedItems?: number;
  readonly omittedSkipped?: number;
}

export interface DelegationCapabilityChoice {
  readonly id: string;
  readonly kind: DelegationCapabilityKind;
  readonly name: string;
  readonly description?: string;
  readonly inherited: boolean;
  readonly assignable: boolean;
  readonly disabledReason?: string;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMemberOf<const Values extends readonly string[]>(
  values: Values,
  value: unknown,
): value is Values[number] {
  return (
    typeof value === 'string' && values.some((candidate) => candidate === value)
  );
}

function isCapabilityKind(value: unknown): value is DelegationCapabilityKind {
  return isMemberOf(DELEGATION_CAPABILITY_KINDS, value);
}

function isCapabilitySource(
  value: unknown,
): value is DelegationCapabilitySource {
  return isMemberOf(DELEGATION_CAPABILITY_SOURCES, value);
}

function isSkipReason(value: unknown): value is DelegationCapabilitySkipReason {
  return isMemberOf(DELEGATION_CAPABILITY_SKIP_REASONS, value);
}

function isCapabilityName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= DELEGATION_CAPABILITY_LIMITS.nameCharacters &&
    !/[\0\r\n]/.test(value)
  );
}

function isSummaryItem(value: unknown): boolean {
  return (
    plainRecord(value) &&
    isCapabilityKind(value.kind) &&
    isCapabilityName(value.name) &&
    isCapabilitySource(value.source)
  );
}

function isSkippedItem(value: unknown): boolean {
  return (
    plainRecord(value) &&
    isCapabilityKind(value.kind) &&
    isCapabilityName(value.name) &&
    isSkipReason(value.reason)
  );
}

function isOmittedCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isDelegationCapabilitySummary(
  value: unknown,
): value is DelegationCapabilitySummary {
  return (
    plainRecord(value) &&
    typeof value.inherit === 'boolean' &&
    typeof value.discovery === 'boolean' &&
    Array.isArray(value.items) &&
    value.items.length <= DELEGATION_CAPABILITY_LIMITS.summaryItems &&
    Array.from(value.items).every(isSummaryItem) &&
    Array.isArray(value.skipped) &&
    value.skipped.length <= DELEGATION_CAPABILITY_LIMITS.summarySkipped &&
    Array.from(value.skipped).every(isSkippedItem) &&
    (value.omittedItems === undefined || isOmittedCount(value.omittedItems)) &&
    (value.omittedSkipped === undefined || isOmittedCount(value.omittedSkipped))
  );
}
