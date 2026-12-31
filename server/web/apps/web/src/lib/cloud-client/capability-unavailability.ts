import {
  isCapabilityUnavailable,
  isCapabilityUnavailableRef,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import type { CapabilityPrune } from '@canopy/ui-app/capability';

export type CloudCapabilityPrune = CapabilityPrune;

export interface CloudCapabilityPruneNotice {
  readonly chatId: string;
  readonly pruned: readonly CloudCapabilityPrune[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readCapabilityUnavailable(
  value: unknown,
): CapabilityUnavailable[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const records = value.filter(isCapabilityUnavailable);
  return records.length === 0 ? undefined : records;
}

export function readCapabilityPruned(value: unknown): CloudCapabilityPrune[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown): CloudCapabilityPrune[] => {
    if (
      !isRecord(entry) ||
      (entry.kind !== 'skill' &&
        entry.kind !== 'plugin' &&
        entry.kind !== 'mcpServer')
    )
      return [];
    return [
      {
        kind: entry.kind,
        ...(typeof entry.displayName === 'string' &&
        entry.displayName.trim().length > 0
          ? { displayName: entry.displayName.trim() }
          : {}),
        ...(isCapabilityUnavailableRef(entry.ref) ? { ref: entry.ref } : {}),
      },
    ];
  });
}
