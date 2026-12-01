import { z } from 'zod';

export const updateBlueprintCurationBodySchema = z
  .object({ curated: z.boolean() })
  .strict();
