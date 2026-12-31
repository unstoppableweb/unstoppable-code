import { ciphertextLengthFor } from '@canopy/artifact-crypto';
import { MAX_SHARED_ARTIFACT_BYTES } from '@canopy/protocol/shared-artifacts';

const MIB = 1024 * 1024;

function cryptoWorkingBytes(byteLength: number): number {
  return Math.min(4 * MIB, 4 * byteLength) + 64 * 1024;
}

const SHARED_ARTIFACT_UPLOAD_POD_BYTES = 128 * MIB;
const SHARED_ARTIFACT_UPLOAD_ACCOUNT_BYTES = 48 * MIB;
const SHARED_ARTIFACT_READ_POD_BYTES = 128 * MIB;

const LARGEST_UPLOADS_PER_ACCOUNT = 2;
const LARGEST_UPLOADS_PER_POD = 6;
const LARGEST_READS_PER_POD = 10;

export function sharedArtifactUploadReservationBytes(
  byteLength: number,
): number {
  return (
    byteLength +
    ciphertextLengthFor(byteLength) +
    cryptoWorkingBytes(byteLength)
  );
}

export function sharedArtifactReadReservationBytes(byteLength: number): number {
  return byteLength + cryptoWorkingBytes(byteLength);
}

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

export const sharedArtifactUploadBudget = createSharedArtifactByteBudget({
  podBytes: SHARED_ARTIFACT_UPLOAD_POD_BYTES,
  keyBytes: SHARED_ARTIFACT_UPLOAD_ACCOUNT_BYTES,
});

export const sharedArtifactReadBudget = createSharedArtifactByteBudget({
  podBytes: SHARED_ARTIFACT_READ_POD_BYTES,
});
