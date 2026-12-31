import type { z } from 'zod';

export const CANOPY_SERVED_REVISION_GATE_MARKER = Symbol.for(
  'canopy.servedRevisionGated',
);

export interface CanopyServedRevisionGate {
  readonly revision: number;
  readonly golden: string;
}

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
