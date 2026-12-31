import { z } from 'zod';

export const ANTIGRAVITY_PLAN_LABEL_MAX_LENGTH = 64;

const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}]/u;

export function isAntigravityPlanLabel(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= ANTIGRAVITY_PLAN_LABEL_MAX_LENGTH &&
    value.trim() === value &&
    !HIDDEN_CHARACTERS.test(value)
  );
}

export interface AntigravityAccountSnapshot {
  status: 'ready' | 'unavailable';
  updatedAt: string;
  planLabel?: string;
}

export const antigravityAccountSnapshotSchema: z.ZodType<AntigravityAccountSnapshot> =
  z.discriminatedUnion('status', [
    z.object({
      status: z.literal('ready'),
      updatedAt: z.string().datetime({ offset: true }),
      planLabel: z.string().refine(isAntigravityPlanLabel).optional(),
    }),
    z.object({
      status: z.literal('unavailable'),
      updatedAt: z.string().datetime({ offset: true }),
    }),
  ]);
