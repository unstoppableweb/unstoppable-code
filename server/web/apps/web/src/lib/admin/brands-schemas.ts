import { z } from 'zod';

const externalId = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Must be a lowercase slug');
const name = z.string().trim().min(1).max(96);

export const createBrandBodySchema = z.object({ externalId, name }).strict();

export const updateBrandBodySchema = z.object({ name }).strict();

export type CreateBrandBody = z.infer<typeof createBrandBodySchema>;
export type UpdateBrandBody = z.infer<typeof updateBrandBodySchema>;
