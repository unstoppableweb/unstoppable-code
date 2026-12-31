import { z } from 'zod';
import {
  BACKGROUND_WORK_SETTINGS_KEPT,
  BACKGROUND_WORK_SETTINGS_KEPT_NOTICE,
} from './background-work-wire';

export interface KeptSettingsWarning {
  readonly sourceKey: string;
  readonly text: string;
}

const warningSchema = z.object({
  warningCode: z.literal(BACKGROUND_WORK_SETTINGS_KEPT),
  sourceKey: z.string().min(1),
  warningMessage: z.string().min(1).optional().catch(undefined),
});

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
