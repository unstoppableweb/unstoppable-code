import {
  isUnknownKeyedWriteOutcome,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';

export {
  isRebuildAdmissionRefusal,
  isUnknownKeyedWriteOutcome,
  KEYED_WRITE_OUTCOME_SHAPES,
  NOT_ADMITTED_MARKS,
  NOT_APPLIED_MARKS,
  type KeyedWriteOutcomeShape,
  type NotAppliedMark,
} from '@canopy/protocol/canopy-core';

export interface KeyedWriteHistory {
  readonly unknown: (key: string, payload: CanopyErrorPayload) => boolean;
  readonly markUnknown: (key: string) => void;
  readonly wasUnknown: (key: string) => boolean;
  readonly settle: (key: string) => void;
}

export function createKeyedWriteHistory(limit = 512): KeyedWriteHistory {
  const keys = new Set<string>();
  const markUnknown = (key: string): void => {
    keys.delete(key);
    keys.add(key);
    if (keys.size > limit) {
      const oldest = keys.values().next();
      if (oldest.done !== true) keys.delete(oldest.value);
    }
  };
  return {
    unknown: (key, payload) => {
      if (!isUnknownKeyedWriteOutcome(payload) && !keys.has(key)) return false;
      markUnknown(key);
      return true;
    },
    markUnknown,
    wasUnknown: (key) => keys.has(key),
    settle: (key) => {
      keys.delete(key);
    },
  };
}
