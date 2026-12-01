/**
 * Agentic Core's background work report (REG-3081, security B1): how many
 * background tasks a session runs, and when Core stops them for lack of user
 * activity. Shared by the conversation wire and the extend route.
 */
import { z } from 'zod';

export interface CloudBackgroundWork {
  readonly liveTaskCount: number;
  /** When Core stops the parked work; null while a turn holds it. */
  readonly capExpiresAt: string | null;
  /** When to start warning; null with `capExpiresAt`. */
  readonly warnAt: string | null;
  /** Whether Keep running would move `capExpiresAt`. */
  readonly extendable: boolean;
}

/** Core's warning on a held message the user ran on the work's settings. */
export const BACKGROUND_WORK_SETTINGS_KEPT = 'BACKGROUND_WORK_SETTINGS_KEPT';

/** Its copy, for a warning Core sends without a message of its own. */
export const BACKGROUND_WORK_SETTINGS_KEPT_NOTICE =
  'This message runs with the settings the background work started with. New settings apply once the background work ends.';

/** Core's error code when nothing can be extended. */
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
  .transform(
    (work): CloudBackgroundWork => ({
      liveTaskCount: work.liveTaskCount,
      capExpiresAt: work.capExpiresAt,
      warnAt: work.warnAt,
      extendable: work.extendable,
    }),
  );

/**
 * The report on a snapshot or changed event: absent when Core sends none,
 * null once no background task is live. An unreadable report reads as
 * absent, so it never fails the event that carries it.
 */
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
