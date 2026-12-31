import { z } from 'zod';

export interface CloudBackgroundWork {
  readonly liveTaskCount: number;
  readonly capExpiresAt: string | null;
  readonly warnAt: string | null;
  readonly extendable: boolean;
}

export const BACKGROUND_WORK_SETTINGS_KEPT = 'BACKGROUND_WORK_SETTINGS_KEPT';

export const BACKGROUND_WORK_SETTINGS_KEPT_NOTICE =
  'This message runs with the settings the background work started with. New settings apply once the background work ends.';

export const BACKGROUND_WORK_NOT_EXTENDABLE = 'BACKGROUND_WORK_NOT_EXTENDABLE';

const isoInstant = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)));

export const backgroundWorkSchema = z
  .object({
    liveTaskCount: z.number().int().safe().nonnegative(),
    capExpiresAt: isoInstant.nullable().catch(null),
    warnAt: isoInstant.nullable().catch(null),
    extendable: z.boolean().catch(false),
  })
  .transform((work): CloudBackgroundWork => ({
    liveTaskCount: work.liveTaskCount,
    capExpiresAt: work.capExpiresAt,
    warnAt: work.warnAt,
    extendable: work.extendable,
  }));

export const optionalBackgroundWorkSchema = backgroundWorkSchema
  .nullable()
  .optional()
  .catch(undefined);

export function parseCoreBackgroundWork(
  body: unknown,
): CloudBackgroundWork | undefined {
  const parsed = backgroundWorkSchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}
