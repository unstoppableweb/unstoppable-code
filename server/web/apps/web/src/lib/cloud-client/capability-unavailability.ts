import {
  isCapabilityUnavailable,
  isCapabilityUnavailableRef,
  type CapabilityUnavailable,
} from '@canopy/protocol/capability-bundle';
import type { CapabilityPrune } from '@canopy/ui-app/capability';

/**
 * Browser-side readers for the structured capability state a cloud chat's
 * responses carry (REG-3042): the bundle's records of selected capabilities it
 * could not fully carry, and the capabilities a save or a turn's rebuild took
 * out of the chat because they are gone for good. Both are read defensively,
 * entry by entry: a malformed entry is dropped rather than failing the
 * response it rode on. A well-formed record with a reason or disposition this
 * client does not know is kept, and reads as degraded wherever it is acted on
 * (`capabilityUnavailableDisposition`).
 */

/** A capability removed from a chat because it is gone for good. */
export type CloudCapabilityPrune = CapabilityPrune;

/** The one-time notice a prune shows above the chat's composer. */
export interface CloudCapabilityPruneNotice {
  readonly chatId: string;
  readonly pruned: readonly CloudCapabilityPrune[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The records in `value` this client understands; undefined when none. */
export function readCapabilityUnavailable(
  value: unknown,
): CapabilityUnavailable[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const records = value.filter(isCapabilityUnavailable);
  return records.length === 0 ? undefined : records;
}

/** The prunes in `value` this client understands. */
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
