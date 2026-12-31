export type CapabilityInvocableEnableRef =
  | { sourceId: string; skillName: string }
  | { marketplaceId: string; pluginName: string };

export const CAPABILITY_INVOCABLE_INVENTORY_CONTRACT_VERSION = '2';

export interface CapabilityInvocableInventoryRow {
  name: string;
  pluginName?: string;
  memberName?: string;
  description: string;
  insertText: string;
  unavailableReason?: string;
  enableRef?: CapabilityInvocableEnableRef;
}

export interface CapabilityInvocableInventoryResponse {
  rows: CapabilityInvocableInventoryRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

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

export function isCapabilityInvocableInventoryResponse(
  value: unknown,
): value is CapabilityInvocableInventoryResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.rows) &&
    value.rows.every(isCapabilityInvocableInventoryRow)
  );
}
