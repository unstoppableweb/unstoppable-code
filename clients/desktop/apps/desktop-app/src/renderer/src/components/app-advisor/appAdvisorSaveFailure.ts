import type { AppError } from '@canopy/protocol/app-errors';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';

export const APP_ADVISOR_SAVE_FAILED_COPY =
  "Couldn't save the settings. Try again.";

export function appAdvisorSaveFailure(
  appError: AppError | undefined,
): InlineFailure | null {
  return appError
    ? inlineFailure(appError, APP_ADVISOR_SAVE_FAILED_COPY)
    : null;
}
