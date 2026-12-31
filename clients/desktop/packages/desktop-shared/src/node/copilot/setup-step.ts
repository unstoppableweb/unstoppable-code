const COPILOT_SETUP_STEPS = [
  'runtime-install',
  'github-device-code',
  'github-approval',
  'github-account',
  'copilot-access',
  'sign-in-save',
  'copilot-access-and-save',
] as const;

export type CopilotSetupStep = (typeof COPILOT_SETUP_STEPS)[number];

const STEP = Symbol('canopy.copilotSetupStep');

export async function atCopilotSetupStep<T>(
  step: CopilotSetupStep,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      ((typeof error === 'object' && error !== null) ||
        typeof error === 'function') &&
      Reflect.get(error, 'name') !== 'AbortError' &&
      readCopilotSetupStep(error) === undefined
    ) {
      try {
        Object.defineProperty(error, STEP, {
          value: step,
          enumerable: false,
          configurable: true,
        });
      } catch {}
    }
    throw error;
  }
}

export function readCopilotSetupStep(
  error: unknown,
): CopilotSetupStep | undefined {
  if (
    (typeof error !== 'object' || error === null) &&
    typeof error !== 'function'
  )
    return undefined;
  try {
    const step: unknown = Reflect.get(error, STEP);
    return COPILOT_SETUP_STEPS.find((known) => known === step);
  } catch {
    return undefined;
  }
}
