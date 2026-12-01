import { ciphertextLengthFor } from '@canopy/artifact-crypto';
import { MAX_SHARED_ARTIFACT_BYTES } from '@canopy/protocol/shared-artifacts';

/**
 * The bytes one web pod holds for shared artifacts at once (CAN-8014). The
 * upload and content routes each reserve their worst case before allocating
 * anything and release it when the request lets its buffers go, so the
 * process never holds more than both budgets together. The arithmetic
 * against the pod's memory limit is in docs/shared-artifacts.md (memory
 * budget). Budgets hold per pod, not across pods.
 */

const MIB = 1024 * 1024;

/**
 * Transient crypto memory one request may hold beside its buffers: the
 * ciphertext chunk being assembled, its plaintext, and the copies the cipher
 * makes on the way, each at most one 1 MiB crypto chunk and never more than
 * the object (`@canopy/artifact-crypto`), plus a storage stream's buffer.
 */
function cryptoWorkingBytes(byteLength: number): number {
  return Math.min(4 * MIB, 4 * byteLength) + 64 * 1024;
}

/** Bytes all uploads on this pod may hold at once. */
const SHARED_ARTIFACT_UPLOAD_POD_BYTES = 128 * MIB;
/** Bytes one account's uploads may hold at once on this pod. */
const SHARED_ARTIFACT_UPLOAD_ACCOUNT_BYTES = 48 * MIB;
/** Bytes all content reads on this pod may hold at once. */
const SHARED_ARTIFACT_READ_POD_BYTES = 128 * MIB;

/**
 * How many of the largest artifacts each budget must hold at once: the counts
 * docs/shared-artifacts.md (memory budget) promises. The budgets are bytes and
 * the size limit is a protocol constant, so raising the limit could quietly
 * starve them; `sharedArtifactBudgetShortfalls` names any that fall short
 * (CAN-8220), and this module refuses to load with one.
 */
const LARGEST_UPLOADS_PER_ACCOUNT = 2;
const LARGEST_UPLOADS_PER_POD = 6;
const LARGEST_READS_PER_POD = 10;

/** An upload holds its plaintext and its ciphertext once each, plus crypto. */
export function sharedArtifactUploadReservationBytes(
  byteLength: number,
): number {
  return (
    byteLength +
    ciphertextLengthFor(byteLength) +
    cryptoWorkingBytes(byteLength)
  );
}

/** A read holds its plaintext until the reader is done, plus crypto. */
export function sharedArtifactReadReservationBytes(byteLength: number): number {
  return byteLength + cryptoWorkingBytes(byteLength);
}

/**
 * Each budget that can't hold its documented number of artifacts of
 * `maxArtifactBytes`, as a sentence; empty when all fit.
 */
export function sharedArtifactBudgetShortfalls(
  maxArtifactBytes: number,
): string[] {
  const upload = sharedArtifactUploadReservationBytes(maxArtifactBytes);
  const read = sharedArtifactReadReservationBytes(maxArtifactBytes);
  const checks = [
    {
      name: 'upload account budget',
      budget: SHARED_ARTIFACT_UPLOAD_ACCOUNT_BYTES,
      each: upload,
      count: LARGEST_UPLOADS_PER_ACCOUNT,
    },
    {
      name: 'upload pod budget',
      budget: SHARED_ARTIFACT_UPLOAD_POD_BYTES,
      each: upload,
      count: LARGEST_UPLOADS_PER_POD,
    },
    {
      name: 'read pod budget',
      budget: SHARED_ARTIFACT_READ_POD_BYTES,
      each: read,
      count: LARGEST_READS_PER_POD,
    },
  ];
  return checks
    .filter(({ budget, each, count }) => budget < each * count)
    .map(
      ({ name, budget, each, count }) =>
        `The shared artifact ${name} (${budget} bytes) holds fewer than ${count} artifacts of ${maxArtifactBytes} bytes (${each} bytes each). Raise the budgets in memory-budget.ts, with the pod's memory limit, before raising MAX_SHARED_ARTIFACT_BYTES.`,
    );
}

const shortfalls = sharedArtifactBudgetShortfalls(MAX_SHARED_ARTIFACT_BYTES);
if (shortfalls.length > 0) throw new Error(shortfalls.join(' '));

type SharedArtifactByteReservation =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly refusedBy: 'key' | 'pod' };

/**
 * A per-process byte budget, optionally capped per key as well. `reserve`
 * takes both or neither; release is idempotent. A key is dropped once it
 * holds nothing, so the map holds only keys with bytes reserved.
 */
interface SharedArtifactByteBudget {
  reserve(key: string, bytes: number): SharedArtifactByteReservation;
  reset(): void;
}

function createSharedArtifactByteBudget(options: {
  readonly podBytes: number;
  readonly keyBytes?: number;
}): SharedArtifactByteBudget {
  let state = { total: 0, byKey: new Map<string, number>() };
  return {
    reserve(key, bytes) {
      // A release from before a reset never touches the new state.
      const current = state;
      const mine = current.byKey.get(key) ?? 0;
      if (options.keyBytes !== undefined && mine + bytes > options.keyBytes)
        return { ok: false, refusedBy: 'key' };
      if (current.total + bytes > options.podBytes)
        return { ok: false, refusedBy: 'pod' };
      current.total += bytes;
      current.byKey.set(key, mine + bytes);
      let released = false;
      return {
        ok: true,
        release: () => {
          if (released) return;
          released = true;
          current.total -= bytes;
          const left = (current.byKey.get(key) ?? bytes) - bytes;
          if (left > 0) current.byKey.set(key, left);
          else current.byKey.delete(key);
        },
      };
    },
    reset() {
      state = { total: 0, byKey: new Map() };
    },
  };
}

/** Upload buffers, keyed by account. */
export const sharedArtifactUploadBudget = createSharedArtifactByteBudget({
  podBytes: SHARED_ARTIFACT_UPLOAD_POD_BYTES,
  keyBytes: SHARED_ARTIFACT_UPLOAD_ACCOUNT_BYTES,
});

/** Content read buffers; per-viewer limits are slot counts (`rate-limit.ts`). */
export const sharedArtifactReadBudget = createSharedArtifactByteBudget({
  podBytes: SHARED_ARTIFACT_READ_POD_BYTES,
});
