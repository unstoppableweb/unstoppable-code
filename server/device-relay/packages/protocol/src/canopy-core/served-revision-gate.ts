import type { z } from 'zod';

/**
 * The marker `check:core-protocol-versions` reads on an enum or literal
 * schema in a stream item (CAN-7524): the values its sender emits only to a
 * subscriber that serves a given revision, which an earlier subscriber
 * therefore never reads. See "Served-revision gates" in
 * docs/planning/2026-07-31-desktop-core-daemon/protocol/README.md.
 */
export const CANOPY_SERVED_REVISION_GATE_MARKER = Symbol.for(
  'canopy.servedRevisionGated',
);

export interface CanopyServedRevisionGate {
  /** The served revision a subscriber needs before the sender emits it. */
  readonly revision: number;
  /**
   * The test proving the sender never emits the value below `revision`, as
   * `<repository path of the test file> :: <exact test name>`.
   */
  readonly golden: string;
}

/**
 * Declares values of an enum or literal schema in a stream item as sent only
 * to subscribers serving the named revision, so adding them does not need a
 * version bump. Each needs a golden the check finds in the head.
 */
export function servedRevisionGated<T extends z.ZodType>(
  schema: T,
  gates: Readonly<
    Partial<Record<Extract<z.output<T>, string>, CanopyServedRevisionGate>>
  >,
): T {
  Object.defineProperty(schema, CANOPY_SERVED_REVISION_GATE_MARKER, {
    value: Object.freeze({ ...gates }),
  });
  return schema;
}
