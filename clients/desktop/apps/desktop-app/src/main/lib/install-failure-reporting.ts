import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  AppErrorSchema,
  getAppErrorDefinition,
  type AppError,
} from '@canopy/protocol/app-errors';

export type InstallFailureSource =
  | 'plugin.install'
  | 'plugin.install_built_in'
  | 'plugin.marketplace.add'
  | 'plugin.marketplace.update'
  | 'plugin.marketplace.remove'
  | 'skill.install'
  | 'skill.save_custom'
  | 'skill.update';

export function reportInstallFailure(
  error: unknown,
  source: InstallFailureSource,
): { appError?: AppError } {
  try {
    if (isSkillContextRefusal(error)) return {};
    const report = reportMainAppError(error, { source });
    if (report === undefined || report.disposition === 'none') return {};
    return {
      appError: AppErrorSchema.parse({
        ...report.error,
        copy: getAppErrorDefinition(report.error.code).copy,
        detail: { message: report.error.code },
      }),
    };
  } catch {
    return {};
  }
}

function isSkillContextRefusal(error: unknown): boolean {
  return (
    error instanceof Error && error.message.startsWith('Skill unavailable (')
  );
}
