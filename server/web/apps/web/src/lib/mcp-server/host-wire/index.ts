import { z } from 'zod';

export const hostIdSchema = z.union([
  z.literal('linux-managed'),
  z.string().regex(/^[0-9abcdefghjkmnpqrstvwxyz]{10}$/),
]);

export const hostStatusSchema = z.enum(['online', 'reconnecting', 'offline']);

export const hostOsSchema = z.enum(['linux', 'mac', 'windows', 'unknown']);
