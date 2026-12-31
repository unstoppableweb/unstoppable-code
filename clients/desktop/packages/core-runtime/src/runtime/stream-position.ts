import type { CanopyStreamCursor } from '@canopy/protocol/canopy-core';

export function streamPositionBefore(
  refused: CanopyStreamCursor,
  delivered: CanopyStreamCursor | undefined,
  accepted: CanopyStreamCursor | null,
): CanopyStreamCursor {
  return (
    delivered ??
    accepted ?? {
      daemonEpoch: refused.daemonEpoch,
      sequence: Math.max(0, refused.sequence - 1),
    }
  );
}
