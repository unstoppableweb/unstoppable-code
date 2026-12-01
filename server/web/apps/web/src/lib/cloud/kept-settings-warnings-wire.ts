/**
 * Core's warning on a held message the user ran now (agentic-core REG-3081
 * W12): it ran with the settings the background work started with. A v2
 * transcript is the conversation's projection, so live side-channel notices
 * do not survive it; the warning is kept here and projected beside the reply
 * it concerns, live and after a reload.
 */
import { z } from 'zod';
import {
  BACKGROUND_WORK_SETTINGS_KEPT,
  BACKGROUND_WORK_SETTINGS_KEPT_NOTICE,
} from './background-work-wire';

export interface KeptSettingsWarning {
  /** The execution the warning concerns; its reply carries the same key. */
  readonly sourceKey: string;
  readonly text: string;
}

const warningSchema = z.object({
  warningCode: z.literal(BACKGROUND_WORK_SETTINGS_KEPT),
  sourceKey: z.string().min(1),
  warningMessage: z.string().min(1).optional().catch(undefined),
});

/** The kept-settings warning in a `harness.warning` payload, if it is one. */
export function keptSettingsWarningOf(
  payload: unknown,
): KeptSettingsWarning | undefined {
  const parsed = warningSchema.safeParse(payload);
  if (!parsed.success) return undefined;
  return {
    sourceKey: parsed.data.sourceKey,
    text: parsed.data.warningMessage ?? BACKGROUND_WORK_SETTINGS_KEPT_NOTICE,
  };
}

/** Snapshot field: the warnings of the returned history, read leniently. */
export const keptSettingsWarningsSchema = z
  .array(z.unknown())
  .transform((entries) =>
    entries.flatMap((entry) => {
      const warning = keptSettingsWarningOf(entry);
      return warning === undefined ? [] : [warning];
    }),
  )
  .optional()
  .catch(undefined);
