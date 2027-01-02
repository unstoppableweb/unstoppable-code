import {
  type localLabsChoicesFileSchema,
  LOCAL_SANDBOX_EXPERIMENT_ID,
  resolveLabsExperiment,
} from '@canopy/core-runtime/node/labs-choices';

export type DesktopChoices = ReturnType<
  typeof localLabsChoicesFileSchema.parse
>['desktop'];
export type SandboxChoice = Readonly<{
  storedChoice: boolean | null;
  effectiveEnabled: boolean;
}>;
export interface DesktopChoiceRead {
  choice: Promise<SandboxChoice>;
  enabled?: Promise<boolean>;
}
export const desktopChoices = new Map<string, DesktopChoiceRead>();

export function resolveSandboxChoice(desktop: DesktopChoices): SandboxChoice {
  const storedChoice = desktop?.[LOCAL_SANDBOX_EXPERIMENT_ID] ?? null;
  const { enabled } = resolveLabsExperiment({
    experimentId: LOCAL_SANDBOX_EXPERIMENT_ID,
    availability: desktop?.localSandboxAvailability ?? 'hidden',
    choice: storedChoice,
    earlyAccessEnabled: false,
    requiresEarlyAccess: false,
  });
  return { storedChoice, effectiveEnabled: enabled };
}

export function noteDesktopLocalSandboxChoices(
  dataRoot: string,
  installed: { desktop: DesktopChoices } | undefined,
): void {
  if (installed)
    desktopChoices.set(dataRoot, {
      choice: Promise.resolve(resolveSandboxChoice(installed.desktop)),
    });
  else desktopChoices.delete(dataRoot);
}
