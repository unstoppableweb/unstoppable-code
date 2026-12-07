import { CORE_WORKSPACE_RECORDS_LIMITS } from '@canopy/protocol/canopy-core';
import { canopyInternalError } from '../../../runtime/errors';
import {
  freezeW5Capture,
  isW5CaptureResultShape,
  W5_CAPTURE_LIMITS,
  type W5CaptureResult,
} from '../commit-log/capture-contract';
import { W5CommitRefusedError } from '../commit-log/errors';
import { isRecord } from '../commit-log/is-record';

export function isW5CaptureLimitRefusal(error: unknown): boolean {
  return (
    error instanceof W5CommitRefusedError &&
    error.reason === 'invalid-state' &&
    error.details.capture === 'limit-exceeded'
  );
}

// Images this validator fully checked and froze, in this process only, and
// each one's encoded bytes. The read cache reassembles captures from the same
// frozen images, so each is round-tripped and serialized once.
const canonicalImages = new WeakSet<object>();
const encodedImageBytes = new WeakMap<object, number>();

/**
 * Frozen, a plain object, and only primitive data fields, so nothing it holds
 * or inherits can change.
 */
function isSettledImage(image: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(image);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.isFrozen(image) &&
    Object.values(Object.getOwnPropertyDescriptors(image)).every(
      (field) =>
        'value' in field &&
        (field.value === null ||
          (typeof field.value !== 'object' &&
            typeof field.value !== 'function')),
    )
  );
}

function isCanonicalImage(image: object): boolean {
  return Object.isFrozen(image) && canonicalImages.has(image);
}

/**
 * `Buffer.byteLength(JSON.stringify(result))`, with each image's own
 * serialization measured once: the result without its images, plus each
 * image, plus the commas between them.
 */
function encodedCaptureBytes(
  result: Record<string, unknown>,
  files: readonly unknown[],
): { readonly total: number; readonly perFile: readonly number[] } {
  const perFile = files.map((file) => {
    const known = isRecord(file) ? encodedImageBytes.get(file) : undefined;
    if (known !== undefined) return known;
    // As an array element, a value JSON cannot represent is written null.
    const json: string | undefined = JSON.stringify(file);
    return Buffer.byteLength(json ?? 'null');
  });
  const rest = Buffer.byteLength(JSON.stringify({ ...result, files: [] }));
  return {
    total:
      rest +
      perFile.reduce((sum, bytes) => sum + bytes, 0) +
      Math.max(0, files.length - 1),
    perFile,
  };
}

/** Fresh and assembled captures share limits, unproven labelling and refusals. */
export function validateW5RecordCaptureResult(
  result: unknown,
): W5CaptureResult {
  if (
    !isRecord(result) ||
    !Array.isArray(result.files) ||
    !isRecord(result.log) ||
    !Array.isArray(result.log.files) ||
    !isRecord(result.log.revisions)
  )
    throw canopyInternalError('The W5 record port returned a bad capture.');
  let bytes = 0;
  const files: readonly unknown[] = result.files;
  for (const file of files)
    if (
      isRecord(file) &&
      file.state === 'present' &&
      typeof file.base64 === 'string'
    )
      bytes += Buffer.byteLength(file.base64, 'base64');
  const exceedsCaptureLimits =
    result.files.length > W5_CAPTURE_LIMITS.files ||
    bytes > W5_CAPTURE_LIMITS.bytes ||
    result.log.files.length + Object.keys(result.log.revisions).length >
      W5_CAPTURE_LIMITS.evidenceRows;
  const encoded = exceedsCaptureLimits
    ? undefined
    : encodedCaptureBytes(result, files);
  const encodedBytes = encoded?.total ?? 0;
  if (
    exceedsCaptureLimits ||
    encodedBytes > CORE_WORKSPACE_RECORDS_LIMITS.resultBytes
  )
    throw new W5CommitRefusedError(
      'invalid-state',
      'The W5 capture exceeds its limits.',
      { capture: 'limit-exceeded' },
    );
  // In particular, evidence never grants eligibility without classification.
  if (
    !isW5CaptureResultShape(result, { canonical: isCanonicalImage }) ||
    encodedBytes > W5_CAPTURE_LIMITS.responseBytes
  )
    throw canopyInternalError('The W5 record port returned a bad capture.');
  const frozen = freezeW5Capture(result);
  frozen.files.forEach((file, index) => {
    if (!isSettledImage(file)) return;
    canonicalImages.add(file);
    const bytes = encoded?.perFile[index];
    if (bytes !== undefined) encodedImageBytes.set(file, bytes);
  });
  return frozen;
}
