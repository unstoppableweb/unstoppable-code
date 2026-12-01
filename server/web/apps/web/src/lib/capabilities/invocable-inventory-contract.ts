/**
 * Contract for the cloud slash-invocation inventories (REG-2832):
 * `GET /api/cloud/chats/[chatId]/invocables` and the pre-chat
 * `GET /api/cloud/workspaces/[workspaceId]/invocables`.
 *
 * Producer and consumer live in this same deployable (the route/service on
 * one side, `@/lib/cloud-client/cloud-invocables` on the other), so the types
 * and the single fetch-time guard live here rather than in
 * `@canopy/protocol`. The NAMING functions
 * (`sanitizeCapabilitySkillName`/`resolveCapabilitySkillNames`/the allocator)
 * deliberately stay in `@canopy/protocol/capability-bundle`: they are shared
 * with the bundle producer contract and must not fork.
 *
 * Browser-safe by design — imported by client components; no Prisma, Node,
 * or server-only imports.
 */

/** Catalog skill reference enabled when an available row is selected. */
export type CapabilityInvocableEnableRef =
  | { sourceId: string; skillName: string }
  | { marketplaceId: string; pluginName: string };

/** Request contract that opts into marketplace-plugin enable references. */
export const CAPABILITY_INVOCABLE_INVENTORY_CONTRACT_VERSION = '2';

/**
 * One browser-safe slash-invocation row. The presence of `enableRef` is the
 * discriminator: rows without it are already in the effective chat bundle
 * ("promoted"); rows with it are catalog members the host must enable before
 * insertion ("available"). The service supplies harness-specific insertion
 * text explicitly.
 */
export interface CapabilityInvocableInventoryRow {
  name: string;
  /** Plugin search identity, including when the invocation is flattened. */
  pluginName?: string;
  /** Original member name, before harness-specific name projection. */
  memberName?: string;
  description: string;
  /** Harness-projected insertion text, including its trailing space. */
  insertText: string;
  /** Present when the row is intentionally visible but cannot be invoked. */
  unavailableReason?: string;
  enableRef?: CapabilityInvocableEnableRef;
}

/** Response served by a cloud chat or workspace invocables endpoint. */
export interface CapabilityInvocableInventoryResponse {
  rows: CapabilityInvocableInventoryRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Guards the opaque host payload a slash-menu row carries (`cmd.data`) back to
 * the enable ref it was populated with at fetch time. Exported so consumers
 * recover the typed ref without casting.
 */
export function isCapabilityInvocableEnableRef(
  value: unknown,
): value is CapabilityInvocableEnableRef {
  return (
    isRecord(value) &&
    ((isNonEmptyString(value.sourceId) && isNonEmptyString(value.skillName)) ||
      (isNonEmptyString(value.marketplaceId) &&
        isNonEmptyString(value.pluginName)))
  );
}

function isCapabilityInvocableInventoryRow(
  value: unknown,
): value is CapabilityInvocableInventoryRow {
  return (
    isRecord(value) &&
    isNonEmptyString(value.name) &&
    (value.pluginName === undefined ||
      (typeof value.pluginName === 'string' &&
        value.pluginName.trim().length > 0)) &&
    (value.memberName === undefined ||
      (typeof value.memberName === 'string' &&
        value.memberName.trim().length > 0)) &&
    typeof value.description === 'string' &&
    typeof value.insertText === 'string' &&
    (isNonEmptyString(value.insertText) ||
      isNonEmptyString(value.unavailableReason)) &&
    (value.unavailableReason === undefined ||
      isNonEmptyString(value.unavailableReason)) &&
    (value.enableRef === undefined ||
      isCapabilityInvocableEnableRef(value.enableRef))
  );
}

/**
 * Validates the invocables response. Run exactly once, at fetch time in
 * the cloud invocables fetch helpers; downstream consumers rely on the typed
 * result instead of re-validating.
 */
export function isCapabilityInvocableInventoryResponse(
  value: unknown,
): value is CapabilityInvocableInventoryResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.rows) &&
    value.rows.every(isCapabilityInvocableInventoryRow)
  );
}
