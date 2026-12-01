import { z } from 'zod';
import { parseReleaseVersion } from '@canopy/protocol/release-notes';

const stableVersion = z
  .string()
  .max(64)
  .refine((value) => {
    const version = parseReleaseVersion(value);
    return version?.rc === null && version.normalized === value;
  });
const querySchema = z
  .object({
    version: stableVersion.optional(),
    before: stableVersion.optional(),
  })
  .strict()
  .refine((query) => !(query.version && query.before));

export type ReleaseNotesQuery = z.infer<typeof querySchema>;

export function parseReleaseNotesQuery(value: unknown): ReleaseNotesQuery {
  return querySchema.parse(value);
}
