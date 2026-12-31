import { z } from 'zod';

// Provider paths and app-server responses stay on the owning host. The peer
// names a checked listing by digest, never by a supplied filesystem path.
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const name = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^/\\\p{Cc}]+$/u);
const attempt = {
  attemptId: z.uuid(),
  sendBefore: z.number().int().positive(),
};
export const CodexPluginCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...attempt,
    kind: z.literal('install'),
    pluginName: name,
    marketplace: digest,
    // A managed marketplace/add checks the registration alone. A list-based
    // decision also pins the selected provider row, including its version.
    listing: digest.optional(),
  }),
  z.strictObject({ ...attempt, kind: z.literal('uninstall'), pluginId: name }),
  z.strictObject({ kind: z.literal('settle'), attemptId: z.uuid() }),
]);
export type CodexPluginCommand = z.output<typeof CodexPluginCommandSchema>;
export const CodexPluginOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('answered') }),
  z.strictObject({ kind: z.literal('failed'), code: z.number().int() }),
  z.strictObject({ kind: z.literal('unknown'), pending: z.boolean() }),
  z.strictObject({
    kind: z.literal('dropped'),
    reason: z.enum(['busy', 'changed', 'unavailable']),
  }),
]);
export type CodexPluginOutcome = z.output<typeof CodexPluginOutcomeSchema>;
